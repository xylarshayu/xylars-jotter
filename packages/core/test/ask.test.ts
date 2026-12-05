import { describe, expect, it } from "vitest"
import { generateKeyPair, generateSigningKey, randomBytes, signingFingerprint } from "@jot/crypto"
import {
  Api,
  ApiError,
  type Ask,
  AskError,
  ChannelRow,
  type Signer,
  type TrustedKey,
  askRequestHash,
  askStatus,
  canonicalJson,
  checkValues,
  newAskNonce,
  newChannel,
  Notebook,
  NoteBody,
  rearm,
  signAnswer,
  toMarkdown,
  verifyAnswer,
  verifyTrustAnswer,
  withResult,
} from "../src/index.ts"

const NOW = 1_800_000_000_000
const NOTE = "01JFX000000000000000000000"

function baseAsk(over: Partial<Ask> = {}): Ask {
  return {
    nonce: newAskNonce(),
    kind: "ask",
    fields: [],
    buttons: [
      { id: "merge", label: "Merge" },
      { id: "hold", label: "Hold" },
    ],
    expiresAt: NOW + 3600_000,
    ...over,
  }
}

async function device(name = "phone"): Promise<{ signer: Signer; trusted: TrustedKey }> {
  const k = generateSigningKey()
  return {
    signer: { secret: k.secret, public: k.public, device: "Synthetic phone" },
    trusted: { name, fingerprint: await signingFingerprint(k.public), public: k.public },
  }
}

describe("canonical JSON", () => {
  it("sorts keys and drops undefined members", () => {
    expect(canonicalJson({ b: 1, a: [{ d: undefined, c: "x" }], e: null })).toBe(
      '{"a":[{"c":"x"}],"b":1,"e":null}',
    )
  })
})

describe("answers", () => {
  it("verify for the exact question, button and values", async () => {
    const { signer, trusted } = await device()
    const ask = baseAsk()
    const answer = await signAnswer({
      noteId: NOTE,
      text: "PR ready",
      ask,
      button: "merge",
      values: {},
      signer,
      now: NOW,
    })
    const answered = { ...ask, answer }
    expect(askStatus(answered, NOW)).toBe("answered")
    const ok = await verifyAnswer({
      noteId: NOTE,
      text: "PR ready",
      ask: answered,
      trusted: [trusted],
      now: NOW,
    })
    expect(ok.ok).toBe(true)

    const bad = async (over: { noteId?: string; text?: string; ask?: Ask }) =>
      verifyAnswer({
        noteId: over.noteId ?? NOTE,
        text: over.text ?? "PR ready",
        ask: over.ask ?? answered,
        trusted: [trusted],
        now: NOW,
      })
    expect((await bad({ noteId: "01JFX000000000000000000001" })).ok).toBe(false)
    expect((await bad({ text: "PR ready!" })).ok).toBe(false)
    expect((await bad({ ask: { ...answered, nonce: newAskNonce() } })).ok).toBe(false)
    expect(
      (await bad({ ask: { ...answered, action: { name: "synthetic-approve", host: "mbp" } } })).ok,
    ).toBe(false)
    expect((await bad({ ask: { ...answered, expiresAt: NOW + 7200_000 } })).ok).toBe(false)
    expect((await bad({ ask: { ...answered, answer: { ...answer, button: "hold" } } })).ok).toBe(
      false,
    )
  })

  it("refuse an untrusted key, a late answer and one from the future", async () => {
    const { signer, trusted } = await device()
    const other = await device("other")
    const ask = baseAsk()
    const answer = await signAnswer({
      noteId: NOTE,
      text: "t",
      ask,
      button: "hold",
      values: {},
      signer,
      now: NOW,
    })
    const v = await verifyAnswer({
      noteId: NOTE,
      text: "t",
      ask: { ...ask, answer },
      trusted: [other.trusted],
      now: NOW,
    })
    expect(v).toEqual({ ok: false, reason: "answered from a device this laptop doesn't trust" })

    // Signed after expiry (a device with its clock ahead): signAnswer refuses, verify too.
    await expect(
      signAnswer({
        noteId: NOTE,
        text: "t",
        ask,
        button: "hold",
        values: {},
        signer,
        now: ask.expiresAt + 1,
      }),
    ).rejects.toThrow(/no longer open/)
    const future = await signAnswer({
      noteId: NOTE,
      text: "t",
      ask,
      button: "hold",
      values: {},
      signer,
      now: NOW + 3000_000,
    })
    const v2 = await verifyAnswer({
      noteId: NOTE,
      text: "t",
      ask: { ...ask, answer: future },
      trusted: [trusted],
      now: NOW,
    })
    expect(v2).toEqual({ ok: false, reason: "answer time is in the future" })
  })

  it("check form values", () => {
    const ask = baseAsk({
      fields: [
        { type: "choice", id: "account", label: "Account", options: ["Personal", "Work"] },
        { type: "text", id: "note", label: "Note", required: true, max: 10 },
        { type: "checkbox", id: "readme", label: "README" },
      ],
      buttons: [
        { id: "submit", label: "Submit" },
        { id: "skip", label: "Skip", skip: true },
      ],
    })
    const ok = { account: "Work", note: "synthetic", readme: true }
    expect(checkValues(ask, "submit", ok)).toBeNull()
    expect(checkValues(ask, "nope", ok)).toBe("unknown button")
    expect(checkValues(ask, "submit", { ...ok, account: "Other" })).toMatch(/not an option/)
    expect(checkValues(ask, "submit", { ...ok, note: "x".repeat(11) })).toMatch(/too long/)
    expect(checkValues(ask, "submit", { ...ok, note: " " })).toMatch(/required/)
    expect(checkValues(ask, "skip", { ...ok, note: "" })).toBeNull()
    expect(checkValues(ask, "submit", { ...ok, readme: "yes" })).toMatch(/yes or no/)
    expect(checkValues(ask, "submit", { ...ok, extra: "x" })).toMatch(/unknown field/)
    expect(checkValues(ask, "submit", { account: "Work", readme: true })).toMatch(/expected text/)
  })

  it("rejected results reopen the ask; menus re-arm with a new nonce", async () => {
    const { signer } = await device()
    const ask = baseAsk({ kind: "menu" })
    const answer = await signAnswer({
      noteId: NOTE,
      text: "t",
      ask,
      button: "merge",
      values: {},
      signer,
      now: NOW,
    })
    const rejected = withResult(
      { ...ask, answer },
      { status: "rejected", by: "mbp", at: NOW, text: "untrusted" },
    )
    expect(rejected.answer).toBeUndefined()
    expect(askStatus(rejected, NOW)).toBe("open")
    const done = withResult({ ...ask, answer }, { status: "done", by: "mbp", at: NOW })
    expect(askStatus(done, NOW)).toBe("done")
    const again = rearm(done, NOW + 1000)
    expect(again.nonce).not.toBe(ask.nonce)
    expect(again.answer).toBeUndefined()
    expect(askStatus(again, NOW)).toBe("open")
    expect(askStatus(baseAsk(), NOW + 3600_001)).toBe("expired")
    expect(askStatus({ ...baseAsk(), result: { status: "closed", by: "mbp", at: NOW } }, NOW)).toBe(
      "closed",
    )
  })
})

describe("trust", () => {
  it("accepts a key only with the QR's MAC key", async () => {
    const { signer } = await device()
    const macKey = randomBytes(32)
    const ask = baseAsk({ kind: "trust", from: "mbp", buttons: [{ id: "trust", label: "Trust" }] })
    await expect(
      signAnswer({ noteId: NOTE, text: "t", ask, button: "trust", values: {}, signer, now: NOW }),
    ).rejects.toThrow(/scan/)
    const answer = await signAnswer({
      noteId: NOTE,
      text: "t",
      ask,
      button: "trust",
      values: {},
      signer,
      now: NOW,
      macKey,
    })
    const ok = await verifyTrustAnswer({
      noteId: NOTE,
      text: "t",
      ask: { ...ask, answer },
      macKey,
      now: NOW,
    })
    expect(ok.ok && ok.key.public).toBe(signer.public)

    const wrong = await verifyTrustAnswer({
      noteId: NOTE,
      text: "t",
      ask: { ...ask, answer },
      macKey: randomBytes(32),
      now: NOW,
    })
    expect(wrong.ok).toBe(false)

    // Someone who saw the answer (the server) swaps in their own key: the MAC no longer matches.
    const thief = await device("thief")
    const forged = await signAnswer({
      noteId: NOTE,
      text: "t",
      ask,
      button: "trust",
      values: {},
      signer: thief.signer,
      now: NOW,
      macKey: randomBytes(32),
    })
    const swapped = await verifyTrustAnswer({
      noteId: NOTE,
      text: "t",
      ask: { ...ask, answer: { ...forged, mac: answer.mac! } },
      macKey,
      now: NOW,
    })
    expect(swapped.ok).toBe(false)
  })
})

describe("notebook asks", () => {
  async function setup() {
    const kp = await generateKeyPair()
    const open = await newChannel({ name: "agents", lock: "open", openRecipient: kp.recipient })
    const locked = await newChannel({
      name: "private",
      lock: "locked",
      passphrase: "synthetic-passphrase",
      scryptLogN: 10,
    })
    const row = (r: typeof open.request) =>
      ChannelRow.parse({ ...r, createdAt: 1, updatedAt: 1, deletedAt: null, seq: 1 })
    const channels = [row(open.request), row(locked.request)]
    const api = new Api({ baseUrl: "http://test.invalid" })
    api.sync = async () => ({ cursor: 1, more: false, channels, notes: [] })
    for (const m of ["createNote", "updateNote"] as const)
      api[m] = async () => {
        throw new ApiError(0, "network")
      }
    const nb = new Notebook({ api })
    await nb.keys.setOpenKey(kp.identity)
    await nb.sync()
    return { nb, open: open.request.id, locked: locked.request.id }
  }

  it("asks in open channels only, refuses edits, and indexes and exports the ask", async () => {
    const { nb, open, locked } = await setup()
    await expect(
      nb.ask(locked, "q", { kind: "ask", buttons: [{ id: "ok", label: "OK" }] }),
    ).rejects.toThrow(AskError)
    const note = await nb.ask(open, "Synthetic: which account?", {
      kind: "ask",
      fields: [{ type: "choice", id: "account", label: "Account", options: ["Alpha", "Beta"] }],
      buttons: [{ id: "submit", label: "Submit" }],
      action: { name: "synthetic-action", host: "mbp" },
      ttlMs: 60_000,
    })
    expect(note.ask?.nonce).toMatch(/^[\w-]{22}$/)
    await expect(nb.editNote(note.id, "changed")).rejects.toThrow(AskError)

    const { signer } = await device()
    expect(await nb.answer(note.id, "submit", { account: "Beta" }, signer)).toBe("pending")
    const [view] = await nb.notes(open)
    expect(view!.ask?.answer?.values).toEqual({ account: "Beta" })
    expect(askStatus(view!.ask!)).toBe("answered")
    expect((await nb.search("synthetic-action beta")).map((n) => n.id)).toEqual([note.id])
    expect((await nb.asks({ status: ["answered"] })).map((n) => n.id)).toEqual([note.id])

    const md = toMarkdown(view!, { id: open, name: "agents" })
    expect(md).toContain("status: answered")
    expect(md).toContain("action: synthetic-action")
    expect(md).toContain("- Account: Beta")
    expect(md).toContain("- [x] Submit")
  })

  it("keeps v1 bodies without an ask valid, and the request hash ignores the answer", async () => {
    expect(NoteBody.parse({ v: 1, text: "x" }).ask).toBeUndefined()
    const ask = baseAsk()
    const { signer } = await device()
    const answer = await signAnswer({
      noteId: NOTE,
      text: "t",
      ask,
      button: "merge",
      values: {},
      signer,
      now: NOW,
    })
    expect(await askRequestHash("t", { ...ask, answer })).toBe(await askRequestHash("t", ask))
  })
})
