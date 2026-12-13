/**
 * Web push (ADR-0024). A browser subscribes once; `POST /push/notify` (sent by `jot ask`) wakes
 * every subscribed browser with an empty push, and the service worker shows a notification that
 * says only that a question is waiting. No payload means nothing about a note reaches the push
 * service, and the subscription's encryption keys are never needed or stored.
 */
import { Hono } from "hono"
import { z } from "zod"
import type { AppEnv, Env } from "./env.ts"
import { type C, HttpError, parse } from "./http.ts"
import { notScoped, notTemporary } from "./sessions.ts"

/** Subscriptions kept per user; the oldest go first (a reinstalled browser leaves one behind). */
export const MAX_SUBSCRIPTIONS = 20
/** A browser is pushed at most once in this window, however many asks arrive. */
export const PUSH_INTERVAL_MS = 10_000
const MAX_ENDPOINT = 1024
const JWT_TTL_S = 12 * 3600
const DEFAULT_TTL_S = 24 * 3600
const MAX_TTL_S = 7 * 24 * 3600

/**
 * The push services browsers use. The Worker only ever sends to these hosts, so a session can't
 * make it fetch an arbitrary URL. A local receiver is allowed only in dev mode, for tests.
 */
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^([a-z0-9-]+\.)*push\.apple\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^([a-z0-9-]+\.)*notify\.windows\.com$/,
]

export function endpointAllowed(endpoint: string, env: Env): boolean {
  if (endpoint.length > MAX_ENDPOINT) return false
  let u: URL
  try {
    u = new URL(endpoint)
  } catch {
    return false
  }
  if (u.username || u.password) return false
  if (u.protocol === "https:" && !u.port) return PUSH_HOSTS.some((re) => re.test(u.hostname))
  return (
    env.AUTH_MODE === "dev" &&
    u.protocol === "http:" &&
    (u.hostname === "127.0.0.1" || u.hostname === "localhost")
  )
}

const b64url = (b: Uint8Array) => b.toBase64({ alphabet: "base64url", omitPadding: true })
const utf8 = (s: string) => new TextEncoder().encode(s)

interface Vapid {
  key: CryptoKey
  /** The uncompressed P-256 public key, base64url: the browser's `applicationServerKey`. */
  public: string
}

let cached: { secret: string; vapid: Vapid } | undefined

/** The VAPID key from the `VAPID_KEY` secret, or null when push isn't set up. */
export async function vapid(env: Env): Promise<Vapid | null> {
  const secret = env.VAPID_KEY
  if (!secret) return null
  if (cached?.secret === secret) return cached.vapid
  let jwk: JsonWebKey
  try {
    jwk = JSON.parse(
      new TextDecoder().decode(Uint8Array.fromBase64(secret, { alphabet: "base64url" })),
    )
  } catch {
    throw new Error("VAPID_KEY is not a base64url JSON Web Key")
  }
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.d || !jwk.x || !jwk.y)
    throw new Error("VAPID_KEY is not a P-256 private key")
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", d: jwk.d, x: jwk.x, y: jwk.y },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  )
  const x = Uint8Array.fromBase64(jwk.x, { alphabet: "base64url" })
  const y = Uint8Array.fromBase64(jwk.y, { alphabet: "base64url" })
  const raw = new Uint8Array(65)
  raw[0] = 4
  raw.set(x, 1)
  raw.set(y, 33)
  const v = { key, public: b64url(raw) }
  cached = { secret, vapid: v }
  return v
}

/** The `Authorization` header for one push service (RFC 8292): a JWT signed with ES256. */
export async function vapidAuth(v: Vapid, endpoint: string, subject: string, now = Date.now()) {
  const header = b64url(utf8(JSON.stringify({ typ: "JWT", alg: "ES256" })))
  const claims = b64url(
    utf8(
      JSON.stringify({
        aud: new URL(endpoint).origin,
        exp: Math.floor(now / 1000) + JWT_TTL_S,
        sub: subject,
      }),
    ),
  )
  const input = `${header}.${claims}`
  // WebCrypto's ECDSA signature is r‖s, which is exactly JWS's ES256 format.
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, v.key, utf8(input)),
  )
  return `vapid t=${input}.${b64url(sig)}, k=${v.public}`
}

const Subscription = z.object({ endpoint: z.string().min(1).max(MAX_ENDPOINT) })
const Notify = z.object({ ttl: z.number().int().min(0).max(MAX_TTL_S).optional() })

async function needVapid(c: C): Promise<Vapid> {
  const v = await vapid(c.env)
  if (!v) throw new HttpError(404, "push_not_configured")
  return v
}

export const push = new Hono<AppEnv>()

// A scoped device (ADR-0027) gets no pushes: they would tell it when questions are asked elsewhere.
// It may send one, empty like every push, when it asks a question (`jot ask` on a paired laptop).
push.get("/push", async (c) => {
  notScoped(c)
  return c.json({ key: (await vapid(c.env))?.public ?? null })
})

push.put("/push/subscriptions", async (c) => {
  notScoped(c)
  notTemporary(c)
  await needVapid(c)
  const { endpoint } = await parse(c, Subscription)
  if (!endpointAllowed(endpoint, c.env)) throw new HttpError(422, "push_endpoint_not_allowed")
  const user = c.get("userId")
  const db = c.env.DB
  await db.batch([
    db
      .prepare(
        `INSERT INTO push_subscriptions (user_id, endpoint, device_id, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id, endpoint) DO UPDATE SET device_id = excluded.device_id`,
      )
      .bind(user, endpoint, c.get("device")?.id ?? null, Date.now()),
    db
      .prepare(
        `DELETE FROM push_subscriptions WHERE user_id = ?1 AND endpoint NOT IN (
           SELECT endpoint FROM push_subscriptions WHERE user_id = ?1
           ORDER BY created_at DESC LIMIT ?2)`,
      )
      .bind(user, MAX_SUBSCRIPTIONS),
  ])
  return c.json({ ok: true })
})

push.delete("/push/subscriptions", async (c) => {
  notScoped(c)
  const { endpoint } = await parse(c, Subscription)
  await c.env.DB.prepare("DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?")
    .bind(c.get("userId"), endpoint)
    .run()
  return c.json({ ok: true })
})

push.post("/push/notify", async (c) => {
  notTemporary(c)
  const v = await needVapid(c)
  const { ttl = DEFAULT_TTL_S } = await parse(c, Notify)
  const user = c.get("userId")
  const db = c.env.DB
  const now = Date.now()
  // A browser whose device session was revoked or ran out is no longer the owner's.
  await db
    .prepare(
      `DELETE FROM push_subscriptions WHERE user_id = ?1 AND device_id IS NOT NULL AND device_id NOT IN (
         SELECT id FROM devices WHERE user_id = ?1 AND revoked_at IS NULL AND expires_at > ?2)`,
    )
    .bind(user, now)
    .run()
  // Claim the browsers not pushed recently, in the same statement that reads them.
  const { results } = await db
    .prepare(
      `UPDATE push_subscriptions SET last_push_at = ?2
       WHERE user_id = ?1 AND last_push_at <= ?3 RETURNING endpoint`,
    )
    .bind(user, now, now - PUSH_INTERVAL_MS)
    .all<{ endpoint: string }>()
  const total = (
    await db
      .prepare("SELECT count(*) AS n FROM push_subscriptions WHERE user_id = ?")
      .bind(user)
      .first<{ n: number }>()
  )?.n
  const subject = new URL(c.req.url).origin
  let sent = 0
  let failed = 0
  const gone: string[] = []
  await Promise.all(
    results.map(async ({ endpoint }) => {
      // Re-checked: the allowlist could have narrowed since the row was written.
      if (!endpointAllowed(endpoint, c.env)) return void gone.push(endpoint)
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
          headers: {
            authorization: await vapidAuth(v, endpoint, subject, now),
            ttl: String(ttl),
            urgency: "high",
            topic: "jot-ask",
            "content-length": "0",
          },
        })
        await res.body?.cancel()
        if (res.status === 404 || res.status === 410) gone.push(endpoint)
        else if (res.ok) sent++
        else failed++
      } catch {
        failed++
      }
    }),
  )
  if (gone.length) {
    await db.batch(
      gone.map((e) =>
        db
          .prepare("DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?")
          .bind(user, e),
      ),
    )
  }
  // A scoped device learns nothing from the counts: how many browsers there are, or whether
  // another session pushed in the last few seconds (a question asked elsewhere).
  if (c.get("device")?.scope) return c.json({ sent: 0, failed: 0, gone: 0, skipped: 0 })
  // Never log endpoints: they identify the owner's browsers.
  return c.json({ sent, failed, gone: gone.length, skipped: (total ?? 0) - results.length })
})
