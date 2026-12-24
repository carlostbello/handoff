// Git operations on the client: capture a snapshot of the working tree
// without touching the user's index or files, bundle it, and apply results.

import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { git, GitError, gitOk, revParse } from "@handoff/shared/git"
import { isSecretPath } from "./secrets.js"

const FALLBACK_IDENTITY = {
  GIT_AUTHOR_NAME: "handoff",
  GIT_AUTHOR_EMAIL: "handoff@localhost",
  GIT_COMMITTER_NAME: "handoff",
  GIT_COMMITTER_EMAIL: "handoff@localhost",
}

export async function repoTop(directory: string): Promise<string> {
  return git(["rev-parse", "--show-toplevel"], { cwd: directory })
}

export async function identityEnv(cwd: string): Promise<Record<string, string>> {
  const name = await git(["config", "user.name"], { cwd }).catch(() => "")
  const email = await git(["config", "user.email"], { cwd }).catch(() => "")
  return name && email ? {} : FALLBACK_IDENTITY
}

/** Tree of the working directory as `git add -A` would stage it, using a throwaway index. */
export async function workingTree(cwd: string): Promise<string> {
  return (await workingTreeWithSkips(cwd)).tree
}

/** Untracked files that look like secrets; they stay out of every snapshot. */
export async function untrackedSecrets(cwd: string): Promise<string[]> {
  const out = await git(["ls-files", "-z", "--others", "--exclude-standard"], { cwd })
  return out.split("\0").filter((p) => p && isSecretPath(p))
}

/** The working tree minus untracked secret-looking files, and which files those were. */
export async function workingTreeWithSkips(cwd: string): Promise<{ tree: string; skipped: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), "handoff-idx-"))
  const index = join(dir, "index")
  try {
    const realIndex = await git(["rev-parse", "--path-format=absolute", "--git-path", "index"], { cwd })
    await copyFile(realIndex, index).catch(() => {}) // reuse stat cache when present
    const env = { GIT_INDEX_FILE: index, GIT_LITERAL_PATHSPECS: "1" }
    const skipped = await untrackedSecrets(cwd)
    await git(["add", "-A", "--", "."], { cwd, env: { GIT_INDEX_FILE: index } })
    if (skipped.length) await git(["rm", "-q", "--cached", "--ignore-unmatch", "--", ...skipped], { cwd, env })
    return { tree: await git(["write-tree"], { cwd, env }), skipped }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export interface Snapshot {
  branch: string | null
  head: string | null
  snapshot: string
  snapshotRef: string
  remotes: Record<string, string>
  /** Untracked secret-looking files left out. */
  skipped: string[]
}

export async function takeSnapshot(cwd: string, jobId: string): Promise<Snapshot> {
  const head = await revParse(cwd, "HEAD")
  const branch = (await git(["symbolic-ref", "--short", "-q", "HEAD"], { cwd }).catch(() => "")) || null
  const { tree, skipped } = await workingTreeWithSkips(cwd)
  let snapshot = head
  if (!head || (await git(["rev-parse", `${head}^{tree}`], { cwd })) !== tree) {
    const args = ["commit-tree", tree, "-m", `WIP: uncommitted changes at handoff (${jobId})`]
    if (head) args.push("-p", head)
    snapshot = await git(args, { cwd, env: await identityEnv(cwd) })
  }
  const snapshotRef = `refs/handoff/${jobId}/snapshot`
  await git(["update-ref", snapshotRef, snapshot!], { cwd })
  return { branch, head, snapshot: snapshot!, snapshotRef, remotes: await remotes(cwd), skipped }
}

/** Re-point a previous job's snapshot at a new job id (used when resubmitting). */
export async function adoptSnapshot(cwd: string, jobId: string, prev: { branch: string | null; head: string | null; snapshot: string }): Promise<Snapshot> {
  const snapshotRef = `refs/handoff/${jobId}/snapshot`
  await git(["update-ref", snapshotRef, prev.snapshot], { cwd })
  return { branch: prev.branch, head: prev.head, snapshot: prev.snapshot, snapshotRef, remotes: await remotes(cwd), skipped: [] }
}

async function remotes(cwd: string): Promise<Record<string, string>> {
  const out = await git(["remote", "-v"], { cwd }).catch(() => "")
  const result: Record<string, string> = {}
  for (const line of out.split("\n")) {
    const m = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)$/)
    if (m) result[m[1]!] = m[2]!.replace(/\/\/[^/@]*@/, "//") // strip embedded credentials
  }
  return result
}

/**
 * Bundle the snapshot ref. Incremental against `base` when it is an ancestor.
 * Returns an empty buffer when there is nothing new (the host already has the snapshot).
 */
export async function createBundle(cwd: string, snap: Snapshot, base: string | null): Promise<{ bundle: Uint8Array; base: string | null }> {
  let useBase = base && (await revParse(cwd, base)) && (await gitOk(["merge-base", "--is-ancestor", base, snap.snapshot], { cwd })) ? base : null
  if (useBase === snap.snapshot) return { bundle: new Uint8Array(), base: useBase }
  const dir = await mkdtemp(join(tmpdir(), "handoff-bundle-"))
  try {
    const path = join(dir, "request.bundle")
    const args = ["bundle", "create", "-q", path, snap.snapshotRef]
    if (useBase) args.push(`^${useBase}`)
    await git(args, { cwd })
    return { bundle: await readFile(path), base: useBase }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** `savedAs`: the local branch that holds the result. */
export type ApplyOutcome =
  | { kind: "fast-forwarded"; branch: string; savedAs: string; note?: string }
  | { kind: "branch-only"; reason: string; savedAs: string }
  | { kind: "no-changes" }

/** The result builds on commits this repository doesn't have. */
export class MissingCommitsError extends Error {}

/**
 * Save the result on a branch and, if the user's checkout hasn't moved since the handoff,
 * fast-forward their branch onto the agent's commits. Safe to repeat after a crash.
 */
export async function applyResult(input: {
  cwd: string
  jobId: string
  bundle: Uint8Array
  resultBranch: string
  resultHead: string | null
  origBranch: string | null
  origHead: string | null
  snapshot: string
  /** For an update: the last commit the host knew this machine had. HEAD may still be there. */
  base?: string
  workDir: string
  /** auto: fast-forward when safe; branch: only create the result branch. */
  mode: "auto" | "branch"
}): Promise<ApplyOutcome> {
  const { cwd, resultBranch, resultHead } = input
  if (!resultHead || input.bundle.length === 0) return { kind: "no-changes" }
  if (!(await gitOk(["check-ref-format", "--branch", resultBranch], { cwd }))) throw new Error(`invalid result branch name ${resultBranch}`)

  // Fetched into a ref of this job's own first, so whatever the local branches look like can't make it fail.
  const fetched = `refs/handoff/${input.jobId}/result`
  const path = join(input.workDir, "result.bundle")
  await writeFile(path, input.bundle, { mode: 0o600 })
  try {
    await git(["fetch", "--no-tags", "-q", path, `+refs/heads/${resultBranch}:${fetched}`], { cwd })
    const head = await revParse(cwd, fetched)
    if (head !== resultHead) throw new Error(`the result's branch is at ${head}, not ${resultHead} as announced`)
    const savedAs = await saveBranch(cwd, resultBranch, resultHead, input.jobId)
    return { ...(await advanceCheckout(input, resultHead)), savedAs }
  } catch (err) {
    if (err instanceof GitError && /prerequisite|did not send all necessary objects/i.test(err.stderr)) {
      throw new MissingCommitsError(`the result builds on commits this repository doesn't have: ${err.stderr.trim().split("\n").slice(0, 3).join(" ")}`)
    }
    throw err
  } finally {
    await rm(path, { force: true })
    await deleteRef(cwd, fetched)
  }
}

/**
 * Point a local branch at the result and return its name: the host's name for it, or a variation if a
 * branch of that name went another way or is checked out. Existing branches only ever fast-forward.
 */
async function saveBranch(cwd: string, name: string, head: string, jobId: string): Promise<string> {
  const checkedOut = await git(["worktree", "list", "--porcelain"], { cwd })
  const isAncestor = (a: string, b: string) => gitOk(["merge-base", "--is-ancestor", a, b], { cwd })
  const suffix = jobId.slice(-6).toLowerCase()
  for (let n = 0; ; n++) {
    const candidate = n === 0 ? name : `${name}-${suffix}${n > 1 ? `-${n}` : ""}`
    const ref = `refs/heads/${candidate}`
    const current = await revParse(cwd, ref)
    if (current && (current === head || (await isAncestor(head, current)))) return candidate
    if (current && (checkedOut.split("\n").includes(`branch ${ref}`) || !(await isAncestor(current, head)))) continue
    await git(["update-ref", ref, head, current ?? ""], { cwd })
    return candidate
  }
}

type Advanced = { kind: "fast-forwarded"; branch: string; note?: string } | { kind: "branch-only"; reason: string }

async function advanceCheckout(input: Parameters<typeof applyResult>[0], resultHead: string): Promise<Advanced> {
  const { cwd } = input
  const stay = (reason: string): Advanced => ({ kind: "branch-only", reason })
  const leftover = await finishInterrupted(input, resultHead)
  if (leftover) return leftover
  if (input.mode === "branch") return stay("`apply` is set to `branch`")
  const branch = (await git(["symbolic-ref", "--short", "-q", "HEAD"], { cwd }).catch(() => "")) || null
  const head = await revParse(cwd, "HEAD")
  if (!input.origBranch || branch !== input.origBranch) {
    return stay(input.origBranch ? `you are no longer on \`${input.origBranch}\`` : "you were on a detached HEAD")
  }
  // An earlier attempt got this far.
  if (head === resultHead) return { kind: "fast-forwarded", branch }
  // Where the checkout may be, and the code it should then hold.
  const expected = head === input.origHead ? input.snapshot : input.base && head === input.base ? input.base : null
  if (!expected) return stay(`\`${branch}\` has moved since the handoff`)
  // Checked before touching anything: the work handed off must be part of what replaces it.
  if (!(await gitOk(["merge-base", "--is-ancestor", expected, resultHead], { cwd }))) {
    return stay("the history was rewritten on the host, so the result doesn't build on your commits")
  }
  const expectedTree = await git(["rev-parse", `${expected}^{tree}`], { cwd })
  if ((await workingTree(cwd)) !== expectedTree) return stay("your working tree changed since the handoff")

  // Working tree == snapshot, so its uncommitted changes are already inside the
  // snapshot commit. Stash them, fast-forward, and drop the stash on success.
  // Untracked secret files aren't in the snapshot, so they're stashed too and must come back.
  const secrets = await untrackedSecrets(cwd)
  const dirty = secrets.length > 0 || (head ? (await git(["rev-parse", `${head}^{tree}`], { cwd })) !== expectedTree : true)
  try {
    if (dirty) await git(["stash", "push", "--include-untracked", "-q", "-m", stashName(input.jobId)], { cwd })
  } catch (err) {
    return stay(`your uncommitted changes couldn't be set aside: ${(err as Error).message.split("\n")[0]}`)
  }
  try {
    await git(["merge", "--ff-only", "-q", resultHead], { cwd })
  } catch (err) {
    const restored = !dirty || (await gitOk(["stash", "pop", "-q"], { cwd }))
    return stay(`fast-forward failed: ${(err as Error).message.split("\n")[0]}${restored ? "" : ". Your uncommitted changes are in `git stash list` (top entry); bring them back with `git stash pop`"}`)
  }
  if (secrets.length) {
    if (await restoreUntracked(cwd, "stash@{0}", secrets)) await git(["stash", "drop", "-q"], { cwd }).catch(() => {})
    else return { kind: "fast-forwarded", branch, note: "Your untracked secret files are in `git stash list` (top entry); restore them with `git checkout stash@{0}^3 -- <file>`." }
  }
  if (dirty && !secrets.length) await git(["stash", "drop", "-q"], { cwd }).catch(() => {})
  return { kind: "fast-forwarded", branch }
}

const stashName = (jobId: string) => `handoff ${jobId}`

/** Bring untracked files back from a stash, whose third parent holds them. */
async function restoreUntracked(cwd: string, stash: string, files: string[]): Promise<boolean> {
  const env = { GIT_LITERAL_PATHSPECS: "1" }
  if (!(await gitOk(["checkout", `${stash}^3`, "--", ...files], { cwd, env }))) return false
  await git(["reset", "-q", "--", ...files], { cwd, env }).catch(() => {})
  return true
}

/**
 * A crash while fast-forwarding leaves this job's stash behind. Put what it holds back in place;
 * returns an outcome only if that can't be done here.
 */
async function finishInterrupted(input: Parameters<typeof applyResult>[0], resultHead: string): Promise<Advanced | null> {
  const { cwd } = input
  const list = (await git(["stash", "list", "--format=%gd%x09%gs"], { cwd })).split("\n")
  const stash = list.find((l) => l.endsWith(`: ${stashName(input.jobId)}`))?.split("\t")[0]
  if (!stash) return null
  const note = `An earlier attempt to apply this was interrupted; files it had set aside are in \`git stash list\` as "${stashName(input.jobId)}"`
  if ((await revParse(cwd, "HEAD")) === resultHead) {
    // It had been fast-forwarded: the changes are in the commits, only the secret files are missing.
    const untracked = (await revParse(cwd, `${stash}^3`)) ? (await git(["ls-tree", "-r", "-z", "--name-only", `${stash}^3`], { cwd })).split("\0").filter(Boolean) : []
    const secrets: string[] = []
    for (const file of untracked) if (isSecretPath(file) && !(await stat(join(cwd, file)).catch(() => null))) secrets.push(file)
    if (secrets.length && !(await restoreUntracked(cwd, stash, secrets))) return { kind: "fast-forwarded", branch: input.origBranch ?? "HEAD", note: `${note}.` }
    await git(["stash", "drop", "-q", stash], { cwd }).catch(() => {})
    return null
  }
  // It hadn't: put everything back and start again.
  const branch = await git(["symbolic-ref", "--short", "-q", "HEAD"], { cwd }).catch(() => "")
  if (branch === input.origBranch && (await gitOk(["stash", "pop", "-q", stash], { cwd }))) return null
  return { kind: "branch-only", reason: `${note.charAt(0).toLowerCase()}${note.slice(1)}` }
}

/** Commits here that the host can build a bundle on: this repository's branch tips and `candidates` that exist. */
export async function commitsHere(cwd: string, candidates: string[]): Promise<string[]> {
  const known: string[] = []
  for (const c of new Set(candidates)) if (known.length < 40 && (await revParse(cwd, c))) known.push(c)
  const tips = (await git(["for-each-ref", "--sort=-committerdate", "--count=10", "--format=%(objectname)", "refs/heads"], { cwd })).split("\n").filter(Boolean)
  return [...new Set([...known, ...tips])]
}

export async function deleteRef(cwd: string, ref: string): Promise<void> {
  await git(["update-ref", "-d", ref], { cwd }).catch(() => {})
}
