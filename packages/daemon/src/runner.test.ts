import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"

// The runner keeps its state under HANDOFF_STATE_DIR: point it somewhere disposable before importing.
const root = mkdtempSync(join(tmpdir(), "handoff-runner-"))
process.env.HANDOFF_STATE_DIR = join(root, "state")

let Runner: typeof import("./runner.js").Runner
let defaultConfig: typeof import("./config.js").defaultConfig
let T3_WAIT_MAX_MS: number

beforeAll(async () => {
  ;({ Runner } = await import("./runner.js"))
  ;({ defaultConfig } = await import("./config.js"))
  ;({ T3_WAIT_MAX_MS } = await import("./t3.js"))
})

/** A T3 whose t3_thread_wait behaves like the real one: over-long waits are refused, then it times out `timeouts` times before the run completes. */
function fakeT3(timeouts: number) {
  const waits: number[] = []
  const interrupts: string[] = []
  const t3 = {
    waits,
    interrupts,
    async wait(threadId: string, timeoutMs: number) {
      if (timeoutMs > 45_000) throw new Error(`invalid_request: timeoutMs (${timeoutMs}) exceeds the 45000 ms maximum for t3_thread_wait`)
      waits.push(timeoutMs)
      if (waits.length <= timeouts) return { threadId, runId: "r1", status: "running", timedOut: true }
      return { threadId, runId: "r1", status: "completed", timedOut: false, resultRun: { runId: "r1", status: "completed" } }
    },
    async activeSubagents() {
      return []
    },
    async pendingRequests() {
      return [] as string[]
    },
    async interrupt(threadId: string) {
      interrupts.push(threadId)
    },
  }
  return t3
}

function runnerWith(t3: ReturnType<typeof fakeT3>, jobTimeoutMinutes = 5) {
  const runner = new Runner(
    {
      ...defaultConfig(),
      relayUrl: "http://127.0.0.1:9",
      hostToken: "t",
      keys: { publicKey: "", privateKey: "" } as never,
      jobsDir: join(root, "jobs"),
      jobTimeoutMinutes,
    },
    t3 as never,
  )
  runner.pollMs = 10
  const job = { id: `job-${Math.random().toString(36).slice(2)}`, threadId: "th", projectId: "p", startedAt: Date.now(), phase: "launched", resultRun: undefined as unknown }
  const waitForThread = (runner as unknown as { waitForThread(job: unknown): Promise<void> }).waitForThread.bind(runner)
  return { job, run: () => waitForThread(job) }
}

describe("waiting for the T3 thread", () => {
  it("waits within t3_thread_wait's limit and keeps polling through timeouts until the run ends", async () => {
    const t3 = fakeT3(3)
    const { job, run } = runnerWith(t3)
    await run()
    expect(t3.waits.length).toBeGreaterThanOrEqual(4)
    expect(t3.waits.every((ms) => ms > 0 && ms <= T3_WAIT_MAX_MS)).toBe(true)
    expect(t3.interrupts).toEqual([])
    expect(job.phase).toBe("collecting")
  })

  it("still ends at the job's own deadline, however short each wait is", async () => {
    const t3 = fakeT3(Number.POSITIVE_INFINITY)
    const { job, run } = runnerWith(t3, 0)
    job.startedAt = Date.now() - 1000
    await run()
    expect(t3.interrupts).toEqual(["th"])
    expect(job.phase).toBe("collecting")
    expect(job.resultRun).toEqual({ runId: "r1", status: "timed_out" }) // so it isn't reported as a success
  })
})
