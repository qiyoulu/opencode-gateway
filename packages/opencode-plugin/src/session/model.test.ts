import { expect, test } from "bun:test"

import { migrateGatewayDatabase } from "../store/migrations"
import { SqliteStore } from "../store/sqlite"
import { createMemoryDatabase } from "../test/sqlite"
import { GatewaySessionContext } from "./context"
import { GatewaySessionModelRuntime } from "./model"

const AVAILABLE_MODELS = [
    { providerID: "opencode", modelID: "deepseek-v4-flash-free", name: null, title: "opencode/deepseek-v4-flash-free" },
    { providerID: "antigravity", modelID: "gemini-3-pro", name: null, title: "antigravity/gemini-3-pro" },
    { providerID: "omlx", modelID: "gemma-4-26B-A4B-it-MLX-8bit", name: null, title: "omlx/gemma-4-26B-A4B-it-MLX-8bit" },
]

function createRuntime(store: SqliteStore, options: { recentSessions?: unknown[]; defaultModel?: unknown } = {}): GatewaySessionModelRuntime {
    const sessions = new GatewaySessionContext(store)
    return new GatewaySessionModelRuntime(
        {
            async listAvailableModels() {
                return AVAILABLE_MODELS
            },
            async listSessions() {
                return (options.recentSessions ?? []) as never
            },
            async getDefaultModel() {
                return (options.defaultModel ?? null) as never
            },
        },
        sessions,
        store,
    )
}

test("GatewaySessionModelRuntime resolves no override for a bound gateway session", async () => {
    const db = createMemoryDatabase()

    try {
        migrateGatewayDatabase(db)
        const store = new SqliteStore(db)
        store.putSessionBinding("telegram:42", "session-1", 1)

        const runtime = createRuntime(store)
        await expect(runtime.getStatusForSession("session-1")).resolves.toEqual({
            conversationKey: "telegram:42",
            effectiveModel: null,
            source: "default_model",
            routeOverrideModel: null,
            routeOverrideValid: false,
            availableModels: AVAILABLE_MODELS.map((model) => ({
                ref: { providerID: model.providerID, modelID: model.modelID },
                title: model.title,
            })),
        })
    } finally {
        db.close()
    }
})

test("GatewaySessionModelRuntime persists a route override and reuses it across sessions", async () => {
    const db = createMemoryDatabase()

    try {
        migrateGatewayDatabase(db)
        const store = new SqliteStore(db)
        store.putSessionBinding("telegram:42", "session-1", 1)

        const runtime = createRuntime(store)
        await expect(
            runtime.switchModelForSession("session-1", { providerID: "omlx", modelID: "gemma-4-26B-A4B-it-MLX-8bit" }),
        ).resolves.toMatchObject({
            conversationKey: "telegram:42",
            previousEffectiveModel: null,
            previousRouteOverrideModel: null,
            effectiveModel: { providerID: "omlx", modelID: "gemma-4-26B-A4B-it-MLX-8bit" },
            source: "route_override",
            routeOverrideModel: { providerID: "omlx", modelID: "gemma-4-26B-A4B-it-MLX-8bit" },
            routeOverrideValid: true,
            effectiveOn: "next_message",
        })

        store.putSessionBinding("telegram:42", "session-new", 2)
        await expect(runtime.getStatusForSession("session-new")).resolves.toMatchObject({
            conversationKey: "telegram:42",
            effectiveModel: { providerID: "omlx", modelID: "gemma-4-26B-A4B-it-MLX-8bit" },
            source: "route_override",
            routeOverrideModel: { providerID: "omlx", modelID: "gemma-4-26B-A4B-it-MLX-8bit" },
            routeOverrideValid: true,
        })
    } finally {
        db.close()
    }
})

test("GatewaySessionModelRuntime falls back when a stored override is stale", async () => {
    const db = createMemoryDatabase()

    try {
        migrateGatewayDatabase(db)
        const store = new SqliteStore(db)
        store.putSessionBinding("telegram:42", "session-1", 1)
        store.putConversationModelOverride(
            "telegram:42",
            JSON.stringify({ providerID: "ghost", modelID: "ghost-model" }),
            2,
        )

        const runtime = createRuntime(store)
        await expect(runtime.getStatusForSession("session-1")).resolves.toMatchObject({
            conversationKey: "telegram:42",
            effectiveModel: null,
            source: "default_model",
            routeOverrideModel: { providerID: "ghost", modelID: "ghost-model" },
            routeOverrideValid: false,
        })
    } finally {
        db.close()
    }
})

test("GatewaySessionModelRuntime rejects unavailable models when switching", async () => {
    const db = createMemoryDatabase()

    try {
        migrateGatewayDatabase(db)
        const store = new SqliteStore(db)
        store.putSessionBinding("telegram:42", "session-1", 1)

        const runtime = createRuntime(store)
        await expect(runtime.switchModelForSession("session-1", { providerID: "ghost", modelID: "nope" })).rejects.toThrow(
            /model "ghost\/nope" is not an available model/,
        )
    } finally {
        db.close()
    }
})

test("GatewaySessionModelRuntime resolves the server default model when no override exists", async () => {
    const db = createMemoryDatabase()

    try {
        migrateGatewayDatabase(db)
        const store = new SqliteStore(db)
        store.putSessionBinding("telegram:42", "session-1", 1)

        const runtime = createRuntime(store, {
            defaultModel: { providerID: "omlx", modelID: "gemma-4-26B-A4B-it-MLX-8bit" },
        })
        await expect(runtime.getStatusForSession("session-1")).resolves.toEqual({
            conversationKey: "telegram:42",
            effectiveModel: { providerID: "omlx", modelID: "gemma-4-26B-A4B-it-MLX-8bit" },
            source: "default_model",
            routeOverrideModel: null,
            routeOverrideValid: false,
            availableModels: AVAILABLE_MODELS.map((model) => ({
                ref: { providerID: model.providerID, modelID: model.modelID },
                title: model.title,
            })),
        })
    } finally {
        db.close()
    }
})

test("GatewaySessionModelRuntime sorts models by recent session usage", async () => {
    const db = createMemoryDatabase()

    try {
        migrateGatewayDatabase(db)
        const store = new SqliteStore(db)
        store.putSessionBinding("telegram:42", "session-1", 1)

        const runtime = createRuntime(store, {
            recentSessions: [
                { id: "s1", title: "a", parentId: null, model: { providerID: "antigravity", modelID: "gemini-3-pro" }, createdAtMs: 1, updatedAtMs: 30 },
                { id: "s2", title: "b", parentId: null, model: { providerID: "omlx", modelID: "gemma-4-26B-A4B-it-MLX-8bit" }, createdAtMs: 1, updatedAtMs: 20 },
            ],
        })

        const sorted = await runtime.listModelsSortedByRecency()
        expect(sorted.map((entry) => entry.ref)).toEqual([
            { providerID: "antigravity", modelID: "gemini-3-pro" },
            { providerID: "omlx", modelID: "gemma-4-26B-A4B-it-MLX-8bit" },
            { providerID: "opencode", modelID: "deepseek-v4-flash-free" },
        ])
    } finally {
        db.close()
    }
})
