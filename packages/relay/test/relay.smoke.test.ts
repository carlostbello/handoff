// Runs against a live relay: `npx wrangler dev` with HOST_TOKEN in .dev.vars.
// Skipped unless RELAY_URL is set, e.g. RELAY_URL=http://localhost:8787 HOST_TOKEN=... npx vitest run relay
import { describe, expect, it } from "vitest"
import {
  DeviceClient,
  HostClient,
  generateKeyPair,
  open,
  openJson,
  randomBytes,
  seal,
  sealContext,
  sealJson,
  ulid,
  RelayError,
} from "@handoff/shared"

const url = process.env.RELAY_URL
// Local wrangler passes cf-connecting-ip through (Cloudflare overwrites it in production),
// so each run looks like a fresh client to the per-IP pairing limiter.
const ipHeaders = { "cf-connecting-ip": `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.1` }
const hostToken = process.env.HOST_TOKEN ?? ""

describe.skipIf(!url)("relay smoke", () => {
  it("runs a full job lifecycle", async () => {
    const host = new HostClient({ url: url!, token: hostToken, retries: 0 })
    const hostKeys = await generateKeyPair()
    await host.setHostKey(hostKeys.publicKey)

    // pairing: bad code rejected, good code works once
    const deviceKeys = await generateKeyPair()
    await expect(DeviceClient.pair({ url: url!, retries: 0, headers: ipHeaders }, { code: "AAAA-BBBB", name: "x", publicKey: deviceKeys.publicKey })).rejects.toThrow(/403/)
    const { code } = await host.createPairing()
    const paired = await DeviceClient.pair({ url: url!, retries: 0, headers: ipHeaders }, { code: code.toLowerCase(), name: "work-mac", publicKey: deviceKeys.publicKey })
    expect(paired.hostPublicKey).toBe(hostKeys.publicKey)
    await expect(DeviceClient.pair({ url: url!, retries: 0, headers: ipHeaders }, { code, name: "again", publicKey: deviceKeys.publicKey })).rejects.toThrow(/403/)

    const device = new DeviceClient({ url: url!, token: paired.token, retries: 0 })
    // device cannot use host routes
    await expect(new HostClient({ url: url!, token: paired.token, retries: 0 }).jobs()).rejects.toThrow(/404/)

    // device creates job + uploads a 40 MiB request (2 parts)
    const jobId = ulid()
    const job = await device.createJob(jobId)
    expect(job.status).toBe("uploading")
    expect((await device.createJob(jobId)).id).toBe(jobId) // idempotent
    const request = randomBytes(40 * 1024 * 1024)
    const sealedReq = await seal(request, hostKeys.publicKey, deviceKeys, sealContext.request(jobId))
    await device.uploadRequest(jobId, sealedReq)
    expect((await device.getJob(jobId)).status).toBe("queued")

    // host sees it, claims once
    const queued = await host.jobs("queued")
    expect(queued.map((j) => j.id)).toContain(jobId)
    expect(await host.claim(jobId)).not.toBeNull()
    expect(await host.claim(jobId)).toBeNull()
    const downloaded = await host.downloadRequest(jobId)
    const opened = await open(downloaded, hostKeys, deviceKeys.publicKey, sealContext.request(jobId))
    expect(Buffer.from(opened).equals(Buffer.from(request))).toBe(true)

    // progress events + reply round trip
    await host.setStatus(jobId, "running")
    await host.postEvent(jobId, "status", await sealJson({ message: "started" }, deviceKeys.publicKey, hostKeys, sealContext.event("status", jobId)))
    const ev = await device.events(0)
    expect(ev.events.at(-1)?.kind).toBe("status")
    expect((await openJson<{ message: string }>(ev.events.at(-1)!.payload, deviceKeys, hostKeys.publicKey, sealContext.event("status", jobId))).message).toBe("started")
    await device.postEvent(jobId, "reply", await sealJson({ requestId: "r", answers: {} }, hostKeys.publicKey, deviceKeys, sealContext.event("reply", jobId)))
    const sev = await host.events(0)
    expect(sev.events.some((e) => e.kind === "reply" && e.jobId === jobId)).toBe(true)
    await expect(device.postEvent(jobId, "status", "")).rejects.toThrow(/400/)

    // device can't fetch result early
    await expect(device.downloadResult(jobId)).rejects.toThrow(/409/)

    // host uploads result -> done + result event
    const result = randomBytes(1000)
    await host.uploadResult(jobId, await seal(result, deviceKeys.publicKey, hostKeys, sealContext.result(jobId)))
    expect((await device.getJob(jobId)).status).toBe("done")
    const ev2 = await device.events(ev.cursor)
    expect(ev2.events.map((e) => e.kind)).toContain("result")
    const res = await open(await device.downloadResult(jobId), deviceKeys, hostKeys.publicKey, sealContext.result(jobId))
    expect(Buffer.from(res).equals(Buffer.from(result))).toBe(true)

    await device.ack(jobId)
    expect((await device.getJob(jobId)).status).toBe("delivered")
    await expect(device.downloadResult(jobId)).rejects.toThrow(/404/)

    // revoke
    await host.revokeDevice(paired.deviceId)
    await expect(device.listJobs()).rejects.toSatisfy((e: unknown) => e instanceof RelayError && e.status === 401)
  }, 60_000)

  it("resumes downloads from a byte offset, and accepts a repeated completion", async () => {
    const host = new HostClient({ url: url!, token: hostToken, retries: 0 })
    const keys = await generateKeyPair()
    await host.setHostKey(keys.publicKey)
    const dk = await generateKeyPair()
    const paired = await DeviceClient.pair({ url: url!, headers: ipHeaders }, { code: (await host.createPairing()).code, name: "range", publicKey: dk.publicKey })
    const id = ulid()
    await host.createJob(id, paired.deviceId)
    const data = randomBytes(9 * 1024 * 1024) // two parts
    const auth = { authorization: `Bearer ${hostToken}`, "content-type": "application/json" }
    let complete = ""
    const spy = new HostClient({ url: url!, token: hostToken, fetch: ((u: string, init: RequestInit) => {
      if (u.endsWith("/complete")) complete = init.body as string
      return fetch(u, init)
    }) as typeof fetch })
    await spy.uploadResult(id, data)
    // As if the answer to the first call had been lost.
    const again = await fetch(`${url}/v1/host/jobs/${id}/result/complete`, { method: "POST", headers: auth, body: complete })
    expect(again.status).toBe(200)
    expect(((await again.json()) as { status: string }).status).toBe("done")
    const other = await fetch(`${url}/v1/host/jobs/${id}/result/complete`, { method: "POST", headers: auth, body: JSON.stringify({ parts: [], size: 1 }) })
    expect(other.status).toBe(409)

    // An upload the storage has forgotten starts over instead of failing for good.
    const id2 = ulid()
    await host.createJob(id2, paired.deviceId)
    let broke = false
    const interrupted = new HostClient({ url: url!, token: hostToken, retries: 1, fetch: (async (u: string, init: RequestInit) => {
      if (u.endsWith("/parts/2") && !broke) {
        broke = true
        return Response.json({ error: "the earlier upload is gone", code: "upload_restart" }, { status: 409 })
      }
      return fetch(u, init)
    }) as typeof fetch })
    await interrupted.uploadResult(id2, data)
    expect((await host.jobs("done")).some((j) => j.id === id2)).toBe(true)

    const get = (range: string) => fetch(`${url}/v1/jobs/${id}/result`, { headers: { authorization: `Bearer ${paired.token}`, range } })
    const from = 5_000_000
    const rest = await get(`bytes=${from}-`)
    expect(rest.status).toBe(206)
    expect(Buffer.from(await rest.arrayBuffer()).equals(Buffer.from(data.subarray(from)))).toBe(true)
    const nothing = await get(`bytes=${data.length}-`)
    expect([nothing.status, (await nothing.arrayBuffer()).byteLength]).toEqual([206, 0])
    expect((await get(`bytes=${data.length + 1}-`)).status).toBe(416)
    await host.revokeDevice(paired.deviceId)
  }, 60_000)

  it("pushes job notifications over the websocket", async () => {
    const host = new HostClient({ url: url!, token: hostToken, retries: 0 })
    const keys = await generateKeyPair()
    await host.setHostKey(keys.publicKey)
    const ws = new WebSocket(await host.socketUrl())
    const messages: string[] = []
    await new Promise<void>((resolve, reject) => {
      ws.onmessage = (m) => {
        messages.push(String(m.data))
        resolve()
      }
      ws.onerror = () => reject(new Error("socket error"))
    })
    const { code } = await host.createPairing()
    const dk = await generateKeyPair()
    const paired = await DeviceClient.pair({ url: url!, headers: ipHeaders }, { code, name: "ws", publicKey: dk.publicKey })
    const device = new DeviceClient({ url: url!, token: paired.token })
    const jobId = ulid()
    await device.createJob(jobId)
    await device.uploadRequest(jobId, await seal(new Uint8Array([1]), keys.publicKey, dk, sealContext.request(jobId)))
    await new Promise((r) => setTimeout(r, 300))
    ws.close()
    expect(messages.some((m) => m.includes(jobId))).toBe(true)
    // ticket is single use
    const ticketUrl = await host.socketUrl()
    const first = new WebSocket(ticketUrl)
    await new Promise((r) => (first.onopen = r))
    first.close()
    const second = new WebSocket(ticketUrl)
    const failed = await new Promise<boolean>((r) => {
      second.onopen = () => r(false)
      second.onerror = () => r(true)
    })
    expect(failed).toBe(true)
  }, 30_000)
})
