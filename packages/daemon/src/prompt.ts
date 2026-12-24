// The thread's first message: the task, then the few things the agent can't
// know by itself. Everything it only sometimes needs is a file it can open:
// the full brief, the transcript, and how to get material from the user's machine.

import { formatModelSpec, type RefusedInput, type RequestManifest } from "@handoff/shared"
import { capList, describeImported, type ImportedInput } from "./inputs.js"
import type { ResolvedModels } from "./models.js"

/** Hard ceiling for a message sent to T3. */
export const MAX_PROMPT_CHARS = 16_000

export interface ContextFiles {
  /** The condensed transcript of the prior session. */
  transcript: string
  /** How to ask the user's machine for material (see `inputsGuide`). */
  guide: string
  /** The brief, when the client wrote one. */
  brief?: string
}

/** Where the agent asks for more from the user's machine, and what already came with the request. */
export interface InputsContext {
  /** The handoff job the inputs are filed under (the ref prefix). */
  jobId: string
  /** The agent writes request files here. */
  requestsDir: string
  /** Delivered inputs land here, with receipts.json. */
  inputsDir: string
  /** Inputs that came with the request. */
  imported: ImportedInput[]
  refused: RefusedInput[]
  /** Untracked files left out of the snapshot because they look like secrets. */
  skipped: string[]
}

interface Common {
  manifest: RequestManifest
  branch: string
  files: ContextFiles
  models: ResolvedModels
  inputs: InputsContext
}

/** Whether a message in a thread is one of handoff's own prompts (not something the user typed in T3). */
export const isHandoffPrompt = (text: string): boolean =>
  /\(handoff [0-9A-Z]{26}\)/.test(text) || /^(You are continuing work handed off|Follow-up from the user's opencode session)/.test(text)

export function buildPrompt(
  input: Common & {
    /** Extra instructions from the host's config. */
    instructions: string
    /** Without a brief, how much of the latest exchange to include inline. */
    excerptChars: number
  },
): string {
  const { manifest, branch, files, models, instructions, excerptChars, inputs } = input
  const from = manifest.repo.branch ? `their \`${manifest.repo.branch}\`` : "their checkout"
  const notes = [
    `- You're on \`${branch}\`: ${from} plus uncommitted work. Commit here as you go. Don't push, fetch, switch branches or rewrite history.`,
    ...shared(manifest, files),
    "- They're away: make reasonable assumptions instead of asking.",
    "- Your final message goes back to that session. Say what changed, how you checked it, and what's left.",
    ...modelNotes(models),
  ]
  const tail = `\n\n---\nHanded off from the user's session on another machine (handoff ${manifest.jobId}).\n${notes.join("\n")}\n${extras(inputs)}${instructions.trim() ? `\n${instructions.trim()}\n` : ""}`
  return fit(taskSection(manifest), tail, files, excerpt(manifest, excerptChars))
}

/** How the thread's branch relates to the code the user just sent. */
export type FollowUpCode =
  /** Brought up to the user's latest snapshot. */
  | "updated"
  /** Nothing new from the user; the branch still has everything. */
  | "unchanged"
  /** The user's code went another way: a new branch starts from it. */
  | { movedFrom: string }

/** A follow-up handoff from the same session, sent into the existing thread. */
export function buildFollowUpPrompt(input: Common & { code: FollowUpCode }): string {
  const { manifest, branch, files, models, inputs, code } = input
  const notes = [
    ...(code === "updated" ? [`- \`${branch}\` now has the user's latest code, including uncommitted work.`] : []),
    ...(typeof code === "object"
      ? [`- You're now on a new branch, \`${branch}\`, that starts from the user's current code. It doesn't include all of your earlier commits; those are still on \`${code.movedFrom}\` if this needs them.`]
      : []),
    ...(manifest.brief ? shared(manifest, files) : [`- To get something from the user's machine: \`${files.guide}\`.`]),
    ...modelNotes(models),
  ]
  const tail = `\n\n---\nFrom the user's session (handoff ${manifest.jobId}). Same rules as before.\n${notes.join("\n")}\n${extras(inputs)}`
  return fit(taskSection(manifest), tail, files, "")
}

/** The client's brief when it wrote one, plus the user's own words. */
function taskSection(manifest: RequestManifest): string {
  const words = manifest.instructions.trim()
  const task = manifest.brief?.task.trim()
  if (task) return `${task}${words && !task.includes(words) ? `\n\nThe user's words: "${words}"` : ""}`
  return words || "Continue the work in progress from the prior session, picking up where it left off."
}

function shared(manifest: RequestManifest, files: ContextFiles): string[] {
  const first = manifest.brief?.files ?? []
  const dir = manifest.session.directory
  return [
    ...(first.length ? [`- Read first: ${first.map((f) => `\`${f}\``).join(", ")}.`] : []),
    contextNote(manifest, files),
    ...(dir ? [`- Paths under \`${dir}\` mean this checkout.`] : []),
    `- Need something that's only on their machine (another branch, repository or file)? Ask for it: \`${files.guide}\`. If you can't finish without it, end with a line \`BLOCKED: <what you need, from where, and why>\`.`,
  ]
}

function contextNote(manifest: RequestManifest, files: ContextFiles): string {
  switch (manifest.brief?.context) {
    case "none":
      return "- The user wants a fresh start: work from this message and the repository only."
    case "full":
      return `- Read the earlier conversation first: \`${files.transcript}\`.`
    case "reference":
      return `- Earlier conversation, if you need it: \`${files.transcript}\`.`
    default:
      return `- Read the earlier conversation for context: \`${files.transcript}\`.`
  }
}

/** Only what the user named; T3 tells its agents how to delegate and which models exist. */
function modelNotes(models: ResolvedModels): string[] {
  return [
    ...(models.mentioned.length
      ? [`- Models the user named for steps, to run with \`delegate_task\`: ${models.mentioned.map((m) => `${m.mentionedAs[0]} is \`${formatModelSpec(m.selection)}\``).join(", ")}.`]
      : []),
    ...(models.unavailable.length ? [`- T3 doesn't have ${models.unavailable.join(" or ")}. Say so in your final message rather than quietly using another model.`] : []),
  ]
}

/** Without a brief, the latest exchange inline gives the agent its bearings. */
function excerpt(manifest: RequestManifest, max: number): string {
  if (manifest.brief || max <= 0) return ""
  const t = manifest.session.transcript
  const start = t.lastIndexOf("\n### User\n")
  const latest = (start >= 0 ? t.slice(start + 1) : t).trim()
  if (!latest) return ""
  const clipped = latest.length > max ? `${latest.slice(0, max)}\n…[continues in the transcript file]` : latest
  return `## Latest exchange in the prior session\n${clipped}\n`
}

/** Assemble within MAX_PROMPT_CHARS: drop the excerpt first, then shorten the task and point to its file. */
function fit(task: string, tail: string, files: ContextFiles, inline: string): string {
  const build = (t: string, ex: string) => `${t}${tail}${ex ? `\n${ex}` : ""}`.trimEnd() + "\n"
  let out = build(task, inline)
  if (out.length <= MAX_PROMPT_CHARS) return out
  out = build(task, "")
  if (out.length <= MAX_PROMPT_CHARS) return out
  const room = Math.max(1000, MAX_PROMPT_CHARS - tail.length - 200)
  return build(`${task.slice(0, room)}\n\n…[shortened; the rest is in \`${files.brief ?? files.transcript}\`]`, "")
}

/** Inputs that came with the request, those that didn't, and files left out of the snapshot. */
function extras(inputs: InputsContext): string {
  const lines = [
    ...inputs.imported.map(describeImported),
    ...inputs.refused.map((r) => `- Not sent: **${r.name}**: ${r.reason}`),
    ...(inputs.skipped.length ? [`- Left out of your checkout because they look like secrets: ${capList(inputs.skipped, 20)}.`] : []),
  ]
  return lines.length ? `\nAlso from the user's machine:\n${lines.join("\n")}\n` : ""
}

/** The file that tells the agent how to get material from the user's machine. Written into every job folder. */
export function inputsGuide(inputs: Pick<InputsContext, "jobId" | "requestsDir" | "inputsDir">): string {
  const { requestsDir, inputsDir, jobId } = inputs
  return `# Getting files from the user's machine

Your checkout has the user's branch and its history. For anything else that's only on their machine (another branch or commit, even one a remote has; files from another repository or folder), ask for it like this.

1. Write \`${requestsDir}/<short-name>.json\`:

   \`\`\`json
   {"inputs":[{"name":"mac-app","ref":"origin/feature/x","paths":["mac-app"],"reason":"why you need it"}],"note":"optional"}
   \`\`\`

   - \`name\`: lowercase-hyphens. Required.
   - \`ref\`: branch, tag, remote branch or commit. Omit for the current files.
   - \`repo\`: absolute path of another repository or folder on their machine. Omit for this repository.
   - \`paths\`: only these. Omit for everything.
   - \`mode\`: \`source\` (default: the files, no history) or \`history\` (the commits).
   - \`reason\`: shown to the user when they're asked to approve.

2. Keep working on whatever doesn't depend on it, then end your turn saying what you're waiting for. A message arrives in this thread when it's delivered. The user may have to approve it, or their machine may be offline for a while.

Delivered files appear in \`${inputsDir}/<name>/\` and as git ref \`refs/handoff/inputs/${jobId}/<name>\`. \`${inputsDir}/receipts.json\` records the source commit, tree, SHA-256 and who approved it. Files that look like secrets (.env, keys, credentials) are never sent, so ask for a non-secret alternative.
`
}
