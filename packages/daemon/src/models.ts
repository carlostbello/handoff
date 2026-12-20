// Natural-language model choice: "/handoff continue with opus, have fable and
// astra subagents review the plan, then execute with 6.1 sol".
//
// Every model T3 offers on the host is recognised (unless `allModels` is off,
// which limits handoffs to the configured lists). Configured models come first,
// so they win short names they share with others. Each gets short aliases
// derived from its id ("claude-opus-5-5" -> "opus", "opus 5.5", ...) plus any
// configured nicknames. The first mention outside a subagent phrase
// picks the lead model (if allowed as lead); every mention is passed to the
// agent so it can delegate each step to the model the user named.

import { formatModelSpec, parseModelSpec, type ModelSelection } from "@handoff/shared"

const VENDOR_WORDS = new Set(["claude", "gpt", "gemini", "grok"])
// Bare names too common to mean a model ("build the parser", "the default")
// unless the host lists that model itself.
const GENERIC_WORDS = new Set(["default", "build", "flash", "free", "fast", "mini", "pro", "max", "medium", "high", "low", "lite", "plus", "turbo", "preview", "latest", "auto", "code", "coder", "chat", "big", "small", "base", "agent"])
const SUBAGENT_CLAUSE = /\b(sub ?agents?|spawn|spin up|delegate|reviewers?)\b/

export const normalize = (text: string) =>
  text
    .toLowerCase()
    .replace(/[-_/]+/g, " ")
    .replace(/\s+/g, " ")

const sameModel = (a: ModelSelection, b: ModelSelection) => a.instanceId === b.instanceId && a.model === b.model

/** Aliases for a model id, most specific first. The last one is the bare family name ("opus"). */
export function deriveAliases(selection: ModelSelection): string[] {
  const id = selection.model.split("/").pop()!.toLowerCase()
  const tokens = id.split(/[-_\s]+/).filter(Boolean)
  const nums = tokens.filter((t) => /^\d+(\.\d+)*$/.test(t))
  const words = tokens.filter((t) => !nums.includes(t))
  const familyWords = words.filter((w) => !VENDOR_WORDS.has(w))
  const family = (familyWords.length ? familyWords : words).join(" ")
  const vendor = words.filter((w) => VENDOR_WORDS.has(w)).join(" ")
  const version = nums.join(".")
  const out = [normalize(selection.model), tokens.join(" ")]
  if (version && family) {
    out.push(`${family} ${version}`, `${version} ${family}`, `${family} ${nums.join(" ")}`)
    if (vendor) out.push(`${vendor} ${family} ${version}`, `${vendor} ${version} ${family}`)
  }
  if (family) out.push(family)
  return [...new Set(out.filter(Boolean))]
}

/** The names worth showing a person: "opus" and "opus 5.5"; "sol" and "6.1 sol". */
export function displayAliases(selection: ModelSelection): string[] {
  const tokens = selection.model.split("/").pop()!.toLowerCase().split(/[-_\s]+/).filter(Boolean)
  const isNum = (t: string) => /^\d+(\.\d+)*$/.test(t)
  const short = tokens.filter((t) => !VENDOR_WORDS.has(t))
  const family = short.filter((t) => !isNum(t)).join(" ")
  const nums = short.filter(isNum)
  // Keep the id's word order: "opus 5.5" for claude-opus-5-5, "6.1 sol" for gpt-6.1-sol.
  const versionFirst = isNum(short[0] ?? "")
  const versioned = nums.length && family ? (versionFirst ? `${nums.join(".")} ${family}` : `${family} ${nums.join(".")}`) : ""
  return [...new Set([family, versioned].filter(Boolean))]
}

/**
 * Aliases for a model the host didn't list itself (it's allowed because T3 offers it):
 * no bare generic words, and the provider instance as a qualifier ("antigravity opus",
 * "grok build"); a model called "default" goes by its instance's name ("kiro").
 */
function catalogAliases(selection: ModelSelection): string[] {
  const instance = normalize(selection.instanceId)
  const derived = deriveAliases(selection).filter((a) => !GENERIC_WORDS.has(a))
  const family = deriveAliases(selection).at(-1)!
  const out = [...derived, `${instance} ${family}`]
  if (GENERIC_WORDS.has(family) && !derived.length) out.push(instance)
  return [...new Set(out)]
}

export interface ModelChoice {
  selection: ModelSelection
  /** What the user wrote, e.g. "6.1 sol". */
  mentionedAs: string[]
}

export interface ResolvedModels {
  lead: ModelSelection | null
  /** How the lead was chosen. */
  leadSource: "flag" | "request" | "default"
  /** Allowed subagent models, with any the request mentioned listed first. */
  subagents: ModelChoice[]
  /** Models the request mentioned (other than as the lead), in order. */
  mentioned: ModelChoice[]
  /** Every other allowed model, usable as a subagent too. */
  others?: ModelSelection[]
  /** Models the request names that T3 offers but this host doesn't allow (only with allModels off). */
  notAllowed?: ModelChoice[]
}

export interface ModelPolicy {
  model: ModelSelection | null
  leadModels: ModelSelection[]
  subagentModels: ModelSelection[]
  aliases: Record<string, string>
  /** Allow every model T3 offers (default). false limits handoffs to the lists above. */
  allModels?: boolean
}

/** The allowed models and the names they answer to. */
export function modelTable(policy: ModelPolicy, catalog: ModelSelection[] = []) {
  const configuredLeads = dedupe([...(policy.model ? [policy.model] : []), ...policy.leadModels])
  const configured = dedupe([...configuredLeads, ...policy.subagentModels])
  const extra = policy.allModels === false ? [] : dedupe(catalog).filter((c) => !configured.some((a) => sameModel(a, c)))
  const leadSet = policy.allModels === false ? configuredLeads : dedupe([...configuredLeads, ...configured, ...extra])
  const all = [...configured, ...extra]

  // alias -> model. Configured nicknames win; otherwise the first allowed model to claim an alias keeps it,
  // so "sol" means whichever sol model is listed first (default, lead models, subagent models, then T3's catalog).
  const table = new Map<string, ModelSelection>()
  for (const [name, spec] of Object.entries(policy.aliases)) table.set(normalize(name), parseModelSpec(spec))
  for (const s of configured) for (const alias of deriveAliases(s)) if (!table.has(alias)) table.set(alias, s)
  for (const s of extra) for (const alias of catalogAliases(s)) if (!table.has(alias)) table.set(alias, s)
  return { leadSet, all, extra, table }
}

/** The names worth showing for an allowed model, e.g. "opus", "opus 5.5"; "kiro" for kiro/default. */
export function sayNames(table: Map<string, ModelSelection>, selection: ModelSelection): string[] {
  const mine = [...table].filter(([, s]) => sameModel(s, selection)).map(([a]) => a)
  const shown = [...mine.filter((a) => !deriveAliases(selection).includes(a) && !catalogAliases(selection).includes(a)), ...displayAliases(selection).filter((a) => mine.includes(a))]
  return shown.length ? shown : mine.sort((a, b) => a.length - b.length).slice(0, 1)
}

export function resolveModels(policy: ModelPolicy, instructions: string, flag?: string, catalog: ModelSelection[] = []): ResolvedModels {
  const { leadSet, all, table } = modelTable(policy, catalog)
  const isLead = (s: ModelSelection) => leadSet.some((l) => sameModel(l, s))

  const lookup = (text: string): ModelSelection | undefined => {
    // A full spec must name an allowed model; its options (e.g. :effort=high) are kept.
    const exact = text.includes("/") ? safeParse(text) : undefined
    if (exact) return all.some((s) => sameModel(s, exact)) ? exact : undefined
    return table.get(normalize(text))
  }

  let lead = policy.model
  let leadSource: ResolvedModels["leadSource"] = "default"
  if (flag) {
    const chosen = lookup(flag)
    if (!chosen || !isLead(chosen)) {
      throw Object.assign(new Error(`model "${flag}" isn't allowed as the lead model on this host. Allowed: ${leadSet.map(formatModelSpec).join(", ") || "(host default only)"}`), {
        code: "model_not_allowed",
      })
    }
    lead = chosen
    leadSource = "flag"
  }

  // Find mentions: longest aliases first, without overlaps.
  const text = normalize(instructions)
  const taken: Array<[number, number]> = []
  const hits: Array<{ start: number; alias: string; selection: ModelSelection }> = []
  for (const [alias, selection] of [...table].sort((a, b) => b[0].length - a[0].length)) {
    const re = new RegExp(`(?<![a-z0-9.])${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "g")
    for (const m of text.matchAll(re)) {
      const start = m.index!
      const end = start + alias.length
      if (taken.some(([s, e]) => start < e && end > s)) continue
      taken.push([start, end])
      hits.push({ start, alias, selection })
    }
  }
  hits.sort((a, b) => a.start - b.start)

  if (!flag) {
    const leadHit = hits.find((h) => isLead(h.selection) && !SUBAGENT_CLAUSE.test(clauseAt(text, h.start)))
    if (leadHit) {
      lead = leadHit.selection
      leadSource = "request"
      hits.splice(hits.indexOf(leadHit), 1)
    }
  }

  const mentioned: ModelChoice[] = []
  for (const h of hits) {
    const existing = mentioned.find((m) => sameModel(m.selection, h.selection))
    if (existing) existing.mentionedAs.includes(h.alias) || existing.mentionedAs.push(h.alias)
    else mentioned.push({ selection: h.selection, mentionedAs: [h.alias] })
  }
  // Mentioned models are usable as subagents even if only allowed as leads; the rest of the subagent list follows.
  const subagents = [...mentioned, ...policy.subagentModels.filter((s) => !mentioned.some((m) => sameModel(m.selection, s))).map((s) => ({ selection: s, mentionedAs: [] }))]
  const others = all.filter((s) => !subagents.some((m) => sameModel(m.selection, s)) && !(lead && sameModel(lead, s)))

  // Names of models T3 has but this host doesn't allow ("use luna subagents" with luna off the list):
  // report them instead of letting the agent quietly pick something else.
  const notAllowed: ModelChoice[] = []
  const offered = new Map<string, ModelSelection>()
  for (const s of catalog.filter((c) => !all.some((a) => sameModel(a, c))))
    for (const alias of deriveAliases(s)) if (!table.has(alias) && !offered.has(alias)) offered.set(alias, s)
  for (const [alias, selection] of [...offered].sort((a, b) => b[0].length - a[0].length)) {
    const re = new RegExp(`(?<![a-z0-9.])${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "g")
    for (const m of text.matchAll(re)) {
      const start = m.index!
      const end = start + alias.length
      if (taken.some(([s, e]) => start < e && end > s)) continue
      taken.push([start, end])
      const existing = notAllowed.find((n) => sameModel(n.selection, selection))
      if (existing) existing.mentionedAs.includes(alias) || existing.mentionedAs.push(alias)
      else notAllowed.push({ selection, mentionedAs: [alias] })
    }
  }
  return { lead, leadSource, subagents, mentioned, ...(others.length ? { others } : {}), ...(notAllowed.length ? { notAllowed } : {}) }
}

function clauseAt(text: string, index: number): string {
  const start = Math.max(text.lastIndexOf(",", index), text.lastIndexOf(";", index), text.lastIndexOf(".", index - 1) , text.lastIndexOf(" then ", index)) + 1
  const ends = [",", ";", ". ", " then "].map((d) => text.indexOf(d, index)).filter((i) => i >= 0)
  return text.slice(start, ends.length ? Math.min(...ends) : text.length)
}

function dedupe(list: ModelSelection[]): ModelSelection[] {
  return list.filter((s, i) => list.findIndex((t) => sameModel(s, t)) === i)
}

function safeParse(spec: string): ModelSelection | undefined {
  try {
    return parseModelSpec(spec)
  } catch {
    return undefined
  }
}

/** Human summary for the client, e.g. "lead claude-opus-5-5 (from "opus"); subagents: ...". */
export function describeResolution(r: ResolvedModels): string {
  const lead = r.lead ? formatModelSpec(r.lead) : "T3's project default"
  const how = r.leadSource === "request" ? " (named in your request)" : r.leadSource === "flag" ? " (--model)" : " (host default)"
  const mentioned = r.mentioned.map((m) => `${m.mentionedAs[0]} → ${formatModelSpec(m.selection)}`)
  const blocked = (r.notAllowed ?? []).map((m) => `${m.mentionedAs[0]} (${formatModelSpec(m.selection)})`)
  const fix = (r.notAllowed ?? []).map((m) => `\`handoff-daemon config add subagentModels ${formatModelSpec(m.selection)}\``)
  return `Lead model: ${lead}${how}.${mentioned.length ? ` Models named for steps: ${mentioned.join(", ")}.` : ""}${
    blocked.length ? ` Not allowed on this host, so the agent will use a listed model instead: ${blocked.join(", ")}. To allow it, run on the host: ${fix.join(", ")}, or \`handoff-daemon config set allModels true\` to allow every model T3 offers.` : ""
  }`
}
