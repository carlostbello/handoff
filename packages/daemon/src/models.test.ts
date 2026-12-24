import { describe, expect, it } from "vitest"
import { parseModelSpec } from "@handoff/shared"
import { compareVersions, deriveAliases, describeResolution, resolveModels, searchTerms, type CatalogModel, type ModelPolicy } from "./models.js"

const m = parseModelSpec
const offered = (...specs: string[]): CatalogModel[] => specs.map((s) => ({ instanceId: m(s).instanceId, model: m(s).model, driver: m(s).instanceId }))
const catalog = offered(
  "antigravity/claude-opus-5-6",
  "claudeAgent/claude-opus-5-5",
  "claudeAgent/claude-opus-5-6",
  "claudeAgent/claude-fable-5-2",
  "codex/gpt-6-astra",
  "codex/gpt-6-sol",
  "codex/gpt-6.1-sol",
  "codex/gpt-6-luna",
  "grok/grok-build",
  "kiro/default",
  "antigravity/gemini-3.8-flash",
)
const policy: ModelPolicy = { model: "opus", aliases: {} }
const resolve = (text: string, flag?: string, p = policy, c = catalog) => resolveModels(p, text, flag, c)

describe("model names", () => {
  it("derives the names a model answers to", () => {
    expect(deriveAliases(m("claudeAgent/claude-opus-5-5"))).toEqual(expect.arrayContaining(["opus", "opus 5.5", "claude opus 5.5"]))
    expect(deriveAliases(m("codex/gpt-6.1-sol"))).toEqual(expect.arrayContaining(["sol", "6.1 sol", "gpt 6.1 sol"]))
    expect(compareVersions("5.10", "5.9")).toBeGreaterThan(0)
  })

  it("follows new versions: a bare name is the newest one, from the vendor's own provider", () => {
    expect(resolve("fix it").lead).toEqual(m("claudeAgent/claude-opus-5-6"))
    expect(resolve("fix it", undefined, policy, [...catalog, ...offered("claudeAgent/claude-opus-5-7")]).lead?.model).toBe("claude-opus-5-7")
    expect(resolve("have sol subagents check it").mentioned[0]!.selection.model).toBe("gpt-6.1-sol")
    expect(resolve("do it with antigravity opus").lead).toEqual(m("antigravity/claude-opus-5-6"))
  })

  it("keeps a pinned version, and options on a name", () => {
    expect(resolve("x", undefined, { ...policy, model: m("claudeAgent/claude-opus-5-5") }).lead?.model).toBe("claude-opus-5-5")
    expect(resolve("x", undefined, { ...policy, model: "opus:effort=high" }).lead).toEqual(m("claudeAgent/claude-opus-5-6:effort=high"))
    expect(resolve("x", undefined, { ...policy, model: null })).toMatchObject({ lead: null, unavailable: [] })
  })

  it("handles the example request", () => {
    const r = resolve("continue this task with opus, spin up fable and astra subagents to review the final plan, then execute with 6.1 sol")
    expect(r.lead?.model).toBe("claude-opus-5-6")
    expect(r.leadSource).toBe("request")
    expect(r.mentioned.map((x) => [x.selection.model, x.mentionedAs[0]])).toEqual([
      ["claude-fable-5-2", "fable"],
      ["gpt-6-astra", "astra"],
      ["gpt-6.1-sol", "6.1 sol"],
    ])
  })

  it("doesn't pick a model named only for subagents as the lead", () => {
    const r = resolve("spin up 6.1 sol subagents to explore, then finish it with opus 5.5")
    expect(r.lead?.model).toBe("claude-opus-5-5")
    expect(r.mentioned.map((x) => x.selection.model)).toEqual(["gpt-6.1-sol"])
  })

  it("honours nicknames, which may point at a name", () => {
    expect(resolve("do it with the big one", undefined, { ...policy, aliases: { "the big one": "sol:reasoningEffort=high" } }).lead).toEqual(m("codex/gpt-6.1-sol:reasoningEffort=high"))
  })

  it("reads --model as a name, a spec or another tool's spec, and refuses what T3 doesn't have", () => {
    expect(resolve("x", "opus").lead?.model).toBe("claude-opus-5-6")
    expect(resolve("x", "claudeAgent/claude-opus-5-5:effort=high").lead?.options).toEqual({ effort: "high" })
    expect(resolve("x", "openai/gpt-6-astra").lead).toEqual(m("codex/gpt-6-astra"))
    expect(() => resolve("x", "codex/gpt-9")).toThrow(/T3 doesn't offer a model called "codex\/gpt-9"/)
  })

  it("reports a version T3 doesn't have instead of using another", () => {
    const r = resolve("use sol to write it and have opus 4.9 subagents review it")
    expect(r.lead?.model).toBe("gpt-6.1-sol")
    expect(r.mentioned).toEqual([])
    expect(r.unavailable).toEqual(["opus 4.9"])
    expect(describeResolution(r)).toMatch(/Not available in T3: opus 4\.9/)
    // T3's list only shows current models: older ones are searched for first.
    expect(searchTerms(policy, "have opus 4.9 review it", undefined, catalog)).toEqual(["opus"])
    expect(searchTerms(policy, "have opus review it", undefined, catalog)).toEqual([])
  })

  it("doesn't read ordinary words as models", () => {
    const plain = resolve("build the default flash screen, try opus 3 times at most")
    expect([plain.mentioned, plain.unavailable]).toEqual([[], []])
    const neon = [...catalog, ...offered("antigravity/gemini-4-neon")]
    expect(resolve("deploy the database to neon", undefined, policy, neon).leadSource).toBe("default")
    expect(resolve("do it with gemini neon", undefined, policy, neon).lead?.model).toBe("gemini-4-neon")
    expect(resolve("run it on kiro").lead).toEqual(m("kiro/default"))
    expect(resolve("use grok build").lead).toEqual(m("grok/grok-build"))
  })
})
