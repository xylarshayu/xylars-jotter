import { describe, expect, it } from "vitest"
import { generateKeyPair, generateSigningKey, randomBytes, signingFingerprint } from "@jot/crypto"
import {
  Api,
  ApiError,
  type Ask,
  AskError,
  ChannelRow,
  askRequestHash,
  askSearchText,
  checkValues,
  laptopKeyClaim,
  newAskNonce,
  newChannel,
  Notebook,
  openSecret,
  sealSecret,
  secretRefParts,
  signAnswer,
  toMarkdown,
  verifiedLaptopKey,
  verifyAnswer,
} from "../src/index.ts"

// Synthetic values only (ADR-0025): nothing here is a real PIN.
const PIN = "synthetic-pin-4821"
const NOW = 1_800_000_000_000
const NOTE = "01JFX000000000000000000000"

function secretAsk(over: Partial<Ask> = {}): Ask {
  return {
    nonce: newAskNonce(),
    kind: "ask",
    fields: [{ type: "secret", id: "pin", label: "PIN", required: true }],
    buttons: [
      { id: "send", label: "Send" },
      { id: "skip", label: "Skip", skip: true },
    ],
    from: "mbp",
    expiresAt: NOW + 600_000,
    ...over,
  }
}

describe("sealed secrets", () => {
  it("opens only with the laptop's key, for the note and field it was sealed for", async () => {
    const laptop = await generateKeyPair()
    const other = await generateKeyPair()
    const ask = secretAsk()
    const s = await sealSecret({
      recipient: laptop.recipient,
      noteId: NOTE,
      ask,
      field: "pin",
      value: PIN,
    })
    expect(s.body.length).toBeLessThan(4096)
    expect(new TextDecoder().decode(s.body)).not.toContain(PIN)
    expect(secretRefParts(s.ref)).toEqual({
      id: s.id,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    })
    const open = (o: Partial<Parameters<typeof openSecret>[0]> = {}) =>
      openSecret({
        identity: laptop.identity,
        body: s.body,
        ref: s.ref,
        noteId: NOTE,
        ask,
        field: "pin",
        ...o,
      })
    expect(await open()).toBe(PIN)
    await expect(open({ identity: other.identity })).rejects.toThrow(/this laptop/)
    await expect(open({ field: "otp" })).rejects.toThrow(/another question/)
    await expect(open({ noteId: "01JFX000000000000000000001" })).rejects.toThrow(/another question/)
    await expect(open({ ask: { ...ask, nonce: newAskNonce() } })).rejects.toThrow(
      /another question/,
    )
    // A different upload than the signed answer named (the server swapped it).
    const swap = await sealSecret({
      recipient: laptop.recipient,
      noteId: NOTE,
      ask,
      field: "pin",
      value: "x",
    })
    await expect(open({ body: swap.body })).rejects.toThrow(/isn't the one/)
  })

  it("pads, so short and long values are the same size", async () => {
    const { recipient } = await generateKeyPair()
    const ask = secretAsk()
    const a = await sealSecret({ recipient, noteId: NOTE, ask, field: "pin", value: "1" })
    const b = await sealSecret({
      recipient,
      noteId: NOTE,
      ask,
      field: "pin",
      value: "9".repeat(200),
    })
    expect(a.body.length).toBe(b.body.length)
  })

  it("answers carry references, never values", async () => {
    const k = generateSigningKey()
    const signer = { secret: k.secret, public: k.public, device: "Synthetic phone" }
    const trusted = [
      { name: "phone", fingerprint: await signingFingerprint(k.public), public: k.public },
    ]
    const ask = secretAsk()
    expect(checkValues(ask, "send", { pin: PIN })).toMatch(/not sealed/)
    expect(checkValues(ask, "send", { pin: "" })).toMatch(/required/)
    expect(checkValues(ask, "skip", { pin: "" })).toBeNull()
    const { recipient } = await generateKeyPair()
    const s = await sealSecret({ recipient, noteId: NOTE, ask, field: "pin", value: PIN })
    const answer = await signAnswer({
      noteId: NOTE,
      text: "t",
      ask,
      button: "send",
      values: { pin: s.ref },
      signer,
      now: NOW,
    })
    const v = await verifyAnswer({
      noteId: NOTE,
      text: "t",
      ask: { ...ask, answer },
      trusted,
      now: NOW,
    })
    expect(v.ok).toBe(true)
    expect(askSearchText({ ...ask, answer })).not.toContain(s.ref)
  })
})

describe("laptop keys in trust asks", () => {
  it("are pinned only with the QR's key, and not if the note was changed", async () => {
    const macKey = randomBytes(32)
    const laptop = await generateKeyPair()
    const ask: Ask = {
      ...secretAsk({ kind: "trust", fields: [], buttons: [{ id: "trust", label: "Trust" }] }),
    }
    const withKey = { ...ask, laptop: await laptopKeyClaim(macKey, NOTE, ask, laptop.recipient) }
    expect(await verifiedLaptopKey(macKey, NOTE, withKey)).toEqual({
      host: "mbp",
      recipient: laptop.recipient,
    })
    expect(await verifiedLaptopKey(randomBytes(32), NOTE, withKey)).toBeNull()
    const evil = await generateKeyPair()
    expect(
      await verifiedLaptopKey(macKey, NOTE, {
        ...withKey,
        laptop: { ...withKey.laptop, recipient: evil.recipient },
      }),
    ).toBeNull()
    expect(await verifiedLaptopKey(macKey, NOTE, { ...withKey, from: "other" })).toBeNull()
    expect(await verifiedLaptopKey(macKey, NOTE, ask)).toBeNull()
    // Older asks without a laptop key hash as before.
    expect(await askRequestHash("t", ask)).toBe(
      await askRequestHash("t", { ...ask, laptop: undefined }),
    )
  })
})

describe("notebook secret answers", () => {
  async function setup() {
    const kp = await generateKeyPair()
    const open = await newChannel({ name: "agents", lock: "open", openRecipient: kp.recipient })
    const channels = [
      ChannelRow.parse({ ...open.request, createdAt: 1, updatedAt: 1, deletedAt: null, seq: 1 }),
    ]
    const api = new Api({ baseUrl: "http://test.invalid" })
    const uploads = new Map<string, Uint8Array>()
    api.sync = async () => ({ cursor: 1, more: false, channels, notes: [] })
    for (const m of ["createNote", "updateNote"] as const)
      api[m] = async () => {
        throw new ApiError(0, "network")
      }
    api.putSecret = async (id, body) => void uploads.set(id, body)
    const nb = new Notebook({ api })
    await nb.keys.setOpenKey(kp.identity)
    await nb.sync()
    return { nb, api, uploads, channel: open.request.id }
  }

  it("seals to the laptop, uploads, and keeps only the reference in the note", async () => {
    const { nb, api, uploads, channel } = await setup()
    await expect(
      nb.ask(channel, "q", {
        kind: "ask",
        fields: [{ type: "secret", id: "pin", label: "PIN" }],
        buttons: [{ id: "ok", label: "OK" }],
      }),
    ).rejects.toThrow(/laptop it goes to/)
    await expect(
      nb.ask(channel, "q", {
        kind: "ask",
        from: "mbp",
        fields: [{ type: "secret", id: "pin", label: "PIN" }],
        buttons: [{ id: "ok", label: "OK" }],
        ttlMs: 2 * 24 * 3600_000,
      }),
    ).rejects.toThrow(/within a day/)
    const note = await nb.ask(channel, "Synthetic: PIN?", {
      kind: "ask",
      from: "mbp",
      fields: [{ type: "secret", id: "pin", label: "PIN", otp: true }],
      buttons: [{ id: "send", label: "Send" }],
    })
    expect(note.ask!.expiresAt - Date.now()).toBeLessThanOrEqual(15 * 60_000)
    const k = generateSigningKey()
    const signer = { secret: k.secret, public: k.public, device: "Synthetic phone" }
    await expect(nb.answer(note.id, "send", { pin: PIN }, signer)).rejects.toThrow(AskError)
    const laptop = await generateKeyPair()
    await nb.answer(note.id, "send", { pin: PIN }, signer, { secretRecipient: laptop.recipient })
    const [view] = await nb.notes(channel)
    const ref = view!.ask!.answer!.values.pin as string
    expect(ref).toMatch(/^s1\./)
    expect(JSON.stringify(view)).not.toContain(PIN)
    expect(toMarkdown(view!, { id: channel, name: "agents" })).toContain(
      "- PIN: (secret, sent to mbp)",
    )
    expect((await nb.search(PIN)).length).toBe(0)
    const { id } = secretRefParts(ref)
    expect(
      await openSecret({
        identity: laptop.identity,
        body: uploads.get(id)!,
        ref,
        noteId: note.id,
        ask: view!.ask!,
        field: "pin",
      }),
    ).toBe(PIN)
    // Offline: the upload fails, so nothing is written or queued.
    const before = await nb.pendingCount()
    api.putSecret = async () => {
      throw new ApiError(0, "network_error")
    }
    const again = await nb.ask(channel, "Synthetic: PIN again?", {
      kind: "ask",
      from: "mbp",
      fields: [{ type: "secret", id: "pin", label: "PIN" }],
      buttons: [{ id: "send", label: "Send" }],
    })
    await expect(
      nb.answer(again.id, "send", { pin: PIN }, signer, { secretRecipient: laptop.recipient }),
    ).rejects.toThrow()
    expect(await nb.pendingCount()).toBe(before + 1) // only the ask itself
  })
})
