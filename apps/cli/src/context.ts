/** Configuration, local caches and the notebook for one CLI invocation. */
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir, hostname } from "node:os"
import { dirname, join, resolve } from "node:path"
import {
  Api,
  ApiError,
  MAX_SCOPE_CHANNELS,
  Notebook,
  Replica,
  type PlainEntry,
  type ReplicaSnapshot,
} from "@jot/core"
import { isHybridIdentity, parseIdentity } from "@jot/crypto"
import { z } from "zod"
import { shrinkPreviewImage } from "./images.ts"

export interface Io {
  out(s: string): void
  err(s: string): void
  /** Reads all of stdin as text. */
  readStdin(): Promise<string>
  stdinIsTty: boolean
  /** Whether stdout is a terminal, and how wide: `jot show` draws images only there. */
  stdoutIsTty?: boolean
  columns?: number
  env: Record<string, string | undefined>
  cwd: string
}

export class CliError extends Error {
  override name = "CliError"
}

/** Ends a command with an exit code other than 0 or 1, after it printed what it had to. */
export class CliExit extends Error {
  override name = "CliExit"
  constructor(readonly code: number) {
    super(`exit ${code}`)
  }
}

export interface Config {
  server: string
  openKeyFile?: string
  notesDir: string
  lockedNotesDir: string
  cacheDir: string
  /** Where config.json lives; the trusted device keys and actions sit next to it. */
  configDir: string
  /** A paired laptop's session and channel keys (`jot pair`, ADR-0027). */
  deviceFile: string
  /** Local state: answers this laptop already acted on (ADR-0022). */
  stateDir: string
  /** This laptop's name on asks and results, e.g. "mbp". Default: the hostname. */
  host: string
  defaultChannel?: string
}

/** A hostname as an ask host name: lowercase letters, digits, dot, dash and underscore. */
export function hostName(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/\.local$/, "")
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[^a-z0-9]+/, "")
      .slice(0, 64) || "laptop"
  )
}

export function loadConfig(io: Io): Config {
  const env = io.env
  const home = env.HOME ?? homedir()
  const configPath =
    env.JOT_CONFIG ?? join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "jot", "config.json")
  let file: Partial<Config> = {}
  if (existsSync(configPath)) {
    try {
      file = JSON.parse(readFileSync(configPath, "utf8")) as Partial<Config>
    } catch {
      throw new CliError(`cannot parse ${configPath}`)
    }
  }
  const server = env.JOT_SERVER ?? file.server
  if (!server)
    throw new CliError(
      "no server configured: set JOT_SERVER or `server` in ~/.config/jot/config.json",
    )
  const expand = (p: string) => resolve(io.cwd, p.replace(/^~(?=\/|$)/, home))
  const cfg: Config = {
    server: server.replace(/\/$/, ""),
    notesDir: expand(env.JOT_NOTES_DIR ?? file.notesDir ?? "~/jot/notes"),
    lockedNotesDir: expand(env.JOT_LOCKED_NOTES_DIR ?? file.lockedNotesDir ?? "~/jot/notes-locked"),
    cacheDir: expand(env.JOT_CACHE_DIR ?? join(env.XDG_CACHE_HOME ?? join(home, ".cache"), "jot")),
    configDir: dirname(configPath),
    deviceFile: expand(env.JOT_DEVICE_FILE ?? join(dirname(configPath), "device.json")),
    stateDir: expand(
      env.JOT_STATE_DIR ?? join(env.XDG_STATE_HOME ?? join(home, ".local", "state"), "jot"),
    ),
    host: hostName(env.JOT_HOST ?? file.host ?? hostname()),
  }
  const keyFile = env.JOT_OPEN_KEY_FILE ?? file.openKeyFile
  if (keyFile) cfg.openKeyFile = expand(keyFile)
  const def = env.JOT_DEFAULT_CHANNEL ?? file.defaultChannel
  if (def) cfg.defaultChannel = def
  return cfg
}

const PLATFORM: Record<string, string> = { darwin: "Macintosh", win32: "Windows", linux: "Linux" }

/** How the CLI names itself to the server, e.g. on a pairing the phone approves. */
export const USER_AGENT = `jot-cli/1 (${PLATFORM[process.platform] ?? process.platform})`

/**
 * Request headers: the CLI's user agent, and Cloudflare Access service-token headers from the
 * environment, if set.
 */
export function accessHeaders(io: Io): () => Record<string, string> {
  const id = io.env.CF_ACCESS_CLIENT_ID
  const secret = io.env.CF_ACCESS_CLIENT_SECRET
  const headers: Record<string, string> = { "user-agent": USER_AGENT }
  if (id && secret)
    Object.assign(headers, { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret })
  return () => headers
}

/**
 * A laptop paired to some open channels (ADR-0027): its device session and those channels' own
 * keys, never the open key. Mode 600, next to config.json.
 */
export const DeviceFile = z.object({
  server: z.string(),
  id: z.string(),
  token: z.string().startsWith("jotd_"),
  scope: z.array(z.string()).min(1).max(MAX_SCOPE_CHANNELS),
  channelKeys: z.array(z.string().refine(isHybridIdentity)).min(1).max(MAX_SCOPE_CHANNELS),
})
export type DeviceFile = z.infer<typeof DeviceFile>

/** The device file as it is, whatever server it is for. */
export function readDevice(cfg: Config): DeviceFile | null {
  if (!existsSync(cfg.deviceFile)) return null
  try {
    return DeviceFile.parse(JSON.parse(readFileSync(cfg.deviceFile, "utf8")))
  } catch {
    throw new CliError(`cannot read ${cfg.deviceFile}`)
  }
}

export function loadDevice(cfg: Config): DeviceFile | null {
  const device = readDevice(cfg)
  if (!device) return null
  if (device.server !== cfg.server)
    throw new CliError(`${cfg.deviceFile} is for another server; run \`jot unpair\` first`)
  return device
}

export function readOpenKey(io: Io, cfg: Config): string | undefined {
  if (io.env.JOT_OPEN_KEY) return parseIdentity(io.env.JOT_OPEN_KEY)
  if (cfg.openKeyFile) {
    if (!existsSync(cfg.openKeyFile))
      throw new CliError(`open key file not found: ${cfg.openKeyFile}`)
    return parseIdentity(readFileSync(cfg.openKeyFile, "utf8"))
  }
  return undefined
}

/** Writes a file atomically with owner-only permissions. */
export function writePrivate(path: string, data: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, data, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
}

export class Context {
  readonly nb: Notebook
  readonly #replicaPath: string
  readonly #plainPath: string

  private constructor(
    readonly io: Io,
    readonly cfg: Config,
    /** Set when this laptop was paired with `jot pair` and has no open key. */
    readonly device: DeviceFile | null,
  ) {
    ;[this.#replicaPath, this.#plainPath] = cachePaths(cfg, device)
    const api = new Api({
      baseUrl: cfg.server,
      headers: accessHeaders(io),
      ...(device ? { session: () => device.token } : {}),
    })
    let snapshot: ReplicaSnapshot | undefined
    try {
      snapshot = JSON.parse(readFileSync(this.#replicaPath, "utf8")) as ReplicaSnapshot
    } catch {
      snapshot = undefined
    }
    this.nb = new Notebook({
      api,
      replica: Replica.from(snapshot),
      shrinkImage: shrinkPreviewImage,
    })
  }

  static async create(io: Io, opts: { requireOpenKey?: boolean } = {}): Promise<Context> {
    const cfg = loadConfig(io)
    const key = readOpenKey(io, cfg)
    // The open key wins: a paired laptop has no open key, and `jot pair` refuses one that does.
    const device = key ? null : loadDevice(cfg)
    const ctx = new Context(io, cfg, device)
    if (device) {
      await ctx.nb.keys.setChannelKeys(device.channelKeys)
    } else {
      if (!key && opts.requireOpenKey !== false) {
        throw new CliError(
          "no open key: set JOT_OPEN_KEY_FILE (or JOT_OPEN_KEY), or `openKeyFile` in the config; " +
            "or run `jot pair` to reach one channel",
        )
      }
      await ctx.nb.keys.setOpenKey(key)
    }
    try {
      await ctx.nb.sync()
    } catch (e) {
      // Only the Worker's own answers: a proxy's or captive portal's redirect also reads as 401.
      if (device && e instanceof ApiError && SIGNED_OUT.has(e.code)) {
        // Signed out from another device, or idle too long: forget everything, like the app.
        forgetDevice(cfg, device)
        throw new CliError("this laptop was signed out; run `jot pair` to pair it again")
      }
      throw e
    }
    try {
      ctx.nb.importPlainCache(JSON.parse(readFileSync(ctx.#plainPath, "utf8")) as PlainEntry[])
    } catch {
      /* no cache yet */
    }
    return ctx
  }

  /** Whether this laptop reaches only some channels, paired with `jot pair`. */
  get scoped(): boolean {
    return this.device !== null
  }

  /** Persists the ciphertext replica and the open-channel plaintext cache (never locked plaintext). */
  save(): void {
    writePrivate(this.#replicaPath, JSON.stringify(this.nb.replica.snapshot()))
    writePrivate(this.#plainPath, JSON.stringify(this.nb.exportPlainCache()))
  }
}

/** What the Worker answers a device session it no longer accepts. */
const SIGNED_OUT = new Set(["session_revoked", "session_expired", "unauthenticated"])

/** The replica and plaintext cache files; a paired laptop's are its own, apart from any other. */
function cachePaths(cfg: Config, device: DeviceFile | null): [string, string] {
  const tag = createHash("sha256")
    .update(device ? `${device.server}\n${device.id}` : cfg.server)
    .digest("hex")
    .slice(0, 12)
  return [
    join(cfg.cacheDir, `replica-${tag}.json`),
    join(cfg.cacheDir, `open-plaintext-${tag}.json`),
  ]
}

/** Deletes a paired laptop's session, channel keys and caches. */
export function forgetDevice(cfg: Config, device: DeviceFile | null): void {
  rmSync(cfg.deviceFile, { force: true })
  if (device) for (const p of cachePaths(cfg, device)) rmSync(p, { force: true })
}
