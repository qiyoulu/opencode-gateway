import { expect, test } from "bun:test"

import { buildModelPickerMarkup, findModelByQuery } from "./model-command"

const CATALOG = [
    {
        ref: { providerID: "opencode", modelID: "deepseek-v4-flash-free" },
        title: "opencode/deepseek-v4-flash-free",
    },
    {
        ref: { providerID: "antigravity", modelID: "gemini-3-pro" },
        title: "antigravity/gemini-3-pro",
    },
    {
        ref: { providerID: "omlx", modelID: "gemma-4-26B-A4B-it-MLX-8bit" },
        title: "omlx/gemma-4-26B-A4B-it-MLX-8bit",
    },
]

test("findModelByQuery matches full refs, titles, and substrings", () => {
    expect(findModelByQuery(CATALOG, "omlx/gemma-4-26B-A4B-it-MLX-8bit")?.ref).toEqual({
        providerID: "omlx",
        modelID: "gemma-4-26B-A4B-it-MLX-8bit",
    })
    expect(findModelByQuery(CATALOG, "gemini-3-pro")?.ref).toEqual({
        providerID: "antigravity",
        modelID: "gemini-3-pro",
    })
    expect(findModelByQuery(CATALOG, "gemma")?.ref).toEqual({
        providerID: "omlx",
        modelID: "gemma-4-26B-A4B-it-MLX-8bit",
    })
})

test("findModelByQuery returns null when nothing matches", () => {
    expect(findModelByQuery(CATALOG, "nope")).toBeNull()
})

test("buildModelPickerMarkup renders one button per model with callback data", () => {
    const markup = buildModelPickerMarkup(CATALOG, 1, "mp_abc")
    expect(markup.inline_keyboard.length).toBe(3)
    expect(markup.inline_keyboard[0][0]).toEqual({
        text: "opencode/deepseek-v4-flash-free",
        callback_data: "models:pick:mp_abc:0",
    })
    expect(markup.inline_keyboard[1][0].text).toContain("antigravity/gemini-3-pro")
    expect(markup.inline_keyboard[1][0].text.startsWith("\u2714")).toBe(true)
})
