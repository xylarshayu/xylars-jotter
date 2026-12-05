/**
 * Secret fields on this laptop (ADR-0025). A phone encrypts what was typed to this laptop's own
 * key (never the open key, which agents hold) and uploads it; the signed answer carries only a
 * reference. This laptop takes the upload once, checks it, and hands the value on: to an action
 * on stdin, or to a waiting agent as a one-use file. The value is never printed or logged.
 */
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, chmodSync } from "node:fs"
import { join } from "node:path"
import { type Ask, ApiError, isSecretRef, openSecret, secretRefParts } from "@jot/core"
import { generateKeyPair, parseIdentity, randomBytes, recipientOf, toBase64Url } from "@jot/crypto"
import { CliError, type Context, writePrivate } from "./context.ts"

type Local = Pick<Context, "io" | "cfg">

/** How long a delivered secret file lives, like the server's copy. */
export const SECRET_FILE_TTL_MS = 5 * 60_000

/* ------------------------------ the laptop key ------------------------------ */

export function laptopKeyPath(ctx: Local): string {
  return ctx.io.env.JOT_LAPTOP_KEY_FILE ?? join(ctx.cfg.configDir, "laptop-key.txt")
}

/** This laptop's own key, if `jot trust add` made one. Not the open key. */
export function loadLaptopKey(ctx: Local): string | null {
  const path = laptopKeyPath(ctx)
  if (!existsSync(path)) return null
  try {
    return parseIdentity(readFileSync(path, "utf8"))
  } catch {
    throw new CliError(`cannot read ${path}`)
  }
}

/** The laptop key's public half, making the key (mode 600) the first time. */
export async function ensureLaptopKey(ctx: Local): Promise<string> {
  const existing = loadLaptopKey(ctx)
  if (existing) return recipientOf(existing)
  const kp = await generateKeyPair()
  writePrivate(
    laptopKeyPath(ctx),
    `# jot laptop key for ${ctx.cfg.host}: secret fields are encrypted to it (ADR-0025)\n${kp.identity}\n`,
  )
  return kp.recipient
}

/* ------------------------------ taking secrets ------------------------------ */

/** A secret that could not be opened; the answer is refused with this reason. */
export class SecretRefused extends Error {
  override name = "SecretRefused"
}

/**
 * Takes and opens every secret in an answer. The server deletes each upload as it hands it
 * over, so this works once. Network errors are thrown as they are (try again later); anything
 * else is a `SecretRefused`.
 */
export async function takeSecrets(
  ctx: Context,
  noteId: string,
  ask: Ask,
  values: Record<string, unknown>,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const fields = ask.fields.filter((f) => f.type === "secret")
  if (!fields.length) return out
  const identity = loadLaptopKey(ctx)
  for (const f of fields) {
    const ref = values[f.id]
    if (ref === undefined || ref === "") continue
    if (!isSecretRef(ref)) throw new SecretRefused(`${f.label}: not sealed`)
    if (!identity) throw new SecretRefused("this laptop has no key: run `jot trust add`")
    let body: Uint8Array | null
    try {
      body = await ctx.nb.api.takeSecret(secretRefParts(ref).id)
    } catch (e) {
      if (e instanceof ApiError && (e.status === 0 || e.status >= 500)) throw e
      throw new SecretRefused(`${f.label}: the server would not hand it over`)
    }
    if (!body) throw new SecretRefused(`${f.label}: already taken or expired; answer again`)
    try {
      out[f.id] = await openSecret({ identity, body, ref, noteId, ask, field: f.id })
    } catch (e) {
      throw new SecretRefused(`${f.label}: ${(e as Error).message}`)
    }
  }
  return out
}

/** Replaces each secret value in `text` with •••, for anything that goes into a note. */
export function redact(text: string, secrets: Record<string, string>): string {
  let s = text
  for (const v of Object.values(secrets)) if (v) s = s.split(v).join("•••")
  return s
}

/* ------------------------------ one-use files ------------------------------ */

export function secretsDir(ctx: Local): string {
  return join(ctx.cfg.stateDir, "secrets")
}

/** Deletes secret files past their time. Every run does this, in case a reaper was killed. */
export function sweepSecrets(ctx: Local, now = Date.now()): void {
  const dir = secretsDir(ctx)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const n of names) {
    const until = Number(/^(\d+)-/.exec(n)?.[1])
    if (!until || until <= now) rmSync(join(dir, n), { force: true })
  }
}

export interface SecretFile {
  path: string
  expiresAt: number
}

/**
 * Writes a value to a fresh file only this user can read, and starts a detached process that
 * deletes it after five minutes. The name holds its deadline, so any later run can sweep it.
 */
export function writeSecretFile(ctx: Local, value: string): SecretFile {
  const dir = secretsDir(ctx)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const ttl = Number(ctx.io.env.JOT_SECRET_FILE_TTL_MS) || SECRET_FILE_TTL_MS
  const expiresAt = Date.now() + Math.min(ttl, SECRET_FILE_TTL_MS)
  const path = join(dir, `${expiresAt}-${toBase64Url(randomBytes(12))}`)
  writePrivate(path, value)
  try {
    const reaper = spawn(
      "/bin/sh",
      [
        "-c",
        'sleep "$1"; rm -f "$2"',
        "jot-secret-reaper",
        String(Math.ceil((expiresAt - Date.now()) / 1000)),
        path,
      ],
      { detached: true, stdio: "ignore" },
    )
    reaper.on("error", () => {})
    reaper.unref()
  } catch {
    /* the next run's sweep deletes it */
  }
  return { path, expiresAt }
}
