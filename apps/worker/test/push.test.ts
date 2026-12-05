import { env, SELF } from "cloudflare:test"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Api, approvePairing, checkPairing, receivePairing, startPairing } from "@jot/core"
import { generateKeyPair } from "@jot/crypto"
import { endpointAllowed, MAX_SUBSCRIPTIONS, PUSH_INTERVAL_MS, vapid } from "../src/push.ts"

// Synthetic endpoints only; outbound pushes never leave the test (fetch is stubbed).
const api = (session?: string) =>
  new Api({
    baseUrl: "http://localhost",
    fetch: (input, init) => SELF.fetch(input as string, init),
    session: () => session,
  })
const FCM = "https://fcm.googleapis.com/fcm/send/synthetic-"
const APPLE = "https://web.push.apple.com/synthetic-"

const rows = async () =>
  (
    await env.DB.prepare(
      "SELECT endpoint, device_id FROM push_subscriptions ORDER BY endpoint",
    ).all<{ endpoint: string; device_id: string | null }>()
  ).results

async function pair(temporary = false) {
  const open = await generateKeyPair()
  const laptop = await startPairing(api(), "http://localhost", { temporary })
  await approvePairing(api(), await checkPairing(api(), laptop.link), open.identity)
  const paired = (await receivePairing(api(), laptop))!
  return { id: paired.device.id, api: api(paired.token) }
}

/** Stubs the push services; records each push and answers with `status(endpoint)`. */
function pushServices(status: (endpoint: string) => number = () => 201) {
  const sent: { url: string; init: RequestInit }[] = []
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    sent.push({ url, init: init ?? {} })
    return new Response(null, { status: status(url) })
  })
  return sent
}

const b64 = (s: string) => Uint8Array.fromBase64(s, { alphabet: "base64url" })

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM push_subscriptions"),
    env.DB.prepare("DELETE FROM devices"),
  ])
})
afterEach(() => vi.restoreAllMocks())

describe("web push (ADR-0024)", () => {
  it("hands out the public key, and only sends to push services", async () => {
    const key = await api().pushKey()
    expect(b64(key!)).toHaveLength(65)
    expect(b64(key!)[0]).toBe(4)
    expect(await vapid({ ...env, VAPID_KEY: undefined })).toBeNull()

    for (const ok of [
      `${FCM}a`,
      `${APPLE}b`,
      "https://updates.push.services.mozilla.com/wpush/v2/c",
    ])
      await api().pushSubscribe(ok)
    expect(await rows()).toHaveLength(3)
    for (const bad of [
      "https://example.com/push",
      "http://fcm.googleapis.com/fcm/send/x",
      "https://fcm.googleapis.com:8443/fcm/send/x",
      "https://user@fcm.googleapis.com/fcm/send/x",
      "https://fcm.googleapis.com.example.com/x",
      "https://169.254.169.254/latest",
      `${FCM}${"x".repeat(1024)}`,
      "not a url",
    ])
      await expect(api().pushSubscribe(bad)).rejects.toMatchObject({
        status: bad.length > 1024 ? 400 : 422,
      })
    expect(await rows()).toHaveLength(3)

    // A local receiver is for dev mode (tests) only.
    expect(endpointAllowed("http://127.0.0.1:9999/r", env)).toBe(true)
    expect(endpointAllowed("http://127.0.0.1:9999/r", { ...env, AUTH_MODE: undefined })).toBe(false)
    expect(endpointAllowed("http://10.0.0.1/r", env)).toBe(false)
  })

  it("sends an empty push signed with VAPID, at most once per interval per browser", async () => {
    await api().pushSubscribe(`${FCM}a`)
    await api().pushSubscribe(`${APPLE}b`)
    const sent = pushServices()
    expect(await api().pushNotify({ ttl: 600 })).toEqual({
      sent: 2,
      failed: 0,
      gone: 0,
      skipped: 0,
    })
    expect(sent.map((s) => s.url).sort()).toEqual([`${FCM}a`, `${APPLE}b`].sort())

    const key = await crypto.subtle.importKey(
      "raw",
      b64((await api().pushKey())!),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    )
    for (const { url, init } of sent) {
      const h = new Headers(init.headers)
      expect(init.body ?? null).toBeNull()
      expect(init.method).toBe("POST")
      expect(h.get("ttl")).toBe("600")
      expect(h.get("urgency")).toBe("high")
      expect(h.get("topic")).toBe("jot-ask")
      const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(h.get("authorization")!)!
      expect(m[4]).toBe(await api().pushKey())
      const ok = await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        b64(m[3]!),
        new TextEncoder().encode(`${m[1]}.${m[2]}`),
      )
      expect(ok).toBe(true)
      expect(JSON.parse(new TextDecoder().decode(b64(m[1]!)))).toEqual({ typ: "JWT", alg: "ES256" })
      const claims = JSON.parse(new TextDecoder().decode(b64(m[2]!)))
      expect(claims.aud).toBe(new URL(url).origin)
      expect(claims.sub).toBe("http://localhost")
      expect(claims.exp * 1000 - Date.now()).toBeLessThanOrEqual(24 * 3600_000)
      expect(claims.exp * 1000).toBeGreaterThan(Date.now())
    }

    // A burst of asks wakes each browser once.
    expect(await api().pushNotify()).toEqual({ sent: 0, failed: 0, gone: 0, skipped: 2 })
    expect(sent).toHaveLength(2)
    await env.DB.prepare("UPDATE push_subscriptions SET last_push_at = last_push_at - ?")
      .bind(PUSH_INTERVAL_MS)
      .run()
    expect((await api().pushNotify()).sent).toBe(2)
  })

  it("forgets browsers the push service says are gone, and keeps the rest on errors", async () => {
    await api().pushSubscribe(`${FCM}gone`)
    await api().pushSubscribe(`${FCM}busy`)
    await api().pushSubscribe(`${FCM}ok`)
    pushServices((url) => (url.endsWith("gone") ? 410 : url.endsWith("busy") ? 503 : 201))
    expect(await api().pushNotify()).toEqual({ sent: 1, failed: 1, gone: 1, skipped: 0 })
    expect((await rows()).map((r) => r.endpoint)).toEqual([`${FCM}busy`, `${FCM}ok`])
    await api().pushUnsubscribe(`${FCM}ok`)
    expect((await rows()).map((r) => r.endpoint)).toEqual([`${FCM}busy`])
  })

  it("keeps the newest subscriptions, ties them to the device, and drops them on sign-out", async () => {
    for (let i = 0; i < MAX_SUBSCRIPTIONS + 3; i++) {
      await api().pushSubscribe(`${FCM}${String(i).padStart(2, "0")}`)
      await new Promise((r) => setTimeout(r, 2))
    }
    const kept = (await rows()).map((r) => r.endpoint)
    expect(kept).toHaveLength(MAX_SUBSCRIPTIONS)
    expect(kept).not.toContain(`${FCM}00`)
    expect(kept).toContain(`${FCM}${MAX_SUBSCRIPTIONS + 2}`)
    await env.DB.prepare("DELETE FROM push_subscriptions").run()

    const phone = await pair()
    const tablet = await pair()
    await phone.api.pushSubscribe(`${APPLE}phone`)
    await tablet.api.pushSubscribe(`${APPLE}tablet`)
    expect(await rows()).toEqual([
      { endpoint: `${APPLE}phone`, device_id: phone.id },
      { endpoint: `${APPLE}tablet`, device_id: tablet.id },
    ])
    // Signing a device out removes its browser's subscription.
    await api().revokeDevice(phone.id)
    expect((await rows()).map((r) => r.endpoint)).toEqual([`${APPLE}tablet`])
    // A session that ran out is swept before the next push.
    await env.DB.prepare("UPDATE devices SET expires_at = 1 WHERE id = ?").bind(tablet.id).run()
    const sent = pushServices()
    expect(await api().pushNotify()).toMatchObject({ sent: 0, skipped: 0 })
    expect(sent).toHaveLength(0)
    expect(await rows()).toEqual([])

    // A temporary device can't subscribe or push.
    const borrowed = await pair(true)
    await expect(borrowed.api.pushSubscribe(`${FCM}x`)).rejects.toMatchObject({ status: 403 })
    await expect(borrowed.api.pushNotify()).rejects.toMatchObject({ status: 403 })
  })
})
