import { env, SELF } from "cloudflare:test"
import { describe, expect, it } from "vitest"
import {
  Api,
  ApiError,
  approvePairing,
  checkPairing,
  receivePairing,
  startPairing,
} from "@jot/core"
import { generateKeyPair } from "@jot/crypto"
import { MAX_SECRETS } from "../src/secrets.ts"

// Synthetic bytes only: the Worker never sees a real secret, just ciphertext.
const api = (session?: string) =>
  new Api({
    baseUrl: "http://localhost",
    fetch: (input, init) => SELF.fetch(input as string, init),
    session: () => session,
  })
let n = 0
const newId = () => `synthetic${String(++n).padStart(13, "0")}`
const body = (fill = 7) => new Uint8Array(600).fill(fill)

async function pair(temporary = false) {
  const open = await generateKeyPair()
  const laptop = await startPairing(api(), "http://localhost", { temporary })
  await approvePairing(api(), await checkPairing(api(), laptop.link), open.identity)
  return api((await receivePairing(api(), laptop))!.token)
}

const status = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: unknown) => (e instanceof ApiError ? e.status : -1),
  )

describe("secrets", () => {
  it("is taken once, by a device or the CLI, and is gone after", async () => {
    const phone = await pair()
    const id = newId()
    await phone.putSecret(id, body(3))
    expect(await api().takeSecret(id)).toEqual(body(3))
    expect(await api().takeSecret(id)).toBeNull()
    const row = await env.DB.prepare("SELECT count(*) AS n FROM secrets WHERE id = ?")
      .bind(id)
      .first<{ n: number }>()
    expect(row!.n).toBe(0)
    // The device prefix serves it too.
    const id2 = newId()
    await api().putSecret(id2, body(4))
    expect(await phone.takeSecret(id2)).toEqual(body(4))
  })

  it("won't overwrite, refuses temporary devices, big bodies and bad ids", async () => {
    const id = newId()
    await api().putSecret(id, body())
    expect(await status(api().putSecret(id, body(9)))).toBe(409)
    expect(await api().takeSecret(id)).toEqual(body())
    expect(await status((await pair(true)).putSecret(newId(), body()))).toBe(403)
    expect(await status(api().putSecret(newId(), new Uint8Array(5000)))).toBe(413)
    expect(await status(api().putSecret(newId(), new Uint8Array(0)))).toBe(400)
    expect(await status(api().putSecret("short", body()))).toBe(400)
  })

  it("expires, and caps how many wait at once", async () => {
    const id = newId()
    await api().putSecret(id, body())
    await env.DB.prepare("UPDATE secrets SET expires_at = 1 WHERE id = ?").bind(id).run()
    expect(await api().takeSecret(id)).toBeNull()
    const ids = Array.from({ length: MAX_SECRETS }, newId)
    for (const i of ids) await api().putSecret(i, body())
    expect(await status(api().putSecret(newId(), body()))).toBe(429)
    for (const i of ids) await api().takeSecret(i)
  })

  it("needs a session", async () => {
    const res = await SELF.fetch("http://localhost/device-api/secrets/" + newId() + "/take", {
      method: "POST",
    })
    expect(res.status).toBe(401)
  })
})
