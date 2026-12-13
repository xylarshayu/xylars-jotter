/**
 * `jot pair` and `jot unpair` (ADR-0027): a laptop that reaches one open channel, paired with the
 * phone like any device. The phone sends that channel's own key, never the open key; the laptop
 * keeps it with its device session in an owner-only file next to config.json. No open key and no
 * Access service token go on that laptop.
 */
import { existsSync } from "node:fs"
import { Api, ApiError, receivePairing, startPairing } from "@jot/core"
import { recipientOf } from "@jot/crypto"
import { terminalQr } from "./asks.ts"
import {
  accessHeaders,
  CliError,
  type Config,
  Context,
  type DeviceFile,
  forgetDevice,
  type Io,
  loadConfig,
  readDevice,
  readOpenKey,
  writePrivate,
} from "./context.ts"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function pair(io: Io): Promise<void> {
  const cfg = loadConfig(io)
  if (readOpenKey(io, cfg))
    throw new CliError(
      "this laptop has the open key, which reaches every open channel; `jot pair` is for one " +
        "that has no open key",
    )
  if (existsSync(cfg.deviceFile))
    throw new CliError("this laptop is already paired; run `jot unpair` first")
  const api = new Api({ baseUrl: cfg.server, headers: accessHeaders(io) })
  const req = await startPairing(api, cfg.server, { temporary: false })
  io.err(
    "On your phone, open Jotter: Settings → Pair a device → Scan code. Choose the one channel " +
      "this laptop may reach. One use, 10 minutes:",
  )
  if (io.stdoutIsTty) io.err(terminalQr(req.link))
  io.err(req.link)
  io.err(`Approve only if the phone shows this code: ${req.code}`)
  io.err("Waiting…")
  const every = Number(io.env.JOT_PAIR_POLL_MS) || 2000
  for (;;) {
    if (Date.now() > req.expiresAt) {
      await api.cancelPairing(req.id, req.secret).catch(() => {})
      throw new CliError("the code expired; run `jot pair` again")
    }
    let paired
    try {
      paired = await receivePairing(api, req)
    } catch (e) {
      await api.cancelPairing(req.id, req.secret).catch(() => {})
      throw e
    }
    if (!paired) {
      await sleep(every)
      continue
    }
    if (paired.key !== null || !paired.device.scope) {
      // The phone chose every open channel. Keep none of it: sign this session out again.
      const session = new Api({
        baseUrl: cfg.server,
        headers: accessHeaders(io),
        session: () => paired.token,
      })
      const out = await session.revokeDevice(paired.device.id).then(
        () => true,
        () => false,
      )
      throw new CliError(
        "the phone approved every open channel; this laptop takes one channel only. Run " +
          "`jot pair` again and choose Only <channel>" +
          (out ? "" : ". It couldn't sign that session out: do it in Settings → Devices"),
      )
    }
    const device: DeviceFile = {
      server: cfg.server,
      id: paired.device.id,
      token: paired.token,
      scope: paired.device.scope,
      channelKeys: paired.channelKeys,
    }
    writePrivate(cfg.deviceFile, JSON.stringify(device, null, 2) + "\n")
    break
  }
  const ctx = await Context.create(io)
  // Each key must be the key of a channel the session reaches: never the open key, even if the
  // server got the approval wrong.
  const recipients = new Set<string>()
  for (const row of ctx.nb.replica.channels.values())
    if (row.deletedAt === null && ctx.device!.scope.includes(row.id)) recipients.add(row.recipient)
  for (const key of ctx.device!.channelKeys) {
    if (!recipients.has(await recipientOf(key))) {
      await ctx.nb.api.revokeDevice(ctx.device!.id).catch(() => {})
      forgetDevice(cfg, ctx.device)
      throw new CliError("the key that arrived isn't its channel's; nothing was kept")
    }
  }
  ctx.save()
  const names: string[] = []
  for (const row of ctx.nb.replica.channels.values())
    if (row.deletedAt === null) names.push(`#${(await ctx.nb.channelName(row)) ?? row.id}`)
  io.err(`Paired. This laptop reaches only ${names.join(", ") || "its channel"}.`)
  if (!cfg.defaultChannel && names.length === 1)
    io.err("Commands use that channel when you give none.")
}

export async function unpair(io: Io): Promise<void> {
  const cfg: Config = loadConfig(io)
  let device: DeviceFile | null
  try {
    device = readDevice(cfg)
  } catch {
    forgetDevice(cfg, null)
    io.err(
      "Deleted an unreadable device.json. If this laptop was paired, sign it out in Settings → " +
        "Devices.",
    )
    return
  }
  if (!device) throw new CliError("this laptop isn't paired")
  // Against the server it was paired with, even if the config now names another.
  const api = new Api({
    baseUrl: device.server,
    headers: accessHeaders(io),
    session: () => device.token,
  })
  let signedOut = true
  try {
    await api.revokeDevice(device.id)
  } catch (e) {
    // The Worker no longer knows the session: it was signed out already.
    signedOut = e instanceof ApiError && e.status === 401 && e.code !== "access_login_required"
  }
  forgetDevice(cfg, device)
  io.err(
    signedOut
      ? "Signed out. This laptop's channel key and caches are deleted."
      : "Deleted this laptop's channel key and caches, but couldn't reach the server: sign it " +
          "out in Settings → Devices too.",
  )
}
