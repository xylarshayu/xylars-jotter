import { SELF } from "cloudflare:test"
import { describe, expect, it } from "vitest"
import { Api, askStatus, Notebook, verifyAnswer, withResult } from "@jot/core"
import { generateKeyPair, generateSigningKey, signingFingerprint } from "@jot/crypto"

// Synthetic data only.
const api = () =>
  new Api({
    baseUrl: "http://localhost",
    fetch: (input, init) => SELF.fetch(input as string, init),
  })

/** The laptop that asks, and a factory for the owner's other devices (same open key). */
async function setup() {
  const open = await generateKeyPair()
  const device = async () => {
    const nb = new Notebook({ api: api() })
    await nb.keys.setOpenKey(open.identity)
    await nb.sync()
    return nb
  }
  const laptop = await device()
  const ch = await laptop.createChannel({ name: "synthetic agents", lock: "open" })
  return { laptop, device, channelId: ch.id }
}

async function signer() {
  const k = generateSigningKey()
  return {
    signer: { secret: k.secret, public: k.public, device: "Synthetic phone" },
    trusted: { name: "phone", fingerprint: await signingFingerprint(k.public), public: k.public },
  }
}

describe("sync/wait (ADR-0022)", () => {
  it("returns at once when something changed, and after the timeout when nothing did", async () => {
    const { laptop } = await setup()
    await laptop.sync()
    const head = laptop.replica.cursor
    expect(await laptop.api.waitForChange(head - 1, { timeoutS: 5 })).toBe(head)
    const t0 = Date.now()
    expect(await laptop.api.waitForChange(head, { timeoutS: 1 })).toBe(head)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900)
  })

  it("wakes a waiter when another device writes", async () => {
    const { laptop, device, channelId } = await setup()
    await laptop.sync()
    const phone = await device()
    const head = laptop.replica.cursor
    const waiting = laptop.api.waitForChange(head, { timeoutS: 10 })
    await new Promise((r) => setTimeout(r, 300))
    await phone.addNote(channelId, "synthetic")
    expect(await waiting).toBeGreaterThan(head)
  })

  it("needs a session on /device-api", async () => {
    const res = await SELF.fetch("http://localhost/device-api/sync/wait?since=0&timeout=0")
    expect(res.status).toBe(401)
  })
})

describe("answering an ask", () => {
  it("round-trips: ask, answer, verify, result", async () => {
    const { laptop, device, channelId } = await setup()
    const note = await laptop.ask(channelId, "Synthetic: merge?", {
      kind: "ask",
      buttons: [
        { id: "merge", label: "Merge" },
        { id: "hold", label: "Hold" },
      ],
    })
    const phone = await device()
    const { signer: s, trusted } = await signer()
    expect(await phone.answer(note.id, "merge", {}, s)).toBe("sent")

    await laptop.sync()
    const [view] = await laptop.notes(channelId)
    expect(askStatus(view!.ask!)).toBe("answered")
    const v = await verifyAnswer({
      noteId: view!.id,
      text: view!.text,
      ask: view!.ask!,
      trusted: [trusted],
    })
    expect(v.ok).toBe(true)
    expect(
      await laptop.updateAsk(note.id, (a) =>
        withResult(a, { status: "received", by: "mbp", at: Date.now() }),
      ),
    ).toBe("sent")
    // History keeps every step as ciphertext: asked, answered, received.
    expect((await laptop.api.versions(note.id)).map((x) => x.version)).toEqual([1, 2])
    // Answering again is refused before anything is sent.
    await expect(phone.answer(note.id, "hold", {}, s)).rejects.toThrow(/no longer open/)
  })

  it("two devices answering at once: one wins, the server rejects the other", async () => {
    const { laptop, device, channelId } = await setup()
    const note = await laptop.ask(channelId, "Synthetic: pick one", {
      kind: "ask",
      buttons: [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
      ],
    })
    const phone = await device()
    const tablet = await device()
    const { signer: s } = await signer()
    expect(await phone.answer(note.id, "a", {}, s)).toBe("sent")
    expect(await tablet.answer(note.id, "b", {}, s)).toBe("rejected")
    const [view] = await tablet.notes(channelId)
    expect(view!.ask?.answer?.button).toBe("a")
  })
})
