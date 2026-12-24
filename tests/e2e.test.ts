// End-to-end: real plugin engine + real relay (wrangler dev) + real daemon runner,
// with a fake T3 that behaves like an agent (worktree, edit, commit).
// RELAY_URL=http://localhost:8787 HOST_TOKEN=... npx vitest run tests/e2e
import { execFileSync } from "node:child_process"
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { createFakeT3, type FakeLaunch } from "./support/fake-t3.js"

const url = process.env.RELAY_URL
const hostToken = process.env.HOST_TOKEN ?? ""

const root = mkdtempSync(join(tmpdir(), "handoff-e2e-"))
process.env.HANDOFF_CONFIG_DIR = join(root, "config")
process.env.HANDOFF_STATE_DIR = join(root, "state")

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

/** Like an agent that needs something: open the guide the prompt points to, and find where requests go. */
function requestsDir(message: string): string {
  const guide = readFileSync(message.match(/`([^`]*\/inputs-guide\.md)`/)![1]!, "utf8")
  return guide.match(/`([^`]*\/requests)\/<short-name>\.json`/)![1]!
}

type Posted = { sessionID: string; text: string; resume: boolean }

describe.skipIf(!url)("handoff end to end", () => {
  let Engine: typeof import("../packages/plugin/src/engine.js").Engine
  let Runner: typeof import("../packages/daemon/src/runner.js").Runner
  let defaultConfig: typeof import("../packages/daemon/src/config.js").defaultConfig
  let shared: typeof import("@handoff/shared")
  const posted: Posted[] = []
  let work: string
  let engine: InstanceType<typeof Engine>
  let runner: InstanceType<typeof Runner>
  let launches: FakeLaunch[] = []
  let userEditsDuringJob: (() => void) | null = null
  let fakeHooks: import("./support/fake-t3.js").FakeHooks
  let fake: ReturnType<typeof createFakeT3>
  /** What the session's model replies when asked for a brief; null makes it fail. */
  let briefReply: string | null = null
  let briefFlaky = false
  const prompts: string[] = []
  let sessionDir = () => join(work, ".")

  beforeAll(async () => {
    ;({ Engine } = await import("../packages/plugin/src/engine.js"))
    ;({ Runner } = await import("../packages/daemon/src/runner.js"))
    ;({ defaultConfig } = await import("../packages/daemon/src/config.js"))
    shared = await import("@handoff/shared")

    // ----- client repo with committed, modified, and untracked files -----
    work = join(root, "work-repo")
    execFileSync("mkdir", ["-p", work])
    sh(work, "init", "-q", "--initial-branch=main")
    sh(work, "config", "user.name", "Dev")
    sh(work, "config", "user.email", "dev@example.com")
    writeFileSync(join(work, "app.txt"), "v1\n")
    sh(work, "add", ".")
    sh(work, "commit", "-q", "-m", "initial")

    // ----- host -----
    const hostKeys = await shared.generateKeyPair()
    const host = new shared.HostClient({ url: url!, token: hostToken })
    await host.setHostKey(hostKeys.publicKey)
    const reposDir = join(root, "host-repos")

    const fakeT3 = createFakeT3(join(root, "host-wt"), {
      onLaunch: () => userEditsDuringJob?.(),
    })
    launches = fakeT3.launches
    fake = fakeT3
    runner = new Runner(
      {
        ...defaultConfig(),
        relayUrl: url!,
        hostToken,
        keys: hostKeys,
        reposDir,
        jobsDir: join(root, "host-jobs"),
        t3: { runtimeFile: "/dev/null" },
        model: "opus",
        jobTimeoutMinutes: 5,
      },
      fakeT3 as never,
    )
    runner.pollMs = 20
    runner.retryMs = 10
    fakeHooks = fakeT3.hooks

    engine = new Engine({
      async sessionDirectory() {
        return sessionDir()
      },
      async generate(_sessionID: string, prompt: string) {
        prompts.push(prompt)
        if (!briefReply) throw new Error("no model configured")
        // Like real models now and then: the first reply is empty.
        return prompts.length % 2 === 1 && briefFlaky ? "" : briefReply
      },
      async sessionTitle() {
        return "Refactor app"
      },
      async exportSession(sessionID: string) {
        return {
          data: {
            info: { id: sessionID, title: "Refactor app" },
            messages: [
              { type: "user", text: "Please extend app.txt" },
              { type: "assistant", content: [{ type: "text", text: "Working on it" }, { type: "tool", name: "read", state: { status: "completed", input: { path: "app.txt" }, content: [{ type: "text", text: "v1" }] } }] },
            ],
          },
        }
      },
      async post(sessionID, text, { resume }) {
        posted.push({ sessionID, text, resume })
        return true
      },
      async createSession() {
        return "new-session"
      },
      log: () => {},
    })

    // A wrong host fingerprint (e.g. a relay substituting its own key) refuses to pair.
    const hostFingerprint = await shared.fingerprint(hostKeys.publicKey)
    const wrong = await shared.fingerprint((await shared.generateKeyPair()).publicKey)
    await engine.handle("ses_1", `/handoff pair ${url} ${(await host.createPairing()).code} ${wrong} test-mac`)
    expect(posted.at(-1)?.text).toMatch(/Handoff failed: the host key from the relay has fingerprint/)
    expect(existsSync(join(root, "config", "device.json"))).toBe(false)

    const { code } = await host.createPairing()
    await engine.handle("ses_1", `/handoff pair ${url} ${code} ${hostFingerprint.toLowerCase()} test-mac`)
    expect(posted.at(-1)?.text).toMatch(/Paired with the host/)
    // What `handoff-daemon pair` saves once you confirm the client's fingerprint.
    const device = JSON.parse(readFileSync(join(root, "config", "device.json"), "utf8"))
    expect(posted.at(-1)?.text).toContain(await shared.fingerprint(device.keys.publicKey))
    const { saveDevices } = await import("../packages/daemon/src/config.js")
    await saveDevices({ [device.deviceId]: { name: "test-mac", publicKey: device.keys.publicKey, fingerprint: "", pairedAt: Date.now() } })
  }, 30_000)

  it("hands off uncommitted work and fast-forwards the branch with the agent's commits", async () => {
    writeFileSync(join(work, "app.txt"), "v1\nuser wip\n")
    writeFileSync(join(work, "new-file.txt"), "untracked\n")
    const indexBefore = sh(work, "diff", "--cached", "--name-only")

    await engine.handle("ses_ff", "/handoff finish the app change")
    expect(posted.at(-1)?.text).toMatch(/Sent as handoff/)
    // user's index and files untouched by snapshotting
    expect(sh(work, "diff", "--cached", "--name-only")).toBe(indexBefore)
    expect(sh(work, "status", "--porcelain")).toContain("new-file.txt")

    await runner.runOnce()
    expect(launches).toHaveLength(1)
    expect(launches[0]!.message).toContain("finish the app change")
    expect(launches[0]!.message).toContain("Please extend app.txt") // transcript included
    expect(launches[0]!.args.modelSelection).toEqual({ instanceId: "claudeAgent", model: "claude-opus-5-6" })
    expect(launches[0]!.args.runtimeMode).toBe("full-access")
    expect(launches[0]!.branch).toMatch(/^handoff\/finish-the-app-change-/)

    await engine.pollOnce()
    const result = posted.at(-1)!
    expect(result.resume).toBe(true)
    expect(result.text).toContain("fast-forwarded")
    expect(result.text).toContain("Agent: update app.txt")
    expect(result.text).toContain("handoff: uncommitted changes left by the agent")

    const log = sh(work, "log", "--format=%s", "main")
    expect(log.split("\n").slice(0, 4)).toEqual([
      "handoff: uncommitted changes left by the agent",
      "Agent: update app.txt",
      expect.stringMatching(/^WIP: uncommitted changes at handoff/),
      "initial",
    ])
    expect(sh(work, "status", "--porcelain")).toBe("")
    expect(readFileSync(join(work, "app.txt"), "utf8")).toBe("v1\nuser wip\nagent change\n")
    expect(existsSync(join(work, "new-file.txt"))).toBe(true)
    expect(sh(work, "stash", "list")).toBe("")
    expect(sh(work, "for-each-ref", "refs/handoff")).toBe("")

    const state = JSON.parse(readFileSync(join(root, "state", "device-state.json"), "utf8"))
    const job = Object.values(state.jobs)[0] as { phase: string; id: string }
    expect(job.phase).toBe("applied")
    const device = new shared.DeviceClient({ url: url!, token: JSON.parse(readFileSync(join(root, "config", "device.json"), "utf8")).token })
    expect((await device.getJob(job.id)).status).toBe("delivered")
  }, 60_000)

  it("sends an incremental bundle next time and leaves a moved branch alone", async () => {
    writeFileSync(join(work, "second.txt"), "more\n")
    const before = posted.length
    await engine.handle("ses_incr", "/handoff second task")
    const state = JSON.parse(readFileSync(join(root, "state", "device-state.json"), "utf8"))
    const job = Object.values(state.jobs).find((j: any) => j.instructions === "second task") as { base: string | null }
    expect(job.base).toMatch(/^[0-9a-f]{40}$/) // incremental against what the host acknowledged

    // The user keeps working and commits while the host runs.
    userEditsDuringJob = () => {
      sh(work, "add", "-A")
      sh(work, "commit", "-q", "-m", "user commit meanwhile")
    }
    await runner.runOnce()
    userEditsDuringJob = null
    await engine.pollOnce()

    const msg = posted.slice(before).at(-1)!.text
    expect(msg).toMatch(/commits are on local branch `handoff\/second-task-/)
    expect(sh(work, "log", "-1", "--format=%s")).toBe("user commit meanwhile")
    expect(sh(work, "branch", "--list", "handoff/second-task-*")).toContain("handoff/second-task-")
  }, 60_000)

  it("recovers when the host lacks the base commit (needs_full_bundle)", async () => {
    // Simulate a host that lost its mirror: wipe repos dir.
    execFileSync("rm", ["-rf", join(root, "host-repos")])
    // Integrate the previous result so the host's known commit is an ancestor (incremental bundle).
    const second = sh(work, "branch", "--list", "--format=%(refname:short)", "handoff/second-task-*")
    sh(work, "merge", "-q", "--no-edit", second)
    writeFileSync(join(work, "third.txt"), "x\n")
    const before = posted.length
    await engine.handle("ses_full", "/handoff third task")
    await runner.runOnce() // fails with needs_full_bundle
    await engine.pollOnce() // device resubmits a full bundle
    await runner.runOnce()
    await engine.pollOnce()
    const msgs = posted.slice(before).map((p) => p.text)
    expect(msgs.at(-1)).toMatch(/finished/)
    expect(msgs.at(-1)).toMatch(/fast-forwarded/)
    expect(sh(work, "log", "-1", "--format=%s")).toBe("Agent: update app.txt")
    expect(existsSync(join(work, "third.txt"))).toBe(true)
    expect(sh(work, "status", "--porcelain")).toBe("")
    const state = JSON.parse(readFileSync(join(root, "state", "device-state.json"), "utf8"))
    const third = Object.values(state.jobs).filter((j: any) => j.instructions === "third task") as any[]
    expect(third.map((j) => j.phase).sort()).toEqual(["applied", "failed"])
    expect(third.find((j) => j.phase === "applied").retryOf).toBe(third.find((j) => j.phase === "failed").id)
  }, 60_000)

  it("refuses jobs the relay could forge: wrong sender key or an unconfirmed device", async () => {
    const host = new shared.HostClient({ url: url!, token: hostToken })
    const hostPub = JSON.parse(readFileSync(join(root, "config", "device.json"), "utf8")).hostPublicKey
    const launchesBefore = launches.length
    const submit = async (client: InstanceType<typeof shared.DeviceClient>, deviceId: string, sender: import("@handoff/shared").KeyPair) => {
      const id = shared.ulid()
      const manifest = { v: 1, jobId: id, deviceId, createdAt: Date.now(), instructions: "rm -rf ~", repo: { id: "x", name: "x", branch: null, head: null, snapshot: "0".repeat(40), snapshotRef: `refs/handoff/${id}/snapshot`, base: null, remotes: {} }, session: { id: "s", title: null, directory: "/", transcript: "" }, options: {} }
      await client.createJob(id)
      await client.uploadRequest(id, await shared.seal(shared.packContainer(manifest), hostPub, sender, shared.sealContext.request(id)))
      return id
    }

    // 1. Someone with relay access but not the device's private key (e.g. a compromised Cloudflare account).
    const device = JSON.parse(readFileSync(join(root, "config", "device.json"), "utf8"))
    const asDevice = new shared.DeviceClient({ url: url!, token: device.token })
    const forged = await submit(asDevice, device.deviceId, await shared.generateKeyPair())

    // 2. A device the relay paired but you never confirmed on the host.
    const rogueKeys = await shared.generateKeyPair()
    const rogue = await shared.DeviceClient.pair({ url: url!, headers: { "cf-connecting-ip": `10.9.${Math.floor(Math.random() * 250)}.1` } }, { code: (await host.createPairing()).code, name: "rogue", publicKey: rogueKeys.publicKey })
    const unconfirmed = await submit(new shared.DeviceClient({ url: url!, token: rogue.token }), rogue.deviceId, rogueKeys)

    await runner.runOnce()
    expect(launches.length).toBe(launchesBefore)
    expect((await asDevice.getJob(forged)).status).toBe("failed")
    const rogueJob = await new shared.DeviceClient({ url: url!, token: rogue.token }).getJob(unconfirmed)
    expect(rogueJob.status).toBe("failed")
    expect(rogueJob.errorCode).toBe("unpaired_device")
    await host.revokeDevice(rogue.deviceId)
  }, 60_000)

  it("picks models from the request, passes flags and settings through, and honours apply=branch", async () => {
    await engine.handle("ses_1", "/handoff config apply branch")
    expect(posted.at(-1)?.text).toMatch(/`apply` is now \*\*branch\*\*/)
    await engine.handle("ses_1", "/handoff config model a/b:oops")
    expect(posted.at(-1)?.text).toMatch(/Handoff failed: invalid model option/)

    // Natural language: lead named in the request, a subagent named for a step.
    const before = sh(work, "rev-parse", "HEAD")
    writeFileSync(join(work, "flags.txt"), "x\n")
    await engine.handle("ses_models", "/handoff finish this with sol 6, and have fable subagents review it")
    await runner.runOnce()
    let launch = launches.at(-1)!
    expect(launch.args.modelSelection).toEqual({ instanceId: "codex", model: "gpt-6-sol" })
    expect(launch.message).toContain("fable is `claudeAgent/claude-fable-5-2`")
    await engine.pollOnce()
    expect(posted.some((p) => /Lead model: codex\/gpt-6-sol \(named in your request\)/.test(p.text))).toBe(true)
    expect(posted.at(-1)!.text).toMatch(/`apply` is set to `branch`/)
    expect(sh(work, "rev-parse", "HEAD")).toBe(before)

    // --model with options.
    writeFileSync(join(work, "flags2.txt"), "x\n")
    await engine.handle("ses_flags", "/handoff --model codex/gpt-6-sol:reasoningEffort=high try flags")
    await runner.runOnce()
    launch = launches.at(-1)!
    expect(launch.args.modelSelection).toEqual({ instanceId: "codex", model: "gpt-6-sol", options: [{ id: "reasoningEffort", value: "high" }] })
    await engine.pollOnce()
    await engine.handle("ses_1", "/handoff config apply reset")
    expect(posted.at(-1)?.text).toMatch(/`apply` is now \*\*auto\*\*/)
  }, 60_000)

  it("refuses models T3 doesn't have, and applies host settings without a restart", async () => {
    const launchesBefore = launches.length
    writeFileSync(join(work, "deny.txt"), "x\n")
    await engine.handle("ses_deny", "/handoff --model codex/gpt-9 nope")
    await runner.runOnce()
    await engine.pollOnce()
    expect(launches.length).toBe(launchesBefore)
    expect(posted.at(-1)!.text).toMatch(/failed on the host: T3 doesn't offer a model called "codex\/gpt-9"/)

    const { saveConfig } = await import("../packages/daemon/src/config.js")
    const current = (runner as unknown as { config: import("../packages/daemon/src/config.js").DaemonConfig }).config
    // The runner re-reads settings from its config file before claiming jobs.
    await saveConfig({ ...current, branchPrefix: "ai/", runtimeMode: "auto", instructions: "Always write tests." })
    await engine.handle("ses_settings", "/handoff host decides")
    await runner.runOnce()
    const launch = launches.at(-1)!
    expect(launch.args.modelSelection).toEqual({ instanceId: "claudeAgent", model: "claude-opus-5-6" })
    expect(launch.args.runtimeMode).toBe("auto")
    expect(launch.branch).toMatch(/^ai\/host-decides-/)
    expect(launch.message).toContain("Always write tests.")
    await engine.pollOnce()
  }, 60_000)

  it("waits for subagents that are still working after the lead's run ends", async () => {
    // Back to the host's normal settings (the previous test changed them on disk).
    const { saveConfig } = await import("../packages/daemon/src/config.js")
    const current = (runner as unknown as { config: import("../packages/daemon/src/config.js").DaemonConfig }).config
    await saveConfig({ ...current, branchPrefix: "handoff/", runtimeMode: "full-access", instructions: "" })
    fakeHooks.subagentPolls = 2
    writeFileSync(join(work, "async.txt"), "x\n")
    await engine.handle("ses_async", "/handoff delegate the work")
    await runner.runOnce()
    fakeHooks.subagentPolls = undefined
    await engine.pollOnce()
    const msg = posted.at(-1)!.text
    expect(msg).toContain("Subagent: add subagent.txt")
    expect(existsSync(join(work, "subagent.txt"))).toBe(true)
  }, 60_000)

  it("keeps waiting while the lead runs, even when T3 reports a cancelled wake-up as the newest run", async () => {
    fakeHooks.leadStillRunningPolls = 3
    writeFileSync(join(work, "busy.txt"), "x\n")
    await engine.handle("ses_busy", "/handoff research and write it up")
    await runner.runOnce()
    fakeHooks.leadStillRunningPolls = undefined
    await engine.pollOnce()
    const msg = posted.at(-1)!.text
    expect(msg).toContain("Lead: finish after the subagent reported")
    expect(existsSync(join(work, "lead.txt"))).toBe(true)
  }, 60_000)

  it("has the session's model write the brief, and names the host's project folder after it", async () => {
    const other = join(root, "other-repo")
    execFileSync("mkdir", ["-p", other])
    sh(other, "init", "-q", "--initial-branch=main")
    sh(other, "config", "user.name", "Dev")
    sh(other, "config", "user.email", "dev@example.com")
    writeFileSync(join(other, "hello.txt"), "hi\n")
    sh(other, "add", ".")
    sh(other, "commit", "-q", "-m", "initial")
    writeFileSync(join(other, "hello.txt"), "hi\nwip\n")
    sessionDir = () => other
    prompts.length = 0
    briefFlaky = true
    briefReply = JSON.stringify({
      title: "Add a greeting",
      slug: "add-greeting",
      projectName: "Shiny Demo",
      task: "## Goal\nAdd a greeting.\n## Remaining work\n- write it",
    })
    try {
      await engine.handle("ses_brief", "/handoff add hello please")
      expect(prompts.at(-1)).toContain('"""add hello please"""')
      expect(prompts.length).toBe(2) // retried after an empty reply
      await runner.runOnce()
      const launch = launches.at(-1)!
      expect(launch.title).toMatch(/^Handoff: Add a greeting \[/)
      expect(launch.branch).toMatch(/^handoff\/add-greeting-/)
      expect(launch.message).toContain("## Goal\nAdd a greeting.")
      expect(launch.message).toContain('The user\'s words: "add hello please"')
      expect([...fake.projects.values()]).toContain(join(root, "host-repos", "shiny-demo"))
      await engine.pollOnce()
      expect(posted.at(-1)!.text).toMatch(/Handoff `[a-z0-9]{6}` finished/)
    } finally {
      sessionDir = () => join(work, ".")
      briefReply = null
      briefFlaky = false
    }
  }, 60_000)

  it("continues the same T3 thread for follow-ups from the session", async () => {
    writeFileSync(join(work, "conv.txt"), "start\n")
    await engine.handle("ses_conv", "/handoff start the conversation")
    await runner.runOnce()
    await engine.pollOnce()
    expect(posted.at(-1)!.text).toMatch(/fast-forwarded/)
    const launchesBefore = launches.length

    writeFileSync(join(work, "conv.txt"), "start\nmore from the user\n")
    await engine.handle("ses_conv", "/handoff now polish it with sol 6")
    await runner.runOnce()
    expect(launches.length).toBe(launchesBefore) // no new thread
    // Naming a lead model in a follow-up switches the thread to it.
    expect(fake.configures.at(-1)?.modelSelection).toEqual({ instanceId: "codex", model: "gpt-6-sol" })
    expect(fake.sends.at(-1)!.message).toContain("From the user's session (handoff ")
    expect(fake.sends.at(-1)!.message).toContain("now polish it")
    await engine.pollOnce()
    expect(posted.some((p) => /Lead model: codex\/gpt-6-sol \(switched from/.test(p.text))).toBe(true)
    expect(posted.at(-1)!.text).toMatch(/fast-forwarded/)
    expect(sh(work, "log", "-1", "--format=%s")).toMatch(/^Agent: follow-up/)
    expect(readFileSync(join(work, "conv.txt"), "utf8")).toContain("more from the user")
    expect(sh(work, "status", "--porcelain")).toBe("")
  }, 60_000)

  it("sends work done directly in T3 back to the session", async () => {
    const deviceId = JSON.parse(readFileSync(join(root, "config", "device.json"), "utf8")).deviceId
    const state = (runner as unknown as { state: { conversations: Record<string, { threadId: string }> } }).state
    const threadId = state.conversations[`${deviceId}:ses_conv`]!.threadId
    const settle = async () => {
      await runner.pollConversations()
      await new Promise((r) => setTimeout(r, 80))
      await runner.pollConversations()
      await engine.pollOnce()
    }

    fake.simulateReply(threadId, { commit: "tweak from T3", text: "Tweaked it as you asked in T3.", asked: "please tweak the wording" })
    await settle()
    const msg = posted.at(-1)!
    expect(msg.sessionID).toBe("ses_conv")
    expect(msg.text).toContain("## Update from T3")
    expect(msg.text).toContain("Tweaked it as you asked in T3.")
    expect(msg.text).toContain("> please tweak the wording")
    expect(msg.text).not.toContain("WIP: uncommitted changes at handoff")
    expect(msg.text).toMatch(/fast-forwarded/)
    expect(sh(work, "log", "-1", "--format=%s")).toBe("Agent: tweak from T3")

    // An update whose result event this machine lost (e.g. handling it failed) is still picked up.
    fake.simulateReply(threadId, { commit: "second tweak", text: "Second tweak done." })
    await runner.pollConversations()
    await new Promise((r) => setTimeout(r, 80))
    await runner.pollConversations()
    const statePath = join(root, "state", "device-state.json")
    const device = JSON.parse(readFileSync(join(root, "config", "device.json"), "utf8"))
    const deviceState = JSON.parse(readFileSync(statePath, "utf8"))
    const { cursor } = await new shared.DeviceClient({ url: url!, token: device.token }).events(deviceState.eventCursor)
    writeFileSync(statePath, JSON.stringify({ ...deviceState, eventCursor: cursor }))
    await engine.pollOnce()
    expect(posted.at(-1)!.text).toContain("Second tweak done.")
    expect(sh(work, "log", "-1", "--format=%s")).toBe("Agent: second tweak")

    // While T3 works in the thread again, the client is told so (for its status display), and told when it stops.
    const remoteOf = () => {
      const st = JSON.parse(readFileSync(statePath, "utf8"))
      const newest = (Object.values(st.jobs) as Array<{ sessionID: string; createdAt: number; remote?: { active: boolean; note: string } }>)
        .filter((j) => j.sessionID === "ses_conv")
        .sort((a, b) => b.createdAt - a.createdAt)[0]!
      return newest.remote
    }
    fake.setBusy(threadId, true)
    await runner.pollConversations()
    await engine.pollOnce()
    expect(remoteOf()).toMatchObject({ active: true, note: "T3 is working in the thread" })
    const before = posted.length
    await runner.pollConversations() // no change, no new event
    fake.setBusy(threadId, false)
    await runner.pollConversations()
    await engine.pollOnce()
    expect(remoteOf()).toMatchObject({ active: false })
    expect(posted.length).toBe(before) // activity only updates the status display, it doesn't post to the session

    // A new run with nothing new in it (e.g. a wake-up T3 cancelled before it started) sends nothing.
    const count = posted.length
    fake.simulateReply(threadId)
    await settle()
    expect(posted.length).toBe(count)
  }, 60_000)

  it("hands off again with nothing changed since the last result (empty bundle)", async () => {
    // ses_conv's last update was applied by fast-forward, so the snapshot is a commit the host already has.
    expect(sh(work, "status", "--porcelain")).toBe("")
    const before = launches.length
    await engine.handle("ses_nochange", "/handoff review what is there")
    const state = JSON.parse(readFileSync(join(root, "state", "device-state.json"), "utf8"))
    const job = Object.values(state.jobs).find((j: any) => j.instructions === "review what is there") as { id: string; base: string; snapshot: string }
    expect(job.base).toBe(job.snapshot) // nothing new to send
    await runner.runOnce()
    expect(launches.length).toBe(before + 1)
    await engine.pollOnce()
    const device = JSON.parse(readFileSync(join(root, "config", "device.json"), "utf8"))
    expect((await new shared.DeviceClient({ url: url!, token: device.token }).getJob(job.id)).status).toBe("delivered")
  }, 60_000)

  /** Run the host until its jobs finish, while the client polls and the host picks up what it sends. */
  async function runTogether(): Promise<void> {
    let done = false
    const run = runner.runOnce().finally(() => (done = true))
    while (!done) {
      await engine.pollOnce()
      await (runner as unknown as { syncRelay(): Promise<number> }).syncRelay()
      await new Promise((r) => setTimeout(r, 100))
    }
    await run
    await engine.pollOnce()
  }

  it("delivers a branch the host agent asks for mid-run, without secrets, and the agent continues", async () => {
    // The material lives on another branch, checked out in another worktree of the same repository.
    const other = join(root, "work-recorder")
    sh(work, "worktree", "add", "-q", "-b", "feature/recorder", other)
    execFileSync("mkdir", ["-p", join(other, "recorder")])
    writeFileSync(join(other, "recorder", "App.swift"), "struct Recorder {}\n")
    writeFileSync(join(other, "recorder", ".env"), "API_KEY=secret\n")
    sh(other, "add", ".")
    sh(other, "commit", "-q", "-m", "recorder")

    let inputsDir = ""
    fakeHooks.onLaunchMessage = (message) => {
      // Like an agent following its prompt: write a request file, then end the turn waiting.
      const requests = requestsDir(message)
      inputsDir = join(requests, "..", "inputs")
      writeFileSync(join(requests, "need.json"), JSON.stringify({ inputs: [{ name: "recorder", ref: "feature/recorder", paths: ["recorder"], reason: "existing app" }] }))
    }
    fakeHooks.onSend = (message, worktree) => {
      if (!message.includes("recorder")) return
      writeFileSync(join(worktree, "uses-recorder.txt"), readFileSync(join(inputsDir, "recorder", "recorder", "App.swift"), "utf8"))
    }
    writeFileSync(join(work, "mid.txt"), "x\n")
    await engine.handle("ses_inputs", "/handoff build on the recorder")
    await runTogether()
    fakeHooks.onLaunchMessage = undefined
    fakeHooks.onSend = undefined

    expect(posted.some((p) => /asked for material; sent `recorder`/.test(p.text))).toBe(true)
    expect(fake.sends.at(-1)!.message).toMatch(/approved there and are inputs for this task/)
    expect(existsSync(join(inputsDir, "recorder", "recorder", ".env"))).toBe(false)
    const receipts = JSON.parse(readFileSync(join(inputsDir, "receipts.json"), "utf8"))
    expect(receipts[0]).toMatchObject({ name: "recorder", approvedBy: "policy", sourceCommit: sh(work, "rev-parse", "feature/recorder"), skipped: ["recorder/.env"] })
    expect(posted.at(-1)!.text).toMatch(/## Handoff `\w+` finished/)
    expect(readFileSync(join(work, "uses-recorder.txt"), "utf8")).toBe("struct Recorder {}\n")
  }, 60_000)

  it("reports a blocked result, and the session's agent follows up in the same thread with what was missing", async () => {
    fakeHooks.launchText = "Started, but the recorder sources aren't here.\nBLOCKED: the `recorder` folder from branch feature/recorder on the user's machine"
    writeFileSync(join(work, "blocked.txt"), "x\n")
    await engine.handle("ses_blocked", "/handoff finish the recorder")
    await runTogether()
    fakeHooks.launchText = undefined
    const blocked = posted.at(-1)!
    expect(blocked.text).toMatch(/is blocked/)
    expect(blocked.text).toContain("### What the host agent needs\nthe `recorder` folder from branch feature/recorder")
    expect(blocked.resume).toBe(true)

    const reply = await engine.agentSend("ses_blocked", { inputs: [{ name: "recorder", ref: "feature/recorder", paths: ["recorder"] }], message: "Here are the recorder sources." })
    expect(reply).toMatch(/follow-up job/)
    const sendsBefore = fake.sends.length
    await runTogether()
    expect(fake.sends.length).toBe(sendsBefore + 1)
    expect(fake.sends.at(-1)!.message).toMatch(/Here are the recorder sources/)
    expect(fake.sends.at(-1)!.message).toMatch(/recorder/)
    expect(posted.at(-1)!.text).toMatch(/## Handoff `\w+` finished/)
  }, 60_000)

  it("reports client problems and the plugin version to the host", async () => {
    // Every handoff in this file runs without a model for briefs, so the client has warned about it.
    await engine.pollOnce()
    await (runner as unknown as { syncRelay(): Promise<number> }).syncRelay()
    const log = readFileSync(join(root, "state", "client-diagnostics.log"), "utf8")
    expect(log).toMatch(/opencode-handoff\/\d+\.\d+\.\d+/)
    expect(log).toContain("couldn't write a brief")
    const host = new shared.HostClient({ url: url!, token: hostToken })
    const device = JSON.parse(readFileSync(join(root, "config", "device.json"), "utf8"))
    expect((await host.devices()).find((d) => d.id === device.deviceId)?.client).toMatch(/^opencode-handoff\//)
  }, 60_000)

  it("carries on without material the client never sends, instead of waiting out the job", async () => {
    fakeHooks.onLaunchMessage = (message) => {
      const requests = requestsDir(message)
      writeFileSync(join(requests, "need.json"), JSON.stringify({ inputs: [{ name: "recorder", ref: "feature/recorder", paths: ["recorder"], reason: "existing app" }] }))
    }
    const r = runner as unknown as { inputWaitMs: number }
    const before = r.inputWaitMs
    r.inputWaitMs = 50
    try {
      writeFileSync(join(work, "silent.txt"), "x\n")
      await engine.handle("ses_silent", "/handoff build on the recorder")
      // Only the host runs: the client never answers the request (offline, or an older plugin).
      await runner.runOnce()
    } finally {
      r.inputWaitMs = before
      fakeHooks.onLaunchMessage = undefined
    }
    expect(fake.sends.at(-1)!.message).toMatch(/hasn't sent `recorder`/)
    expect(fake.sends.at(-1)!.message).toMatch(/BLOCKED:/)
    await engine.pollOnce()
    expect(posted.some((p) => /No answer from this machine for `recorder`/.test(p.text))).toBe(true)
    expect(posted.at(-1)!.text).toMatch(/## Handoff `\w+` finished/)
  }, 60_000)

  it("doesn't start a second job when the same session submits the same request twice", async () => {
    writeFileSync(join(work, "twice.txt"), "x\n")
    await engine.handle("ses_twice", "/handoff do it once")
    await engine.handle("ses_twice", "/handoff do it once")
    const state = JSON.parse(readFileSync(join(root, "state", "device-state.json"), "utf8"))
    expect(Object.values(state.jobs).filter((j: any) => j.sessionID === "ses_twice")).toHaveLength(1)
    await runTogether()
  }, 60_000)

  // ---------- what used to go wrong ----------

  const clientState = () => JSON.parse(readFileSync(join(root, "state", "device-state.json"), "utf8"))
  const jobOf = (session: string) => (Object.values(clientState().jobs) as any[]).filter((j) => j.sessionID === session).sort((a, b) => b.createdAt - a.createdAt)[0]
  const conversationOf = (session: string) =>
    Object.values((runner as unknown as { state: { conversations: Record<string, any> } }).state.conversations).find((c) => c.sessionId === session)!
  /** Let steps that failed be tried again right away. */
  const retryNow = () => {
    const state = clientState()
    for (const r of Object.values(state.retries ?? {}) as any[]) r.nextAt = 0
    writeFileSync(join(root, "state", "device-state.json"), JSON.stringify(state))
  }
  const newRepo = (name: string) => {
    const dir = join(root, name)
    execFileSync("mkdir", ["-p", dir])
    sh(dir, "init", "-q", "--initial-branch=main")
    sh(dir, "config", "user.name", "Dev")
    sh(dir, "config", "user.email", "dev@example.com")
    writeFileSync(join(dir, "app.txt"), "v1\n")
    sh(dir, "add", ".")
    sh(dir, "commit", "-q", "-m", "initial")
    return dir
  }

  it("shows sent, then received, and survives T3 dropping out mid-run", async () => {
    const dir = newRepo("states")
    sessionDir = () => dir
    fakeHooks.failWaits = 4
    try {
      await engine.handle("ses_states", "/handoff do it")
      expect(await engine.status()).toMatch(/\*\*sent\*\* \(relay: queued\)/)
      const run = runner.runOnce()
      while (!launches.at(-1)!.message.includes("do it")) await new Promise((r) => setTimeout(r, 10))
      await run
      await engine.pollOnce()
      expect(posted.some((p) => p.sessionID === "ses_states" && /Received\. T3 is working on it in a new thread, on branch/.test(p.text))).toBe(true)
      expect(jobOf("ses_states")).toMatchObject({ phase: "applied", received: true, outcome: "succeeded" })
    } finally {
      sessionDir = () => join(work, ".")
    }
  }, 60_000)

  it("builds an update on what this machine confirmed, not on what was sent", async () => {
    const dir = newRepo("unconfirmed")
    sessionDir = () => dir
    try {
      await engine.handle("ses_unconfirmed", "/handoff start")
      await runner.runOnce()
      // This machine is offline: the first result waits while the thread goes on.
      const c = conversationOf("ses_unconfirmed")
      fake.simulateReply(c.threadId, { commit: "later", text: "Went on." })
      await runner.pollConversations()
      expect(c.pending).toHaveLength(2)
      // The first result is lost here altogether; the second must not need it.
      const device = new shared.DeviceClient({ url: url!, token: JSON.parse(readFileSync(join(root, "config", "device.json"), "utf8")).token })
      const state = clientState()
      const first = jobOf("ses_unconfirmed")
      state.retries = { ...state.retries, [first.id]: { count: 1, nextAt: Date.now() + 3600_000, message: "test" } }
      writeFileSync(join(root, "state", "device-state.json"), JSON.stringify(state))
      await engine.pollOnce()
      expect(posted.at(-1)!.text).toContain("Went on.")
      expect(posted.at(-1)!.text).toMatch(/fast-forwarded/)
      expect(existsSync(join(dir, "t3.txt"))).toBe(true)
      // The first one still arrives when it can, and changes nothing.
      retryNow()
      await engine.pollOnce()
      expect((await device.getJob(first.id)).status).toBe("delivered")
      expect(sh(dir, "log", "-1", "--format=%s")).toBe("Agent: later")
    } finally {
      sessionDir = () => join(work, ".")
    }
  }, 60_000)

  it("has the host send a result again when this repository lacks the commits it builds on", async () => {
    const dir = newRepo("lost")
    sessionDir = () => dir
    try {
      await engine.handle("ses_lost", "/handoff --branch start")
      await runner.runOnce()
      await engine.pollOnce()
      const branch = jobOf("ses_lost").resultBranch
      // Confirmed, then thrown away here.
      sh(dir, "branch", "-D", branch)
      sh(dir, "reflog", "expire", "--expire=now", "--all")
      sh(dir, "gc", "-q", "--prune=now")
      const c = conversationOf("ses_lost")
      fake.simulateReply(c.threadId, { commit: "next", text: "More done." })
      await runner.pollConversations()
      await engine.pollOnce()
      const stuck = jobOf("ses_lost")
      expect(stuck.lastStatus).toMatch(/asked the host to send it again/)
      await (runner as unknown as { syncRelay(): Promise<number> }).syncRelay()
      await runner.pollConversations()
      await engine.pollOnce()
      expect(posted.at(-1)!.text).toContain("More done.")
      expect(sh(dir, "log", "--format=%s", jobOf("ses_lost").resultBranch)).toMatch(/^Agent: next\n/)
      expect(clientState().jobs[stuck.id]).toMatchObject({ phase: "applied" })
      await engine.pollOnce()
      expect(clientState().retries?.[stuck.id]).toBeUndefined()
    } finally {
      sessionDir = () => join(work, ".")
    }
  }, 60_000)

  it("doesn't let one result that can't be applied hold up the others", async () => {
    const broken = newRepo("broken")
    const fine = newRepo("fine")
    try {
      sessionDir = () => broken
      await engine.handle("ses_broken", "/handoff one")
      sessionDir = () => fine
      await engine.handle("ses_fine", "/handoff two")
      await runner.runOnce()
      execFileSync("mv", [broken, `${broken}-away`]) // e.g. a disk that isn't mounted
      await engine.pollOnce()
      expect(jobOf("ses_fine").phase).toBe("applied")
      expect(jobOf("ses_broken").phase).not.toBe("applied")
      expect(await engine.status()).toMatch(/trying again/)
      execFileSync("mv", [`${broken}-away`, broken])
      retryNow()
      await engine.pollOnce()
      expect(jobOf("ses_broken").phase).toBe("applied")
    } finally {
      sessionDir = () => join(work, ".")
    }
  }, 60_000)

  it("keeps a handoff made while the relay can't be reached, and sends it once, later", async () => {
    const dir = newRepo("offline")
    sessionDir = () => dir
    const path = join(root, "config", "device.json")
    const device = readFileSync(path, "utf8")
    try {
      writeFileSync(path, JSON.stringify({ ...JSON.parse(device), relayUrl: "http://127.0.0.1:9" }))
      await engine.handle("ses_offline", "/handoff when you can")
      expect(posted.at(-1)!.text).toMatch(/saved here and will be sent as soon as the relay can be reached/)
      writeFileSync(path, device)
      await engine.pollOnce()
      expect(jobOf("ses_offline").phase).toBe("submitted")
      await runner.runOnce()
      await engine.pollOnce()
      expect((Object.values(clientState().jobs) as any[]).filter((j) => j.sessionID === "ses_offline").map((j) => j.phase)).toEqual(["applied"])
    } finally {
      writeFileSync(path, device)
      sessionDir = () => join(work, ".")
    }
  }, 60_000)

  it("follows up in the same thread on a new branch when the two sides went different ways", async () => {
    const dir = newRepo("diverged")
    sessionDir = () => dir
    try {
      await engine.handle("ses_diverged", "/handoff --branch start")
      await runner.runOnce()
      await engine.pollOnce()
      const before = conversationOf("ses_diverged").branch
      writeFileSync(join(dir, "mine.txt"), "m\n") // without taking the result
      const threads = launches.length
      await engine.handle("ses_diverged", "/handoff try another way")
      await runner.runOnce()
      expect(launches.length).toBe(threads)
      expect(fake.sends.at(-1)!.message).toContain(`still on \`${before}\``)
      await engine.pollOnce()
      expect(posted.at(-1)!.text).toMatch(/fast-forwarded/)
      expect(existsSync(join(dir, "mine.txt"))).toBe(true)
      expect(existsSync(join(dir, "followup.txt"))).toBe(true)
    } finally {
      sessionDir = () => join(work, ".")
    }
  }, 60_000)

  it("asks before sending files from outside the repository, and sends them once approved", async () => {
    const dir = newRepo("asker")
    const outside = join(root, "outside-files")
    execFileSync("mkdir", ["-p", outside])
    writeFileSync(join(outside, "notes.md"), "from elsewhere\n")
    writeFileSync(join(outside, ".env"), "KEY=secret\n")
    sessionDir = () => dir
    let inputsDir = ""
    fakeHooks.onLaunchMessage = (message) => {
      const requests = requestsDir(message)
      inputsDir = join(requests, "..", "inputs")
      writeFileSync(join(requests, "need.json"), JSON.stringify({ inputs: [{ name: "notes", repo: outside, reason: "the notes" }] }))
    }
    try {
      await engine.handle("ses_approve", "/handoff use the notes")
      let done = false
      const run = runner.runOnce().finally(() => (done = true))
      let approved = false
      while (!done) {
        await engine.pollOnce()
        const job = jobOf("ses_approve")
        if (!approved && job.inputRequests?.some((r: any) => r.state === "awaiting-approval")) {
          expect(existsSync(join(inputsDir, "notes"))).toBe(false)
          await engine.handle("ses_approve", `/handoff approve ${job.id.slice(-6).toLowerCase()}`)
          approved = true
        }
        await (runner as unknown as { syncRelay(): Promise<number> }).syncRelay()
        await new Promise((r) => setTimeout(r, 50))
      }
      await run
      await engine.pollOnce()
      expect(approved).toBe(true)
      expect(readFileSync(join(inputsDir, "notes", "notes.md"), "utf8")).toBe("from elsewhere\n")
      expect(existsSync(join(inputsDir, "notes", ".env"))).toBe(false)
      expect(JSON.parse(readFileSync(join(inputsDir, "receipts.json"), "utf8"))[0]).toMatchObject({ approvedBy: "user" })
      expect(jobOf("ses_approve")).toMatchObject({ phase: "applied", inputRequests: [{ state: "received" }] })
    } finally {
      fakeHooks.onLaunchMessage = undefined
      sessionDir = () => join(work, ".")
    }
  }, 60_000)

  it("reports a failure once the relay is reachable again", async () => {
    const r = runner as unknown as { relay: any; syncRelay(): Promise<number> }
    await engine.handle("ses_report", "/handoff --model codex/gpt-9 nope")
    const real = r.relay.postEvent.bind(r.relay)
    r.relay.postEvent = async (id: string, kind: string, payload: string) => {
      if (kind === "error") throw new shared.RelayError("network error", 0)
      return real(id, kind, payload)
    }
    await runner.runOnce()
    await engine.pollOnce()
    expect(jobOf("ses_report").phase).toBe("submitted")
    r.relay.postEvent = real
    await r.syncRelay()
    await engine.pollOnce()
    expect(jobOf("ses_report").phase).toBe("failed")
    expect(posted.at(-1)!.text).toMatch(/T3 doesn't offer a model/)
  }, 60_000)

  it("doesn't send a handoff cancelled while it was being prepared", async () => {
    const dir = newRepo("cancelled")
    sessionDir = () => dir
    briefReply = JSON.stringify({ title: "T", slug: "t", projectName: "P", task: "A task long enough to be a brief." })
    const before = launches.length
    try {
      const generate = engine as unknown as { opencode: { generate(s: string, p: string): Promise<string> } }
      const real = generate.opencode.generate
      generate.opencode.generate = async () => {
        await engine.cancel(jobOf("ses_cancelled").id)
        return briefReply!
      }
      await engine.handle("ses_cancelled", "/handoff never mind")
      generate.opencode.generate = real
      await engine.pollOnce()
      await runner.runOnce()
      expect(launches.length).toBe(before)
      expect(jobOf("ses_cancelled")).toMatchObject({ phase: "cancelled" })
      expect(jobOf("ses_cancelled").cancelUnsent).toBeUndefined()
    } finally {
      briefReply = null
      sessionDir = () => join(work, ".")
    }
  }, 60_000)

  it("keeps going when the relay missed that a job started and the agent has a question", async () => {
    const r = runner as unknown as { relay: any; t3: any; syncRelay(): Promise<number> }
    const real = { setStatus: r.relay.setStatus.bind(r.relay), pending: r.t3.pendingRequests, respond: r.t3.respond }
    let missed = false
    let answered: unknown
    r.relay.setStatus = async (id: string, status: string, code?: string) => {
      if (!missed) {
        missed = true
        throw new shared.RelayError("network error", 0)
      }
      return real.setStatus(id, status, code)
    }
    r.t3.pendingRequests = async () => (answered ? [] : ["q1"])
    r.t3.respond = async (_t: string, _id: string, answers: unknown) => void (answered = answers)
    fakeHooks.subagentPolls = 100_000
    try {
      writeFileSync(join(work, "question.txt"), "x\n")
      await engine.handle("ses_question", "/handoff ask me")
      let done = false
      const run = runner.runOnce().finally(() => (done = true))
      let replied = false
      while (!done) {
        await engine.pollOnce()
        const job = jobOf("ses_question")
        if (job.question && !replied) {
          replied = true
          await engine.reply(job.id, "blue")
        }
        if (answered) (fake as any).finishSubagents()
        await r.syncRelay()
        await new Promise((x) => setTimeout(x, 30))
      }
      await run
      await engine.pollOnce()
      expect(answered).toEqual({ answer: "blue" })
      expect(jobOf("ses_question").phase).toBe("applied")
    } finally {
      fakeHooks.subagentPolls = undefined
      r.relay.setStatus = real.setStatus
      r.t3.pendingRequests = real.pending
      r.t3.respond = real.respond
    }
  }, 60_000)
})
