import type { SqliteStore, TelegramModelPickerRecord } from "../store/sqlite"
import type { TelegramConfig } from "../config/telegram"
import type {
    GatewayModelCatalogEntry,
    GatewayModelRef,
    GatewaySessionModelRuntime,
} from "../session/model"
import { TelegramApiError, type TelegramCallbackClientLike, type TelegramSendClientLike } from "./client"
import type { TelegramNormalizedCallbackQuery, TelegramNormalizedInboundMessage } from "./normalize"
import type { TelegramInlineKeyboardMarkup } from "./types"

const MODEL_COMMAND_PREFIX = "/models"
const MODEL_COMMAND_EXACT = "/model"
const MODEL_PICKER_CALLBACK_PREFIX = "models:pick:"
const MODEL_PICKER_PAGE_CAP = 30

export class TelegramModelCommandRuntime {
    constructor(
        private readonly client: TelegramSendClientLike & TelegramCallbackClientLike | null,
        private readonly store: SqliteStore,
        private readonly config: Extract<TelegramConfig, { enabled: true }>,
        private readonly sessionModels: GatewaySessionModelRuntime,
        private readonly resolveConversationKey: (message: TelegramNormalizedInboundMessage) => string,
    ) {}

    async handleInboundMessage(message: TelegramNormalizedInboundMessage): Promise<boolean> {
        if (this.client === null) {
            return false
        }

        const text = normalizeCommandText(message.text)
        if (text === null) {
            return false
        }

        if (text === MODEL_COMMAND_PREFIX || text === `${MODEL_COMMAND_PREFIX}@`) {
            await this.sendModelPicker(message)
            return true
        }

        if (text === MODEL_COMMAND_EXACT) {
            await this.sendModelPicker(message)
            return true
        }

        if (text.startsWith(`${MODEL_COMMAND_EXACT} `)) {
            await this.switchModelByQuery(message, text.slice(MODEL_COMMAND_EXACT.length).trim())
            return true
        }

        return false
    }

    async handleTelegramCallbackQuery(query: TelegramNormalizedCallbackQuery): Promise<boolean> {
        if (this.client === null) {
            return false
        }

        const parsed = parseModelPickerCallback(query.data)
        if (parsed === null) {
            return false
        }

        const stored = this.store.getTelegramModelPicker(parsed.pickerId)
        if (stored === null) {
            await this.client.answerCallbackQuery(query.callbackQueryId, "This model picker has expired. Send /models again.")
            return true
        }

        const catalog = stored.models.map(toCatalogEntry)
        const entry = catalog[parsed.index]
        if (entry === undefined) {
            await this.client.answerCallbackQuery(query.callbackQueryId, "Unknown model selection.")
            return true
        }

        try {
            this.sessionModels.switchModelForConversation(stored.conversationKey, entry.ref)
        } catch (error) {
            await this.client.answerCallbackQuery(
                query.callbackQueryId,
                formatPickerAckError(error),
            )
            return true
        }

        await this.client.editMessageText(
            query.deliveryTarget.target,
            query.messageId,
            formatPickerConfirmation(stored.conversationKey, entry),
            {
                parseMode: "HTML",
                replyMarkup: buildModelPickerMarkup(catalog, parsed.index),
            },
        )
        await this.client.answerCallbackQuery(query.callbackQueryId, "Model set for this chat")
        return true
    }

    private async sendModelPicker(message: TelegramNormalizedInboundMessage): Promise<void> {
        if (this.client === null) {
            return
        }

        const conversationKey = this.resolveConversationKey(message)
        const catalog = await this.sessionModels.listModelsSortedByRecency()
        const pickerId = createModelPickerId()
        this.store.putTelegramModelPicker({
            pickerId,
            conversationKey,
            models: catalog.map(toPickerModel),
            createdAtMs: Date.now(),
        })

        const current = await this.sessionModels.resolveEffectiveModel(conversationKey)
        await this.client.sendMessage(
            message.deliveryTarget.target,
            formatModelPickerIntro(conversationKey, current, catalog.length),
            message.deliveryTarget.topic,
            {
                parseMode: "HTML",
                replyMarkup: buildModelPickerMarkup(catalog, null, pickerId),
            },
        )
    }

    private async switchModelByQuery(message: TelegramNormalizedInboundMessage, query: string): Promise<void> {
        if (this.client === null) {
            return
        }

        const conversationKey = this.resolveConversationKey(message)
        const catalog = await this.sessionModels.listModelsSortedByRecency()
        const match = findModelByQuery(catalog, query)
        if (match === null) {
            await this.client.sendMessage(
                message.deliveryTarget.target,
                formatNoModelMatch(query),
                message.deliveryTarget.topic,
                { parseMode: "HTML" },
            )
            return
        }

        this.sessionModels.switchModelForConversation(conversationKey, match.ref)
        await this.client.sendMessage(
            message.deliveryTarget.target,
            formatModelSwitchConfirmation(conversationKey, match),
            message.deliveryTarget.topic,
            { parseMode: "HTML" },
        )
    }
}

export function findModelByQuery(catalog: GatewayModelCatalogEntry[], query: string): GatewayModelCatalogEntry | null {
    const normalizedQuery = query.trim().toLowerCase()
    if (normalizedQuery.length === 0) {
        return null
    }

    const exact = catalog.find((entry) => {
        const ref = formatModelRefKey(entry.ref)
        const title = entry.title.toLowerCase()
        return ref === normalizedQuery || ref === normalizedQuery || title === normalizedQuery
    })
    if (exact !== undefined) {
        return exact
    }

    return (
        catalog.find((entry) => {
            const ref = formatModelRefKey(entry.ref).toLowerCase()
            const title = entry.title.toLowerCase()
            return ref.includes(normalizedQuery) || title.includes(normalizedQuery)
        }) ?? null
    )
}

export function buildModelPickerMarkup(
    catalog: GatewayModelCatalogEntry[],
    selectedIndex: number | null,
    pickerId: string = "",
): TelegramInlineKeyboardMarkup {
    const rows: TelegramInlineKeyboardButtonRow[] = []
    const page = catalog.slice(0, MODEL_PICKER_PAGE_CAP)
    for (const [index, entry] of page.entries()) {
        const selected = selectedIndex === index
        rows.push([
            {
                text: formatButtonLabel(entry, selected),
                callback_data: `${MODEL_PICKER_CALLBACK_PREFIX}${pickerId}:${index}`,
            },
        ])
    }

    return { inline_keyboard: rows }
}

type TelegramInlineKeyboardButtonRow = Array<{
    text: string
    callback_data: string
}>

function parseModelPickerCallback(data: string | null): { pickerId: string; index: number } | null {
    if (typeof data !== "string" || !data.startsWith(MODEL_PICKER_CALLBACK_PREFIX)) {
        return null
    }

    const payload = data.slice(MODEL_PICKER_CALLBACK_PREFIX.length)
    const separatorIndex = payload.lastIndexOf(":")
    if (separatorIndex <= 0) {
        return null
    }

    const pickerId = payload.slice(0, separatorIndex)
    const rawIndex = payload.slice(separatorIndex + 1)
    if (!/^\d+$/.test(rawIndex)) {
        return null
    }

    const index = Number(rawIndex)
    return { pickerId, index }
}

function normalizeCommandText(text: string | null): string | null {
    if (typeof text !== "string") {
        return null
    }

    const trimmed = text.trim()
    if (trimmed.length === 0) {
        return null
    }

    return trimmed
}

function createModelPickerId(): string {
    return `mp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

function formatModelRefKey(ref: GatewayModelRef): string {
    return `${ref.providerID}/${ref.modelID}`
}

function formatButtonLabel(entry: GatewayModelCatalogEntry, selected: boolean): string {
    const ref = formatModelRefKey(entry.ref)
    if (selected) {
        return `\u2714 ${ref}`
    }

    return ref
}

function formatModelPickerIntro(
    conversationKey: string,
    current: GatewayModelRef | null,
    count: number,
): string {
    const currentText = current === null ? "server default" : formatModelRefKey(current)
    return [
        "<b>Select a model for this chat</b>",
        "",
        `Current: ${escapeHtml(currentText)}`,
        `Available: ${count}`,
        "",
        "Tap a model to switch. It applies on the next message.",
    ].join("\n")
}

function formatPickerConfirmation(conversationKey: string, entry: GatewayModelCatalogEntry): string {
    return [
        "<b>Model set</b>",
        "",
        `${escapeHtml(formatModelRefKey(entry.ref))}`,
        "",
        "Applies on the next message.",
    ].join("\n")
}

function formatModelSwitchConfirmation(conversationKey: string, entry: GatewayModelCatalogEntry): string {
    return [
        "<b>Model switched</b>",
        "",
        `${escapeHtml(formatModelRefKey(entry.ref))}`,
        "",
        "Applies on the next message.",
    ].join("\n")
}

function formatNoModelMatch(query: string): string {
    return `No model matches <b>${escapeHtml(query)}</b>. Use /models to see the full list.`
}

function formatPickerAckError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error)
    return `Could not switch: ${message.slice(0, 200)}`
}

function escapeHtml(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function toPickerModel(entry: GatewayModelCatalogEntry): TelegramModelPickerRecord["models"][number] {
    return {
        ref: {
            providerID: entry.ref.providerID,
            modelID: entry.ref.modelID,
        },
        title: entry.title,
    }
}

function toCatalogEntry(model: TelegramModelPickerRecord["models"][number]): GatewayModelCatalogEntry {
    return {
        ref: {
            providerID: model.ref.providerID,
            modelID: model.ref.modelID,
        },
        title: model.title,
    }
}
