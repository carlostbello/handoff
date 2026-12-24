import { describe, expect, it } from "vitest"
import { DeviceClient, RelayError } from "./relay-client.js"

describe("relay client", () => {
  it("gives up on a request that never answers instead of hanging", async () => {
    let calls = 0
    // Like a connection that died mid-request: never responds, only honours the abort signal.
    const hang = ((_url: string, init: RequestInit) => {
      calls++
      return new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))
    }) as unknown as typeof fetch
    const client = new DeviceClient({ url: "http://relay.invalid", token: "t", fetch: hang, retries: 1, timeoutMs: 50 })
    const err = await client.events(0).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RelayError)
    expect((err as RelayError).retryable).toBe(true)
    expect(calls).toBe(2)
  })

  it("falls back to separate calls on a relay without /v1/sync, and remembers", async () => {
    const paths: string[] = []
    const fake = (async (url: string) => {
      const path = new URL(url).pathname
      paths.push(path)
      if (path === "/v1/sync") return new Response(JSON.stringify({ error: "not found" }), { status: 404 })
      if (path === "/v1/events") return Response.json({ events: [], cursor: 7 })
      return Response.json({ jobs: [{ id: "a", status: "done" }, { id: "b", status: "delivered" }] })
    }) as unknown as typeof fetch
    const client = new DeviceClient({ url: "http://relay.invalid", token: "t", fetch: fake, retries: 0 })
    expect(await client.sync(0)).toEqual({ events: [], cursor: 7, jobs: [{ id: "a", status: "done" }] })
    await client.sync(7)
    expect(paths.filter((p) => p === "/v1/sync")).toHaveLength(1)
  })

  it("continues a download that breaks off, now or on a later attempt", async () => {
    const data = new Uint8Array(5000).map((_, i) => i % 251)
    const ranges: Array<string | undefined> = []
    let breakAt: number | null = 2000
    const fake = (async (_url: string, init: RequestInit) => {
      const range = (init.headers as Record<string, string>).range
      ranges.push(range)
      const from = Number(range?.match(/bytes=(\d+)-/)?.[1] ?? 0)
      const rest = data.slice(from, breakAt ?? undefined)
      breakAt = null
      return new Response(rest, { status: from ? 206 : 200, headers: { "content-length": String(data.length - from) } })
    }) as unknown as typeof fetch
    let kept = new Uint8Array()
    const store = {
      size: async () => kept.length,
      append: async (b: Uint8Array) => void (kept = new Uint8Array([...kept, ...b])),
      read: async () => kept,
      clear: async () => void (kept = new Uint8Array()),
    }
    const client = (retries: number) => new DeviceClient({ url: "http://relay.invalid", token: "t", fetch: fake, retries })
    expect(await client(1).downloadResult("j", { store })).toEqual(data)
    expect(ranges).toEqual([undefined, "bytes=2000-"])

    // The process ended after 3000 bytes: the next one asks only for the rest.
    kept = data.slice(0, 3000)
    expect(await client(0).downloadResult("j", { store })).toEqual(data)
    expect(ranges.at(-1)).toBe("bytes=3000-")
  })

  it("starts over when an older relay ignores the range", async () => {
    const data = new Uint8Array([1, 2, 3, 4])
    const fake = (async () => new Response(data, { headers: { "content-length": "4" } })) as unknown as typeof fetch
    let kept = new Uint8Array([9, 9])
    const store = { size: async () => kept.length, append: async (b: Uint8Array) => void (kept = new Uint8Array([...kept, ...b])), read: async () => kept, clear: async () => void (kept = new Uint8Array()) }
    expect(await new DeviceClient({ url: "http://r.invalid", fetch: fake }).downloadResult("j", { store })).toEqual(data)
  })

  it("gives up on a download that stops sending bytes", async () => {
    const fake = (async (_u: string, init: RequestInit) =>
      new Response(new ReadableStream({ start: (c) => init.signal!.addEventListener("abort", () => c.error(init.signal!.reason)) }))) as unknown as typeof fetch
    const err = await new DeviceClient({ url: "http://r.invalid", fetch: fake, retries: 0, idleTimeoutMs: 30 }).downloadResult("j").catch((e: unknown) => e)
    expect((err as RelayError).retryable).toBe(true)
  })
})
