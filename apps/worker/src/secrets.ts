/**
 * Secret fields (ADR-0025). A device uploads a PIN or one-time code encrypted to one laptop's own
 * key; that laptop takes it once (the row is deleted by the same statement that reads it). The
 * Worker can't read it: it holds ciphertext for at most five minutes and never the open key's.
 */
import { Hono } from "hono"
import type { AppEnv } from "./env.ts"
import { type C, HttpError } from "./http.ts"
import { notTemporary } from "./sessions.ts"

export const SECRET_TTL_MS = 5 * 60_000
/** Sealed secrets are padded to 512 bytes plus the age header; 4 KB leaves room. */
export const MAX_SECRET_BYTES = 4096
/** Live secrets per user: a form has at most a few, and they go within minutes. */
export const MAX_SECRETS = 20
const ID = /^[A-Za-z0-9_-]{22}$/

function secretId(c: C): string {
  const id = c.req.param("id") ?? ""
  if (!ID.test(id)) throw new HttpError(400, "bad_secret_id")
  return id
}

/** Expired secrets go whenever the table is touched. */
function sweep(c: C) {
  return c.env.DB.prepare("DELETE FROM secrets WHERE expires_at <= ?").bind(Date.now())
}

export const secrets = new Hono<AppEnv>()

secrets.put("/secrets/:id", async (c) => {
  notTemporary(c)
  const id = secretId(c)
  const length = Number(c.req.header("content-length"))
  if (Number.isFinite(length) && length > MAX_SECRET_BYTES)
    throw new HttpError(413, "secret_too_large")
  const body = new Uint8Array(await c.req.arrayBuffer())
  if (body.length === 0) throw new HttpError(400, "empty_secret")
  if (body.length > MAX_SECRET_BYTES) throw new HttpError(413, "secret_too_large")
  const user = c.get("userId")
  const db = c.env.DB
  await sweep(c).run()
  const live = await db
    .prepare("SELECT count(*) AS n FROM secrets WHERE user_id = ?")
    .bind(user)
    .first<{ n: number }>()
  if ((live?.n ?? 0) >= MAX_SECRETS) throw new HttpError(429, "too_many_secrets")
  // A random id from the device: a clash is a replay or a bug, never overwritten.
  const res = await db
    .prepare(
      "INSERT INTO secrets (user_id, id, body, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
    )
    .bind(user, id, body, Date.now() + SECRET_TTL_MS)
    .run()
  if (!res.meta.changes) throw new HttpError(409, "secret_exists")
  return c.json({ ok: true })
})

// Laptops take secrets, a laptop paired to one channel too (ADR-0027). Each is sealed to the one
// laptop's own key, and its id is only in the answer, in the channel the question was asked in.
secrets.post("/secrets/:id/take", async (c) => {
  const id = secretId(c)
  await sweep(c).run()
  const row = await c.env.DB.prepare(
    "DELETE FROM secrets WHERE user_id = ? AND id = ? RETURNING body",
  )
    .bind(c.get("userId"), id)
    .first<{ body: ArrayBuffer | number[] }>()
  if (!row) throw new HttpError(404, "secret_gone")
  const bytes =
    row.body instanceof ArrayBuffer ? new Uint8Array(row.body) : Uint8Array.from(row.body)
  return new Response(bytes, {
    headers: { "content-type": "application/octet-stream", "cache-control": "no-store" },
  })
})
