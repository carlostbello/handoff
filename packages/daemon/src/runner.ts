// Processes handoff jobs: claim -> decrypt -> mirror repo -> T3 thread -> wait
// -> bundle agent commits -> encrypt -> upload. Each step is checkpointed in the
// local state file so a daemon restart (or host reboot) resumes where it left off.

import { appendFile, mkdir, readdir, rename, rm, stat, writeFile, readFile } from "node:fs/promises"
import { join } from "node:path"
import {
  PROTOCOL_VERSION,
  HostClient,
  RelayError,
  open,
  openJson,
  packContainer,
  seal,
  sealContext,
  sealJson,
  formatModelSpec,
  sha256Hex,
  ulid,
  unpackContainer,
  utf8,
  type EventKind,
  type ModelSelection,
  type DiagnosticPayload,
  type ErrorPayload,
  type ResendRequest,
  type DeliveryNotice,
  type InputRequestPayload,
  type InputSpec,
  type InputsManifest,
  type InputsReceipt,
  type JobRecord,
  type QuestionPayload,
  type RelayEvent,
  type ReplyPayload,
  type RequestManifest,
  type ResultManifest,
  type StatusPayload,
} from "@handoff/shared"
import { git, gitOk, revParse, commitList, slugify, GitError } from "@handoff/shared/git"
import { STATE_DIR, STATE_PATH, loadConfig, loadDevices, readJson, writeJsonAtomic, type DaemonConfig } from "./config.js"
import { ACTIVE_STATUSES, T3, T3AuthError, T3OutdatedError, T3ToolError, T3_WAIT_MAX_MS } from "./t3.js"

/** The subset of the T3 client the runner uses (lets tests substitute a fake). */
export type T3Like = Pick<
  T3,
  | "ensureProject"
  | "findLaunch"
  | "launch"
  | "wait"
  | "activeSubagents"
  | "lastUserMessage"
  | "send"
  | "configure"
  | "thread"
  | "finalAssistantText"
  | "pendingRequests"
  | "readPendingRequest"
  | "respond"
  | "interrupt"
  | "close"
> &
  Partial<Pick<T3, "catalog">>
import { buildFollowUpPrompt, buildPrompt, inputsGuide, isHandoffPrompt, type ContextFiles, type FollowUpCode, type InputsContext } from "./prompt.js"
import { describeResolution, describeSteps, resolveModels, searchTerms, type CatalogModel, type ResolvedModels } from "./models.js"
import { NOTE_PREFIX, combineNotes, deliveryNote, importInputs, parseBlocked, parseInputRequest, splitPayload, type ImportedInput } from "./inputs.js"

type Phase = "claimed" | "launched" | "collecting" | "uploaded" | "failed" | "cancelled"

interface LocalJob {
  id: string
  deviceId: string
  phase: Phase
  repoDir?: string
  branch?: string
  baseBranch?: string
  snapshot?: string
  projectId?: string
  threadId?: string
  threadTitle?: string
  startedAt: number
  /** Request ids already forwarded to the device. */
  askedRequests?: string[]
  /** The opencode session this job came from. */
  sessionId?: string
  /** The run that answers this job's latest message; unset means the thread's latest. */
  runId?: string
  /** How T3 says the work ended, and in which run. */
  resultRun?: { runId: string; status: string }
  /** Errors in a row on this step; the job keeps its place and tries again. */
  trouble?: { since: number; count: number; message: string; told?: boolean }
  /** The outcome still has to reach the relay (it was unreachable). */
  unreported?: { status: "failed" | "cancelled"; message?: string; code?: string }
  /** Inputs the agent asked the client for, from files in `<jobDir>/requests/`. */
  inputRequests?: InputRequestRecord[]
  /** Delivery jobs the client announced for this job; `claimed` once this host claimed one. */
  expectedDeliveries?: Array<{ id: string; claimed?: boolean }>
  /** Deliveries dealt with, so a repeated notice doesn't bring one back. */
  settledDeliveries?: string[]
  /** Messages for the agent, sent into the thread once it is idle. */
  notes?: string[]
  /** How many note messages were sent (for stable client request ids). */
  notesSent?: number
  /** How many of `notes` the message being sent holds, so a retry sends the same one. */
  notesSending?: number
  /** Answers from the client to the agent's questions, not passed to T3 yet. */
  replies?: ReplyPayload[]
  /** The client cancelled this job. */
  cancelRequested?: boolean
}

interface InputRequestRecord {
  requestId: string
  /** The request file's name in `<jobDir>/requests/`. */
  file: string
  inputs: InputSpec[]
  note?: string
  at: number
  /** Posted to the client and the file renamed to `.sent`. */
  sent?: boolean
  /** A delivery answered it (or failed in a way that ends it). */
  answered?: boolean
}

/**
 * One opencode session's conversation with one T3 thread. Follow-up handoffs
 * from that session continue the thread, and work done in the thread from T3
 * itself is sent back to the session.
 */
interface Conversation {
  deviceId: string
  sessionId: string
  repoKey: string
  repoDir: string
  projectId: string
  threadId: string
  threadTitle: string
  branch: string
  /** The newest commit of `branch` sent to the device. */
  deliveredHead: string
  /** The newest commit the device has confirmed having: every bundle builds on this one. */
  confirmedHead?: string
  /** Results sent and not confirmed yet, oldest first. */
  pending?: Array<{ jobId: string; head: string }>
  /** An update being sent; a retry reuses its id, so it can't arrive twice. */
  outgoing?: { id: string; runId: string | null }
  /** The device couldn't unpack a result: send the work again as job `id`, built on commits it has. */
  resend?: { id: string; have: string[]; replaces: string[] }
  /** The run whose answer the device was last sent. */
  lastRunId: string | null
  lastSummaryHash?: string
  /** The device's newest job in this conversation (a handoff or an update). */
  lastJobId: string
  /** A handoff job currently working in the thread. */
  activeJobId?: string
  /** Last activity reported to the client: the thread is working after a delivery. */
  remoteBusy?: boolean
  updatedAt: number
}

/** The host's folder and T3 project for one client repository. */
interface RepoHome {
  dir: string
  name: string
}

interface State {
  eventCursor: number
  jobs: Record<string, LocalJob>
  conversations: Record<string, Conversation>
  repos: Record<string, RepoHome>
}

const EMPTY_STATE = (): State => ({ eventCursor: 0, jobs: {}, conversations: {}, repos: {} })
/** Stop watching a conversation's thread after this long without activity. */
const CONVERSATION_TTL_MS = 14 * 24 * 60 * 60 * 1000
/** With the relay socket connected, poll the relay this often anyway in case a notification was lost. */
const RELAY_SAFETY_POLL_MS = 5 * 60 * 1000
/** How long the agent waits for material it asked the user's machine for before carrying on without it. */
const INPUT_WAIT_MS = 15 * 60 * 1000
/** Keep retrying a step this long before returning whatever there is. */
const GIVE_UP_MS = 12 * 60 * 60 * 1000
/** Warn the user when T3's login is about to run out. */
const LOGIN_WARNING_MS = 3 * 24 * 60 * 60 * 1000
/** Refusals that trying again can't change. */
const DEFINITE_CODES = ["protocol", "needs_full_bundle", "model_unavailable", "unpaired_device", "thread_busy"]
/** Phases in which this host still has work to do on a job. */
const OPEN_PHASES: readonly Phase[] = ["claimed", "launched", "collecting"]
/** Restart (via launchd) after the relay has been unreachable this long. */
const RELAY_RESTART_AFTER_MS = 20 * 60 * 1000

const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args)

export class Runner {
  private state: State = EMPTY_STATE()
  private active = new Map<string, Promise<void>>()
  private relay: HostClient
  private t3: T3Like
  private stopping = false
  private wake: (() => void) | null = null
  private socketOpen = false
  /** Exit for a restart after a long relay outage (the installed service; off in tests and `run --once`). */
  restartOnOutage = false
  private syncRequested = false

  private requestSync(): void {
    this.syncRequested = true
    this.wake?.()
  }
  /** Pause between checks while a thread is idle but its job can't finish yet. */
  pollMs = 5_000
  /** First pause after an error; it doubles up to five minutes. */
  retryMs = 5_000
  /** How long the agent waits for material from the client before carrying on without it. */
  inputWaitMs = INPUT_WAIT_MS
  constructor(
    private config: DaemonConfig,
    t3?: T3Like,
  ) {
    this.relay = new HostClient({
      url: config.relayUrl,
      token: config.hostToken,
      ...(config.relayHeaders ? { headers: config.relayHeaders } : {}),
    })
    this.t3 = t3 ?? new T3(config)
  }

  /** One full pass (events, queue, and every job it starts). Used by tests and `status`. */
  async runOnce(): Promise<void> {
    this.state = { ...EMPTY_STATE(), ...(await readJson<State>(STATE_PATH)) }
    for (;;) {
      const claimed = await this.syncRelay()
      while (this.active.size || this.retrying.size) await Promise.all([...this.active.values(), ...(this.retrying.size ? [new Promise((r) => setTimeout(r, 20))] : [])])
      if (!claimed) break
    }
    await this.pollConversations()
  }

  /** One write at a time, so an older snapshot can't land after a newer one. */
  private saving: Promise<void> = Promise.resolve()
  private save(): Promise<void> {
    const next = this.saving.then(() => writeJsonAtomic(STATE_PATH, this.state))
    this.saving = next.catch(() => {})
    return next
  }

  private async update(job: LocalJob, patch: Partial<LocalJob>): Promise<void> {
    Object.assign(job, patch)
    this.state.jobs[job.id] = job
    await this.save()
  }

  async start(): Promise<void> {
    this.state = { ...EMPTY_STATE(), ...(await readJson<State>(STATE_PATH)) }
    await this.relay.setHostKey(this.config.keys.publicKey)
    log(`handoff-daemon running; relay ${this.config.relayUrl}`)
    this.openSocket()

    // Resume interrupted jobs first.
    for (const job of Object.values(this.state.jobs)) {
      if (OPEN_PHASES.includes(job.phase)) this.spawn(job.id)
    }

    let lastSync = 0
    let lastRelayOk = Date.now()
    while (!this.stopping) {
      try {
        // The socket says when a job is queued or a client posts an event, so the relay is only
        // polled then, or every few minutes as a safety net (or every loop while the socket is down).
        if (this.syncRequested || !this.socketOpen || Date.now() - lastSync >= RELAY_SAFETY_POLL_MS) {
          this.syncRequested = false
          lastSync = Date.now()
          await this.syncRelay()
          lastRelayOk = Date.now()
        }
        await this.pollConversations()
      } catch (err) {
        log("poll error:", (err as Error).message)
        if (Date.now() - lastRelayOk > RELAY_RESTART_AFTER_MS && this.restartOnOutage) {
          // A long-running process can lose its network stack (sleep, network changes) while new
          // processes connect fine. launchd restarts the daemon; jobs resume from their checkpoints.
          log(`relay unreachable for ${Math.round((Date.now() - lastRelayOk) / 60_000)} minutes; restarting the daemon`)
          await this.t3.close().catch(() => {})
          process.exit(75)
        }
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 30_000)
        this.wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      this.wake = null
    }
  }

  async stop(): Promise<void> {
    this.stopping = true
    this.wake?.()
    await this.t3.close()
  }

  // ---------- notifications ----------

  private openSocket(): void {
    if (this.stopping) return
    let retry = 1000
    const connect = async () => {
      try {
        const ws = new WebSocket(await this.relay.socketUrl())
        let ping: ReturnType<typeof setInterval> | undefined
        ws.onopen = () => {
          retry = 1000
          this.socketOpen = true
          // Anything announced while disconnected was missed: catch up now.
          this.requestSync()
          ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("ping"), 30_000)
        }
        ws.onmessage = (m) => {
          if (String(m.data).includes('"job"') || String(m.data).includes('"event"')) this.requestSync()
        }
        ws.onclose = () => {
          this.socketOpen = false
          clearInterval(ping)
          if (!this.stopping) setTimeout(connect, (retry = Math.min(retry * 2, 60_000)))
        }
        ws.onerror = () => ws.close()
      } catch {
        if (!this.stopping) setTimeout(connect, (retry = Math.min(retry * 2, 60_000)))
      }
    }
    void connect()
  }

  // ---------- polling ----------

  /** Pick up `handoff-daemon config` changes without a restart. Keys and tokens stay as started. */
  private async reloadSettings(): Promise<void> {
    const fresh = await loadConfig().catch(() => null)
    if (!fresh) return
    const { relayUrl: _r, hostToken: _h, keys: _k, relayHeaders: _rh, t3: _t, ...settings } = fresh
    this.config = { ...this.config, ...settings }
  }

  private lastOrphanCheck = 0

  /** New client events, then claim queued jobs up to the concurrency limit. One relay request per page. */
  private async syncRelay(): Promise<number> {
    await this.reloadSettings()
    let queued: JobRecord[] = []
    for (;;) {
      const page = await this.relay.sync(this.state.eventCursor)
      queued = page.queued
      for (const ev of page.events) await this.handleEvent(ev)
      if (page.cursor === this.state.eventCursor) break
      this.state.eventCursor = page.cursor
      await this.save()
      if (page.events.length < 200) break
    }
    await this.reportOutcomes()
    // Deliveries are cheap and a running job is waiting on them: handle them now, outside the
    // concurrency limit (a full slot must not block the delivery its own job waits for).
    const expected = this.expectedDeliveries()
    for (const [id, { parent, claimed }] of expected) {
      const record = queued.find((j) => j.id === id)
      if (claimed || record) await this.processDelivery(parent, id, record)
    }
    // A claim whose answer got lost: the relay says it's ours, so it is never offered again.
    if (Date.now() - this.lastOrphanCheck >= RELAY_SAFETY_POLL_MS) {
      const orphans = (await this.relay.jobs("claimed")).filter((j) => !this.state.jobs[j.id])
      this.lastOrphanCheck = Date.now()
      for (const job of orphans) {
        const delivery = expected.get(job.id)
        if (delivery) {
          await this.update(delivery.parent, { expectedDeliveries: delivery.parent.expectedDeliveries!.map((d) => (d.id === job.id ? { ...d, claimed: true } : d)) })
          await this.processDelivery(delivery.parent, job.id, job)
          continue
        }
        log(`job ${job.id}: claimed earlier but never started; picking it up`)
        await this.update({ id: job.id, deviceId: job.deviceId, phase: "claimed", startedAt: Date.now() }, {})
        this.spawn(job.id)
      }
    }
    let claimedCount = 0
    for (const job of queued.reverse()) {
      if (this.active.size >= this.config.concurrency) break
      if (this.state.jobs[job.id] || expected.has(job.id)) continue
      const claimed = await this.relay.claim(job.id)
      if (!claimed) continue
      await this.update({ id: job.id, deviceId: job.deviceId, phase: "claimed", startedAt: Date.now() }, {})
      this.spawn(job.id)
      claimedCount++
    }
    return claimedCount
  }

  private async handleEvent(ev: RelayEvent): Promise<void> {
    if (ev.kind === "diag") return this.recordDiagnostic(ev)
    try {
      if (ev.kind === "reply" && ev.from === "device" && (await this.applyResend(ev))) return
      if (!this.state.jobs[ev.jobId]) return
      await this.applyEvent(ev)
    } catch (err) {
      log(`skipping unreadable event ${ev.seq} for job ${ev.jobId}:`, (err as Error).message)
    }
  }

  /** Public key pinned for a device at pairing. Re-read each time so newly paired devices work without a restart. */
  private async deviceKey(deviceId: string): Promise<string> {
    const device = (await loadDevices())[deviceId]
    if (!device) throw Object.assign(new Error(`device ${deviceId} is not paired with this host`), { code: "unpaired_device" })
    return device.publicKey
  }

  /** A problem a client ran into, reported so it can be diagnosed from this machine. */
  private async recordDiagnostic(ev: RelayEvent): Promise<void> {
    if (ev.from !== "device") return
    try {
      const d = await this.openEvent<DiagnosticPayload>(ev)
      const device = (await loadDevices())[ev.deviceId]?.name ?? ev.deviceId
      const line = `${new Date(d.at).toISOString()} ${device} ${d.client}${d.jobId ? ` job ${d.jobId}` : ""}: ${d.message.replace(/\s+/g, " ").slice(0, 2000)}`
      log(`client problem: ${line}`)
      await appendFile(join(STATE_DIR, "client-diagnostics.log"), `${line}\n`, { mode: 0o600 })
    } catch (err) {
      log(`unreadable client diagnostic ${ev.seq}:`, (err as Error).message)
    }
  }

  private catalog: { at: number; models: CatalogModel[] } | null = null

  /** What the names in a request mean right now. An unreachable catalog only costs the short names. */
  private async chooseModels(instructions: string, flag?: string): Promise<ResolvedModels> {
    if (!this.catalog || Date.now() - this.catalog.at > 10 * 60 * 1000) {
      const models = (await this.t3.catalog?.().catch(() => undefined)) ?? this.catalog?.models ?? []
      this.catalog = { at: Date.now(), models }
    }
    const models = [...this.catalog.models]
    for (const term of searchTerms(this.config, instructions, flag, models)) {
      const found = (await this.t3.catalog?.(term).catch(() => [])) ?? []
      models.push(...found.filter((f) => !models.some((m) => m.instanceId === f.instanceId && m.model === f.model)))
    }
    return resolveModels(this.config, instructions, flag, models)
  }

  /** The agent's open questions. Forwarding them is optional: if T3 can't list them, the job carries on. */
  private async pendingQuestions(threadId: string): Promise<string[]> {
    try {
      return await this.t3.pendingRequests(threadId)
    } catch (err) {
      if (err instanceof T3AuthError) throw err
      if (!this.questionsUnavailable) log(`can't check the agent's questions (continuing without): ${(err as Error).message}`)
      this.questionsUnavailable = true
      return []
    }
  }

  private questionsUnavailable = false

  private async openEvent<T>(ev: RelayEvent): Promise<T> {
    return openJson<T>(ev.payload, this.config.keys, await this.deviceKey(ev.deviceId), sealContext.event(ev.kind, ev.jobId))
  }

  private async sealEvent(job: LocalJob, kind: EventKind, payload: unknown): Promise<string> {
    return sealJson(payload, await this.deviceKey(job.deviceId), this.config.keys, sealContext.event(kind, job.id))
  }

  /**
   * The device couldn't unpack a result because it lacks commits the bundle builds on: send the
   * thread's work again, built only on commits it says it has.
   */
  private async applyResend(ev: RelayEvent): Promise<boolean> {
    const request = await this.openEvent<ResendRequest | ReplyPayload | DeliveryNotice>(ev)
    if (request.type !== "resend") return false
    const conversation = Object.values(this.state.conversations).find((c) => c.deviceId === ev.deviceId && c.threadId === request.threadId)
    if (!conversation) {
      log(`resend of ${ev.jobId}: the thread is no longer tracked`)
      return true
    }
    const have = request.have.filter((c) => /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(c)).slice(0, 50)
    conversation.resend = { id: ulid(), have, replaces: [...new Set([...(conversation.resend?.replaces ?? []), ev.jobId])] }
    await this.save()
    log(`conversation ${conversation.threadId}: the client lacks commits for ${ev.jobId}; sending it again`)
    return true
  }

  private async applyEvent(ev: RelayEvent): Promise<void> {
    if (ev.from !== "device" || ev.deviceId !== this.state.jobs[ev.jobId]?.deviceId) return
    if (ev.kind === "cancel") {
      await this.openEvent(ev)
      const job = this.state.jobs[ev.jobId]!
      if (!OPEN_PHASES.includes(job.phase)) return
      await this.update(job, { cancelRequested: true })
      if (job.threadId) await this.t3.interrupt(job.threadId, "Cancelled from client", `handoff-cancel-${ev.jobId}`).catch(() => {})
      // It may be between two attempts.
      this.spawn(job.id)
    } else if (ev.kind === "reply") {
      const reply = await this.openEvent<ReplyPayload | DeliveryNotice>(ev)
      if (reply.type === "inputs") {
        // Inputs are on their way in a separate job; claim it as soon as it is queued.
        const job = this.state.jobs[ev.jobId]!
        if (!/^[0-9A-Z]{26}$/.test(reply.deliveryJobId) || this.state.jobs[reply.deliveryJobId]) return
        if (job.settledDeliveries?.includes(reply.deliveryJobId)) return
        if (!job.expectedDeliveries?.some((d) => d.id === reply.deliveryJobId)) {
          await this.update(job, { expectedDeliveries: [...(job.expectedDeliveries ?? []), { id: reply.deliveryJobId }] })
        }
        this.requestSync()
        return
      }
      const job = this.state.jobs[ev.jobId]!
      await this.update(job, { replies: [...(job.replies ?? []), reply] })
    }
  }

  private expectedDeliveries(): Map<string, { parent: LocalJob; claimed: boolean }> {
    const out = new Map<string, { parent: LocalJob; claimed: boolean }>()
    for (const parent of Object.values(this.state.jobs)) {
      for (const d of parent.expectedDeliveries ?? []) out.set(d.id, { parent, claimed: !!d.claimed })
    }
    return out
  }

  // ---------- inputs ----------

  /**
   * A delivery job: inputs the client sent for `parent`. Claim it, import the inputs into the
   * parent's mirror and job folder, return a receipt, and queue a note for the agent.
   * `opened` is the request plaintext when it was already downloaded (a delivery claimed as a handoff).
   */
  private async processDelivery(parent: LocalJob, id: string, record?: JobRecord, opened?: Uint8Array): Promise<void> {
    // The handoff itself hasn't been unpacked yet: its material waits for that.
    if (!parent.repoDir && parent.phase === "claimed" && !opened) return
    const entry = () => parent.expectedDeliveries?.find((d) => d.id === id)
    let requestId: string | undefined
    try {
      if (record && record.deviceId !== parent.deviceId) throw new Error("delivery from another device")
      if (!opened && !entry()?.claimed) {
        if (!(await this.relay.claim(id))) return // not claimable (yet): a later sync retries
        await this.update(parent, { expectedDeliveries: (parent.expectedDeliveries ?? []).map((d) => (d.id === id ? { ...d, claimed: true } : d)) })
      }
      const deviceKey = await this.deviceKey(parent.deviceId)
      const plain = opened ?? (await open(await this.relay.downloadRequest(id), this.config.keys, deviceKey, sealContext.request(id)))
      const { header: manifest, payload } = unpackContainer<InputsManifest>(plain)
      if (manifest.v !== PROTOCOL_VERSION) throw new Error(`unsupported protocol v${manifest.v}`)
      if (manifest.kind !== "inputs" || manifest.jobId !== id) throw new Error("not an inputs delivery")
      if (manifest.parentJobId !== parent.id || manifest.deviceId !== parent.deviceId) throw new Error("delivery is for another job or device")
      requestId = manifest.requestId
      if (!parent.repoDir) throw new Error(`job ${parent.id} has no repository yet`)
      const delivered = Array.isArray(manifest.delivered) ? manifest.delivered : []
      const refused = Array.isArray(manifest.refused) ? manifest.refused : []
      const { lead, bundles } = splitPayload(payload, delivered)
      if (lead.length) throw new Error("unexpected data before the input bundles")
      const { imported, failed } = await importInputs({
        repoDir: parent.repoDir,
        jobDir: this.jobDir(parent.id),
        jobId: parent.id,
        items: delivered.map((input, i) => ({ input, bytes: bundles[i]! })),
      })
      const receipt: InputsReceipt = { v: PROTOCOL_VERSION, kind: "inputs-receipt", jobId: id, parentJobId: parent.id, imported: imported.map((i) => i.name) }
      await this.uploadResult(id, await seal(packContainer(receipt), deviceKey, this.config.keys, sealContext.result(id)))
      const note = deliveryNote({ inputsDir: join(this.jobDir(parent.id), "inputs"), imported, refused: [...refused, ...failed], ...(manifest.message ? { message: manifest.message } : {}) })
      await this.settleDelivery(parent, id, note, requestId, [...delivered.map((d) => d.name), ...refused.map((r) => r.name)])
      await this.notify(parent, imported.length ? `Received from the user's machine: ${imported.map((i) => i.name).join(", ")}` : "The user's machine sent no inputs")
      log(`job ${parent.id}: delivery ${id} imported (${imported.length} inputs, ${refused.length + failed.length} not sent)`)
    } catch (err) {
      // A relay hiccup: keep the delivery expected and try again on a later sync.
      if (err instanceof RelayError && err.retryable) return log(`delivery ${id}: ${err.message}; will retry`)
      const message = (err as Error).message
      log(`delivery ${id} for job ${parent.id} failed: ${message}`)
      try {
        const payload: ErrorPayload = { message, code: "delivery_failed" }
        await this.relay.postEvent(id, "error", await sealJson(payload, await this.deviceKey(parent.deviceId), this.config.keys, sealContext.event("error", id)))
        await this.relay.setStatus(id, "failed", "delivery_failed")
      } catch (e) {
        log(`delivery ${id}: could not report failure:`, (e as Error).message)
      }
      const note = `A delivery of inputs from the user's machine failed on this host: ${message}. Ask again (write a new request file) if you still need them.`
      await this.settleDelivery(parent, id, note, requestId, null)
    }
  }

  /**
   * End a delivery: drop it from the expected list, mark the request it answers, and queue the
   * note. Without a request id, a request is answered when the delivery covers all its names
   * (`names`), or, for a failed delivery (`names` null), every open request is.
   */
  private async settleDelivery(parent: LocalJob, id: string, note: string, requestId: string | undefined, names: string[] | null): Promise<void> {
    const answers = (r: InputRequestRecord) =>
      requestId ? r.requestId === requestId : names ? r.inputs.every((i) => names.includes(i.name)) : true
    await this.update(parent, {
      expectedDeliveries: (parent.expectedDeliveries ?? []).filter((d) => d.id !== id),
      settledDeliveries: [...(parent.settledDeliveries ?? []), id],
      inputRequests: (parent.inputRequests ?? []).map((r) => (!r.answered && answers(r) ? { ...r, answered: true } : r)),
      notes: [...(parent.notes ?? []), note],
    })
    // A job that already finished gets the note from pollConversations once its thread is idle.
    this.requestSync()
  }

  /** Request files the agent wrote: post each to the client as a question, once. */
  private async scanInputRequests(job: LocalJob): Promise<void> {
    const dir = join(this.jobDir(job.id), "requests")
    for (const r of job.inputRequests ?? []) if (!r.sent) await this.postInputRequest(job, r)
    const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".json")).sort()
    for (const file of files) {
      const path = join(dir, file)
      // Still recorded as unsent: posting failed and is retried above.
      if ((job.inputRequests ?? []).some((r) => r.file === file && !r.sent)) continue
      let parsed: ReturnType<typeof parseInputRequest>
      try {
        const text = await readFile(path, "utf8").catch(() => null)
        if (text === null) continue
        let raw: unknown
        try {
          raw = JSON.parse(text)
        } catch (err) {
          // Probably still being written.
          if (Date.now() - (await stat(path)).mtimeMs < 5000) continue
          throw new Error(`not valid JSON (${(err as Error).message})`)
        }
        parsed = parseInputRequest(raw)
      } catch (err) {
        await rename(path, `${path}.invalid`).catch(() => {})
        const note = `Your request for inputs \`${path}\` wasn't sent: ${(err as Error).message}. It was renamed to \`${file}.invalid\`; fix it and write it again as a new .json file.`
        await this.update(job, { notes: [...(job.notes ?? []), note] })
        continue
      }
      // Recorded before posting, so a restart re-posts it under the same id instead of losing it.
      const record: InputRequestRecord = { requestId: ulid(), file, inputs: parsed.inputs, ...(parsed.note ? { note: parsed.note } : {}), at: Date.now() }
      await this.update(job, { inputRequests: [...(job.inputRequests ?? []), record] })
      await this.postInputRequest(job, record)
    }
  }

  private async postInputRequest(job: LocalJob, record: InputRequestRecord): Promise<void> {
    try {
      const payload: InputRequestPayload = { type: "inputs", requestId: record.requestId, threadId: job.threadId, inputs: record.inputs, ...(record.note ? { note: record.note } : {}) }
      await this.relay.postEvent(job.id, "question", await this.sealEvent(job, "question", payload))
    } catch (err) {
      return log(`job ${job.id}: could not send input request ${record.requestId}:`, (err as Error).message)
    }
    const path = join(this.jobDir(job.id), "requests", record.file)
    await rename(path, `${path}.sent`).catch(() => {})
    await this.update(job, { inputRequests: (job.inputRequests ?? []).map((r) => (r.requestId === record.requestId ? { ...r, sent: true } : r)) })
    await this.notify(job, `The agent asked for: ${record.inputs.map((i) => i.name).join(", ")}`)
  }

  /** Send queued notes into the thread as one message; the caller makes sure the thread is idle. */
  private async sendNotes(job: LocalJob, threadId: string): Promise<void> {
    if (!job.notes?.length) return
    // Fixed before sending: a retry must repeat this message, not one with later notes added.
    if (!job.notesSending) await this.update(job, { notesSending: job.notes.length })
    const count = job.notesSending!
    const n = (job.notesSent ?? 0) + 1
    const runId = await this.t3.send(threadId, combineNotes(job.notes.slice(0, count)), `handoff-note-${job.id}-${n}`)
    // The job now waits for the run this message starts. Later notes go into the next message.
    await this.update(job, { runId, notes: job.notes.slice(count), notesSent: n, notesSending: undefined })
  }

  // ---------- job lifecycle ----------

  private spawn(jobId: string): void {
    if (this.active.has(jobId)) return
    const run = this.process(jobId)
      .catch((err) => log(`job ${jobId} crashed:`, err))
      .finally(() => {
        this.active.delete(jobId)
        // A slot is free: claim anything that queued up meanwhile.
        this.requestSync()
      })
    this.active.set(jobId, run)
  }

  /** Progress for the client; `announce` also shows it to the user right away. */
  private async notify(job: LocalJob, message: string, announce = false): Promise<void> {
    log(`job ${job.id}: ${message}`)
    try {
      const payload: StatusPayload = { message, ...(job.threadId ? { threadId: job.threadId } : {}), ...(announce ? { announce } : {}) }
      await this.relay.postEvent(job.id, "status", await this.sealEvent(job, "status", payload))
    } catch (err) {
      log(`job ${job.id}: could not send status:`, (err as Error).message)
    }
  }

  private async fail(job: LocalJob, message: string, code?: string): Promise<void> {
    log(`job ${job.id} failed: ${message}`)
    await this.update(job, { phase: "failed", trouble: undefined, unreported: { status: "failed", message, ...(code ? { code } : {}) } })
    await this.reportOutcomes()
  }

  private async cancel(job: LocalJob): Promise<void> {
    log(`job ${job.id} cancelled`)
    // The cancel may have arrived while the thread was being started.
    if (job.threadId) await this.t3.interrupt(job.threadId, "Cancelled from client", `handoff-cancel-${job.id}-end`).catch(() => {})
    await this.update(job, { phase: "cancelled", trouble: undefined, unreported: { status: "cancelled" } })
    // The cancelled run is not an update to send; later work in the thread is.
    const conversation = Object.values(this.state.conversations).find((c) => c.activeJobId === job.id)
    if (conversation) {
      conversation.activeJobId = undefined
      // Cancelled before its message was sent, whatever runs in the thread is earlier work, still wanted.
      const last = job.threadId ? await this.t3.wait(conversation.threadId, 10_000).catch(() => null) : null
      if (last?.runId) conversation.lastRunId = last.resultRun?.runId ?? last.runId
      await this.save()
    }
    await this.reportOutcomes()
  }

  /** Tell the relay and the client about ended jobs; one that can't be told yet is tried again on the next sync. */
  private async reportOutcomes(): Promise<void> {
    for (const job of Object.values(this.state.jobs)) {
      const outcome = job.unreported
      if (!outcome) continue
      try {
        // Unpaired devices get no event (there's no trusted key to encrypt to), only the status.
        if (outcome.status === "failed" && outcome.code !== "unpaired_device") {
          const payload: ErrorPayload = { message: outcome.message ?? "failed", ...(outcome.code ? { code: outcome.code } : {}) }
          await this.relay.postEvent(job.id, "error", await this.sealEvent(job, "error", payload))
        }
        await this.relay.setStatus(job.id, outcome.status, outcome.code)
      } catch (err) {
        log(`job ${job.id}: could not report that it ${outcome.status === "failed" ? "failed" : "was cancelled"}:`, (err as Error).message)
        // Anything but an outage won't change by asking again (the relay has already closed the job).
        if (err instanceof RelayError && err.retryable) return
      }
      await this.update(job, { unreported: undefined })
    }
  }

  private async process(jobId: string): Promise<void> {
    const job = this.state.jobs[jobId]!
    try {
      if (job.cancelRequested) return await this.cancel(job)
      if (job.phase === "claimed") await this.prepareAndLaunch(job)
      if (this.stopping) return
      if (job.cancelRequested) return await this.cancel(job)
      if (job.phase === "launched") await this.waitForThread(job)
      if (job.cancelRequested) return await this.cancel(job)
      if (job.phase === "collecting") await this.collectAndUpload(job)
      if (job.trouble) await this.update(job, { trouble: undefined })
    } catch (err) {
      if (this.stopping) return
      await this.handleTrouble(job, err as Error)
    }
  }

  /**
   * An error says something about this host's connections, not about the agent's work, so it doesn't
   * end the job: the step is tried again. A job only fails when it can't start (a refused request),
   * or when nothing worked for hours and there is nothing to return.
   */
  private async handleTrouble(job: LocalJob, err: Error): Promise<void> {
    const code = (err as { code?: unknown }).code
    const started = job.phase !== "claimed"
    const trouble = { since: job.trouble?.since ?? Date.now(), count: (job.trouble?.count ?? 0) + 1, message: err.message, told: job.trouble?.told }
    const connection = err instanceof T3AuthError || (err instanceof RelayError && err.retryable) || /fetch failed|ECONN|ETIMEDOUT|socket|T3 server not found/i.test(err.message)
    const lasted = Date.now() - trouble.since
    const definite = typeof code === "string" && DEFINITE_CODES.includes(code)
    if (!started && !connection && (definite || err instanceof T3OutdatedError || trouble.count >= 3)) {
      return this.fail(job, err.message, definite ? code : undefined)
    }
    const overdue = job.phase === "launched" && !connection && Date.now() > job.startedAt + this.config.jobTimeoutMinutes * 60_000
    if (threadGone(err) || lasted > GIVE_UP_MS || overdue) {
      if (!started || job.phase === "collecting") return this.fail(job, err.message)
      log(`job ${job.id}: ${err.message}; returning what the branch has`)
      await this.update(job, { phase: "collecting", resultRun: { runId: "", status: "unknown" }, trouble: undefined })
      return this.retry(job.id, 0)
    }
    await this.update(job, { trouble })
    log(`job ${job.id}: ${err.message}; trying again (attempt ${trouble.count})`)
    // Tell the user once, and only about trouble that lasts or needs them.
    if (!trouble.told && (err instanceof T3AuthError || trouble.count >= 3)) {
      const what = err instanceof T3AuthError ? `The host can't use T3: ${err.message}` : `The host hit a problem and keeps trying: ${err.message}`
      await this.update(job, { trouble: { ...trouble, told: true } })
      await this.notify(job, `${what}. The handoff continues when that's fixed.`, true)
    }
    this.retry(job.id, Math.min(5 * 60_000, this.retryMs * 2 ** Math.min(10, trouble.count - 1)))
  }

  private retry(jobId: string, ms: number): void {
    const soon = ms <= 30_000
    if (soon) this.retrying.add(jobId)
    setTimeout(() => {
      this.retrying.delete(jobId)
      if (!this.stopping) this.spawn(jobId)
    }, ms)
  }

  /** Jobs about to be tried again; a single pass (`runOnce`) waits for them. */
  private retrying = new Set<string>()

  private jobDir(id: string): string {
    return join(this.config.jobsDir, id)
  }

  /**
   * A delivery claimed as if it were a handoff (it was queued before its notice arrived):
   * never run it as a handoff; process it as the delivery it is.
   */
  private async redirectDelivery(job: LocalJob, plain: Uint8Array): Promise<void> {
    const { header } = unpackContainer<InputsManifest>(plain)
    const parent = this.state.jobs[header.parentJobId]
    if (!parent || parent.deviceId !== job.deviceId) throw new Error("inputs delivery for an unknown job")
    await this.update(job, { phase: "uploaded" })
    await rm(this.jobDir(job.id), { recursive: true, force: true })
    // Expected and already claimed, so a later sync retries it if this attempt hits a relay error.
    const others = (parent.expectedDeliveries ?? []).filter((d) => d.id !== job.id)
    await this.update(parent, { expectedDeliveries: [...others, { id: job.id, claimed: true }] })
    await this.processDelivery(parent, job.id, undefined, plain)
  }

  private async prepareAndLaunch(job: LocalJob): Promise<void> {
    const dir = this.jobDir(job.id)
    await mkdir(dir, { recursive: true, mode: 0o700 })

    // Fails unless the request was sealed by the device key pinned at pairing.
    const deviceKey = await this.deviceKey(job.deviceId)
    const sealed = await this.relay.downloadRequest(job.id)
    const plain = await open(sealed, this.config.keys, deviceKey, sealContext.request(job.id))
    const { header: manifest, payload } = unpackContainer<RequestManifest>(plain)
    if ((manifest as { kind?: string }).kind === "inputs") return this.redirectDelivery(job, plain)
    if (manifest.v !== PROTOCOL_VERSION) throw Object.assign(new Error(`unsupported protocol v${manifest.v}`), { code: "protocol" })
    if (manifest.jobId !== job.id || manifest.deviceId !== job.deviceId) throw new Error("manifest job or device mismatch")
    if (!/^refs\/handoff\/[0-9A-Z]{26}\/snapshot$/.test(manifest.repo.snapshotRef)) throw new Error("invalid snapshot ref")
    // Input bundles follow the snapshot bundle; the snapshot bundle is what's left in front.
    const delivered = manifest.inputs?.delivered ?? []
    const { lead: bundle, bundles: inputBundles } = splitPayload(payload, delivered)
    await mkdir(join(dir, "requests"), { recursive: true, mode: 0o700 })

    const bundlePath = join(dir, "request.bundle")
    await writeFile(bundlePath, bundle, { mode: 0o600 })
    // Context the agent reads on demand, instead of a giant first message.
    const files: ContextFiles = { transcript: join(dir, "transcript.md"), guide: join(dir, "inputs-guide.md") }
    await writeFile(files.transcript, manifest.session.transcript, { mode: 0o600 })
    if (manifest.brief) {
      files.brief = join(dir, "brief.md")
      await writeFile(files.brief, `# ${manifest.brief.title}\n\n${manifest.brief.task}\n`, { mode: 0o600 })
    }
    await writeFile(join(dir, "manifest.json"), JSON.stringify({ ...manifest, session: { ...manifest.session, transcript: "(see context.md)" } }, null, 2))

    // One folder per client repository, registered once as a T3 project.
    const repoKey = `${job.deviceId}:${manifest.repo.id}`
    const home = await this.repoHome(repoKey, manifest)
    const repoDir = home.dir
    await mkdir(repoDir, { recursive: true })
    if (!(await gitOk(["rev-parse", "--git-dir"], { cwd: repoDir }))) {
      await git(["init", "--initial-branch=handoff-mirror"], { cwd: repoDir })
      await git(["config", "gc.auto", "0"], { cwd: repoDir })
    }

    await this.notify(job, "Host received the handoff; unpacking repository")
    const baseBranch = `handoff-base/${job.id}`
    const needsFull = () => Object.assign(new Error("Host is missing the base commit for an incremental bundle"), { code: "needs_full_bundle" })
    if (bundle.length === 0) {
      // The client sends no bundle when nothing changed since what the host last had.
      if (!(await gitOk(["cat-file", "-e", `${manifest.repo.snapshot}^{commit}`], { cwd: repoDir }))) throw needsFull()
      await git(["update-ref", `refs/heads/${baseBranch}`, manifest.repo.snapshot], { cwd: repoDir })
    } else {
      try {
        await git(["fetch", "--no-tags", bundlePath, `+${manifest.repo.snapshotRef}:refs/heads/${baseBranch}`], { cwd: repoDir })
      } catch (err) {
        if (err instanceof GitError && /prerequisite|missing|not a valid|did not send all necessary objects|lacks/i.test(err.stderr)) throw needsFull()
        throw err
      }
    }
    const snapshot = await revParse(repoDir, baseBranch)
    if (snapshot !== manifest.repo.snapshot) throw new Error(`snapshot mismatch: got ${snapshot}, expected ${manifest.repo.snapshot}`)
    await this.update(job, { repoDir })
    if (job.expectedDeliveries?.length) this.requestSync()

    // Extra material the brief asked for. One that can't be imported is reported to the agent, not fatal.
    let imported: ImportedInput[] = []
    let refused = manifest.inputs?.refused ?? []
    if (delivered.length) {
      const res = await importInputs({ repoDir, jobDir: dir, jobId: job.id, items: delivered.map((input, i) => ({ input, bytes: inputBundles[i]! })) })
      imported = res.imported
      refused = [...refused, ...res.failed]
    }
    const inputs: InputsContext = {
      jobId: job.id,
      requestsDir: join(dir, "requests"),
      inputsDir: join(dir, "inputs"),
      imported,
      refused,
      skipped: (manifest.skipped ?? []).filter((f) => typeof f === "string"),
    }

    await writeFile(files.guide, inputsGuide(inputs), { mode: 0o600 })

    // Keep the mirror's own checkout on the latest snapshot so T3 sees a valid repo.
    const dirty = (await git(["status", "--porcelain"], { cwd: repoDir })).trim()
    if (!dirty) await git(["checkout", "-q", "-B", "handoff-mirror", snapshot], { cwd: repoDir }).catch(() => {})

    const project = await this.t3.ensureProject(repoDir, home.name)
    // Model choice: --model, else a model named in the request, else the host default.
    const models = await this.chooseModels(manifest.instructions, manifest.options.model)

    // A follow-up from the same opencode session continues that session's thread.
    const conversationKey = `${job.deviceId}:${manifest.session.id}`
    const conversation = this.state.conversations[conversationKey]
    if (conversation && conversation.repoKey === repoKey && (await this.canContinue(conversation))) {
      await this.update(job, { repoDir, baseBranch, branch: conversation.branch, snapshot, projectId: project.id, threadTitle: conversation.threadTitle, sessionId: manifest.session.id })
      await this.continueConversation(job, conversation, manifest, snapshot, files, models, inputs)
      return
    }

    const title = manifest.brief?.title || manifest.instructions || manifest.session.title || manifest.repo.name
    const branch = `${this.config.branchPrefix}${slugify(manifest.brief?.slug || manifest.instructions || manifest.session.title || "task", 32)}-${job.id.slice(-6).toLowerCase()}`
    const threadTitle = `Handoff: ${title.split("\n")[0]!.slice(0, 60)} [${job.id.slice(-6)}]`
    await this.update(job, { repoDir, baseBranch, branch, snapshot, projectId: project.id, threadTitle, sessionId: manifest.session.id })

    // A crash between launch and the checkpoint below must not create a duplicate thread.
    const requestId = `handoff-${job.id}`
    let threadId = await this.t3.findLaunch(project.id, requestId, threadTitle)
    if (!threadId && job.cancelRequested) return
    if (!threadId) {
      const model = models.lead
      const message = buildPrompt({
        manifest,
        branch,
        files,
        models,
        instructions: this.config.instructions,
        excerptChars: this.config.promptTranscriptChars,
        inputs,
      })
      threadId = await this.t3.launch({
        projectId: project.id,
        clientRequestId: requestId,
        title: threadTitle,
        message,
        runtimeMode: this.config.runtimeMode,
        interactionMode: this.config.interactionMode,
        // Without a model selection T3 uses the project's default model.
        ...(model ? { modelSelection: toT3Model(model) } : {}),
        workspaceStrategy: { type: "worktree", baseRef: baseBranch, branch, startFromOrigin: false },
      })
    }
    await this.update(job, { threadId, phase: "launched" })
    // The session moves on to this thread. Work still going on in its previous one keeps being
    // followed, so results that finish later still arrive.
    if (conversation && conversation.threadId !== threadId) this.state.conversations[`${conversationKey}:${conversation.threadId}`] = conversation
    this.state.conversations[conversationKey] = {
      deviceId: job.deviceId,
      sessionId: manifest.session.id,
      repoKey,
      repoDir,
      projectId: project.id,
      threadId,
      threadTitle,
      branch,
      deliveredHead: snapshot,
      confirmedHead: snapshot,
      lastRunId: null,
      lastJobId: job.id,
      activeJobId: job.id,
      updatedAt: Date.now(),
    }
    await this.save()
    await this.announceStart(job, `T3 is working on it in a new thread, on branch ${branch}. ${describeResolution(models)}`)
  }

  /** The handoff has reached T3: from here on the client shows it as received. */
  private async announceStart(job: LocalJob, message: string): Promise<void> {
    await this.showStatus(job, "running")
    await this.notify(job, `Received. ${message}${this.loginWarning()}`, true)
  }

  /** The relay's status is for display; the work goes on whether or not it can be updated. */
  private async showStatus(job: LocalJob, status: "running" | "needs_input"): Promise<void> {
    await this.relay.setStatus(job.id, status).catch((err: Error) => log(`job ${job.id}: could not set the relay's status to ${status}: ${err.message}`))
  }

  private loginWarning(): string {
    const left = (this.config.t3.tokenExpiresAt ?? Infinity) - Date.now()
    if (left > LOGIN_WARNING_MS) return ""
    return ` The host's T3 login ${left > 0 ? `expires ${new Date(Date.now() + left).toLocaleString()}` : "has expired"}: run \`handoff-daemon login\` there.`
  }

  /**
   * The folder and T3 project name for a client repository: `<reposDir>/<name>`,
   * named after the project name the client's model suggested (or the repository).
   */
  private async repoHome(repoKey: string, manifest: RequestManifest): Promise<RepoHome> {
    const known = this.state.repos[repoKey]
    if (known) return known
    const name = manifest.brief?.projectName?.trim() || manifest.repo.name
    // Folders from before named project folders: keep using them.
    const legacyName = `${slugify(manifest.repo.name, 30)}-${manifest.repo.id.slice(0, 8)}`
    for (const legacy of [join(this.config.reposDir, legacyName), join(this.config.reposDir, "repos", legacyName)]) {
      if (await gitOk(["rev-parse", "--git-dir"], { cwd: legacy })) return this.saveRepoHome(repoKey, { dir: legacy, name })
    }
    const base = slugify(name, 40) || "project"
    const taken = new Set(Object.values(this.state.repos).map((r) => r.dir))
    for (let n = 1; ; n++) {
      const dir = join(this.config.reposDir, n === 1 ? base : `${base}-${n}`)
      if (!taken.has(dir) && !(await pathExists(dir))) return this.saveRepoHome(repoKey, { dir, name })
    }
  }

  private async saveRepoHome(repoKey: string, home: RepoHome): Promise<RepoHome> {
    this.state.repos[repoKey] = home
    await this.save()
    return home
  }

  /** The thread can take a follow-up as long as it and its worktree still exist. */
  private async canContinue(conversation: Conversation): Promise<boolean> {
    // Not finding out is not the same as "gone": let the error retry the job.
    const thread = await this.t3.thread(conversation.threadId).catch((err: unknown) => {
      if (threadGone(err)) return null
      throw err
    })
    if (!thread?.worktreePath || !(await pathExists(thread.worktreePath))) return false
    return (await revParse(conversation.repoDir, `refs/heads/${conversation.branch}`)) !== null
  }

  /** Send a follow-up into an existing thread, on top of the client's latest snapshot. */
  private async continueConversation(
    job: LocalJob,
    conversation: Conversation,
    manifest: RequestManifest,
    snapshot: string,
    files: ContextFiles,
    models: ResolvedModels,
    inputs: InputsContext,
  ): Promise<void> {
    conversation.activeJobId = job.id
    conversation.updatedAt = Date.now()
    await this.save()
    await this.waitUntilIdle(job, conversation)
    if (job.cancelRequested || this.stopping) return
    const thread = await this.t3.thread(conversation.threadId)
    const worktree = thread.worktreePath!
    await this.commitLeftovers(worktree)
    const code = await this.updateBranch(job, conversation, manifest, worktree, snapshot)
    const lead = await this.leadForFollowUp(conversation, thread, models)
    const message = buildFollowUpPrompt({ manifest, branch: conversation.branch, files, models, inputs, code })
    const runId = await this.t3.send(conversation.threadId, message, `handoff-${job.id}`)
    await this.update(job, { threadId: conversation.threadId, runId, phase: "launched" })
    await this.announceStart(job, `T3 is working on it in this session's thread, "${conversation.threadTitle}". ${lead}`)
  }

  /**
   * Bring the thread's checkout in line with what the client just sent. If the two went different
   * ways (the last result wasn't taken, or history was rewritten), the thread carries on from the
   * client's code on a new branch; its earlier commits stay on the old one.
   */
  private async updateBranch(job: LocalJob, conversation: Conversation, manifest: RequestManifest, worktree: string, snapshot: string): Promise<FollowUpCode> {
    const isAncestor = (a: string, b: string) => gitOk(["merge-base", "--is-ancestor", a, b], { cwd: worktree })
    const tip = (await revParse(worktree, "HEAD"))!
    // The user or the agent may have switched branches in this worktree: go by what is checked out.
    const current = await git(["symbolic-ref", "--short", "-q", "HEAD"], { cwd: worktree }).catch(() => "")
    let code: FollowUpCode
    if (current === conversation.branch && (await isAncestor(snapshot, tip))) {
      code = "unchanged"
    } else if (current === conversation.branch && (await isAncestor(tip, snapshot))) {
      await git(["merge", "--ff-only", "-q", snapshot], { cwd: worktree })
      code = "updated"
    } else {
      const branch = `${this.config.branchPrefix}${slugify(manifest.brief?.slug || manifest.instructions || "follow-up", 32)}-${job.id.slice(-6).toLowerCase()}`
      // A retry of this step finds the branch it made the first time.
      const made = (await revParse(worktree, `refs/heads/${branch}`)) !== null
      if (current !== branch) await git(["checkout", "-q", ...(made ? [branch] : ["-b", branch, snapshot])], { cwd: worktree })
      code = { movedFrom: conversation.branch }
      conversation.branch = branch
    }
    await this.update(job, { branch: conversation.branch })
    return code
  }

  /**
   * A follow-up keeps the thread's model unless the user chose one (--model or by
   * name). Then the thread switches to it, if T3 allows that mid-thread.
   */
  private async leadForFollowUp(
    conversation: Conversation,
    thread: { providerInstanceId?: string | null; model?: string | null },
    models: ResolvedModels,
  ): Promise<string> {
    const current = thread.providerInstanceId && thread.model ? `${thread.providerInstanceId}/${thread.model}` : "the thread's model"
    const steps = describeSteps(models)
    const chosen = models.leadSource !== "default" ? models.lead : null
    if (!chosen || (chosen.instanceId === thread.providerInstanceId && chosen.model === thread.model)) {
      return `Lead model: ${current} (this thread's).${steps}`
    }
    try {
      await this.t3.configure(conversation.threadId, toT3Model(chosen))
      return `Lead model: ${formatModelSpec(chosen)} (switched from ${current}).${steps}`
    } catch (err) {
      log(`thread ${conversation.threadId}: couldn't switch model: ${(err as Error).message}`)
      // Still reachable as a subagent.
      models.mentioned.unshift({ selection: chosen, mentionedAs: [formatModelSpec(chosen)] })
      return `Lead model: ${current}; T3 couldn't switch this thread to ${formatModelSpec(chosen)}, so the agent can only use it as a subagent.${steps}`
    }
  }

  /** Wait for the thread (and its subagents) to finish whatever it is doing before changing its branch. */
  private async waitUntilIdle(job: LocalJob, conversation: Conversation): Promise<void> {
    const deadline = job.startedAt + this.config.jobTimeoutMinutes * 60 * 1000
    for (let told = false; ; ) {
      const state = await this.t3.wait(conversation.threadId, told ? T3_WAIT_MAX_MS : 1)
      if (!state.timedOut || job.cancelRequested || this.stopping) return
      if (Date.now() > deadline) throw Object.assign(new Error("the conversation's T3 thread stayed busy until the job timed out"), { code: "thread_busy" })
      if (!told) await this.notify(job, "The T3 thread is still working; the follow-up will start when it finishes")
      told = true
    }
  }

  private async commitLeftovers(worktree: string, message = "handoff: uncommitted changes left by the agent"): Promise<void> {
    const status = await git(["status", "--porcelain"], { cwd: worktree }).catch(() => "")
    if (!status.trim()) return
    await git(["add", "-A"], { cwd: worktree })
    // The repository's hooks and signing are for the user's commits; they could refuse this one.
    await git(["-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", message], {
      cwd: worktree,
      env: { GIT_AUTHOR_NAME: "handoff", GIT_AUTHOR_EMAIL: "handoff@localhost", GIT_COMMITTER_NAME: "handoff", GIT_COMMITTER_EMAIL: "handoff@localhost" },
    })
  }

  /**
   * The newest commit of the thread's work. An agent that switched to another branch on top of this
   * one still gets its commits returned.
   */
  private async branchHead(repoDir: string, branch: string, worktree: string | null): Promise<string | null> {
    const ref = `refs/heads/${branch}`
    const head = await revParse(repoDir, ref)
    const checkedOut = worktree ? await revParse(worktree, "HEAD") : null
    if (!head || !checkedOut || checkedOut === head || !(await gitOk(["merge-base", "--is-ancestor", head, checkedOut], { cwd: repoDir }))) return head
    await git(["update-ref", ref, checkedOut, head], { cwd: repoDir })
    return checkedOut
  }

  /** Follow the thread until T3 says its work has settled, passing questions and material along. */
  private async waitForThread(job: LocalJob): Promise<void> {
    const threadId = job.threadId!
    const deadline = job.startedAt + this.config.jobTimeoutMinutes * 60 * 1000
    let needsInput = false
    let waitingOn = ""
    for (let passes = 0; ; passes++) {
      if (this.stopping || job.cancelRequested) return
      // Only a whole pass without an error ends a run of trouble.
      if (passes && job.trouble) await this.update(job, { trouble: undefined })
      const res = await this.t3.wait(threadId, T3_WAIT_MAX_MS, job.runId)
      await this.scanInputRequests(job)
      const leadIdle = res.runId !== null && !ACTIVE_STATUSES.includes(res.status)
      // Inputs the agent asked for and the user's machine hasn't sent yet.
      const awaited = (job.inputRequests ?? []).filter((r) => !r.answered).flatMap((r) => r.inputs.map((i) => i.name))
      if (leadIdle && job.notes?.length) {
        // Deliver what arrived meanwhile (inputs, request errors); it starts a new run.
        await this.sendNotes(job, threadId)
        waitingOn = ""
        continue
      } else if (res.resultRun && !awaited.length && !job.expectedDeliveries?.length) {
        if (res.resultRun.status !== "completed") await this.notify(job, `T3 run ended with status ${res.resultRun.status}; collecting partial results`)
        await this.update(job, { resultRun: res.resultRun })
        break
      } else if (res.resultRun) {
        const names = awaited.length ? awaited.join(", ") : "inputs"
        const stale = (job.inputRequests ?? []).filter((r) => r.sent && !r.answered && Date.now() - r.at >= this.inputWaitMs)
        if (stale.length && !job.expectedDeliveries?.length) {
          // The user's machine never answered (offline, an older plugin, or waiting on someone's approval).
          // Don't hold the thread for the job's whole timeout: let the agent finish without it or say it's blocked.
          const missing = stale.flatMap((r) => r.inputs.map((i) => `\`${i.name}\``)).join(", ")
          const note = `The user's machine hasn't sent ${missing} after ${Math.max(1, Math.round(this.inputWaitMs / 60_000))} minutes. Don't wait for it: finish what you can without it, commit, and if the task can't be completed, end your final message with a line starting \`BLOCKED:\` that says exactly what's needed.`
          await this.update(job, {
            inputRequests: (job.inputRequests ?? []).map((r) => (stale.includes(r) ? { ...r, answered: true } : r)),
            notes: [...(job.notes ?? []), note],
          })
          await this.notify(job, `No answer from this machine for ${missing}; the agent will continue without it`, true)
          waitingOn = ""
          continue
        }
        if (`inputs:${names}` !== waitingOn) await this.notify(job, `Waiting for the user's machine to send: ${names}`)
        waitingOn = `inputs:${names}`
        await new Promise((r) => setTimeout(r, this.pollMs))
      } else if (leadIdle) {
        // The lead's turn is over, but work it started is still going.
        const names = await this.busySubagents(job.projectId!, threadId)
        if (names && names !== waitingOn) await this.notify(job, `Waiting on subagents: ${names}`)
        waitingOn = names
      } else if (!res.timedOut) {
        // No run yet: the thread is still being set up.
        await new Promise((r) => setTimeout(r, this.pollMs))
      }

      // Forward questions; deliver replies.
      const pending = await this.pendingQuestions(threadId)
      const asked = new Set(job.askedRequests ?? [])
      for (const requestId of pending) {
        if (asked.has(requestId)) continue
        const question = await this.t3.readPendingRequest(threadId, requestId)
        const payload: QuestionPayload = { requestId, threadId, question }
        try {
          await this.relay.postEvent(job.id, "question", await this.sealEvent(job, "question", payload))
        } catch (err) {
          if (!(err instanceof RelayError) || err.retryable) throw err
          // The relay won't take it (e.g. too large), now or later.
          log(`job ${job.id}: question ${requestId} can't be forwarded: ${err.message}`)
          await this.notify(job, "The agent asked a question that can't be shown here; answer it in T3", true)
        }
        asked.add(requestId)
        await this.update(job, { askedRequests: [...asked] })
      }
      if (pending.length && !needsInput) {
        await this.showStatus(job, "running") // in case the relay missed that it started
        await this.showStatus(job, "needs_input")
        needsInput = true
      }
      for (const reply of [...(job.replies ?? [])]) {
        if (pending.includes(reply.requestId)) {
          try {
            await this.t3.respond(threadId, reply.requestId, reply.answers)
          } catch (err) {
            if (!(err instanceof T3ToolError)) throw err
            await this.notify(job, `T3 didn't accept the answer: ${err.message}. Answer it in T3 instead`, true)
          }
        }
        await this.update(job, { replies: job.replies!.filter((r) => r !== reply) })
      }
      if (needsInput && (await this.pendingQuestions(threadId)).length === 0) {
        await this.showStatus(job, "running")
        needsInput = false
      }

      if (Date.now() > deadline) {
        await this.t3.interrupt(threadId, "handoff job timed out", `handoff-timeout-${job.id}`).catch(() => {})
        await this.notify(job, `Timed out after ${this.config.jobTimeoutMinutes} minutes; collecting partial results`)
        await this.update(job, { resultRun: { runId: res.runId ?? "", status: "timed_out" } })
        break
      }
    }
    if (needsInput) await this.showStatus(job, "running")
    await this.update(job, { phase: "collecting" })
  }

  /** Names of the subagents a thread waits on, for progress messages only. */
  private async busySubagents(projectId: string, threadId: string): Promise<string> {
    const busy = await this.t3.activeSubagents(projectId, threadId).catch(() => [])
    return busy.map((b) => b.title).sort().join(", ")
  }

  /** The commits on `head` that `from` doesn't have. After a history rewrite, commits with the same changes don't count. */
  private async newCommits(repoDir: string, from: string, head: string): Promise<ResultManifest["commits"]> {
    if (await gitOk(["merge-base", "--is-ancestor", from, head], { cwd: repoDir })) return commitList(repoDir, `${from}..${head}`)
    const own = new Set((await git(["rev-list", "--cherry-pick", "--right-only", "--no-merges", `${from}...${head}`], { cwd: repoDir })).split("\n").filter(Boolean))
    return (await commitList(repoDir, `${from}..${head}`)).filter((c) => own.has(c.sha))
  }

  /** Bundle `branch`, needing nothing beyond `have` on the other side. */
  private async bundle(repoDir: string, branch: string, have: string[], path: string): Promise<Uint8Array> {
    const known: string[] = []
    for (const commit of new Set(have)) {
      // Git refuses a bundle with nothing in it, so a commit that already has everything can't be a base.
      const all = await gitOk(["merge-base", "--is-ancestor", `refs/heads/${branch}`, commit], { cwd: repoDir })
      if (!all && (await revParse(repoDir, commit))) known.push(`^${commit}`)
    }
    await git(["bundle", "create", path, `refs/heads/${branch}`, ...known], { cwd: repoDir })
    return readFile(path)
  }

  /** Upload a result. An answer that got lost must not turn a finished job into a failed one. */
  private async uploadResult(id: string, sealed: Uint8Array): Promise<void> {
    try {
      await this.relay.uploadResult(id, sealed)
    } catch (err) {
      const there = await this.uploadedResults().catch(() => null)
      if (!there?.has(id)) throw err
      log(`job ${id}: the relay already has this result`)
    }
  }

  /** Results the relay holds: `true` once the device has confirmed receiving them. */
  private async uploadedResults(): Promise<Map<string, boolean>> {
    const [done, delivered] = await Promise.all([this.relay.jobs("done"), this.relay.jobs("delivered")])
    return new Map([...done.map((j) => [j.id, false] as const), ...delivered.map((j) => [j.id, true] as const)])
  }

  private async collectAndUpload(job: LocalJob): Promise<void> {
    const repoDir = job.repoDir!
    const branch = job.branch!
    const snapshot = job.snapshot!
    // Without T3 (it lost the thread, or hasn't answered for hours) the commits still go back.
    const unreachable = job.resultRun?.status === "unknown"
    const thread = await this.t3.thread(job.threadId!).catch((err: unknown) => {
      if (unreachable) return null
      throw err
    })

    // Commit anything the agent left uncommitted in its worktree.
    const worktree = thread?.worktreePath ?? (await findWorktree(repoDir, branch))
    if (worktree) await this.commitLeftovers(worktree)

    const head = await this.branchHead(repoDir, branch, worktree)
    const commits = head ? await this.newCommits(repoDir, snapshot, head) : []
    const diffstat = head && commits.length ? await git(["diff", "--stat", snapshot, head], { cwd: repoDir }) : ""
    const bundle = head && commits.length ? await this.bundle(repoDir, branch, [snapshot], join(this.jobDir(job.id), "result.bundle")) : new Uint8Array()

    const text = await this.t3.finalAssistantText(job.threadId!).catch((err: unknown) => {
      if (unreachable) return "(The host lost contact with this T3 thread, so there is no final message. These are the commits on its branch.)"
      throw err
    })
    const summary = text || "(The agent finished without a final message.)"
    // The agent says what it lacks, so the client's agent can send it with a follow-up.
    const missing = parseBlocked(summary)
    const sentHead = commits.length && head ? head : snapshot
    const manifest: ResultManifest = {
      v: PROTOCOL_VERSION,
      jobId: job.id,
      origin: "handoff",
      sessionId: job.sessionId ?? "",
      // How the run ended, not whether it left commits: partial work is not success.
      outcome: missing !== null ? "blocked" : (job.resultRun?.status ?? "completed") === "completed" ? "succeeded" : "failed",
      ...(missing !== null ? { missing } : {}),
      branch,
      head: commits.length ? head : null,
      snapshot,
      base: snapshot,
      commits,
      diffstat,
      summary,
      t3: { projectId: job.projectId!, threadId: job.threadId!, threadTitle: job.threadTitle ?? "" },
      // The newest commit the host holds; the next bundle can be incremental against it.
      knownCommit: sentHead,
    }
    const sealed = await seal(packContainer(manifest, bundle), await this.deviceKey(job.deviceId), this.config.keys, sealContext.result(job.id))
    await this.uploadResult(job.id, sealed)
    const conversation = Object.values(this.state.conversations).find((c) => c.activeJobId === job.id)
    if (conversation) {
      // Later runs started from T3 are sent as updates.
      Object.assign(conversation, {
        deliveredHead: sentHead,
        confirmedHead: snapshot,
        pending: [{ jobId: job.id, head: sentHead }],
        lastRunId: job.resultRun?.runId ?? null,
        lastSummaryHash: await sha256Hex(utf8(summary)),
        lastJobId: job.id,
        activeJobId: undefined,
        remoteBusy: false,
        updatedAt: Date.now(),
      })
    }
    await this.update(job, { phase: "uploaded" })
    log(`job ${job.id}: result uploaded (${commits.length} commits, ${sealed.length} bytes); waiting for the client to confirm it`)
    await rm(join(this.jobDir(job.id), "request.bundle"), { force: true })
    await rm(join(this.jobDir(job.id), "result.bundle"), { force: true })
  }

  // ---------- updates from T3 ----------

  /**
   * Work done in a conversation's thread from T3 itself (the user replied to the
   * agent in T3 Code or T3 Connect) goes back to the client's opencode session
   * once the round finishes.
   */
  async pollConversations(): Promise<void> {
    const paired = await loadDevices()
    for (const [key, conversation] of Object.entries(this.state.conversations)) {
      try {
        if (!paired[conversation.deviceId]) {
          // The client was revoked: nothing to send it any more.
          delete this.state.conversations[key]
          await this.save()
          continue
        }
        const active = conversation.activeJobId ? this.state.jobs[conversation.activeJobId] : undefined
        if (active && OPEN_PHASES.includes(active.phase)) continue
        if (Date.now() - conversation.updatedAt > CONVERSATION_TTL_MS) {
          delete this.state.conversations[key]
          await this.save()
          continue
        }
        const state = await this.t3.wait(conversation.threadId, 1)
        const busy = state.timedOut
        await this.signalActivity(conversation, busy, busy && !ACTIVE_STATUSES.includes(state.status))
        if (busy) continue
        // Inputs delivered after the job finished: hand them to the agent now that the thread is idle.
        const noted = Object.values(this.state.jobs).find((j) => j.threadId === conversation.threadId && j.notes?.length && !OPEN_PHASES.includes(j.phase))
        if (noted) {
          await this.sendNotes(noted, conversation.threadId)
          continue
        }
        const resend = conversation.resend
        const run = state.resultRun
        if (!resend && (!run || run.runId === conversation.lastRunId)) continue
        const thread = await this.t3.thread(conversation.threadId)
        await this.pushUpdate(conversation, thread.worktreePath, run ?? null, resend)
      } catch (err) {
        log(`conversation ${conversation.threadId}: ${(err as Error).message}`)
      }
    }
  }

  /**
   * Tell the client when a thread it already has results from starts or stops working again
   * (the user replied in T3, or a subagent is still finishing). One event per change.
   */
  private async signalActivity(conversation: Conversation, busy: boolean, onSubagents: boolean): Promise<void> {
    if (busy === (conversation.remoteBusy ?? false)) return
    conversation.remoteBusy = busy
    await this.save()
    const names = onSubagents ? await this.busySubagents(conversation.projectId, conversation.threadId) : ""
    const message = !busy ? "T3 stopped working" : names ? `T3 is still working: ${names}` : "T3 is working in the thread"
    try {
      const payload: StatusPayload = { message, threadId: conversation.threadId, activity: busy ? "busy" : "idle" }
      const sealed = await sealJson(payload, await this.deviceKey(conversation.deviceId), this.config.keys, sealContext.event("status", conversation.lastJobId))
      await this.relay.postEvent(conversation.lastJobId, "status", sealed)
    } catch (err) {
      log(`conversation ${conversation.threadId}: could not send activity:`, (err as Error).message)
    }
  }

  /** Drop results the device has confirmed; what's left tells which commits it may not have. */
  private async confirmDeliveries(conversation: Conversation): Promise<string> {
    if (!conversation.confirmedHead) {
      // From before confirmations were tracked: the device certainly has what it sent itself.
      const sent = Object.values(this.state.jobs).filter((j) => j.threadId === conversation.threadId && j.snapshot).sort((a, b) => a.startedAt - b.startedAt).at(-1)
      conversation.confirmedHead = sent?.snapshot ?? conversation.deliveredHead
      conversation.pending = [{ jobId: conversation.lastJobId, head: conversation.deliveredHead }]
    }
    if (conversation.pending?.length) {
      const results = await this.uploadedResults()
      const last = conversation.pending.findLastIndex((p) => results.get(p.jobId))
      if (last >= 0) {
        conversation.confirmedHead = conversation.pending[last]!.head
        conversation.pending = conversation.pending.slice(last + 1)
      }
      await this.save()
    }
    return conversation.confirmedHead
  }

  /** Send what happened in a thread since the device last heard about it. */
  private async pushUpdate(
    conversation: Conversation,
    worktree: string | null,
    run: { runId: string; status: string } | null,
    resend?: Conversation["resend"],
  ): Promise<void> {
    const { repoDir, branch } = conversation
    if (worktree) await this.commitLeftovers(worktree, "handoff: uncommitted changes from T3")
    const confirmed = await this.confirmDeliveries(conversation)
    // A resend starts over from what the device last confirmed.
    const since = resend ? confirmed : conversation.deliveredHead
    const head = (await this.branchHead(repoDir, branch, worktree)) ?? since
    const commits = await this.newCommits(repoDir, since, head)
    const summary = (await this.t3.finalAssistantText(conversation.threadId)) || "(No message from the agent.)"
    const summaryHash = await sha256Hex(utf8(summary))
    const runId = run?.runId ?? conversation.lastRunId
    if (!resend && !commits.length && summaryHash === conversation.lastSummaryHash) {
      // e.g. a queued wake-up that T3 cancelled before it started: nothing new to send.
      conversation.lastRunId = runId
      await this.save()
      return
    }

    // What the user asked in T3, unless the newest message is one of handoff's own.
    const asked = await this.t3.lastUserMessage(conversation.threadId)
    const request = asked && !isHandoffPrompt(asked) && !asked.startsWith(NOTE_PREFIX) ? asked : undefined
    const missing = parseBlocked(summary)
    const id = resend ? resend.id : conversation.outgoing?.runId === runId ? conversation.outgoing.id : ulid()
    if (!resend) conversation.outgoing = { id, runId }
    await this.save()
    await this.relay.createJob(id, conversation.deviceId)
    const dir = this.jobDir(id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const bundle = commits.length ? await this.bundle(repoDir, branch, resend ? resend.have : [confirmed], join(dir, "result.bundle")) : new Uint8Array()
    const manifest: ResultManifest = {
      v: PROTOCOL_VERSION,
      jobId: id,
      origin: "host",
      sessionId: conversation.sessionId,
      parentJobId: conversation.lastJobId,
      ...(resend ? { replaces: resend.replaces } : {}),
      ...(request ? { request } : {}),
      outcome: missing !== null ? "blocked" : !run || run.status === "completed" ? "succeeded" : "failed",
      ...(missing !== null ? { missing } : {}),
      branch,
      head: commits.length ? head : null,
      snapshot: since,
      base: confirmed,
      commits,
      diffstat: commits.length ? await git(["diff", "--stat", since, head], { cwd: repoDir }) : "",
      summary,
      t3: { projectId: conversation.projectId, threadId: conversation.threadId, threadTitle: conversation.threadTitle },
      knownCommit: commits.length ? head : since,
    }
    const key = await this.deviceKey(conversation.deviceId)
    await this.uploadResult(id, await seal(packContainer(manifest, bundle), key, this.config.keys, sealContext.result(id)))
    Object.assign(conversation, {
      ...(commits.length ? { deliveredHead: head } : {}),
      pending: [...(conversation.pending ?? []), { jobId: id, head: commits.length ? head : since }],
      outgoing: undefined,
      // Another request may have arrived meanwhile.
      ...(conversation.resend === resend ? { resend: undefined } : {}),
      lastRunId: runId,
      lastSummaryHash: summaryHash,
      lastJobId: id,
      updatedAt: Date.now(),
    })
    await this.save()
    await rm(dir, { recursive: true, force: true })
    log(`conversation ${conversation.threadId}: sent update ${id} (${commits.length} commits); waiting for the client to confirm it`)
  }
}

/** T3 says the thread doesn't exist (any more), as opposed to not answering. */
function threadGone(err: unknown): boolean {
  return err instanceof T3ToolError && /thread_not_found|thread\b.* not found/i.test(err.message)
}

async function pathExists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  )
}

async function findWorktree(repoDir: string, branch: string): Promise<string | null> {
  const out = await git(["worktree", "list", "--porcelain"], { cwd: repoDir })
  let path: string | null = null
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice(9)
    if (line === `branch refs/heads/${branch}`) return path
  }
  return null
}

/** T3's modelSelection shape: options are a list of { id, value }. */
function toT3Model(selection: ModelSelection): Record<string, unknown> {
  const options = Object.entries(selection.options ?? {}).map(([id, value]) => ({ id, value }))
  return { instanceId: selection.instanceId, model: selection.model, ...(options.length ? { options } : {}) }
}

export type { JobRecord }
