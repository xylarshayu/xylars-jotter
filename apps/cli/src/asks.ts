/**
 * Actionable notes in the CLI (ADR-0022): `jot ask`, `jot wait`, `jot trust`, and how lists and
 * notes show a question. Answers are accepted only when signed by a device key this laptop
 * pinned (`jot trust add`), kept in `<configDir>/trusted-devices.json`.
 */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
  type Ask,
  type AskAnswer,
  AskButton,
  AskField,
  type AskRequest,
  type AskResult,
  type AskValues,
  ApiError,
  answerLabel,
  askStatus,
  ASK_NAME_RE,
  buttonId,
  isOpenChannel,
  isSecretRef,
  laptopKeyClaim,
  type NoteView,
  SECRET_ASK_DEFAULT_TTL_MS,
  SECRET_MAX,
  type TrustedKey,
  TRUST_TTL_MS,
  verifyAnswer,
  verifyTrustAnswer,
  withResult,
} from "@jot/core"
import { randomBytes, toBase64Url } from "@jot/crypto"
import { encode } from "uqr"
import { z } from "zod"
import { CliError, CliExit, type Context, writePrivate } from "./context.ts"
import {
  ensureLaptopKey,
  loadLaptopKey,
  type SecretFile,
  SecretRefused,
  takeSecrets,
  writeSecretFile,
} from "./secrets.ts"

/** What the trust file needs: no server, no keys. */
type Local = Pick<Context, "io" | "cfg">

/* ------------------------------ durations ------------------------------ */

/** "90s", "30m", "6h", "7d" → milliseconds. */
export function parseDuration(s: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/.exec(s.trim())
  if (!m) throw new CliError(`not a duration: ${s} (use e.g. 90s, 30m, 6h, 7d)`)
  const unit = { s: 1000, m: 60_000, h: 3600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"]
  return Math.round(Number(m[1]) * unit)
}

/* ------------------------------ trust store ----------------------------- */

const TrustFile = z.object({
  v: z.literal(1),
  devices: z.array(
    z.object({
      name: z.string(),
      fingerprint: z.string(),
      public: z.string(),
      device: z.string().default(""),
      addedAt: z.string(),
    }),
  ),
})
type TrustFile = z.output<typeof TrustFile>
export type TrustedDevice = TrustFile["devices"][number]

export function trustPath(ctx: Local): string {
  return ctx.io.env.JOT_TRUST_FILE ?? join(ctx.cfg.configDir, "trusted-devices.json")
}

export function loadTrust(ctx: Local): TrustedDevice[] {
  const path = trustPath(ctx)
  if (!existsSync(path)) return []
  try {
    return TrustFile.parse(JSON.parse(readFileSync(path, "utf8"))).devices
  } catch {
    throw new CliError(`cannot read ${path}`)
  }
}

function saveTrust(ctx: Local, devices: TrustedDevice[]): void {
  writePrivate(trustPath(ctx), JSON.stringify({ v: 1, devices }, null, 2) + "\n")
}

export function trustedKeys(ctx: Local): TrustedKey[] {
  return loadTrust(ctx).map(({ name, fingerprint, public: pub }) => ({
    name,
    fingerprint,
    public: pub,
  }))
}

/* ------------------------------ rendering ------------------------------ */

function hhmm(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
}

/** One line for `jot list`: the buttons and where the question stands. */
export function askSummary(ask: Ask, now = Date.now()): string {
  const buttons = ask.buttons.map((b) => `[${b.label}]`).join(" ")
  const s = askStatus(ask, now)
  const state =
    s === "open"
      ? `open, expires ${hhmm(ask.expiresAt)}`
      : s === "answered"
        ? `answered: ${answerLabel(ask)}`
        : s === "received" || s === "done" || s === "failed"
          ? `${answerLabel(ask)} → ${s} on ${ask.result!.by}`
          : s
  return `${buttons} · ${state}`
}

/** The question's block for `jot show` and `jot read`. */
export function askLines(ask: Ask, trusted: TrustedKey[], now = Date.now()): string[] {
  const out: string[] = []
  if (ask.kind === "trust") out.push(`  🔑 trust request from ${ask.from ?? "a laptop"}`)
  if (ask.action) out.push(`  ⚡ ${ask.action.name} on ${ask.action.host}`)
  for (const f of ask.fields) {
    const v = ask.answer?.values[f.id]
    const shown =
      f.type === "checkbox"
        ? v === true
          ? "☑"
          : "☐"
        : f.type === "secret"
          ? isSecretRef(v)
            ? "(secret)"
            : "…"
          : typeof v === "string" && v
            ? v
            : "…"
    const extra = f.type === "choice" ? `  (${f.options.join(" / ")})` : ""
    out.push(`  ${f.label}: ${shown}${ask.answer ? "" : extra}`)
  }
  out.push(
    `  ${ask.buttons.map((b) => `[ ${b.label} ]`).join("  ")}     ${askStatus(ask, now) === "open" ? "expires" : "expired"} ${hhmm(ask.expiresAt)}`,
  )
  const a = ask.answer
  if (a) {
    const pinned = trusted.find((k) => k.fingerprint === a.key)
    const who = pinned ? `${pinned.name} (${a.key})` : `${a.device} (${a.key}, not trusted here)`
    out.push(`  ✓ ${answerLabel(ask)} · ${who} · ${hhmm(a.at)}`)
  }
  const r = ask.result
  if (r) {
    const mark = r.status === "done" || r.status === "received" ? "✓" : "✗"
    out.push(`  ${mark} ${r.status} on ${r.by} · ${hhmm(r.at)}${r.text ? ` · ${r.text}` : ""}`)
  }
  return out
}

/** The ask in `--json` output: everything but the signature and keys. */
export function askJson(ask: Ask, now = Date.now()) {
  return {
    kind: ask.kind,
    status: askStatus(ask, now),
    expiresAt: new Date(ask.expiresAt).toISOString(),
    buttons: ask.buttons,
    fields: ask.fields,
    ...(ask.action ? { action: ask.action } : {}),
    ...(ask.answer ? { answer: answerJson(ask, ask.answer) } : {}),
    ...(ask.result ? { result: { ...ask.result, at: new Date(ask.result.at).toISOString() } } : {}),
  }
}

/** Values for output: a secret field shows only that it was sent (or its file, when taken here). */
function shownValues(ask: Ask, a: AskAnswer, files: Record<string, SecretFile> = {}) {
  const out: Record<string, unknown> = { ...a.values }
  for (const f of ask.fields) {
    if (f.type !== "secret") continue
    const file = files[f.id]
    out[f.id] = file
      ? { secretFile: file.path, expiresAt: new Date(file.expiresAt).toISOString() }
      : isSecretRef(a.values[f.id])
        ? { secret: true }
        : ""
  }
  return out
}

function answerJson(ask: Ask, a: AskAnswer, files?: Record<string, SecretFile>) {
  return {
    button: a.button,
    label: answerLabel(ask),
    values: shownValues(ask, a, files),
    device: a.device,
    key: a.key,
    at: new Date(a.at).toISOString(),
  }
}

/* ------------------------------ waiting ------------------------------ */

export type WaitOutcome =
  | {
      kind: "answered"
      view: NoteView
      ask: Ask
      answer: AskAnswer
      signer?: TrustedKey
      /** Secret fields, each in a one-use file (ADR-0025). */
      secrets: Record<string, SecretFile>
    }
  | { kind: "result"; view: NoteView; ask: Ask; result: AskResult }
  | { kind: "expired" | "timeout" | "deleted" | "closed" }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Waits for the next change on the server, then syncs. Rides out network errors. */
export async function nextChange(ctx: Context, maxMs: number): Promise<void> {
  const timeoutS = Math.max(1, Math.min(20, Math.ceil(maxMs / 1000)))
  try {
    await ctx.nb.flush()
    await ctx.nb.api.waitForChange(ctx.nb.replica.cursor, { timeoutS })
    await ctx.nb.sync()
  } catch (e) {
    if (!(e instanceof ApiError) || (e.status !== 0 && e.status < 500)) throw e
    await sleep(Math.min(5000, maxMs))
  }
}

/** Records a result on the ask. False if the note changed first (the caller looks again). */
async function record(ctx: Context, id: string, result: Omit<AskResult, "by" | "at">) {
  const outcome = await ctx.nb.updateAsk(id, (a) =>
    withResult(a, { ...result, by: ctx.cfg.host, at: Date.now() }),
  )
  return outcome !== "rejected"
}

/**
 * Waits until a question is answered by a trusted device, expires, is deleted, or `deadline`
 * passes. A plain ask is marked received; an answer from a device this laptop doesn't trust is
 * refused, which reopens the question. An action ask is its host's to verify and run: this
 * waits for the host's result instead.
 */
export async function waitForAnswer(
  ctx: Context,
  id: string,
  deadline: number,
): Promise<WaitOutcome> {
  const opened = new Map<string, Record<string, SecretFile>>()
  for (;;) {
    const row = ctx.nb.replica.notes.get(id)
    if (!row || row.deletedAt !== null) return { kind: "deleted" }
    const view = await ctx.nb.noteView(row)
    // Moved into a locked channel: it can't be answered here any more.
    if (!view?.ask || view.locked) return { kind: "deleted" }
    const ask = view.ask
    const status = askStatus(ask)
    if (status === "closed") return { kind: "closed" }
    if (ask.action) {
      if (status === "done" || status === "failed")
        return { kind: "result", view, ask, result: ask.result! }
      if (status === "expired") return { kind: "expired" }
    } else if (ask.answer) {
      const v = await verifyAnswer({
        noteId: id,
        text: view.text,
        ask,
        trusted: trustedKeys(ctx),
      })
      let reason = v.ok ? null : v.reason
      if (v.ok) {
        // Secrets are taken once, so keep them across a retry of the write below.
        const key = `${ask.nonce}.${v.answer.sig}`
        if (!opened.has(key) && !ask.result) {
          try {
            const values = await takeSecrets(ctx, id, ask, v.answer.values)
            const files: Record<string, SecretFile> = {}
            for (const [f, value] of Object.entries(values)) files[f] = writeSecretFile(ctx, value)
            opened.set(key, files)
          } catch (e) {
            if (!(e instanceof SecretRefused)) throw e
            reason = e.message
          }
        }
        if (reason === null) {
          if (ask.result || (await record(ctx, id, { status: "received" })))
            return {
              kind: "answered",
              view,
              ask,
              answer: v.answer,
              signer: v.signer,
              secrets: opened.get(key) ?? {},
            }
          continue
        }
      }
      ctx.io.err(`refused an answer: ${reason}`)
      if (await record(ctx, id, { status: "rejected", text: reason! })) continue
    } else if (status === "expired") {
      if (!ask.result) await record(ctx, id, { status: "expired" })
      return { kind: "expired" }
    }
    const left = Math.min(deadline, ask.expiresAt + 1000) - Date.now()
    if (deadline - Date.now() <= 0) return { kind: "timeout" }
    await nextChange(ctx, Math.max(1000, left))
  }
}

/** Prints an outcome and ends with its exit code: 0 answered or done, 2 expired or timed
 * out, 3 deleted or closed, 4 the action failed. */
function finish(ctx: Context, id: string, o: WaitOutcome, json: boolean): void {
  if (o.kind === "answered") {
    if (json) {
      ctx.io.out(
        JSON.stringify({
          id,
          status: "answered",
          ...answerJson(o.ask, o.answer, o.secrets),
          ...(o.signer ? { trusted: o.signer.name } : {}),
        }),
      )
    } else {
      ctx.io.out(answerLabel(o.ask) ?? o.answer.button)
      for (const [k, v] of Object.entries(o.answer.values)) {
        const file = o.secrets[k]
        const secret = o.ask.fields.some((f) => f.id === k && f.type === "secret")
        ctx.io.out(`${k}: ${file ? `(secret) ${file.path}` : secret ? "" : String(v)}`)
      }
      if (Object.keys(o.secrets).length)
        ctx.io.err(
          'Each secret is in a file only you can read, deleted in 5 minutes: use it as `cmd < "$file"` ' +
            'or "$(cat "$file")", then `rm -f "$file"`. Never echo it.',
        )
    }
    return
  }
  if (o.kind === "result") {
    if (json)
      ctx.io.out(
        JSON.stringify({
          id,
          status: o.result.status,
          by: o.result.by,
          text: o.result.text ?? null,
          ...(o.ask.answer ? { answer: answerJson(o.ask, o.ask.answer) } : {}),
        }),
      )
    else
      ctx.io.out(`${o.result.status} on ${o.result.by}${o.result.text ? `: ${o.result.text}` : ""}`)
    if (o.result.status === "failed") throw new CliExit(4)
    return
  }
  if (json) ctx.io.out(JSON.stringify({ id, status: o.kind }))
  else if (o.kind === "timeout")
    ctx.io.err(`no answer yet; the question is still open (\`jot wait ${id}\`)`)
  else ctx.io.err(o.kind === "expired" ? "the question expired" : `the question was ${o.kind}`)
  throw new CliExit(o.kind === "expired" || o.kind === "timeout" ? 2 : 3)
}

/* ------------------------------ jot ask ------------------------------ */

export interface AskOpts {
  channel?: string
  button?: string[]
  text?: string[]
  choice?: string[]
  check?: string[]
  /** Secret fields (ADR-0025): masked on the phone, encrypted to one laptop only. */
  secret?: string[]
  /** Secret fields that take a one-time code (the phone offers its OTP autofill). */
  otp?: string[]
  required?: string[]
  confirm?: string
  danger?: string[]
  skip?: string[]
  spec?: string
  action?: string
  on?: string
  expires?: string
  timeout?: string
  wait?: boolean
  /** false with --no-notify: don't wake the owner's subscribed browsers (ADR-0024). */
  notify?: boolean
  json?: boolean
}

/** "id" or "id:Label" → [id, label]. */
function idLabel(spec: string, what: string): [string, string] {
  const i = spec.indexOf(":")
  const id = (i === -1 ? spec : spec.slice(0, i)).trim()
  const label = (i === -1 ? id : spec.slice(i + 1)).trim()
  if (!ASK_NAME_RE.test(id))
    throw new CliError(`${what} id must be lowercase letters, digits, . _ or -: ${id}`)
  return [id, label || id]
}

const SpecFile = z.object({
  buttons: z.array(z.union([z.string(), AskButton.partial({ id: true })])).optional(),
  fields: z.array(AskField).optional(),
})

/** Builds the buttons and fields from flags, or from a JSON spec. */
export async function buildAsk(
  opts: AskOpts,
  readSpec: () => Promise<string>,
): Promise<{ buttons: AskButton[]; fields: AskField[] }> {
  const fields: AskField[] = []
  const buttons: AskButton[] = []
  const taken = new Set<string>()
  const addButton = (b: Omit<AskButton, "id"> & { id?: string }) => {
    const id = b.id && ASK_NAME_RE.test(b.id) && !taken.has(b.id) ? b.id : buttonId(b.label, taken)
    taken.add(id)
    buttons.push({ ...b, id })
  }
  if (opts.spec !== undefined) {
    let spec: z.output<typeof SpecFile>
    try {
      spec = SpecFile.parse(JSON.parse(await readSpec()))
    } catch {
      throw new CliError("bad --spec: expected {buttons: [...], fields: [...]} as JSON")
    }
    for (const b of spec.buttons ?? []) addButton(typeof b === "string" ? { label: b } : b)
    fields.push(...(spec.fields ?? []))
  }
  for (const t of opts.text ?? []) {
    const [id, label] = idLabel(t, "--text")
    fields.push({ type: "text", id, label })
  }
  for (const c of opts.choice ?? []) {
    const eq = c.indexOf("=")
    if (eq === -1) throw new CliError(`--choice needs options: ${c} (e.g. account=Personal,Work)`)
    const [id, label] = idLabel(c.slice(0, eq), "--choice")
    const options = c
      .slice(eq + 1)
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean)
    if (!options.length) throw new CliError(`--choice ${id} has no options`)
    fields.push({ type: "choice", id, label, options })
  }
  for (const c of opts.check ?? []) {
    const [id, label] = idLabel(c, "--check")
    fields.push({ type: "checkbox", id, label })
  }
  for (const c of opts.secret ?? []) {
    const [id, label] = idLabel(c, "--secret")
    fields.push({ type: "secret", id, label, max: SECRET_MAX })
  }
  for (const o of opts.otp ?? []) {
    let f = fields.find((x) => x.id === o)
    if (!f) {
      const [id, label] = idLabel(o, "--otp")
      f = { type: "secret", id, label, max: SECRET_MAX }
      fields.push(f)
    }
    if (f.type !== "secret") throw new CliError(`--otp ${o}: not a secret field`)
    f.otp = true
  }
  for (const r of opts.required ?? []) {
    const f = fields.find((x) => x.id === r)
    if (!f || f.type === "checkbox")
      throw new CliError(`--required ${r}: no such text, choice or secret field`)
    f.required = true
  }
  const ids = new Set<string>()
  for (const f of fields) {
    if (ids.has(f.id)) throw new CliError(`two fields are called ${f.id}`)
    ids.add(f.id)
  }
  for (const label of opts.button ?? []) addButton({ label })
  for (const label of opts.danger ?? []) addButton({ label, style: "danger" })
  for (const label of opts.skip ?? []) addButton({ label, skip: true })
  if (!buttons.length) {
    addButton({ label: fields.length ? "Submit" : "OK", style: "primary" })
    // A form always has a way out that sends nothing; required fields may stay empty.
    if (fields.length) addButton({ label: "Decline", skip: true })
  }
  if (opts.confirm) buttons[0]!.confirm = opts.confirm
  if (buttons.length > 6) throw new CliError("at most 6 buttons")
  return { buttons, fields }
}

/**
 * Wakes the owner's subscribed browsers with an empty push (ADR-0024). Best effort: a question
 * that was posted stays posted when push isn't set up or the push service is down.
 */
async function notify(ctx: Context, ttlMs: number): Promise<void> {
  try {
    await ctx.nb.api.pushNotify({ ttl: Math.min(7 * 86_400, Math.ceil(ttlMs / 1000)) })
  } catch {
    /* not configured, or unreachable: the card is there when the app next opens */
  }
}

export async function ask(
  ctx: Context,
  text: string,
  opts: AskOpts,
  readSpec: () => Promise<string>,
  resolveChannel: (ref: string | undefined) => Promise<{ id: string }>,
): Promise<void> {
  if (!text.trim()) throw new CliError("no question given")
  if (!!opts.action !== !!opts.on)
    throw new CliError("--action needs --on <host> (the laptop that runs it), and the reverse")
  for (const [flag, v] of [
    ["--action", opts.action],
    ["--on", opts.on],
  ] as const)
    if (v !== undefined && !ASK_NAME_RE.test(v))
      throw new CliError(`${flag} must be lowercase letters, digits, . _ or -`)
  const ch = await resolveChannel(opts.channel)
  const row = ctx.nb.replica.channels.get(ch.id)
  if (!row || !isOpenChannel(row))
    throw new CliError("questions work only in open channels: agents can't read locked answers")
  const wait = opts.wait !== false
  if (wait && !opts.action && !loadTrust(ctx).length)
    throw new CliError(
      "no trusted devices on this laptop, so no answer could be accepted: run `jot trust add` " +
        "and scan the code with your phone (or use --no-wait)",
    )
  const { buttons, fields } = await buildAsk(opts, readSpec)
  const secret = fields.some((f) => f.type === "secret")
  // The phone encrypts a secret to the laptop it goes to: this one, unless an action runs it.
  if (secret && (opts.on ?? ctx.cfg.host) === ctx.cfg.host && !loadLaptopKey(ctx))
    throw new CliError(
      "this laptop has no key for secret fields yet: run `jot trust add` and scan it with the phone",
    )
  const ttlMs = opts.expires
    ? parseDuration(opts.expires)
    : secret
      ? SECRET_ASK_DEFAULT_TTL_MS
      : 3600_000
  const req: AskRequest = { kind: "ask", buttons, fields, ttlMs, from: ctx.cfg.host }
  if (opts.action && opts.on) req.action = { name: opts.action, host: opts.on }
  const note = await ctx.nb.ask(ch.id, text, req)
  if (await ctx.nb.pendingCount()) throw new CliError("the server did not accept the question")
  if (opts.notify !== false) await notify(ctx, ttlMs)
  if (!wait) {
    ctx.io.out(opts.json ? JSON.stringify({ id: note.id, status: "open" }) : note.id)
    return
  }
  const name = await ctx.nb.channelName(row)
  ctx.io.err(
    `Asked in #${name ?? ch.id} (${note.id}). Waiting… (Ctrl-C leaves it open; \`jot wait ${note.id}\` resumes)`,
  )
  const timeout = opts.timeout ? parseDuration(opts.timeout) : ttlMs
  finish(ctx, note.id, await waitForAnswer(ctx, note.id, Date.now() + timeout), !!opts.json)
}

export async function waitCmd(
  ctx: Context,
  id: string,
  opts: { timeout?: string; json?: boolean },
): Promise<void> {
  const noteId = id.toUpperCase()
  const row = ctx.nb.replica.notes.get(noteId)
  if (!row) throw new CliError("no such note")
  const view = await ctx.nb.noteView(row)
  if (view && !view.ask) throw new CliError("that note isn't a question")
  const deadline = Date.now() + (opts.timeout ? parseDuration(opts.timeout) : 30 * 86_400_000)
  finish(ctx, noteId, await waitForAnswer(ctx, noteId, deadline), !!opts.json)
}

/* ------------------------------ jot trust ------------------------------ */

/** A QR code drawn with half blocks, dark on light whatever the terminal's theme. */
export function terminalQr(text: string): string {
  const qr = encode(text, { ecc: "L", border: 2 })
  const lines: string[] = []
  for (let y = 0; y < qr.size; y += 2) {
    let line = "\x1b[30;47m"
    for (let x = 0; x < qr.size; x++) {
      const top = qr.data[y]![x]!
      const bottom = qr.data[y + 1]?.[x] ?? false
      line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " "
    }
    lines.push(line + "\x1b[0m")
  }
  return lines.join("\n")
}

export async function trustAdd(
  ctx: Context,
  opts: { channel?: string; name?: string; json?: boolean },
  resolveChannel: (ref: string | undefined) => Promise<{ id: string }>,
): Promise<void> {
  if (opts.name !== undefined && !ASK_NAME_RE.test(opts.name))
    throw new CliError("--name must be lowercase letters, digits, . _ or -")
  const ch = await resolveChannel(opts.channel)
  const host = ctx.cfg.host
  const note = await ctx.nb.ask(
    ch.id,
    `Let this device answer questions and run actions on ${host}? Only for a code on your own laptop's screen, shown just now.`,
    {
      kind: "trust",
      from: host,
      buttons: [{ id: "trust", label: "Trust", style: "primary" }],
      ttlMs: TRUST_TTL_MS,
    },
  )
  if (await ctx.nb.pendingCount()) throw new CliError("the server did not accept the request")
  // The MAC key goes only into the link's fragment, which browsers never send to the server.
  const macKey = randomBytes(32)
  // This laptop's own key rides along, vouched for by the same MAC key: the phone pins it and
  // encrypts secret fields to it (ADR-0025). The note id is needed first, hence a second write.
  const recipient = await ensureLaptopKey(ctx)
  const claim = await laptopKeyClaim(macKey, note.id, note.ask!, recipient)
  if (
    (await ctx.nb.updateAsk(note.id, (a) => ({ ...a, laptop: claim }))) !== "sent" ||
    (await ctx.nb.pendingCount())
  )
    throw new CliError("the server did not accept the request")
  const link = `${ctx.cfg.server}/#/trust/${note.id}.${toBase64Url(macKey)}`
  ctx.io.err(
    "Scan this with the phone's camera, or in Jotter: Settings → Pair a device → Scan code. One use, 10 minutes:",
  )
  if (ctx.io.stdoutIsTty) ctx.io.err(terminalQr(link))
  ctx.io.err(link)
  ctx.io.err("Waiting…")
  for (;;) {
    const row = ctx.nb.replica.notes.get(note.id)
    const view = row && row.deletedAt === null ? await ctx.nb.noteView(row) : null
    if (!view?.ask) throw new CliError("the trust request was deleted")
    const a = view.ask
    if (askStatus(a) === "expired" || askStatus(a) === "closed") {
      if (!a.result) await record(ctx, note.id, { status: "expired" })
      ctx.io.err("the code expired; run `jot trust add` again")
      throw new CliExit(2)
    }
    if (a.answer && !a.result) {
      const v = await verifyTrustAnswer({ noteId: note.id, text: view.text, ask: a, macKey })
      if (!v.ok) {
        ctx.io.err(`refused: ${v.reason}`)
        await record(ctx, note.id, { status: "rejected", text: v.reason })
        continue
      }
      const devices = loadTrust(ctx)
      const existing = devices.find((d) => d.fingerprint === v.key.fingerprint)
      let name = existing?.name ?? opts.name ?? buttonId(v.device || "device")
      for (let i = 2; !existing && devices.some((d) => d.name === name); i++)
        name = `${opts.name ?? buttonId(v.device || "device")}-${i}`
      if (!existing)
        saveTrust(ctx, [
          ...devices,
          {
            name,
            fingerprint: v.key.fingerprint,
            public: v.key.public,
            device: v.device,
            addedAt: new Date().toISOString(),
          },
        ])
      await record(ctx, note.id, { status: "done", text: `trusted on ${host} as ${name}` })
      // An app from before ADR-0025 answers without the laptop key (it drops what it doesn't
      // know), so it pinned nothing: its buttons work here, its secret fields can't.
      const laptopKey = a.laptop?.recipient === recipient
      if (opts.json)
        ctx.io.out(
          JSON.stringify({ name, fingerprint: v.key.fingerprint, device: v.device, laptopKey }),
        )
      else ctx.io.out(`✓ Trusted "${name}" · ${v.device} · ${v.key.fingerprint}`)
      if (!laptopKey)
        ctx.io.err(
          `! That device's app is out of date: it didn't take ${host}'s key, so it can't send secret fields here. Reopen Jotter there, then run \`jot trust add\` again.`,
        )
      return
    }
    await nextChange(ctx, a.expiresAt - Date.now() + 1000)
  }
}

export function trustList(ctx: Local, opts: { json?: boolean }): void {
  const devices = loadTrust(ctx)
  if (opts.json) {
    ctx.io.out(
      JSON.stringify(
        devices.map(({ public: _p, ...d }) => d),
        null,
        2,
      ),
    )
    return
  }
  if (!devices.length) ctx.io.err("no trusted devices: `jot trust add` to add your phone")
  for (const d of devices)
    ctx.io.out(
      `${d.name.padEnd(16)}  ${d.fingerprint}  ${d.device}  added ${d.addedAt.slice(0, 10)}`,
    )
}

export function trustRemove(ctx: Local, name: string): void {
  const devices = loadTrust(ctx)
  const keep = devices.filter((d) => d.name !== name && d.fingerprint !== name)
  if (keep.length === devices.length) throw new CliError(`no trusted device called ${name}`)
  saveTrust(ctx, keep)
  ctx.io.out(`removed ${name}; answers it signs are no longer accepted on this laptop`)
}

export type { AskValues }
