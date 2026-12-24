import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, describe, expect, it } from "vitest"
import { MissingCommitsError, applyResult, createBundle, takeSnapshot } from "./repo.js"

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
const JOB = "01M5DVA2ZDGSPP7W47H0MAWVXY"

let root: string
let work: string
let host: string

function commit(cwd: string, file: string, text: string, subject = file): string {
  writeFileSync(join(cwd, file), text)
  sh(cwd, "add", "-A")
  sh(cwd, "-c", "user.name=T", "-c", "user.email=t@x", "commit", "-q", "-m", subject)
  return sh(cwd, "rev-parse", "HEAD")
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "handoff-repo-"))
  work = join(root, "work")
  host = join(root, "host")
  mkdirSync(work)
  mkdirSync(host)
  sh(work, "init", "-q", "--initial-branch=main")
  sh(host, "init", "-q", "--initial-branch=mirror")
  commit(work, "a.txt", "1\n")
})

/** Hand off the work repository and check the snapshot out on the host's branch. */
async function handOff() {
  const snap = await takeSnapshot(work, JOB)
  const { bundle } = await createBundle(work, snap, null)
  writeFileSync(join(root, "req.bundle"), bundle)
  sh(host, "fetch", "-q", join(root, "req.bundle"), `${snap.snapshotRef}:refs/heads/base`)
  sh(host, "checkout", "-q", "-B", "handoff/x", "base")
  return snap
}

function result(exclude: string) {
  const path = join(root, `res-${Math.random()}.bundle`)
  sh(host, "bundle", "create", "-q", path, "refs/heads/handoff/x", `^${exclude}`)
  return readFileSync(path)
}

const apply = (snap: { branch: string | null; head: string | null; snapshot: string }, bundle: Uint8Array, over: Partial<Parameters<typeof applyResult>[0]> = {}) =>
  applyResult({ cwd: work, jobId: JOB, bundle, resultBranch: "handoff/x", resultHead: sh(host, "rev-parse", "handoff/x"), origBranch: snap.branch, origHead: snap.head, snapshot: snap.snapshot, workDir: root, mode: "auto", ...over })

describe("applying a result", () => {
  it("fast-forwards an unmoved checkout, and can be repeated after a crash", async () => {
    writeFileSync(join(work, "wip.txt"), "wip\n")
    const snap = await handOff()
    const head = commit(host, "b.txt", "2\n")
    const bundle = result(snap.snapshot)
    expect(await apply(snap, bundle)).toEqual({ kind: "fast-forwarded", branch: "main", savedAs: "handoff/x" })
    expect(sh(work, "rev-parse", "HEAD")).toBe(head)
    expect(existsSync(join(work, "wip.txt"))).toBe(true)
    expect(await apply(snap, bundle)).toMatchObject({ kind: "fast-forwarded", savedAs: "handoff/x" })
    expect(sh(work, "stash", "list")).toBe("")
  })

  it("puts set-aside files back after a crash during the fast-forward", async () => {
    for (const merged of [true, false]) {
      writeFileSync(join(work, "wip.txt"), `wip ${merged}\n`)
      writeFileSync(join(work, ".env"), "KEY=1\n")
      const snap = await handOff()
      const head = commit(host, "b.txt", `${merged}\n`)
      const bundle = result(snap.snapshot)
      // The process ended after the stash, or after the merge that follows it.
      sh(work, "stash", "push", "--include-untracked", "-q", "-m", `handoff ${JOB}`)
      if (merged) {
        writeFileSync(join(root, "res.bundle"), bundle)
        sh(work, "fetch", "-q", join(root, "res.bundle"), "refs/heads/handoff/x")
        sh(work, "merge", "-q", "--ff-only", "FETCH_HEAD")
      }
      expect(await apply(snap, bundle)).toMatchObject({ kind: "fast-forwarded" })
      expect(sh(work, "rev-parse", "HEAD")).toBe(head)
      expect(readFileSync(join(work, ".env"), "utf8")).toBe("KEY=1\n")
      expect(readFileSync(join(work, "wip.txt"), "utf8")).toBe(`wip ${merged}\n`)
      expect(sh(work, "stash", "list")).toBe("")
    }
  })

  it("saves a result under another name when a branch of that name went another way", async () => {
    const snap = await handOff()
    const head = commit(host, "b.txt", "2\n")
    sh(work, "branch", "handoff/x")
    sh(work, "checkout", "-q", "handoff/x")
    const mine = commit(work, "mine.txt", "m\n")
    sh(work, "checkout", "-q", "main")
    expect(await apply(snap, result(snap.snapshot))).toEqual({ kind: "fast-forwarded", branch: "main", savedAs: "handoff/x-mawvxy" })
    expect(sh(work, "rev-parse", "handoff/x")).toBe(mine)
    expect(sh(work, "rev-parse", "handoff/x-mawvxy")).toBe(head)
  })

  it("applies while the result's branch is checked out", async () => {
    sh(work, "checkout", "-q", "-b", "handoff/x")
    const snap = await handOff()
    const head = commit(host, "b.txt", "2\n")
    expect(await apply(snap, result(snap.snapshot))).toMatchObject({ kind: "fast-forwarded", branch: "handoff/x", savedAs: "handoff/x-mawvxy" })
    expect(sh(work, "rev-parse", "handoff/x")).toBe(head)
  })

  it("leaves uncommitted work alone when the host rewrote history", async () => {
    writeFileSync(join(work, "wip.txt"), "wip\n")
    const snap = await handOff()
    // The agent dropped the snapshot commit that holds the user's uncommitted file.
    sh(host, "reset", "-q", "--hard", snap.head!)
    commit(host, "b.txt", "2\n")
    const outcome = await apply(snap, result(snap.snapshot))
    expect(outcome).toMatchObject({ kind: "branch-only", savedAs: "handoff/x" })
    expect((outcome as { reason: string }).reason).toMatch(/history was rewritten/)
    expect(readFileSync(join(work, "wip.txt"), "utf8")).toBe("wip\n")
    expect(sh(work, "rev-parse", "HEAD")).toBe(snap.head)
  })

  it("applies an update from the last confirmed commit when the one between never arrived", async () => {
    const snap = await handOff()
    const between = commit(host, "b.txt", "2\n")
    const head = commit(host, "c.txt", "3\n")
    const outcome = await apply({ ...snap, head: between, snapshot: between }, result(snap.snapshot), { base: snap.snapshot })
    expect(outcome).toMatchObject({ kind: "fast-forwarded" })
    expect(sh(work, "rev-parse", "HEAD")).toBe(head)
  })

  it("says so when the result builds on commits that aren't here", async () => {
    const snap = await handOff()
    const between = commit(host, "b.txt", "2\n")
    commit(host, "c.txt", "3\n")
    await expect(apply(snap, result(between))).rejects.toBeInstanceOf(MissingCommitsError)
    expect(sh(work, "for-each-ref", "refs/handoff/*/result")).toBe("")
  })
})
