// Natural-language model choice: "/handoff continue with opus, have fable and
// astra subagents review the plan, then execute with 6.1 sol".
//
// There is no list to maintain: names are matched against the models T3 offers
// right now. A family name ("opus") means the newest version T3 has, so the
// host's default can be a name too and follows new releases by itself. The
// first mention outside a subagent phrase picks the lead model; the others are
// passed to the agent with their exact ids.

import { formatModelSpec, parseModelSpec, type ModelSelection } from "@handoff/shared"

/** A model T3 offers. */
export interface CatalogModel {
  instanceId: string
  model: string
  /** The kind of provider behind the instance, e.g. "claudeAgent" or "codex". */
  driver?: string
}

const VENDOR_WORDS = new Set(["claude", "gpt", "gemini", "grok"])
/** Whose own app runs a vendor's models; preferred when several providers offer the same one. */
const NATIVE_DRIVER: Record<string, string> = { claude: "claudeAgent", gpt: "codex", gemini: "antigravity", grok: "cursor" }
// Words too common to mean a model on their own ("build the parser", "deploy it to Neon"). "gemini neon" and "neon 4" still work.
const GENERIC_WORDS = new Set(["default", "build", "flash", "free", "fast", "mini", "pro", "max", "medium", "high", "low", "lite", "plus", "turbo", "preview", "latest", "auto", "code", "coder", "chat", "big", "small", "base", "agent", "neon", "carbon", "hydrogen", "helium", "flint"])
const SUBAGENT_CLAUSE = /\b(sub ?agents?|spawn|spin up|delegate|reviewers?)\b/

export const normalize = (text: string) =>
  text
    .toLowerCase()
    .replace(/[-_/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()

type Ref = Pick<ModelSelection, "instanceId" | "model">
const sameModel = (a: Ref, b: Ref) => a.instanceId === b.instanceId && a.model === b.model
const isNumber = (t: string) => /^\d+(\.\d+)*$/.test(t)

/** "claude-opus-5-5" -> family "opus", vendor "claude", version [5, 5]. */
function parts(model: string) {
  const tokens = model.split("/").pop()!.toLowerCase().split(/[-_\s]+/).filter(Boolean)
  const nums = tokens.filter(isNumber)
  const words = tokens.filter((t) => !isNumber(t))
  const own = words.filter((w) => !VENDOR_WORDS.has(w))
  return {
    tokens,
    family: (own.length ? own : words).join(" "),
    vendor: words.find((w) => VENDOR_WORDS.has(w)) ?? "",
    version: nums.join("."),
  }
}

export function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number))
  for (let i = 0; i < Math.max(x!.length, y!.length); i++) {
    const d = (x![i] ?? 0) - (y![i] ?? 0)
    if (d) return d
  }
  return 0
}

/** Names a model answers to, most specific first. The last one is the bare family ("opus"). */
export function deriveAliases(m: Ref): string[] {
  const { tokens, family, vendor, version } = parts(m.model)
  const out = [normalize(m.model), tokens.join(" ")]
  if (version && family) {
    out.push(`${family} ${version}`, `${version} ${family}`, `${family} ${version.replace(/\./g, " ")}`)
    if (vendor) out.push(`${vendor} ${family} ${version}`, `${vendor} ${version} ${family}`)
  }
  if (vendor && family !== vendor) out.push(`${vendor} ${family}`)
  if (family) out.push(family)
  return [...new Set(out.filter(Boolean))]
}

/** Best first: the vendor's own provider, then the newest version, then T3's order. */
function ranked(catalog: readonly CatalogModel[]): CatalogModel[] {
  const native = (m: CatalogModel) => (NATIVE_DRIVER[parts(m.model).vendor] === (m.driver ?? m.instanceId) ? 0 : 1)
  return catalog
    .map((m, i) => ({ m, i }))
    .sort((a, b) => native(a.m) - native(b.m) || compareVersions(parts(b.m.model).version, parts(a.m.model).version) || a.i - b.i)
    .map(({ m }) => m)
}

/** Every name that currently means a model, and which one. */
export function modelNames(catalog: readonly CatalogModel[], aliases: Record<string, string> = {}): Map<string, ModelSelection> {
  const table = new Map<string, ModelSelection>()
  const best = ranked(catalog)
  for (const m of best) {
    const selection = { instanceId: m.instanceId, model: m.model }
    const instance = normalize(m.instanceId)
    const names = deriveAliases(m)
    const plain = names.filter((n) => !GENERIC_WORDS.has(n))
    // "antigravity opus" reaches another provider's copy; a model called "default" goes by its provider's name.
    for (const name of [...plain, `${instance} ${names.at(-1)}`, ...(plain.length ? [] : [instance])]) if (!table.has(name)) table.set(name, selection)
  }
  // Nicknames may point at a name, so they follow new versions as well. They win over derived names.
  for (const [name, target] of Object.entries(aliases)) {
    const hit = lookup(target, table, catalog)
    if (hit) table.set(normalize(name), hit)
  }
  return table
}

/** Split "opus:effort=high" or "claudeAgent/claude-opus-5-5:effort=high" into its name and options. */
function splitOptions(text: string): { name: string; options?: ModelSelection["options"] } {
  const colon = text.indexOf(":")
  if (colon < 0) return { name: text.trim() }
  const { options } = parseModelSpec(`x/y${text.slice(colon)}`)
  return { name: text.slice(0, colon).trim(), ...(options ? { options } : {}) }
}

/** The model a name or full spec means now, or undefined if T3 doesn't offer it. */
function lookup(text: string, table: Map<string, ModelSelection>, catalog: readonly CatalogModel[]): ModelSelection | undefined {
  const { name, options } = splitOptions(text)
  const slash = name.indexOf("/")
  const exact = catalog.find((m) => `${m.instanceId}/${m.model}` === name)
  // Another tool's provider name ("openai/gpt-6.3-astra"): the model id is what counts.
  const byId = exact ?? ranked(catalog).find((m) => m.model === name || (slash > 0 && m.model === name.slice(slash + 1)))
  const hit = byId ? { instanceId: byId.instanceId, model: byId.model } : table.get(normalize(name))
  return hit ? { ...hit, ...(options ? { options } : {}) } : undefined
}

export interface ModelChoice {
  selection: ModelSelection
  /** What the user wrote, e.g. "6.1 sol". */
  mentionedAs: string[]
}

export interface ResolvedModels {
  /** null: T3's own default for the project. */
  lead: ModelSelection | null
  /** How the lead was chosen. */
  leadSource: "flag" | "request" | "default"
  /** Models the request named for steps, in order. */
  mentioned: ModelChoice[]
  /** Versions the request (or the host's default) names that T3 doesn't offer. */
  unavailable: string[]
}

export interface ModelPolicy {
  /** Default lead: a name ("opus"), a full spec, or null for T3's default. */
  model: string | ModelSelection | null
  aliases: Record<string, string>
}

export const describeDefault = (model: ModelPolicy["model"]): string => (model === null ? "T3's default" : typeof model === "string" ? model : formatModelSpec(model))

/**
 * Names that need a wider search of T3's catalog (it only lists current models): explicit
 * choices and "opus 4.8"-style versions it doesn't show.
 */
export function searchTerms(policy: ModelPolicy, text: string, flag: string | undefined, catalog: readonly CatalogModel[]): string[] {
  const table = modelNames(catalog, policy.aliases)
  const wanted = [flag, policy.model === null ? undefined : describeDefault(policy.model), ...Object.values(policy.aliases)].filter((s): s is string => !!s && !lookup(s, table, catalog))
  const terms = wanted.map((s) => {
    const id = splitOptions(s).name.split("/").pop()!
    return parts(id).family || id
  })
  return [...new Set([...terms, ...missingVersions(normalize(text), catalog, table).map((m) => m.family)])]
}

/** "opus 4.9" where T3 has opus but not that version. Whole numbers are left alone ("opus 3 times"). */
function missingVersions(text: string, catalog: readonly CatalogModel[], table: Map<string, ModelSelection>) {
  const families = new Set(catalog.map((m) => parts(m.model).family).filter((f) => f && !GENERIC_WORDS.has(f)))
  const out: Array<{ start: number; end: number; name: string; family: string }> = []
  for (const family of families) {
    const f = escape(family)
    for (const m of text.matchAll(new RegExp(`(?<![a-z0-9.])(?:${f} \\d+(?:\\.\\d+)+|\\d+(?:\\.\\d+)+ ${f})(?![a-z0-9])`, "g"))) {
      if (!table.has(m[0])) out.push({ start: m.index!, end: m.index! + m[0].length, name: m[0], family })
    }
  }
  return out
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export function resolveModels(policy: ModelPolicy, instructions: string, flag?: string, catalog: readonly CatalogModel[] = []): ResolvedModels {
  const table = modelNames(catalog, policy.aliases)
  const text = normalize(instructions)
  const unavailable: string[] = []

  let lead: ModelSelection | null = null
  let leadSource: ResolvedModels["leadSource"] = "default"
  if (flag) {
    const chosen = lookup(flag, table, catalog)
    if (!chosen) {
      const names = [...new Set(ranked(catalog).map((m) => `${m.instanceId}/${m.model}`))].slice(0, 12)
      throw Object.assign(new Error(`T3 doesn't offer a model called "${flag}" on this host.${names.length ? ` It has, among others: ${names.join(", ")}` : ""}`), { code: "model_unavailable" })
    }
    lead = chosen
    leadSource = "flag"
  }

  // Find mentions: longest names first, without overlaps. A version T3 lacks must not fall back to its family.
  const taken: Array<[number, number]> = []
  for (const m of missingVersions(text, catalog, table)) {
    taken.push([m.start, m.end])
    if (!unavailable.includes(m.name)) unavailable.push(m.name)
  }
  const hits: Array<{ start: number; alias: string; selection: ModelSelection }> = []
  for (const [alias, selection] of [...table].sort((a, b) => b[0].length - a[0].length)) {
    for (const m of text.matchAll(new RegExp(`(?<![a-z0-9.])${escape(alias)}(?![a-z0-9])`, "g"))) {
      const start = m.index!
      const end = start + alias.length
      if (taken.some(([s, e]) => start < e && end > s)) continue
      taken.push([start, end])
      hits.push({ start, alias, selection })
    }
  }
  hits.sort((a, b) => a.start - b.start)

  if (!flag) {
    const leadHit = hits.find((h) => !SUBAGENT_CLAUSE.test(clauseAt(text, h.start)))
    if (leadHit) {
      lead = leadHit.selection
      leadSource = "request"
      hits.splice(hits.indexOf(leadHit), 1)
    } else if (policy.model !== null) {
      lead = lookup(describeDefault(policy.model), table, catalog) ?? null
      // With no catalog to check against, a full spec is used as it is.
      if (!lead && !catalog.length && typeof policy.model !== "string") lead = policy.model
      if (!lead) unavailable.push(describeDefault(policy.model))
    }
  }

  const mentioned: ModelChoice[] = []
  for (const h of hits) {
    const existing = mentioned.find((m) => sameModel(m.selection, h.selection))
    if (existing) existing.mentionedAs.includes(h.alias) || existing.mentionedAs.push(h.alias)
    else mentioned.push({ selection: h.selection, mentionedAs: [h.alias] })
  }
  return { lead, leadSource, mentioned, unavailable }
}

/** Where one instruction ends and the next begins; a plain "and" doesn't ("fable and astra subagents"). */
const CLAUSE_BREAKS = [",", ";", ". ", " then ", " and have ", " and use ", " and let ", " and spin ", " and spawn "]

function clauseAt(text: string, index: number): string {
  const start = Math.max(...CLAUSE_BREAKS.map((d) => text.lastIndexOf(d, index))) + 1
  const ends = CLAUSE_BREAKS.map((d) => text.indexOf(d, index)).filter((i) => i >= 0)
  return text.slice(start, ends.length ? Math.min(...ends) : text.length)
}

/** Human summary for the client. */
export function describeResolution(r: ResolvedModels): string {
  const lead = r.lead ? formatModelSpec(r.lead) : "T3's default"
  const how = r.leadSource === "request" ? " (named in your request)" : r.leadSource === "flag" ? " (--model)" : r.lead ? " (host default)" : ""
  return `Lead model: ${lead}${how}.${describeSteps(r)}`
}

export function describeSteps(r: ResolvedModels): string {
  const steps = r.mentioned.map((m) => `${m.mentionedAs[0]} → ${formatModelSpec(m.selection)}`)
  return `${steps.length ? ` Models named for steps: ${steps.join(", ")}.` : ""}${r.unavailable.length ? ` Not available in T3: ${r.unavailable.join(", ")}.` : ""}`
}
