/**
 * `jot listen` (ADR-0023): runs this laptop's allowlisted actions when a device it trusts answers
 * an action ask addressed to it. A button only names an action; what runs is in
 * `<configDir>/actions.json` on this laptop, and nowhere else.
 */
import { spawn } from "node:child_process"
import { accessSync, constants, existsSync, readFileSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import {
  type Ask,
  ApiError,
  type AskButton,
  type AskField,
  type AskResult,
  type AskValues,
  ASK_CLOCK_SKEW_MS,
  ASK_MAX_TTL_MS,
  ASK_NAME_RE,
  canonicalJson,
  hasControlChars,
  isSecretRef,
  type NoteView,
  SECRET_MAX,
  rearm,
  verifyAnswer,
  withResult,
} from "@jot/core"
import { z } from "zod"
import { loadTrust, nextChange, parseDuration, trustedKeys } from "./asks.ts"
import { CliError, type Context, writePrivate } from "./context.ts"
import { redact, SecretRefused, takeSecrets } from "./secrets.ts"

type Local = Pick<Context, "io" | "cfg">

/* ------------------------------ actions.json ------------------------------ */

const name = z.string().regex(ASK_NAME_RE)
const label = z.string().min(1).max(200)
const duration = z.string().refine((s) => {
  try {
    parseDuration(s)
    return true
  } catch {
    return false
  }
}, "expected a duration like 90s, 30m, 6h")

/** A value the phone may send. Checked against this config, never against the note's form. */
const Param = z.union([
  z.strictObject({
    choice: z.array(z.string().min(1).max(200)).min(1).max(30),
    label: label.optional(),
    required: z.boolean().optional(),
  }),
  z.strictObject({
    text: z.number().int().positive().max(4000),
    label: label.optional(),
    required: z.boolean().optional(),
    multiline: z.boolean().optional(),
  }),
  z.strictObject({ flag: z.literal(true), label: label.optional() }),
  /** Masked on the phone, encrypted to this laptop only, given to the program on stdin only. */
  z.strictObject({
    secret: z.number().int().positive().max(SECRET_MAX),
    label: label.optional(),
    required: z.boolean().optional(),
    otp: z.boolean().optional(),
  }),
])
type Param = z.output<typeof Param>

const Action = z.strictObject({
  /** Absolute path of the program, then fixed arguments. Never a shell line. */
  run: z.array(z.string().min(1)).min(1),
  params: z.record(name, Param).default({}),
  /** How old an answer may be when the listener gets to it (e.g. the laptop was asleep). */
  maxAge: duration.default("1h"),
  timeout: duration.default("2m"),
  /** What of the output goes into the open note: nothing, its last line, or all of it. */
  reply: z.enum(["none", "last-line", "all"]).default("none"),
  /** A standing note with this action's form, re-armed after each run. */
  menu: z
    .union([
      z.literal(true),
      z.strictObject({
        channel: z.string().optional(),
        text: z.string().min(1).max(2000).optional(),
        button: z.string().min(1).max(60).optional(),
      }),
    ])
    .optional(),
})
export type ActionConfig = z.output<typeof Action>

const ActionsFile = z.strictObject({
  v: z.literal(1).optional(),
  actions: z.record(name, Action),
})

export function actionsPath(ctx: Local): string {
  return ctx.io.env.JOT_ACTIONS_FILE ?? join(ctx.cfg.configDir, "actions.json")
}

export function loadActions(ctx: Local): Record<string, ActionConfig> {
  const path = actionsPath(ctx)
  if (!existsSync(path))
    throw new CliError(`no actions on this laptop: create ${path} (see \`jot listen --help\`)`)
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, "utf8"))
  } catch {
    throw new CliError(`cannot parse ${path}`)
  }
  const parsed = ActionsFile.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!
    throw new CliError(`${path}: ${issue.path.join(".")}: ${issue.message}`)
  }
  const actions = parsed.data.actions
  if (!Object.keys(actions).length) throw new CliError(`${path} lists no actions`)
  for (const [n, a] of Object.entries(actions)) {
    const prog = a.run[0]!
    if (!isAbsolute(prog)) throw new CliError(`${n}: run[0] must be an absolute path`)
    try {
      accessSync(prog, constants.X_OK)
    } catch {
      throw new CliError(`${n}: ${prog} is not an executable file`)
    }
  }
  return actions
}

/* ---------------------- answers this laptop acted on ---------------------- */

/**
 * Nonces of answers this laptop ran, kept until no copy of them could still pass the checks.
 * A server that rolls a note back to its answered version can't make the action run again.
 */
class Consumed {
  readonly #path: string
  #nonces: Record<string, number>

  constructor(ctx: Local) {
    this.#path = join(ctx.cfg.stateDir, "consumed.json")
    let nonces: Record<string, number> = {}
    try {
      const f = JSON.parse(readFileSync(this.#path, "utf8")) as { nonces?: Record<string, number> }
      nonces = f.nonces ?? {}
    } catch (e) {
      if (existsSync(this.#path)) throw new CliError(`cannot read ${this.#path}`, { cause: e })
    }
    this.#nonces = nonces
  }

  has(nonce: string): boolean {
    return nonce in this.#nonces
  }

  /** Saved before the action runs: a crash mid-run never runs it twice. */
  add(nonce: string, keepUntil: number): void {
    const now = Date.now()
    const next: Record<string, number> = {}
    for (const [n, t] of Object.entries(this.#nonces)) if (t > now) next[n] = t
    next[nonce] = keepUntil
    this.#nonces = next
    writePrivate(this.#path, JSON.stringify({ v: 1, nonces: next }) + "\n")
  }
}

/** One listener per laptop: two would race for the same answers. */
function takeLock(ctx: Local): () => void {
  const path = join(ctx.cfg.stateDir, "listen.lock")
  try {
    const pid = Number(readFileSync(path, "utf8").trim())
    if (pid && pid !== process.pid) {
      try {
        process.kill(pid, 0)
        throw new CliError(`another jot listen is running (pid ${pid})`)
      } catch (e) {
        if (e instanceof CliError) throw e
        /* stale lock: that process is gone */
      }
    }
  } catch (e) {
    if (e instanceof CliError) throw e
  }
  writePrivate(path, `${process.pid}\n`)
  return () => {
    try {
      if (readFileSync(path, "utf8").trim() === String(process.pid)) rmSync(path)
    } catch {
      /* already gone */
    }
  }
}

/* ------------------------------ running ------------------------------ */

/** Checks the phone's values against the config: only declared params, only allowed values. */
function actionParams(
  a: ActionConfig,
  values: AskValues,
): { ok: true; params: AskValues } | { ok: false; reason: string } {
  const params: AskValues = {}
  for (const [id, p] of Object.entries(a.params)) {
    const v = values[id]
    if ("flag" in p) {
      if (v !== undefined && typeof v !== "boolean")
        return { ok: false, reason: `${id}: yes or no` }
      params[id] = v === true
      continue
    }
    if (v !== undefined && typeof v !== "string") return { ok: false, reason: `${id}: not text` }
    const s = v ?? ""
    if ("secret" in p) {
      // Only a sealed reference: a plain value would have been readable in the note.
      if (s && !isSecretRef(s)) return { ok: false, reason: `${id}: not sealed` }
      if (p.required && !s) return { ok: false, reason: `${id} is required` }
      params[id] = s
      continue
    }
    if ("choice" in p) {
      if (s && !p.choice.includes(s)) return { ok: false, reason: `${id}: not an allowed choice` }
    } else {
      if (s.length > p.text) return { ok: false, reason: `${id}: too long` }
      if (s.includes("\0")) return { ok: false, reason: `${id}: bad character` }
    }
    if (p.required && !s.trim()) return { ok: false, reason: `${id} is required` }
    params[id] = s
  }
  return { ok: true, params }
}

/** The child's environment: the listener's, minus jot's keys and Access tokens. */
function childEnv(base: Record<string, string | undefined>, extra: Record<string, string>) {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(base))
    if (v !== undefined && !/^(JOT_|CF_ACCESS_)/.test(k)) env[k] = v
  return { ...env, ...extra }
}

const envName = (id: string) => `JOT_PARAM_${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`

interface RunOutcome {
  ok: boolean
  /** For the log and, on failure, the note: never the output. */
  summary: string
  out: string
  ms: number
}

const MAX_OUTPUT = 64 * 1024

/** Runs the program directly (no shell) with input on stdin; kills it at the timeout. */
function execute(
  argv: string[],
  input: string,
  env: Record<string, string>,
  timeoutMs: number,
  cwd: string,
): Promise<RunOutcome> {
  const t0 = Date.now()
  return new Promise((resolve) => {
    let out = ""
    let timedOut = false
    let settled = false
    const done = (ok: boolean, summary: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok, summary, out, ms: Date.now() - t0 })
    }
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      env,
      shell: false,
      stdio: ["pipe", "pipe", "ignore"],
    })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGTERM")
      setTimeout(() => child.kill("SIGKILL"), 5000).unref()
    }, timeoutMs)
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (d: string) => {
      if (out.length < MAX_OUTPUT) out += d.slice(0, MAX_OUTPUT - out.length)
    })
    child.stdin.on("error", () => {}) // a program that doesn't read stdin
    child.stdin.end(input)
    child.on("error", () => done(false, "could not start"))
    child.on("close", (code, signal) => {
      if (timedOut) done(false, `timed out after ${Math.round(timeoutMs / 1000)} s`)
      else if (code === 0) done(true, "exit 0")
      else done(false, code === null ? `killed (${signal})` : `exit ${code}`)
    })
  })
}

function replyText(a: ActionConfig, r: RunOutcome): string | undefined {
  const out = r.out.trim()
  const shown =
    a.reply === "all"
      ? out
      : a.reply === "last-line"
        ? (out
            .split(/\r?\n/)
            .filter((l) => l.trim())
            .pop() ?? "")
        : ""
  if (r.ok) return shown ? shown.slice(0, 2000) : undefined
  return (shown ? `${r.summary}: ${shown}` : r.summary).slice(0, 2000)
}

/* ------------------------------ the listener ------------------------------ */

/** Menus live a long time and are refreshed a day before they would expire. */
const MENU_TTL_MS = ASK_MAX_TTL_MS
const MENU_REFRESH_MS = 86_400_000

function menuShape(a: ActionConfig): { fields: AskField[]; buttons: AskButton[] } {
  const fields: AskField[] = Object.entries(a.params).map(([id, p]: [string, Param]) => {
    const l = p.label ?? id
    if ("choice" in p)
      return {
        type: "choice",
        id,
        label: l,
        options: p.choice,
        ...(p.required ? { required: true } : {}),
      }
    if ("text" in p)
      return {
        type: "text",
        id,
        label: l,
        max: p.text,
        ...(p.multiline ? { multiline: true } : {}),
        ...(p.required ? { required: true } : {}),
      }
    if ("secret" in p)
      return {
        type: "secret",
        id,
        label: l,
        max: p.secret,
        ...(p.otp ? { otp: true } : {}),
        ...(p.required ? { required: true } : {}),
      }
    return { type: "checkbox", id, label: l }
  })
  const button = (typeof a.menu === "object" && a.menu.button) || "Run"
  return { fields, buttons: [{ id: "run", label: button, style: "primary" }] }
}

const stamp = () => new Date().toTimeString().slice(0, 8)

class Listener {
  readonly #consumed: Consumed
  readonly #host: string
  /** Secrets taken for an answer not yet run: the server hands each over only once. */
  readonly #taken = new Map<string, Record<string, string>>()

  constructor(
    readonly ctx: Context,
    readonly actions: Record<string, ActionConfig>,
    readonly resolveChannel: (ref: string | undefined) => Promise<{ id: string }>,
  ) {
    this.#consumed = new Consumed(ctx)
    this.#host = ctx.cfg.host
  }

  log(action: string, msg: string) {
    this.ctx.io.out(`${stamp()}  ${action}  ${msg}`)
  }

  /** Writes a result; a menu is re-armed with it. False if the note changed first. */
  async settle(id: string, result: Omit<AskResult, "by" | "at">): Promise<boolean> {
    const r: AskResult = { ...result, by: this.#host, at: Date.now() }
    const outcome = await this.ctx.nb.updateAsk(id, (a) => {
      const next = withResult(a, r)
      return a.kind === "menu" && r.status !== "received" && r.status !== "rejected"
        ? rearm(next, Date.now() + MENU_TTL_MS)
        : next
    })
    return outcome !== "rejected"
  }

  /** Posts missing menus (at start only: a menu the owner deleted stays deleted until a
   * restart) and keeps existing ones in step with the config and unexpired. */
  async menus(post: boolean): Promise<void> {
    const views = await this.ctx.nb.asks()
    for (const [n, a] of Object.entries(this.actions)) {
      if (!a.menu) continue
      const shape = menuShape(a)
      const m = views.find(
        (v) =>
          !v.locked &&
          v.ask!.kind === "menu" &&
          v.ask!.action?.name === n &&
          v.ask!.action.host === this.#host,
      )
      if (!m) {
        if (!post) continue
        const opts = typeof a.menu === "object" ? a.menu : {}
        const ch = await this.resolveChannel(opts.channel)
        await this.ctx.nb.ask(ch.id, opts.text ?? `Run ${n} on ${this.#host}`, {
          kind: "menu",
          from: this.#host,
          action: { name: n, host: this.#host },
          ...shape,
          ttlMs: MENU_TTL_MS,
        })
        this.log(n, "menu posted")
        continue
      }
      const ask = m.ask!
      if (ask.answer) continue
      const changed =
        canonicalJson(ask.fields) !== canonicalJson(shape.fields) ||
        canonicalJson(ask.buttons) !== canonicalJson(shape.buttons)
      if (changed || ask.expiresAt - Date.now() < MENU_REFRESH_MS)
        await this.ctx.nb.updateAsk(m.id, (x) => ({
          ...rearm(x, Date.now() + MENU_TTL_MS),
          ...shape,
        }))
    }
  }

  /** Handles every answered action ask addressed to this laptop, one at a time. */
  async pending(): Promise<void> {
    // Act only when everything this laptop wrote has reached the server.
    await this.ctx.nb.flush()
    if (await this.ctx.nb.pendingCount()) return
    for (const view of await this.ctx.nb.asks()) {
      const ask = view.ask!
      if (view.locked || ask.action?.host !== this.#host || !ask.answer) continue
      // A result after the answer means it was handled; `received` by us means we stopped
      // between claiming it and running it.
      const r = ask.result
      if (r && !(r.status === "received" && r.by === this.#host)) continue
      await this.one(view, ask)
    }
  }

  async one(view: NoteView, ask: Ask): Promise<void> {
    const id = view.id
    const n = ask.action!.name
    const v = await verifyAnswer({
      noteId: id,
      text: view.text,
      ask,
      trusted: trustedKeys(this.ctx),
    })
    if (!v.ok) {
      this.log(n, `✗ refused: ${v.reason}`)
      await this.settle(id, { status: "rejected", text: v.reason })
      return
    }
    const who = v.signer.name
    if (this.#consumed.has(ask.nonce)) {
      this.log(n, `✗ ${who}'s answer was already handled; not run again`)
      await this.settle(id, { status: "failed", text: "already handled; not run again" })
      return
    }
    const action = this.actions[n]
    if (!action) {
      this.log(n, `✗ ${who}: no such action here`)
      await this.settle(id, { status: "failed", text: `${this.#host} has no action called ${n}` })
      return
    }
    const button = ask.buttons.find((b) => b.id === v.answer.button)!
    if (button.skip) {
      this.log(n, `– ${who}: ${button.label}, nothing ran`)
      await this.settle(id, { status: "closed", text: `${button.label}: nothing ran` })
      return
    }
    const maxAge = parseDuration(action.maxAge)
    const age = Date.now() - v.answer.at
    if (age > maxAge) {
      this.log(n, `✗ ${who}'s answer is too old`)
      await this.settle(id, {
        status: "failed",
        text: `answered ${Math.round(age / 60_000)} min ago; ${n} takes answers up to ${action.maxAge} old`,
      })
      return
    }
    const p = actionParams(action, v.answer.values)
    if (!p.ok) {
      this.log(n, `✗ ${who}: ${p.reason}`)
      await this.settle(id, { status: "failed", text: p.reason })
      return
    }
    // Take the secrets before claiming: one that can't be opened refuses the answer, which
    // reopens the question for a fresh one.
    const key = `${ask.nonce}.${v.answer.sig}`
    let secrets = this.#taken.get(key)
    if (!secrets) {
      try {
        secrets = await takeSecrets(this.ctx, id, ask, v.answer.values)
      } catch (e) {
        if (!(e instanceof SecretRefused)) throw e
        this.log(n, `✗ ${who}: ${e.message}`)
        await this.settle(id, { status: "rejected", text: e.message })
        return
      }
      this.#taken.set(key, secrets)
    }
    // Each secret param gets its opened value; checked against this config, like the rest.
    const secretIds = Object.entries(action.params)
      .filter(([, p]) => "secret" in p)
      .map(([pid]) => pid)
    const params: AskValues = { ...p.params }
    for (const pid of secretIds) {
      const value = secrets[pid] ?? ""
      const max = (action.params[pid] as { secret: number }).secret
      if (value.length > max || hasControlChars(value)) {
        this.#taken.delete(key)
        this.log(n, `✗ ${who}: ${pid} is too long or has a control character`)
        await this.settle(id, { status: "failed", text: `${pid}: too long or a bad character` })
        return
      }
      params[pid] = value
    }
    // Claim it on the server first, so a stale copy or a second laptop loses the race here.
    if (ask.result?.status !== "received") {
      const claimed = await this.ctx.nb.updateAsk(id, (a) =>
        withResult(a, { status: "received", by: this.#host, at: Date.now() }),
      )
      if (claimed !== "sent") return // changed meanwhile, or offline: look again next round
    }
    this.#consumed.add(ask.nonce, ask.expiresAt + maxAge + ASK_CLOCK_SKEW_MS)
    this.log(n, `← ${who}  running…`)
    const input = JSON.stringify({
      action: n,
      host: this.#host,
      button: button.id,
      params,
      note: id,
      device: who,
      answeredAt: new Date(v.answer.at).toISOString(),
    })
    const env = childEnv(this.ctx.io.env, {
      JOT_ACTION: n,
      JOT_BUTTON: button.id,
      JOT_NOTE: id,
      JOT_DEVICE: who,
      // Never a secret: the environment is easier to leak (ps, crash reports, child processes).
      ...Object.fromEntries(
        Object.entries(p.params)
          .filter(([k]) => !secretIds.includes(k))
          .map(([k, x]) => [envName(k), String(x)]),
      ),
    })
    const cwd = this.ctx.io.env.HOME ?? homedir()
    const r = await execute(action.run, input, env, parseDuration(action.timeout), cwd)
    this.log(n, `${r.ok ? "✓" : "✗"} ${r.summary} (${(r.ms / 1000).toFixed(1)} s)`)
    this.#taken.delete(key)
    // The program may echo what it was given; nothing secret goes into the open note.
    const reply = replyText(action, r)
    const text = reply === undefined ? undefined : redact(reply, secrets)
    const saved = await this.settle(id, {
      status: r.ok ? "done" : "failed",
      ...(text ? { text } : {}),
    })
    if (!saved) this.log(n, "the note changed before the result was saved")
  }
}

export interface ListenOpts {
  once?: boolean
  /** Tests: stop after the current wait. */
  signal?: AbortSignal
  waitMs?: number
}

export async function listen(
  ctx: Context,
  opts: ListenOpts,
  resolveChannel: (ref: string | undefined) => Promise<{ id: string }>,
): Promise<void> {
  const actions = loadActions(ctx)
  const release = takeLock(ctx)
  try {
    const l = new Listener(ctx, actions, resolveChannel)
    const trusted = loadTrust(ctx).map((d) => d.name)
    ctx.io.out(
      `Listening as ${ctx.cfg.host} · actions: ${Object.keys(actions).join(", ")} · trusted: ${trusted.join(", ") || "none"}`,
    )
    if (!trusted.length)
      ctx.io.err("no trusted devices: every answer will be refused until `jot trust add`")
    await l.menus(true)
    for (;;) {
      try {
        await l.pending()
        await l.menus(false)
        ctx.save()
        if (opts.once || opts.signal?.aborted) return
        await nextChange(ctx, opts.waitMs ?? 20_000)
      } catch (e) {
        if (opts.once || !(e instanceof ApiError) || (e.status !== 0 && e.status < 500)) throw e
        ctx.io.err(`${stamp()}  cannot reach the server; trying again`)
        await new Promise((r) => setTimeout(r, 5000))
      }
    }
  } finally {
    release()
  }
}

/* ------------------------------ launchd ------------------------------ */

const xml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/**
 * A launchd agent that keeps `jot listen` running, like `jot.mirror.plist`: the server, open key
 * file and Access token come from `<configDir>/env` (mode 600) when it runs, never from the plist.
 */
export function launchdPlist(ctx: Local, node: string, script: string): string {
  const home = ctx.io.env.HOME ?? homedir()
  const log = join(home, "Library", "Logs", "jot-listen.log")
  const env = join(ctx.cfg.configDir, "env")
  const command = `set -a; [ -f ${sh(env)} ] && . ${sh(env)}; set +a; exec ${sh(node)} ${sh(script)} listen`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>jot.listen</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>${xml(command)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>`
}
