/**
 * Actionable notes (ADR-0022): a question with buttons and fields inside an encrypted note body,
 * answered by a device that signs what it saw, and checked by a laptop against the device keys it
 * pinned. Everything here is pure: no network, no storage.
 */
import {
  decryptWith,
  encryptTo,
  equalBytes,
  fromBase64Url,
  hmacSha256,
  randomBytes,
  sha256Hex,
  sign,
  signingFingerprint,
  toBase64Url,
  verify,
} from "@jot/crypto"
import { SECRET_MAX, SECRET_REF_RE } from "./model.ts"
import type { Ask, AskAnswer, AskField, AskResult, AskValues } from "./model.ts"

/** How far in the future an answer's time may be, for clock skew between phone and laptop. */
export const ASK_CLOCK_SKEW_MS = 5 * 60_000
/** Default and longest life of an ask. Menus are re-armed by their listener before this. */
export const ASK_DEFAULT_TTL_MS = 60 * 60_000
export const ASK_MAX_TTL_MS = 30 * 24 * 3600_000
/** Trust asks are short: the QR is on the laptop's screen while it waits. */
export const TRUST_TTL_MS = 10 * 60_000
/** Asks with a secret field default to a short life (ADR-0025), and can't be longer than a day. */
export const SECRET_ASK_DEFAULT_TTL_MS = 15 * 60_000
export const SECRET_ASK_MAX_TTL_MS = 24 * 3600_000
/** An uploaded secret is padded to a multiple of this, so its size says nothing about the value. */
const SECRET_PAD = 512

export type AskStatus = "open" | "answered" | "received" | "done" | "failed" | "expired" | "closed"

const enc = new TextEncoder()

export function newAskNonce(): string {
  return toBase64Url(randomBytes(16))
}

/** JSON with sorted keys and no undefined members: the same bytes on every device. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJson(x ?? null)).join(",")}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`
}

/** Hash of the question exactly as asked: what the answering device shows and signs. */
export async function askRequestHash(text: string, ask: Ask): Promise<string> {
  return sha256Hex(
    canonicalJson({
      text,
      nonce: ask.nonce,
      kind: ask.kind,
      fields: ask.fields,
      buttons: ask.buttons,
      action: ask.action ?? null,
      from: ask.from ?? null,
      laptop: ask.laptop,
      expiresAt: ask.expiresAt,
    }),
  )
}

async function answerMessage(
  noteId: string,
  text: string,
  ask: Ask,
  a: Pick<AskAnswer, "button" | "values" | "at">,
): Promise<Uint8Array> {
  const request = await askRequestHash(text, ask)
  return enc.encode(
    "jot-answer-v1\n" +
      canonicalJson({ note: noteId, request, button: a.button, values: a.values, at: a.at }),
  )
}

async function trustMac(macKey: Uint8Array, noteId: string, ask: Ask, pub: string) {
  return hmacSha256(
    macKey,
    enc.encode("jot-trust-v1\n" + canonicalJson({ note: noteId, nonce: ask.nonce, pub })),
  )
}

async function laptopMac(macKey: Uint8Array, noteId: string, ask: Ask, recipient: string) {
  return hmacSha256(
    macKey,
    enc.encode(
      "jot-laptop-v1\n" +
        canonicalJson({ note: noteId, nonce: ask.nonce, from: ask.from ?? null, recipient }),
    ),
  )
}

/**
 * The `laptop` member of a trust ask: this laptop's public key, MACed with the QR's one-time key.
 * The note id is known only after the note is made, so the CLI adds this in a second write.
 */
export async function laptopKeyClaim(
  macKey: Uint8Array,
  noteId: string,
  ask: Ask,
  recipient: string,
): Promise<NonNullable<Ask["laptop"]>> {
  return { recipient, mac: toBase64Url(await laptopMac(macKey, noteId, ask, recipient)) }
}

/**
 * The laptop key in a trust ask, if the QR's one-time key vouches for it. A device pins it under
 * `ask.from`; anything else (no key, a changed note) gives null and nothing is pinned.
 */
export async function verifiedLaptopKey(
  macKey: Uint8Array,
  noteId: string,
  ask: Ask,
): Promise<{ host: string; recipient: string } | null> {
  const l = ask.laptop
  if (ask.kind !== "trust" || !l || !ask.from) return null
  let mac: Uint8Array
  try {
    mac = fromBase64Url(l.mac)
  } catch {
    return null
  }
  if (!equalBytes(mac, await laptopMac(macKey, noteId, ask, l.recipient))) return null
  return { host: ask.from, recipient: l.recipient }
}

/** Which laptop a secret answer is encrypted to: the action's host, or the laptop asking. */
export function secretTarget(ask: Ask): string | null {
  return ask.action?.host ?? ask.from ?? null
}

export function hasSecretFields(ask: Ask): boolean {
  return ask.fields.some((f) => f.type === "secret")
}

export function isSecretRef(v: unknown): v is string {
  return typeof v === "string" && SECRET_REF_RE.test(v)
}

/** An encrypted secret, ready to upload, and the reference that goes into the signed answer. */
export interface SealedSecret {
  id: string
  body: Uint8Array
  ref: string
}

/**
 * Encrypts one secret value to one laptop's key, bound to this note, question and field, and
 * padded so its size is fixed. Not to the open key: agents hold that one.
 */
export async function sealSecret(opts: {
  recipient: string
  noteId: string
  ask: Ask
  field: string
  value: string
}): Promise<SealedSecret> {
  const json = canonicalJson({
    v: 1,
    note: opts.noteId,
    nonce: opts.ask.nonce,
    field: opts.field,
    value: opts.value,
  })
  const bytes = enc.encode(json)
  const padded = new Uint8Array(Math.ceil((bytes.length + 1) / SECRET_PAD) * SECRET_PAD).fill(0x20)
  padded.set(bytes)
  const body = await encryptTo([opts.recipient], padded)
  const id = toBase64Url(randomBytes(16))
  return { id, body, ref: `s1.${id}.${await sha256Hex(body)}` }
}

export function secretRefParts(ref: string): { id: string; sha256: string } {
  if (!SECRET_REF_RE.test(ref)) throw new Error("not a secret reference")
  const [, id, sha256] = ref.split(".")
  return { id: id!, sha256: sha256! }
}

/**
 * Opens a secret this laptop took from the server. Checks it is the upload the signed answer
 * names, that it decrypts with this laptop's key, and that it belongs to this note and field.
 */
export async function openSecret(opts: {
  identity: string
  body: Uint8Array
  ref: string
  noteId: string
  ask: Ask
  field: string
}): Promise<string> {
  const { sha256 } = secretRefParts(opts.ref)
  if ((await sha256Hex(opts.body)) !== sha256) throw new Error("the secret isn't the one answered")
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(await decryptWith(opts.identity, opts.body)))
  } catch {
    throw new Error("the secret wasn't encrypted to this laptop")
  }
  const p = parsed as Record<string, unknown>
  if (
    p.v !== 1 ||
    p.note !== opts.noteId ||
    p.nonce !== opts.ask.nonce ||
    p.field !== opts.field ||
    typeof p.value !== "string"
  )
    throw new Error("the secret belongs to another question")
  return p.value
}

export function askStatus(ask: Ask, now = Date.now()): AskStatus {
  const r = ask.result?.status
  if (r === "closed") return "closed"
  if (ask.answer) return r === "received" || r === "done" || r === "failed" ? r : "answered"
  if (r === "expired" || now > ask.expiresAt) return "expired"
  return "open"
}

/** The values a form starts with: empty text, no choice, unchecked. */
export function emptyValues(fields: AskField[]): AskValues {
  const v: AskValues = {}
  for (const f of fields) v[f.id] = f.type === "checkbox" ? false : ""
  return v
}

/** Control characters (C0 and DEL), which no PIN, code or password typed on a phone has. */
export function hasControlChars(v: string): boolean {
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i)
    if (c < 0x20 || c === 0x7f) return true
  }
  return false
}

/** A secret field's value before it is sealed: what the person typed. */
export function checkSecretValue(
  f: Extract<AskField, { type: "secret" }>,
  v: string,
): string | null {
  if (v.length > (f.max ?? SECRET_MAX)) return `${f.label}: too long`
  if (hasControlChars(v)) return `${f.label}: unexpected characters`
  return null
}

/**
 * Checks values against the form. Returns an error message for the person, or null. Every field
 * must be there with the right type, choices must be one of the options and nothing else may be.
 */
export function checkValues(ask: Ask, buttonId: string, values: AskValues): string | null {
  const button = ask.buttons.find((b) => b.id === buttonId)
  if (!button) return "unknown button"
  const ids = new Set(ask.fields.map((f) => f.id))
  for (const k of Object.keys(values)) if (!ids.has(k)) return `unknown field ${k}`
  for (const f of ask.fields) {
    const v = values[f.id]
    if (f.type === "checkbox") {
      if (typeof v !== "boolean") return `${f.label}: expected yes or no`
      continue
    }
    if (typeof v !== "string") return `${f.label}: expected text`
    if (f.type === "secret") {
      // Only ever a reference to the sealed upload (or empty): never the value itself.
      if (v !== "" && !isSecretRef(v)) return `${f.label}: not sealed`
      if (f.required && v === "" && !button.skip) return `${f.label} is required`
      continue
    }
    if (f.type === "choice" && v !== "" && !f.options.includes(v))
      return `${f.label}: not an option`
    if (f.type === "text" && v.length > (f.max ?? 4000)) return `${f.label}: too long`
    if (f.required && v.trim() === "" && !button.skip) return `${f.label} is required`
  }
  return null
}

export interface Signer {
  /** Secret signing key (base64), from `generateSigningKey`. */
  secret: string
  /** Public signing key (base64). */
  public: string
  /** What this device calls itself on answers. */
  device: string
}

/** Builds the signed answer a device writes into the note. */
export async function signAnswer(opts: {
  noteId: string
  text: string
  ask: Ask
  button: string
  values: AskValues
  signer: Signer
  now?: number
  /** Trust asks: the MAC key from the QR, which never reaches the server. */
  macKey?: Uint8Array
}): Promise<AskAnswer> {
  const { noteId, text, ask, button, values, signer } = opts
  const at = opts.now ?? Date.now()
  if (askStatus(ask, at) !== "open") throw new Error("this question is no longer open")
  const err = checkValues(ask, button, values)
  if (err) throw new Error(err)
  const sig = sign(signer.secret, await answerMessage(noteId, text, ask, { button, values, at }))
  const answer: AskAnswer = {
    button,
    values,
    at,
    key: await signingFingerprint(signer.public),
    device: signer.device.slice(0, 100),
    sig,
  }
  if (ask.kind === "trust") {
    if (!opts.macKey) throw new Error("scan the code on the laptop to trust this device")
    answer.pub = signer.public
    answer.mac = toBase64Url(await trustMac(opts.macKey, noteId, ask, signer.public))
  }
  return answer
}

/** A device key a laptop pinned with `jot trust add`. */
export interface TrustedKey {
  name: string
  fingerprint: string
  public: string
}

export type Verified =
  { ok: true; answer: AskAnswer; signer: TrustedKey } | { ok: false; reason: string }

/**
 * Checks an answer the way a laptop must before acting on it: a pinned key signed this exact
 * question, button and values, before the ask expired and not from the future. One-shot (the
 * nonce) and action rules are the caller's.
 */
export async function verifyAnswer(opts: {
  noteId: string
  text: string
  ask: Ask
  trusted: readonly TrustedKey[]
  now?: number
}): Promise<Verified> {
  const { noteId, text, ask } = opts
  const now = opts.now ?? Date.now()
  const a = ask.answer
  if (!a) return { ok: false, reason: "no answer" }
  const signer = opts.trusted.find((k) => k.fingerprint === a.key)
  if (!signer) return { ok: false, reason: "answered from a device this laptop doesn't trust" }
  const err = checkValues(ask, a.button, a.values)
  if (err) return { ok: false, reason: `invalid answer: ${err}` }
  if (!verify(signer.public, await answerMessage(noteId, text, ask, a), a.sig))
    return { ok: false, reason: "bad signature" }
  if (a.at > ask.expiresAt) return { ok: false, reason: "answered after it expired" }
  if (a.at > now + ASK_CLOCK_SKEW_MS) return { ok: false, reason: "answer time is in the future" }
  return { ok: true, answer: a, signer }
}

/**
 * Checks a trust answer with the MAC key the laptop showed in its QR. The key in it is new, so
 * it is checked against itself (proof of possession) and against the MAC, which only a device
 * that scanned this laptop's code can make.
 */
export async function verifyTrustAnswer(opts: {
  noteId: string
  text: string
  ask: Ask
  macKey: Uint8Array
  now?: number
}): Promise<{ ok: true; key: TrustedKey; device: string } | { ok: false; reason: string }> {
  const { noteId, text, ask, macKey } = opts
  const a = ask.answer
  if (ask.kind !== "trust") return { ok: false, reason: "not a trust request" }
  if (!a?.pub || !a.mac) return { ok: false, reason: "no key in the answer" }
  let mac: Uint8Array
  try {
    mac = fromBase64Url(a.mac)
  } catch {
    return { ok: false, reason: "bad code" }
  }
  if (!equalBytes(mac, await trustMac(macKey, noteId, ask, a.pub)))
    return { ok: false, reason: "the answer didn't come from a device that scanned this code" }
  const fingerprint = await signingFingerprint(a.pub)
  if (fingerprint !== a.key) return { ok: false, reason: "key and fingerprint differ" }
  const key: TrustedKey = { name: "", fingerprint, public: a.pub }
  const v = await verifyAnswer({
    noteId,
    text,
    ask,
    trusted: [key],
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  })
  if (!v.ok) return v
  return { ok: true, key, device: a.device }
}

/** The ask after a laptop records what happened. `rejected` reopens it for a trusted device. */
export function withResult(ask: Ask, result: AskResult): Ask {
  const next: Ask = { ...ask, result }
  if (result.status === "rejected") delete next.answer
  return next
}

/** A menu ask, made ready for its next use: new nonce, no answer, the last result kept. */
export function rearm(ask: Ask, expiresAt: number): Ask {
  const next: Ask = { ...ask, nonce: newAskNonce(), expiresAt }
  delete next.answer
  return next
}

/** Words for search: labels, options, the answer and the result. */
export function askSearchText(ask: Ask): string {
  const parts: string[] = []
  for (const b of ask.buttons) parts.push(b.label)
  for (const f of ask.fields) {
    parts.push(f.label)
    if (f.type === "choice") parts.push(...f.options)
  }
  if (ask.action) parts.push(ask.action.name, ask.action.host)
  if (ask.answer) {
    for (const v of Object.values(ask.answer.values))
      if (typeof v === "string" && !isSecretRef(v)) parts.push(v)
    parts.push(ask.answer.device)
  }
  if (ask.result?.text) parts.push(ask.result.text)
  return parts.join("\n")
}

/** The label of the button an answer chose, or its id. */
export function answerLabel(ask: Ask): string | undefined {
  const a = ask.answer
  if (!a) return undefined
  return ask.buttons.find((b) => b.id === a.button)?.label ?? a.button
}

/** Turns a button label into an id: "Merge now" → "merge-now". */
export function buttonId(label: string, taken: ReadonlySet<string> = new Set()): string {
  const base =
    label
      .normalize("NFKD")
      .replace(/\p{M}+/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "button"
  let id = base
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`
  return id
}
