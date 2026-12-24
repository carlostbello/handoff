// A stand-in for T3 Code that behaves like an agent: creates the worktree,
// commits one change, and leaves another uncommitted.
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

export interface FakeLaunch {
  message: string
  branch: string
  baseRef: string
  title: string
  args: Record<string, any>
}

/** What T3 offers without a search, like the real list: current models only. */
export const CATALOG = [
  { instanceId: "claudeAgent", model: "claude-opus-5-6", driver: "claudeAgent" },
  { instanceId: "claudeAgent", model: "claude-opus-5-5", driver: "claudeAgent" },
  { instanceId: "claudeAgent", model: "claude-fable-5-2", driver: "claudeAgent" },
  { instanceId: "codex", model: "gpt-6.1-sol", driver: "codex" },
  { instanceId: "codex", model: "gpt-6-sol", driver: "codex" },
  { instanceId: "antigravity", model: "claude-opus-5-6", driver: "antigravity" },
]

export interface FakeHooks {
  /** This many waits fail as if T3 were restarting. */
  failWaits?: number
  onLaunch?: () => void
  /**
   * Simulate an async subagent: the lead's run ends while the subagent is still
   * working for this many polls, then the subagent commits and finishes.
   */
  subagentPolls?: number
  /**
   * Simulate a subagent's wake-up that T3 cancelled before it started because the lead was
   * still busy: it is the newest run, while the lead's own run keeps going for this many
   * waits, then commits and finishes.
   */
  leadStillRunningPolls?: number
  /** Called with the first message and the worktree, like an agent reading its prompt. */
  onLaunchMessage?: (message: string, worktree: string) => void
  /** The agent's final message after launch. */
  launchText?: string
  /** Called for every message sent into a thread, before the agent's follow-up commit. */
  onSend?: (message: string, worktree: string) => void
}

export function createFakeT3(worktreesDir: string, hooks: FakeHooks = {}) {
  const projects = new Map<string, string>()
  const threads = new Map<string, { worktree: string; branch: string; title: string; projectId: string; run: number; text: string; asked?: string; requestId?: string }>()
  const sends: Array<{ threadId: string; message: string }> = []
  const commitIn = (worktree: string, file: string, line: string, subject: string) => {
    const prev = existsSync(join(worktree, file)) ? readFileSync(join(worktree, file), "utf8") : ""
    writeFileSync(join(worktree, file), prev + line + "\n")
    sh(worktree, "add", "-A")
    sh(worktree, "-c", "user.name=Agent", "-c", "user.email=a@x", "commit", "-q", "-m", subject)
  }
  const launches: FakeLaunch[] = []
  const subagents = new Map<string, number>()
  const leadRunning = new Map<string, number>()
  const busyThreads = new Set<string>()
  const t3 = {
    launches,
    sends,
    hooks,
    projects,
    /** Mark a thread as working (e.g. the user replied in T3 and the agent is busy). */
    setBusy(threadId: string, busy: boolean) {
      if (busy) busyThreads.add(threadId)
      else busyThreads.delete(threadId)
    },
    finishSubagents() {
      for (const id of subagents.keys()) subagents.set(id, 0)
    },
    /** Simulate the user replying to the agent in T3 itself: a new run, optionally with a commit. */
    simulateReply(threadId: string, opts: { commit?: string; text?: string; asked?: string } = {}) {
      const t = threads.get(threadId)!
      if (opts.commit) commitIn(t.worktree, "t3.txt", opts.commit, `Agent: ${opts.commit}`)
      if (opts.asked) t.asked = opts.asked
      t.run++
      if (opts.text) t.text = opts.text
    },
    async ensureProject(root: string, title: string) {
      const id = `proj-${title}-${root.length}`
      projects.set(id, root)
      return { id, title, workspaceRoot: root }
    },
    async findLaunch(projectId: string, clientRequestId: string) {
      for (const [threadId, t] of threads) if (t.projectId === projectId && t.requestId === clientRequestId) return threadId
      return undefined
    },
    async catalog(search?: string) {
      return search ? [...CATALOG, { instanceId: "claudeAgent", model: "claude-opus-4-8", driver: "claudeAgent" }].filter((m) => m.model.includes(search)) : CATALOG
    },
    async launch(args: Record<string, any>) {
      const ws = args.workspaceStrategy
      const repo = projects.get(args.projectId)!
      const worktree = join(worktreesDir, ws.branch.replace(/\//g, "_"))
      sh(repo, "worktree", "add", "-q", "-b", ws.branch, worktree, ws.baseRef)
      const file = existsSync(join(worktree, "app.txt")) ? "app.txt" : "CHANGELOG.md"
      const prev = existsSync(join(worktree, file)) ? readFileSync(join(worktree, file), "utf8") : ""
      writeFileSync(join(worktree, file), prev + "agent change\n")
      sh(worktree, "add", "-A")
      sh(worktree, "-c", "user.name=Agent", "-c", "user.email=a@x", "commit", "-q", "-m", `Agent: update ${file}`)
      writeFileSync(join(worktree, "NOTES.md"), "left uncommitted\n")
      const threadId = `thread-${threads.size + 1}`
      threads.set(threadId, { worktree, branch: ws.branch, title: args.title, projectId: args.projectId, requestId: args.clientRequestId, run: 1, text: hooks.launchText ?? "Made the requested change and left notes. Verified by reading the file." })
      hooks.onLaunchMessage?.(args.message, worktree)
      launches.push({ message: args.message, branch: ws.branch, baseRef: ws.baseRef, title: args.title, args })
      if (hooks.subagentPolls) subagents.set(threadId, hooks.subagentPolls)
      if (hooks.leadStillRunningPolls) leadRunning.set(threadId, hooks.leadStillRunningPolls)
      hooks.onLaunch?.()
      return threadId
    },
    /** Like t3_thread_wait with untilDelegatedWorkSettled: `resultRun` only once everything the run started has ended. */
    async wait(threadId: string, timeoutMs: number, runId?: string) {
      if (timeoutMs > 45_000) throw new Error(`invalid_request: timeoutMs (${timeoutMs}) exceeds the 45000 ms maximum for t3_thread_wait`)
      if (hooks.failWaits) {
        hooks.failWaits--
        throw new Error("fetch failed")
      }
      const t = threads.get(threadId)!
      const latest = `r${t.run}`
      if (busyThreads.has(threadId)) return { threadId, runId: latest, status: "running", timedOut: true }
      const lead = leadRunning.get(threadId)
      if (lead !== undefined) {
        if (lead > 0) {
          leadRunning.set(threadId, lead - 1)
          return { threadId, runId: "wakeup", status: "cancelled", timedOut: true }
        }
        leadRunning.delete(threadId)
        commitIn(t.worktree, "lead.txt", "finished", "Lead: finish after the subagent reported")
      }
      const left = subagents.get(threadId)
      if (left !== undefined) {
        if (left > 0) {
          subagents.set(threadId, left - 1)
          await new Promise((r) => setTimeout(r, 5))
          return { threadId, runId: latest, status: "completed", timedOut: true }
        }
        subagents.delete(threadId)
        writeFileSync(join(t.worktree, "subagent.txt"), "from the subagent\n")
        sh(t.worktree, "add", "subagent.txt")
        sh(t.worktree, "-c", "user.name=Agent", "-c", "user.email=a@x", "commit", "-q", "-m", "Subagent: add subagent.txt")
      }
      const run = runId ?? latest
      return { threadId, runId: run, status: "completed", timedOut: false, resultRun: { runId: run, status: "completed" } }
    },
    configures: [] as Array<{ threadId: string; modelSelection: Record<string, unknown> }>,
    async configure(threadId: string, modelSelection: Record<string, unknown>) {
      t3.configures.push({ threadId, modelSelection })
    },
    async send(threadId: string, message: string) {
      const t = threads.get(threadId)!
      sends.push({ threadId, message })
      hooks.onSend?.(message, t.worktree)
      commitIn(t.worktree, "followup.txt", `follow-up ${sends.length}`, `Agent: follow-up ${sends.length}`)
      t.run++
      t.text = `Handled follow-up ${sends.length}.`
      return `r${t.run}`
    },
    async activeSubagents(_projectId: string, threadId: string) {
      return subagents.has(threadId) ? [{ threadId: `${threadId}-sub`, title: "Sol: implement", status: "running" }] : []
    },
    async thread(threadId: string) {
      const t = threads.get(threadId)!
      return { threadId, projectId: t.projectId, title: t.title, status: busyThreads.has(threadId) ? "running" : "completed", branch: t.branch, worktreePath: t.worktree, pendingRequestCount: 0, latestRunId: `r${t.run}` }
    },
    async lastUserMessage(threadId: string) {
      return threads.get(threadId)?.asked ?? ""
    },
    async finalAssistantText(threadId: string) {
      return threads.get(threadId)?.text ?? ""
    },
    async pendingRequests() {
      return [] as string[]
    },
    async readPendingRequest() {
      return {}
    },
    async respond() {},
    async interrupt() {},
    async close() {},
  }
  return t3
}
