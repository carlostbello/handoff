// Host settings that `handoff-daemon config` can show and change. Each one
// knows how to parse a CLI value and format the stored value.

import { resolve } from "node:path"
import { readFile } from "node:fs/promises"
import { formatModelSpec, parseModelSpec } from "@handoff/shared"
import { defaultConfig, type DaemonConfig } from "./config.js"
import { describeDefault } from "./models.js"

type Key =
  | "model"
  | "runtimeMode"
  | "interactionMode"
  | "branchPrefix"
  | "instructions"
  | "promptTranscriptChars"
  | "concurrency"
  | "jobTimeoutMinutes"
  | "reposDir"
  | "jobsDir"

interface Setting {
  description: string
  parse(value: string): unknown | Promise<unknown>
  format(value: unknown): string
}

const RUNTIME_MODES = ["approval-required", "auto-accept-edits", "auto", "full-access"] as const
const INTERACTION_MODES = ["default", "plan"] as const

const integer = (min: number): Pick<Setting, "parse" | "format"> => ({
  parse(v) {
    const n = Number(v)
    if (!Number.isInteger(n) || n < min) throw new Error(`expected an integer >= ${min}`)
    return n
  },
  format: String,
})
const oneOf = (values: readonly string[]): Pick<Setting, "parse" | "format"> => ({
  parse(v) {
    if (!values.includes(v)) throw new Error(`expected one of: ${values.join(", ")}`)
    return v
  },
  format: String,
})
const path: Pick<Setting, "parse" | "format"> = { parse: (v) => resolve(v.replace(/^~(?=\/|$)/, process.env.HOME ?? "~")), format: String }

/** A model name ("opus", "opus:effort=high") or full spec, checked for syntax only. */
export function parseModelChoice(value: string): string {
  const v = value.trim()
  if (v.includes("/")) return formatModelSpec(parseModelSpec(v))
  const colon = v.indexOf(":")
  if (!v || colon === 0) throw new Error("expected a model name such as opus, or <provider>/<model>")
  if (colon > 0) parseModelSpec(`x/y${v.slice(colon)}`)
  return v
}

export const SETTINGS: Record<Key, Setting> = {
  model: {
    description: "Default lead model. A name such as `opus` always means the newest version T3 offers; <provider>/<model> pins one version; `default` uses T3's own default.",
    parse: (v) => (v === "none" || v === "default" ? null : parseModelChoice(v)),
    format: (v) => describeDefault(v as DaemonConfig["model"]),
  },
  runtimeMode: { ...oneOf(RUNTIME_MODES), description: "T3 runtime mode. Anything below full-access makes the agent wait for approvals, which reach the client as questions." },
  interactionMode: { ...oneOf(INTERACTION_MODES), description: "T3 interaction mode: default, or plan (the agent plans instead of editing)." },
  branchPrefix: {
    description: "Prefix for the branch each handoff works on, e.g. handoff/ or ai/.",
    parse(v) {
      if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\/?$/.test(v) || v.includes("..")) throw new Error("not a valid branch prefix")
      return v.endsWith("/") ? v : `${v}/`
    },
    format: String,
  },
  instructions: {
    description: "Extra instructions appended to every handoff prompt. Use @path to read them from a file.",
    parse: async (v) => (v.startsWith("@") ? (await readFile(path.parse(v.slice(1)) as string, "utf8")).trim() : v),
    format: (v) => (v ? JSON.stringify(v) : "(none)"),
  },
  promptTranscriptChars: { ...integer(0), description: "Without a brief from the client, characters of the latest exchange shown in the prompt. The full transcript is always a file the agent can read." },
  concurrency: { ...integer(1), description: "Handoffs run at the same time." },
  jobTimeoutMinutes: { ...integer(1), description: "Interrupt a handoff thread after this many minutes and return what it has." },
  reposDir: { ...path, description: "Parent folder for project folders, one per client repository (each is a T3 project)." },
  jobsDir: { ...path, description: "Per-handoff scratch files." },
}

export function isSettingKey(key: string): key is Key {
  return Object.hasOwn(SETTINGS, key)
}

export function describeSettings(config: DaemonConfig): string {
  const settings = (Object.keys(SETTINGS) as Key[]).map(
    (key) => `${key.padEnd(22)} ${SETTINGS[key].format(config[key])}\n${"".padEnd(23)}${SETTINGS[key].description}`,
  )
  const aliases = Object.entries(config.aliases).map(([name, spec]) => `  ${name} → ${spec}`)
  return [
    ...settings,
    `aliases${"".padEnd(16)}${aliases.length ? "\n" + aliases.join("\n") : "(none)"}`,
    `${"".padEnd(23)}Extra model names (config set alias.<name> <name|spec>). Short names like "opus" or "6.1 sol" work without this.`,
  ].join("\n")
}

export async function applySetting(config: DaemonConfig, key: Key, value: string | undefined): Promise<DaemonConfig> {
  const next = value === undefined ? defaultConfig()[key] : await SETTINGS[key].parse(value)
  return { ...config, [key]: next }
}

/** `config set alias.<name> <spec>` / `config unset alias.<name>` */
export function setAlias(config: DaemonConfig, name: string, spec: string | undefined): DaemonConfig {
  const aliases = { ...config.aliases }
  if (spec === undefined) delete aliases[name]
  else aliases[name] = parseModelChoice(spec)
  return { ...config, aliases }
}
