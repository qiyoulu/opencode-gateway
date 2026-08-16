import type { OpencodeSdkAdapter, OpencodeModelRecord } from "../opencode/adapter"
import type { SqliteStore } from "../store/sqlite"
import type { GatewaySessionContext } from "./context"

export type GatewayConversationModelStatus = {
    conversationKey: string
    effectiveModel: GatewayModelRef | null
    source: "route_override" | "default_model"
    routeOverrideModel: GatewayModelRef | null
    routeOverrideValid: boolean
    availableModels: GatewayModelCatalogEntry[]
}

export type GatewayModelRef = {
    providerID: string
    modelID: string
}

export type GatewayModelCatalogEntry = {
    ref: GatewayModelRef
    title: string
}

export type GatewayConversationModelSwitchResult = GatewayConversationModelStatus & {
    previousEffectiveModel: GatewayModelRef | null
    previousRouteOverrideModel: GatewayModelRef | null
    effectiveOn: "next_message"
}

const MODEL_CATALOG_SORT_CAP = 200

export class GatewaySessionModelRuntime {
    constructor(
        private readonly opencode: Pick<
            OpencodeSdkAdapter,
            "listAvailableModels" | "listSessions" | "getDefaultModel"
        >,
        private readonly sessions: Pick<GatewaySessionContext, "getConversationKey" | "isGatewaySession">,
        private readonly store: Pick<SqliteStore, "getConversationModelOverride" | "putConversationModelOverride">,
    ) {}

    async getStatusForSession(sessionId: string): Promise<GatewayConversationModelStatus> {
        return await this.getStatusForConversation(this.requireConversationKey(sessionId))
    }

    async switchModelForSession(sessionId: string, model: GatewayModelRef): Promise<GatewayConversationModelSwitchResult> {
        const conversationKey = this.requireConversationKey(sessionId)
        return await this.switchModelForConversation(conversationKey, model)
    }

    async switchModelForConversation(
        conversationKey: string,
        model: GatewayModelRef,
    ): Promise<GatewayConversationModelSwitchResult> {
        const previous = await this.getStatusForConversation(conversationKey)
        const nextModel = normalizeModelRef(model)

        const catalog = await this.loadModelCatalog()
        if (!catalog.some((entry) => modelRefEquals(entry.ref, nextModel))) {
            throw new Error(
                `model "${formatModelRef(nextModel)}" is not an available model; available_models=${formatCatalog(catalog)}`,
            )
        }

        this.store.putConversationModelOverride(conversationKey, encodeModelRef(nextModel), Date.now())

        return {
            ...(await this.getStatusForConversation(conversationKey)),
            previousEffectiveModel: previous.effectiveModel,
            previousRouteOverrideModel: previous.routeOverrideModel,
            effectiveOn: "next_message",
        }
    }

    getOverrideForConversation(conversationKey: string): GatewayModelRef | null {
        return normalizeStoredModel(this.store.getConversationModelOverride(conversationKey))
    }

    async resolveEffectiveModel(conversationKey: string): Promise<GatewayModelRef | null> {
        return (await this.getStatusForConversation(conversationKey)).effectiveModel
    }

    async listModelsSortedByRecency(): Promise<GatewayModelCatalogEntry[]> {
        const catalog = await this.loadModelCatalog()
        const recentModels = await this.loadRecentlyUsedModels()
        return sortModelCatalogByRecency(catalog, recentModels)
    }

    private async getStatusForConversation(conversationKey: string): Promise<GatewayConversationModelStatus> {
        const routeOverrideModel = normalizeStoredModel(this.store.getConversationModelOverride(conversationKey))
        const catalog = await this.loadModelCatalog()
        const routeOverrideValid = routeOverrideModel !== null && catalog.some((entry) => modelRefEquals(entry.ref, routeOverrideModel))

        const effectiveModel = routeOverrideValid
            ? routeOverrideModel
            : await this.resolveDefaultModel(catalog)

        return {
            conversationKey,
            effectiveModel,
            source: routeOverrideValid ? "route_override" : "default_model",
            routeOverrideModel,
            routeOverrideValid,
            availableModels: catalog,
        }
    }

    private async resolveDefaultModel(catalog: GatewayModelCatalogEntry[]): Promise<GatewayModelRef | null> {
        try {
            const model = await this.opencode.getDefaultModel()
            if (model === null) {
                return null
            }

            return normalizeModelRef(model)
        } catch {
            return null
        }
    }

    private requireConversationKey(sessionId: string): string {
        const conversationKey = this.sessions.getConversationKey(sessionId)
        if (conversationKey !== null) {
            return conversationKey
        }

        if (!this.sessions.isGatewaySession(sessionId)) {
            throw new Error("current session is not managed by the gateway")
        }

        throw new Error("current gateway session has no persisted conversation key")
    }

    private async loadModelCatalog(): Promise<GatewayModelCatalogEntry[]> {
        const seen = new Set<string>()
        const entries: GatewayModelCatalogEntry[] = []
        for (const model of await this.opencode.listAvailableModels()) {
            const ref = normalizeModelRef(model)
            const key = modelRefKey(ref)
            if (seen.has(key)) {
                continue
            }

            seen.add(key)
            entries.push({
                ref,
                title: formatModelTitle(model),
            })
        }

        return entries
    }

    private async loadRecentlyUsedModels(): Promise<GatewayModelRef[]> {
        const sessions = await this.opencode.listSessions()
        const seen = new Set<string>()
        const recent: GatewayModelRef[] = []
        for (const session of sessions) {
            const model = session.model
            if (model === null) {
                continue
            }

            const key = modelRefKey(model)
            if (seen.has(key)) {
                continue
            }

            seen.add(key)
            recent.push(model)
        }

        return recent
    }
}

export function formatModelList(models: GatewayModelCatalogEntry[]): string {
    return models.length === 0 ? "none" : models.map((entry) => formatModelRef(entry.ref)).join(",")
}

function sortModelCatalogByRecency(catalog: GatewayModelCatalogEntry[], recent: GatewayModelRef[]): GatewayModelCatalogEntry[] {
    const rank = new Map<string, number>()
    for (const [index, model] of recent.slice(0, MODEL_CATALOG_SORT_CAP).entries()) {
        const key = modelRefKey(model)
        if (!rank.has(key)) {
            rank.set(key, index)
        }
    }

    return [...catalog].sort((a, b) => {
        const rankA = rank.get(modelRefKey(a.ref))
        const rankB = rank.get(modelRefKey(b.ref))
        if (rankA !== undefined && rankB !== undefined) {
            return rankA - rankB
        }
        if (rankA !== undefined) {
            return -1
        }
        if (rankB !== undefined) {
            return 1
        }

        return a.title.localeCompare(b.title)
    })
}

function normalizeModelRef(model: GatewayModelRef | OpencodeModelRecord): GatewayModelRef {
    const providerID = model.providerID.trim()
    const modelID = model.modelID.trim()
    if (providerID.length === 0 || modelID.length === 0) {
        throw new Error("model must include both provider and model id")
    }

    return { providerID, modelID }
}

function normalizeStoredModel(model: string | null | undefined): GatewayModelRef | null {
    if (typeof model !== "string" || model.length === 0) {
        return null
    }

    try {
        const parsed = JSON.parse(model) as { providerID?: unknown; modelID?: unknown }
        if (typeof parsed.providerID !== "string" || typeof parsed.modelID !== "string") {
            return null
        }

        return normalizeModelRef({
            providerID: parsed.providerID,
            modelID: parsed.modelID,
        })
    } catch {
        return null
    }
}

function encodeModelRef(model: GatewayModelRef): string {
    return JSON.stringify({
        providerID: model.providerID,
        modelID: model.modelID,
    })
}

function modelRefKey(model: GatewayModelRef): string {
    return `${model.providerID}/${model.modelID}`
}

function modelRefEquals(a: GatewayModelRef, b: GatewayModelRef): boolean {
    return a.providerID === b.providerID && a.modelID === b.modelID
}

function formatModelRef(model: GatewayModelRef): string {
    return `${model.providerID}/${model.modelID}`
}

function formatModelTitle(model: OpencodeModelRecord): string {
    if (model.title.trim().length > 0) {
        return model.title
    }

    return formatModelRef({
        providerID: model.providerID,
        modelID: model.modelID,
    })
}

function formatCatalog(catalog: GatewayModelCatalogEntry[]): string {
    return catalog.length === 0 ? "none" : catalog.map((entry) => formatModelRef(entry.ref)).join(",")
}
