import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, inject, it } from "vitest"
import {
  Api,
  approvePairing,
  approveScopedPairing,
  askStatus,
  checkPairing,
  Notebook,
  type NoteView,
  type Signer,
  secretRefParts,
  verifiedLaptopKey,
  withResult,
} from "@jot/core"
import {
  fromBase64Url,
  generateKeyPair,
  generateSigningKey,
  parseIdentity,
  recipientOf,
  signingFingerprint,
} from "@jot/crypto"
import { run } from "../src/main.ts"
import { Context, type Io } from "../src/context.ts"
import { resolveChannel } from "../src/commands.ts"
import { listen } from "../src/listen.ts"

// Synthetic data only. Its own HOME, so its trust file and replica are separate from cli.test.ts.
const PASS = "synthetic-passphrase-for-tests-only"
const home = mkdtempSync(join(tmpdir(), "jot-cli-ask-"))
const keyFile = join(home, "open-key.txt")
const trustFile = join(home, ".config", "jot", "trusted-devices.json")
const laptopKeyFile = join(home, ".config", "jot", "laptop-key.txt")
// What the owner types into a secret field. Synthetic, and checked to appear nowhere it shouldn't.
const PIN = "synthetic-pin-4821"

function makeIo(stdin = "", env: Record<string, string> = {}) {
  const out: string[] = []
  const err: string[] = []
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    readStdin: async () => stdin,
    stdinIsTty: false,
    stdoutIsTty: false,
    env: {
      HOME: home,
      JOT_SERVER: inject("askServerUrl"),
      JOT_OPEN_KEY_FILE: keyFile,
      JOT_HOST: "synthetic-mbp",
      ...env,
    },
    cwd: home,
  }
  return { io, out, err }
}

async function jot(args: string[], stdin = "", env: Record<string, string> = {}) {
  const { io, out, err } = makeIo(stdin, env)
  const code = await run(args, io)
  return { code, out: out.join("\n"), err: err.join("\n") }
}

async function ok(args: string[], stdin = "") {
  const r = await jot(args, stdin)
  if (r.code !== 0) throw new Error(`jot ${args[0]} failed: ${r.err}`)
  return r.out
}

/** The owner's phone: the core notebook with the open key and its own signing key. */
async function phone(device = "Synthetic phone") {
  const nb = new Notebook({ api: new Api({ baseUrl: inject("askServerUrl") }) })
  await nb.keys.setOpenKey(parseIdentity(readFileSync(keyFile, "utf8")))
  await nb.sync()
  const k = generateSigningKey()
  const signer: Signer = { secret: k.secret, public: k.public, device }
  const fingerprint = await signingFingerprint(k.public)
  return { nb, signer, fingerprint }
}
type Phone = Awaited<ReturnType<typeof phone>>

function pin(p: Phone, name = "phone") {
  mkdirSync(join(home, ".config", "jot"), { recursive: true })
  let devices: unknown[] = []
  try {
    devices = (JSON.parse(readFileSync(trustFile, "utf8")) as { devices: unknown[] }).devices
  } catch {
    /* none yet */
  }
  devices.push({
    name,
    fingerprint: p.fingerprint,
    public: p.signer.public,
    device: p.signer.device,
    addedAt: new Date().toISOString(),
  })
  writeFileSync(trustFile, JSON.stringify({ v: 1, devices }), { mode: 0o600 })
}

/** Waits (on the phone) until an open question whose text contains `text` shows up. */
async function question(p: Phone, text: string): Promise<NoteView> {
  const deadline = Date.now() + 30_000
  for (;;) {
    await p.nb.sync()
    const found = (await p.nb.asks()).find(
      (n) => n.text.includes(text) && askStatus(n.ask!) === "open",
    )
    if (found) return found
    if (Date.now() > deadline) throw new Error(`no open question "${text}"`)
    await new Promise((r) => setTimeout(r, 200))
  }
}

let inbox = ""
let vault = ""
let trusted: Phone

beforeAll(async () => {
  expect((await jot(["keygen", "-o", keyFile])).code).toBe(0)
  inbox = (await ok(["channels", "create", "Agents"])).trim()
  vault = (await ok(["channels", "create", "Vault", "--locked"], PASS + "\n")).trim()
})

describe("jot ask", () => {
  it("needs a trusted device, and an open channel", async () => {
    const none = await jot(["ask", "-c", inbox, "Synthetic: ok?"])
    expect(none.code).toBe(1)
    expect(none.err).toContain("jot trust add")

    trusted = await phone()
    pin(trusted)
    expect(statSync(trustFile).isFile()).toBe(true)
    const locked = await jot(["ask", "-c", vault, "Synthetic: ok?"])
    expect(locked.code).toBe(1)
    expect(locked.err).toContain("open channels")

    const half = await jot(["ask", "-c", inbox, "--action", "synthetic-action", "x"])
    expect(half.err).toContain("--on")
  })

  it("blocks until a trusted device answers, then prints the answer", async () => {
    const asking = jot([
      "ask",
      "-c",
      inbox,
      "--choice",
      "account:Account=Alpha,Beta",
      "--text",
      "note",
      "--check",
      "readme:Update the README",
      "--required",
      "account",
      "-b",
      "Submit",
      "--skip",
      "Skip",
      "--json",
      "--timeout",
      "40s",
      "Synthetic: which account?",
    ])
    const q = await question(trusted, "which account")
    // Flags give text, then choice, then checkbox fields; --spec gives any order.
    expect(q.ask!.fields.map((f) => f.id)).toEqual(["note", "account", "readme"])
    expect(q.ask!.buttons.map((b) => b.id)).toEqual(["submit", "skip"])
    expect(q.ask!.from).toBe("synthetic-mbp")
    const values = { account: "Beta", note: "synthetic", readme: true }
    expect(await trusted.nb.answer(q.id, "submit", values, trusted.signer)).toBe("sent")

    const r = await asking
    expect(r.err).toContain("Waiting")
    expect(r.code).toBe(0)
    const out = JSON.parse(r.out) as Record<string, unknown>
    expect(out).toMatchObject({
      id: q.id,
      status: "answered",
      button: "submit",
      label: "Submit",
      values,
      key: trusted.fingerprint,
      trusted: "phone",
    })
    // The laptop marked it received, in the same note.
    await trusted.nb.sync()
    const [after] = (await trusted.nb.asks()).filter((n) => n.id === q.id)
    expect(askStatus(after!.ask!)).toBe("received")
    expect(after!.ask!.result?.by).toBe("synthetic-mbp")

    // Lists, reads and JSON show it; JSON never carries the signature.
    expect(await ok(["list", "-c", inbox])).toContain("[Submit] [Skip] · Submit → received")
    expect(await ok(["read", q.id])).toContain("Account: Beta")
    const json = await ok(["read", q.id, "--json"])
    expect(JSON.parse(json).ask).toMatchObject({ status: "received", answer: { values } })
    expect(json).not.toContain(trusted.signer.public)
    expect(json).not.toContain('"sig"')
    // A question can't be edited: the answer is signed over its text.
    const edit = await jot(["edit", q.id, "changed"])
    expect(edit.code).toBe(1)
    expect(edit.err).toContain("can't be edited")
  })

  it("refuses an answer from a device it doesn't trust, which reopens the question", async () => {
    const stranger = await phone("Synthetic stranger")
    const asking = jot(["ask", "-c", inbox, "-b", "Yes", "-b", "No", "--json", "Synthetic: go?"])
    const q = await question(stranger, "Synthetic: go?")
    expect(await stranger.nb.answer(q.id, "yes", {}, stranger.signer)).toBe("sent")
    // The laptop rejects it and the question is open again; the owner's phone answers.
    const again = await question(trusted, "Synthetic: go?")
    expect(again.ask!.result).toMatchObject({ status: "rejected" })
    expect(await trusted.nb.answer(q.id, "no", {}, trusted.signer)).toBe("sent")
    const r = await asking
    expect(r.code).toBe(0)
    expect(r.err).toContain("refused an answer: answered from a device this laptop doesn't trust")
    expect(JSON.parse(r.out)).toMatchObject({ button: "no", device: "Synthetic phone" })
  })

  it("times out with exit 2 and leaves the question open; wait resumes; delete is exit 3", async () => {
    const r = await jot(["ask", "-c", inbox, "--timeout", "2s", "Synthetic: later?"])
    expect(r.code).toBe(2)
    expect(r.err).toContain("still open")
    const q = await question(trusted, "Synthetic: later?")

    const waiting = jot(["wait", q.id, "--json"])
    await new Promise((res) => setTimeout(res, 500))
    expect(await trusted.nb.answer(q.id, "ok", {}, trusted.signer)).toBe("sent")
    expect((await waiting).code).toBe(0)

    const id = (await ok(["ask", "-c", inbox, "--no-wait", "Synthetic: drop?"])).trim()
    const gone = jot(["wait", id])
    await new Promise((res) => setTimeout(res, 500))
    await trusted.nb.sync()
    await trusted.nb.deleteNote(id)
    expect((await gone).code).toBe(3)
  })

  it("takes buttons and fields as JSON with --spec -", async () => {
    const spec = {
      fields: [{ type: "checkbox", id: "sure", label: "Sure" }],
      buttons: ["Go", { label: "Stop", style: "danger", confirm: "Really stop?" }],
    }
    const id = (
      await ok(
        ["ask", "-c", inbox, "--spec", "-", "--no-wait", "Synthetic", "spec"],
        JSON.stringify(spec),
      )
    ).trim()
    const q = await question(trusted, "Synthetic spec")
    expect(q.id).toBe(id)
    expect(q.ask!.buttons).toEqual([
      { id: "go", label: "Go" },
      { id: "stop", label: "Stop", style: "danger", confirm: "Really stop?" },
    ])
    const bad = await jot(["ask", "-c", inbox, "--spec", "-", "--no-wait", "x"], "{nope")
    expect(bad.code).toBe(1)
    expect(bad.err).toContain("bad --spec")
    const long = await jot(["ask", "-c", inbox, "--no-wait", "-b", "x".repeat(61), "y"])
    expect(long.err).toMatch(/bad question: buttons\.0\.label/)
  })

  it("an expired question exits 2 and is marked expired", async () => {
    const r = await jot(["ask", "-c", inbox, "--expires", "2s", "Synthetic: quick?"])
    expect(r.code).toBe(2)
    expect(r.err).toContain("expired")
    await trusted.nb.sync()
    const q = (await trusted.nb.asks()).find((n) => n.text === "Synthetic: quick?")!
    expect(q.ask!.result?.status).toBe("expired")
  })

  it("an action waits for its host's result: done is 0, failed is 4", async () => {
    for (const [status, code] of [
      ["done", 0],
      ["failed", 4],
    ] as const) {
      const text = `Synthetic: run it (${status})?`
      const asking = jot([
        "ask",
        "-c",
        inbox,
        "--action",
        "synthetic-action",
        "--on",
        "synthetic-host",
        "--json",
        text,
      ])
      const q = await question(trusted, text)
      expect(q.ask!.action).toEqual({ name: "synthetic-action", host: "synthetic-host" })
      expect(await trusted.nb.answer(q.id, "ok", {}, trusted.signer)).toBe("sent")
      // The listener on synthetic-host (phase 3) reports; here the phone's notebook stands in.
      await new Promise((res) => setTimeout(res, 1500))
      await trusted.nb.sync()
      expect(
        await trusted.nb.updateAsk(q.id, (a) =>
          withResult(a, { status, by: "synthetic-host", at: Date.now(), text: "synthetic" }),
        ),
      ).toBe("sent")
      const r = await asking
      expect(r.code).toBe(code)
      expect(JSON.parse(r.out)).toMatchObject({ status, by: "synthetic-host", text: "synthetic" })
    }
  })
})

describe("jot ask: push (ADR-0024)", () => {
  it("wakes subscribed browsers with an empty push, unless --no-notify", async () => {
    // A stand-in push service on this machine; the dev Worker may push to 127.0.0.1 only.
    const got: { auth: string; ttl: string; length: number }[] = []
    const receiver = createServer((req, res) => {
      let length = 0
      req.on("data", (b: Buffer) => (length += b.length))
      req.on("end", () => {
        got.push({
          auth: String(req.headers.authorization),
          ttl: String(req.headers.ttl),
          length,
        })
        res.writeHead(201).end()
      })
    })
    await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r))
    const endpoint = `http://127.0.0.1:${(receiver.address() as { port: number }).port}/synthetic`
    const api = new Api({ baseUrl: inject("askServerUrl") })
    try {
      expect(await api.pushKey()).toMatch(/^[\w-]{87}$/)
      await api.pushSubscribe(endpoint)
      await ok(["ask", "Synthetic quiet question?", "-c", inbox, "--no-wait", "--no-notify"])
      await new Promise((r) => setTimeout(r, 300))
      expect(got).toHaveLength(0)
      await ok(["ask", "Synthetic loud question?", "-c", inbox, "--no-wait", "--expires", "30m"])
      expect(got).toHaveLength(1)
      expect(got[0]!.auth).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/)
      expect(got[0]).toMatchObject({ ttl: "1800", length: 0 })
    } finally {
      await api.pushUnsubscribe(endpoint)
      receiver.close()
    }
  })
})

describe("jot trust", () => {
  it("says so when an out-of-date app answers without the laptop key", async () => {
    const p = await phone("Synthetic old tablet")
    const err: string[] = []
    const { io, out } = makeIo()
    io.err = (s) => err.push(s)
    const adding = run(["trust", "add", "-c", inbox, "--name", "old", "--json"], io)
    const deadline = Date.now() + 30_000
    let link: string | undefined
    while (!(link = err.find((l) => l.includes("/#/trust/")))) {
      if (Date.now() > deadline) throw new Error("no trust link")
      await new Promise((r) => setTimeout(r, 100))
    }
    const [noteId, mac] = link.split("/#/trust/")[1]!.split(".") as [string, string]
    await question(p, "synthetic-mbp")
    // An app from before ADR-0025 drops the `laptop` member it doesn't know when it answers.
    await p.nb.updateAsk(noteId, ({ laptop: _l, ...a }) => a)
    await p.nb.answer(noteId, "trust", {}, p.signer, { macKey: fromBase64Url(mac) })
    expect(await adding).toBe(0)
    expect(JSON.parse(out.join(""))).toMatchObject({ name: "old", laptopKey: false })
    expect(err.join("\n")).toContain("out of date")
    await ok(["trust", "rm", "old"])
  })

  it("pins a device that scans the code, and removes it again", async () => {
    const p = await phone("Synthetic tablet")
    const err: string[] = []
    const { io, out } = makeIo()
    io.err = (s) => err.push(s)
    const adding = run(["trust", "add", "-c", inbox, "--name", "tablet", "--json"], io)
    const deadline = Date.now() + 30_000
    let link: string | undefined
    while (!(link = err.find((l) => l.includes("/#/trust/")))) {
      if (Date.now() > deadline) throw new Error("no trust link")
      await new Promise((r) => setTimeout(r, 100))
    }
    const [noteId, mac] = link.split("/#/trust/")[1]!.split(".") as [string, string]
    const q = await question(p, "synthetic-mbp")
    expect(q.id).toBe(noteId)
    expect(q.ask!.kind).toBe("trust")
    // A device without the code's key can't enroll itself.
    await expect(p.nb.answer(noteId, "trust", {}, p.signer)).rejects.toThrow(/scan/)
    expect(await p.nb.answer(noteId, "trust", {}, p.signer, { macKey: fromBase64Url(mac) })).toBe(
      "sent",
    )
    expect(await adding).toBe(0)
    expect(JSON.parse(out.join(""))).toMatchObject({
      name: "tablet",
      fingerprint: p.fingerprint,
      device: "Synthetic tablet",
      laptopKey: true,
    })
    expect(statSync(trustFile).mode & 0o777).toBe(0o600)
    // The laptop's own key came with the request, vouched for by the code's MAC key: the phone
    // pins it for secret fields. A different MAC key vouches for nothing.
    expect(statSync(laptopKeyFile).mode & 0o777).toBe(0o600)
    const recipient = await recipientOf(parseIdentity(readFileSync(laptopKeyFile, "utf8")))
    expect(await verifiedLaptopKey(fromBase64Url(mac), noteId, q.ask!)).toEqual({
      host: "synthetic-mbp",
      recipient,
    })
    expect(await verifiedLaptopKey(new Uint8Array(32), noteId, q.ask!)).toBeNull()
    expect(JSON.stringify(q)).not.toContain("AGE-SECRET-KEY")
    const list = await ok(["trust", "list"])
    expect(list).toContain("tablet")
    expect(list).toContain(p.fingerprint)
    expect(list).not.toContain(p.signer.public)
    // The MAC key never reached the server: it isn't in the note.
    await p.nb.sync()
    const [done] = (await p.nb.asks()).filter((n) => n.id === noteId)
    expect(JSON.stringify(done)).not.toContain(mac)
    expect(done!.ask!.result?.status).toBe("done")

    expect(await ok(["trust", "rm", "tablet"])).toContain("removed tablet")
    expect(await ok(["trust", "list"])).not.toContain("tablet")
    expect((await jot(["trust", "rm", "tablet"])).code).toBe(1)
  })
})

describe("jot ask: secret fields (ADR-0025)", () => {
  const laptopRecipient = async () =>
    recipientOf(parseIdentity(readFileSync(laptopKeyFile, "utf8")))

  it("needs this laptop's key, and defaults to a short expiry", async () => {
    const none = await jot(["ask", "-c", inbox, "--secret", "pin", "--no-wait", "x"], "", {
      JOT_LAPTOP_KEY_FILE: join(home, "no-such-key.txt"),
    })
    expect(none.code).toBe(1)
    expect(none.err).toContain("jot trust add")
    const id = (
      await ok(["ask", "-c", inbox, "--otp", "code:Code", "--no-wait", "Synthetic otp"])
    ).trim()
    const q = await question(trusted, "Synthetic otp")
    expect(q.id).toBe(id)
    expect(q.ask!.fields).toEqual([
      { type: "secret", id: "code", label: "Code", max: 256, otp: true },
    ])
    const left = q.ask!.expiresAt - Date.now()
    expect(left).toBeGreaterThan(14 * 60_000)
    expect(left).toBeLessThanOrEqual(15 * 60_000)
    const long = await jot(["ask", "-c", inbox, "--secret", "pin", "--expires", "2d", "x"])
    expect(long.err).toContain("within a day")
  })

  it("hands a waiting agent a one-use file, and the value goes nowhere else", async () => {
    const asking = jot([
      "ask",
      "-c",
      inbox,
      "--secret",
      "pin:PIN",
      "--required",
      "pin",
      "--json",
      "--timeout",
      "40s",
      "Synthetic: PIN please",
    ])
    const q = await question(trusted, "Synthetic: PIN please")
    const secretRecipient = await laptopRecipient()
    expect(
      await trusted.nb.answer(q.id, "submit", { pin: PIN }, trusted.signer, { secretRecipient }),
    ).toBe("sent")
    const r = await asking
    expect(r.code).toBe(0)
    expect(r.out).not.toContain(PIN)
    const out = JSON.parse(r.out) as { values: { pin: { secretFile: string; expiresAt: string } } }
    const file = out.values.pin.secretFile
    expect(readFileSync(file, "utf8")).toBe(PIN)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(join(file, "..")).mode & 0o777).toBe(0o700)
    expect(Date.parse(out.values.pin.expiresAt) - Date.now()).toBeLessThanOrEqual(5 * 60_000)

    // The note holds a reference only; the server's copy is gone once taken.
    await trusted.nb.sync()
    const [view] = (await trusted.nb.asks()).filter((n) => n.id === q.id)
    expect(JSON.stringify(view)).not.toContain(PIN)
    const ref = view!.ask!.answer!.values.pin as string
    expect(await trusted.nb.api.takeSecret(secretRefParts(ref).id)).toBeNull()
    for (const args of [
      ["read", q.id, "--json"],
      ["read", q.id],
      ["list", "-c", inbox],
    ])
      expect(await ok(args)).not.toContain(PIN)
    expect(await ok(["read", q.id])).toContain("PIN: (secret)")
    expect((await trusted.nb.search("synthetic-pin")).length).toBe(0)
    const dir = join(home, "secret-export")
    await ok(["export", dir])
    const all = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? all(join(d, e.name)) : [readFileSync(join(d, e.name), "utf8")],
      )
    const exported = all(dir).join("\n")
    expect(exported).toContain("Synthetic: PIN please")
    expect(exported).toContain("PIN: (secret, sent to synthetic-mbp)")
    expect(exported).not.toContain(PIN)
  })

  it("offers Decline by default, which sends nothing and leaves required fields empty", async () => {
    const asking = jot([
      "ask",
      "-c",
      inbox,
      "--secret",
      "pin:PIN",
      "--required",
      "pin",
      "--json",
      "--timeout",
      "40s",
      "Synthetic: decline me",
    ])
    const q = await question(trusted, "Synthetic: decline me")
    expect(q.ask!.buttons.map((b) => [b.id, b.skip ?? false])).toEqual([
      ["submit", false],
      ["decline", true],
    ])
    expect(await trusted.nb.answer(q.id, "decline", { pin: "" }, trusted.signer)).toBe("sent")
    const r = await asking
    expect(r.code).toBe(0)
    const out = JSON.parse(r.out) as { button: string; values: { pin: unknown } }
    expect(out.button).toBe("decline")
    expect(out.values.pin).toBe("")
  })

  it("prints a path in plain output, and a reaper deletes the file", async () => {
    const asking = jot(
      ["ask", "-c", inbox, "--secret", "pin", "--timeout", "40s", "Synthetic: plain PIN"],
      "",
      { JOT_SECRET_FILE_TTL_MS: "1000" },
    )
    const q = await question(trusted, "Synthetic: plain PIN")
    const secretRecipient = await laptopRecipient()
    await trusted.nb.answer(q.id, "submit", { pin: PIN }, trusted.signer, { secretRecipient })
    const r = await asking
    expect(r.code).toBe(0)
    expect(r.out).not.toContain(PIN)
    const file = /^pin: \(secret\) (.+)$/m.exec(r.out)![1]!
    expect(readFileSync(file, "utf8")).toBe(PIN)
    expect(r.err).toContain("rm -f")
    const deadline = Date.now() + 10_000
    while (existsSync(file) && Date.now() < deadline)
      await new Promise((res) => setTimeout(res, 200))
    expect(existsSync(file)).toBe(false)
  })

  it("refuses a secret sealed to another key, which reopens the question", async () => {
    const asking = jot([
      "ask",
      "-c",
      inbox,
      "--secret",
      "pin",
      "--json",
      "--timeout",
      "40s",
      "Synthetic: wrong key",
    ])
    const q = await question(trusted, "Synthetic: wrong key")
    const other = (await generateKeyPair()).recipient
    await trusted.nb.answer(q.id, "submit", { pin: PIN }, trusted.signer, {
      secretRecipient: other,
    })
    const again = await question(trusted, "Synthetic: wrong key")
    expect(again.ask!.result).toMatchObject({ status: "rejected" })
    expect(again.ask!.result!.text).toContain("wasn't encrypted to this laptop")
    await trusted.nb.answer(q.id, "submit", { pin: PIN }, trusted.signer, {
      secretRecipient: await laptopRecipient(),
    })
    const r = await asking
    expect(r.code).toBe(0)
    expect(r.err).toContain("refused an answer: pin: the secret wasn't encrypted to this laptop")
    const file = (JSON.parse(r.out) as { values: { pin: { secretFile: string } } }).values.pin
    expect(readFileSync(file.secretFile, "utf8")).toBe(PIN)
  })
})

describe("jot listen", () => {
  const actionsFile = join(home, ".config", "jot", "actions.json")
  const outDir = join(home, "synthetic-action-out")
  const script = join(home, "synthetic-action.sh")
  // A stand-in for an allowlisted program: records what it was given, prints two lines.
  const SCRIPT = `#!/bin/sh
PATH=/usr/bin:/bin
cat > "$1/stdin.json"
env | sort > "$1/env.txt"
echo "$#" > "$1/argc.txt"
echo run >> "$1/runs.txt"
echo "synthetic working"
echo "Synthetic approved until 06:00"
exit "$2"
`
  const writeActions = (actions: unknown) =>
    writeFileSync(actionsFile, JSON.stringify({ actions }), { mode: 0o600 })
  const runs = () => {
    const f = join(outDir, "runs.txt")
    return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").length : 0
  }
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const askFor = async (
    text: string,
    action: string,
    host = "synthetic-mbp",
    extra: string[] = [],
  ) =>
    (
      await ok(["ask", "-c", inbox, "--action", action, "--on", host, "--no-wait", ...extra, text])
    ).trim()
  const current = async (p: Phone, id: string) => {
    await p.nb.sync()
    return (await p.nb.asks()).find((n) => n.id === id)!.ask!
  }

  beforeAll(() => {
    mkdirSync(outDir, { recursive: true })
    writeFileSync(script, SCRIPT, { mode: 0o755 })
  })

  it("needs an actions file whose programs are absolute paths, and nothing it doesn't know", async () => {
    const none = await jot(["listen", "--once"])
    expect(none.code).toBe(1)
    expect(none.err).toContain("actions.json")
    writeActions({ "synthetic-x": { run: ["synthetic-action.sh"] } })
    expect((await jot(["listen", "--once"])).err).toContain("absolute path")
    writeActions({ "synthetic-x": { run: [script], command: "synthetic" } })
    expect((await jot(["listen", "--once"])).err).toMatch(/synthetic-x/)
    writeActions({ "Not A Name": { run: [script] } })
    expect((await jot(["listen", "--once"])).code).toBe(1)
  })

  it("runs an allowlisted action once: no shell, params on stdin and env, no jot secrets", async () => {
    writeActions({
      "synthetic-approve": {
        run: [script, outDir, "0"],
        params: { project: { choice: ["alpha", "beta"] }, prompt: { text: 200 } },
        reply: "last-line",
      },
    })
    const id = await askFor("Synthetic: approve?", "synthetic-approve", undefined, [
      "--choice",
      "project=alpha,beta",
      "--text",
      "prompt",
    ])
    await trusted.nb.sync()
    // Shell syntax in a value stays a value: nothing parses it.
    const prompt = "synthetic $(echo injected); `echo injected` && echo injected"
    const values = { project: "beta", prompt }
    expect(await trusted.nb.answer(id, "submit", values, trusted.signer)).toBe("sent")

    const r = await jot(["listen", "--once"])
    expect(r.code).toBe(0)
    expect(r.out).toContain("Listening as synthetic-mbp · actions: synthetic-approve")
    expect(r.out).toMatch(/synthetic-approve {2}← phone {2}running…/)
    expect(r.out).toMatch(/synthetic-approve {2}✓ exit 0/)
    // The log holds neither the values nor the output.
    expect(r.out).not.toContain("injected")
    expect(r.out).not.toContain("approved until")

    expect(readFileSync(join(outDir, "argc.txt"), "utf8").trim()).toBe("2")
    expect(JSON.parse(readFileSync(join(outDir, "stdin.json"), "utf8"))).toMatchObject({
      action: "synthetic-approve",
      host: "synthetic-mbp",
      button: "submit",
      params: values,
      note: id,
      device: "phone",
    })
    const env = readFileSync(join(outDir, "env.txt"), "utf8")
    expect(env).toContain(`JOT_PARAM_PROMPT=${prompt}`)
    expect(env).toContain("JOT_PARAM_PROJECT=beta")
    expect(env).toContain("JOT_ACTION=synthetic-approve")
    expect(env).not.toContain("JOT_OPEN_KEY_FILE")
    expect(env).not.toContain("JOT_SERVER")

    const w = await jot(["wait", id, "--json"])
    expect(w.code).toBe(0)
    expect(JSON.parse(w.out)).toMatchObject({
      status: "done",
      by: "synthetic-mbp",
      text: "Synthetic approved until 06:00",
    })
    expect(runs()).toBe(1)
    await ok(["listen", "--once"])
    expect(runs()).toBe(1)

    // Someone with the open key (or a server rolling the note back) puts the signed answer
    // back without its result: the laptop remembers the nonce and doesn't run it again.
    await trusted.nb.sync()
    await trusted.nb.updateAsk(id, (a) => {
      const back = { ...a }
      delete back.result
      return back
    })
    const again = await jot(["listen", "--once"])
    expect(again.out).toContain("already handled")
    expect(runs()).toBe(1)
    expect((await current(trusted, id)).result).toMatchObject({
      status: "failed",
      text: "already handled; not run again",
    })
  })

  it("refuses untrusted devices, unknown actions, stale answers and values the config doesn't allow", async () => {
    writeActions({
      "synthetic-approve": {
        run: [script, outDir, "0"],
        params: { project: { choice: ["alpha", "beta"] } },
      },
      "synthetic-stale": { run: [script, outDir, "0"], maxAge: "1s" },
      "synthetic-fails": { run: [script, outDir, "3"], reply: "last-line" },
    })
    const before = runs()
    const stranger = await phone("Synthetic stranger")
    // The note's form offers "gamma"; the config doesn't.
    const choice = await askFor("Synthetic L1", "synthetic-approve", undefined, [
      "--choice",
      "project=alpha,gamma",
    ])
    const unknown = await askFor("Synthetic L2", "synthetic-nope")
    const other = await askFor("Synthetic L3", "synthetic-approve", "synthetic-other")
    const stale = await askFor("Synthetic L4", "synthetic-stale")
    const skip = await askFor("Synthetic L5", "synthetic-approve", undefined, [
      "-b",
      "Approve",
      "--skip",
      "Ignore",
    ])
    const untrusted = await askFor("Synthetic L6", "synthetic-approve")
    await trusted.nb.sync()
    await stranger.nb.sync()
    const s = trusted.signer
    expect(await trusted.nb.answer(choice, "submit", { project: "gamma" }, s)).toBe("sent")
    expect(await trusted.nb.answer(unknown, "ok", {}, s)).toBe("sent")
    expect(await trusted.nb.answer(other, "ok", {}, s)).toBe("sent")
    expect(await trusted.nb.answer(stale, "ok", {}, s)).toBe("sent")
    expect(await trusted.nb.answer(skip, "ignore", {}, s)).toBe("sent")
    expect(await stranger.nb.answer(untrusted, "ok", {}, stranger.signer)).toBe("sent")
    await sleep(1200)

    expect((await jot(["listen", "--once"])).code).toBe(0)
    expect(runs()).toBe(before)
    expect((await current(trusted, choice)).result).toMatchObject({
      status: "failed",
      text: "project: not an allowed choice",
    })
    expect((await current(trusted, unknown)).result?.text).toContain(
      "no action called synthetic-nope",
    )
    // Another laptop's action: not this listener's to touch.
    const o = await current(trusted, other)
    expect(o.result).toBeUndefined()
    expect(askStatus(o)).toBe("answered")
    expect((await current(trusted, stale)).result?.text).toMatch(/takes answers up to 1s old/)
    const sk = await current(trusted, skip)
    expect(askStatus(sk)).toBe("closed")
    expect(sk.result?.text).toBe("Ignore: nothing ran")
    // Untrusted: rejected and open again for a trusted device.
    const u = await current(trusted, untrusted)
    expect(u.result).toMatchObject({ status: "rejected" })
    expect(askStatus(u)).toBe("open")

    // A failing program: failed, with its last line as the reply.
    const failing = await askFor("Synthetic L7", "synthetic-fails")
    await trusted.nb.sync()
    expect(await trusted.nb.answer(failing, "ok", {}, s)).toBe("sent")
    await ok(["listen", "--once"])
    expect(runs()).toBe(before + 1)
    expect((await current(trusted, failing)).result).toMatchObject({
      status: "failed",
      text: "exit 3: Synthetic approved until 06:00",
    })
  })

  it("keeps a menu note armed from the config, and re-arms it after each run", async () => {
    writeActions({
      "synthetic-menu": {
        run: [script, outDir, "0"],
        params: {
          project: { choice: ["alpha", "beta"], label: "Project", required: true },
          prompt: { text: 300, label: "Prompt", multiline: true },
        },
        menu: { channel: inbox, text: "Synthetic: start a thread", button: "Start" },
      },
    })
    const menus = async () => {
      await trusted.nb.sync()
      return (await trusted.nb.asks()).filter(
        (n) => n.ask!.kind === "menu" && n.ask!.action?.name === "synthetic-menu",
      )
    }
    expect((await ok(["listen", "--once"])).trim()).toMatch(/synthetic-menu {2}menu posted/)
    const [m] = await menus()
    expect(m!.text).toBe("Synthetic: start a thread")
    expect(m!.ask!.fields.map((f) => [f.id, f.type])).toEqual([
      ["project", "choice"],
      ["prompt", "text"],
    ])
    expect(m!.ask!.buttons).toEqual([{ id: "run", label: "Start", style: "primary" }])
    const before = runs()

    for (const project of ["alpha", "beta"]) {
      const [cur] = await menus()
      const nonce = cur!.ask!.nonce
      const values = { project, prompt: `synthetic ${project}` }
      expect(await trusted.nb.answer(cur!.id, "run", values, trusted.signer)).toBe("sent")
      await ok(["listen", "--once"])
      const after = await menus()
      expect(after).toHaveLength(1)
      const a = after[0]!.ask!
      expect(a.nonce).not.toBe(nonce)
      expect(a.answer).toBeUndefined()
      expect(a.result?.status).toBe("done")
      expect(askStatus(a)).toBe("open")
      expect(JSON.parse(readFileSync(join(outDir, "stdin.json"), "utf8")).params).toEqual(values)
    }
    expect(runs()).toBe(before + 2)
    // With nothing to do, a pass leaves the menu as it is (no edit, so no wake-up loop).
    const [idle] = await menus()
    await ok(["listen", "--once"])
    const [still] = await menus()
    expect(still!.ask!.nonce).toBe(idle!.ask!.nonce)
    expect(still!.version).toBe(idle!.version)
  })

  it("keeps listening: a tap on the phone runs while it waits", async () => {
    writeActions({ "synthetic-live": { run: [script, outDir, "0"], reply: "last-line" } })
    const before = runs()
    const { io, out } = makeIo()
    const ctx = await Context.create(io)
    const stop = new AbortController()
    const listening = listen(ctx, { signal: stop.signal, waitMs: 2000 }, (ref) =>
      resolveChannel(ctx, ref),
    )
    const asking = jot([
      "ask",
      "-c",
      inbox,
      "--action",
      "synthetic-live",
      "--on",
      "synthetic-mbp",
      "--json",
      "Synthetic: live?",
    ])
    const q = await question(trusted, "Synthetic: live?")
    expect(await trusted.nb.answer(q.id, "ok", {}, trusted.signer)).toBe("sent")
    const r = await asking
    expect(r.code).toBe(0)
    expect(JSON.parse(r.out)).toMatchObject({ status: "done", by: "synthetic-mbp" })
    stop.abort()
    await listening
    ctx.nb.keys.clear()
    expect(runs()).toBe(before + 1)
    expect(out.join("\n")).toMatch(/synthetic-live {2}✓ exit 0/)
  })

  it("gives a secret param to the program on stdin only, and redacts it from the reply", async () => {
    const echo = join(home, "synthetic-echo.sh")
    // A careless program that prints what it was given.
    writeFileSync(
      echo,
      `#!/bin/sh
PATH=/usr/bin:/bin
cat > "$1/stdin.json"
env | sort > "$1/env.txt"
echo "got $(sed -n 's/.*"pin":"\\([^"]*\\)".*/\\1/p' "$1/stdin.json")"
`,
      { mode: 0o755 },
    )
    writeActions({
      "synthetic-secret": {
        run: [echo, outDir],
        params: { pin: { secret: 64, label: "PIN", required: true, otp: true } },
        reply: "all",
        menu: { channel: inbox, text: "Synthetic: unlock with PIN" },
      },
    })
    expect((await ok(["listen", "--once"])).trim()).toMatch(/synthetic-secret {2}menu posted/)
    await trusted.nb.sync()
    const m = (await trusted.nb.asks()).find(
      (n) => n.ask!.kind === "menu" && n.ask!.action?.name === "synthetic-secret",
    )!
    expect(m.ask!.fields).toEqual([
      { type: "secret", id: "pin", label: "PIN", max: 64, otp: true, required: true },
    ])
    const secretRecipient = await recipientOf(parseIdentity(readFileSync(laptopKeyFile, "utf8")))
    expect(
      await trusted.nb.answer(m.id, "run", { pin: PIN }, trusted.signer, { secretRecipient }),
    ).toBe("sent")
    const r = await jot(["listen", "--once"])
    expect(r.code).toBe(0)
    expect(r.out).not.toContain(PIN)
    expect(JSON.parse(readFileSync(join(outDir, "stdin.json"), "utf8")).params).toEqual({
      pin: PIN,
    })
    const env = readFileSync(join(outDir, "env.txt"), "utf8")
    expect(env).not.toContain(PIN)
    expect(env).not.toContain("JOT_PARAM_PIN")
    const a = await current(trusted, m.id)
    expect(a.result).toMatchObject({ status: "done", text: "got •••" })
    expect(JSON.stringify(a)).not.toContain(PIN)
  })

  it("prints a launchd agent that holds no keys", async () => {
    const r = await jot(["listen", "--launchd"])
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/)
    expect(r.out).toMatch(/listen<\/string>/)
    expect(r.out).not.toContain("JOT_OPEN_KEY")
    expect(r.out).not.toContain(keyFile)
    expect(r.err).toContain("launchctl bootstrap")
  })
})

describe("jot pair: a laptop for one channel (ADR-0027)", () => {
  // The work laptop: its own HOME, no open key, no Access token.
  const work = mkdtempSync(join(tmpdir(), "jot-cli-work-"))
  const workEnv = {
    HOME: work,
    JOT_OPEN_KEY_FILE: "",
    JOT_HOST: "synthetic-work",
    JOT_PAIR_POLL_MS: "50",
  }
  const deviceFile = join(work, ".config", "jot", "device.json")
  const wjot = (args: string[], stdin = "") => jot(args, stdin, workEnv)
  let desk = ""
  let p: Phone

  /** Runs `jot pair` on the work laptop; `approve` plays the phone once the link is shown. */
  async function pairing(approve: (link: string) => Promise<void>) {
    const err: string[] = []
    const { io } = makeIo("", workEnv)
    io.err = (s) => err.push(s)
    const running = run(["pair"], io)
    const deadline = Date.now() + 30_000
    let link: string | undefined
    while (!(link = err.find((l) => l.includes("/#/pair/")))) {
      if (Date.now() > deadline) throw new Error("no pairing link")
      await new Promise((r) => setTimeout(r, 50))
    }
    await approve(link)
    return { code: await running, err: err.join("\n") }
  }

  const pairDesk = () =>
    pairing(async (link) => {
      const offer = await checkPairing(p.nb.api, link)
      expect(offer.agent).toMatch(/^jot CLI/)
      await approveScopedPairing(p.nb.api, offer, await p.nb.channelKeys([desk]))
    })

  beforeAll(async () => {
    desk = (await ok(["channels", "create", "Desk"])).trim()
    await ok(["add", "-c", desk, "--no-preview", "synthetic desk note"])
    await ok(["add", "-c", inbox, "--no-preview", "synthetic agents-only note"])
    p = await phone("Synthetic phone for pairing")
  })

  it("refuses a laptop that has the open key", async () => {
    const r = await jot(["pair"])
    expect(r.code).toBe(1)
    expect(r.err).toContain("has the open key")
  })

  it("takes that channel's key, never the open key, and works in that channel only", async () => {
    const r = await pairDesk()
    expect(r.code).toBe(0)
    expect(r.err).toContain("reaches only #Desk")
    expect(statSync(deviceFile).mode & 0o777).toBe(0o600)
    const saved = readFileSync(deviceFile, "utf8")
    expect(saved).not.toContain(parseIdentity(readFileSync(keyFile, "utf8")))
    expect(JSON.parse(saved)).toMatchObject({ scope: [desk] })
    expect((JSON.parse(saved) as { channelKeys: string[] }).channelKeys).toHaveLength(1)

    const list = await wjot(["list", "--json"])
    expect(list.code).toBe(0)
    expect(list.out).toContain("synthetic desk note")
    expect(list.out).not.toContain("agents-only")
    expect((await wjot(["channels"])).out).not.toContain("Agents")
    // Its channel is the default; nothing else can be named.
    const added = await wjot(["add", "--no-preview", "synthetic from the work laptop"])
    expect(added.code).toBe(0)
    await p.nb.sync()
    expect(p.nb.replica.notes.get(added.out.trim())?.channelId).toBe(desk)
    const elsewhere = await wjot(["add", "-c", inbox, "synthetic stray"])
    expect(elsewhere.code).toBe(1)
    expect(elsewhere.err).toContain("no such channel")
    expect((await wjot(["channels", "create", "Synthetic new"])).code).toBe(1)
    for (const f of readdirSync(join(work, ".cache", "jot")))
      expect(readFileSync(join(work, ".cache", "jot", f), "utf8")).not.toContain("agents-only")
  })

  it("asks in its channel and takes a secret sealed to it", async () => {
    const err: string[] = []
    const { io } = makeIo("", workEnv)
    io.err = (s) => err.push(s)
    const adding = run(["trust", "add", "--name", "phone"], io)
    const deadline = Date.now() + 30_000
    let link: string | undefined
    while (!(link = err.find((l) => l.includes("/#/trust/")))) {
      if (Date.now() > deadline) throw new Error("no trust link")
      await new Promise((r) => setTimeout(r, 50))
    }
    const [noteId, mac] = link.split("/#/trust/")[1]!.split(".") as [string, string]
    await question(p, "synthetic-work")
    await p.nb.answer(noteId, "trust", {}, p.signer, { macKey: fromBase64Url(mac) })
    expect(await adding).toBe(0)
    expect(p.nb.replica.notes.get(noteId)?.channelId).toBe(desk)

    const asking = wjot([
      "ask",
      "--secret",
      "pin:PIN",
      "--json",
      "--timeout",
      "40s",
      "Synthetic: work PIN please",
    ])
    const q = await question(p, "Synthetic: work PIN please")
    const secretRecipient = await recipientOf(
      parseIdentity(readFileSync(join(work, ".config", "jot", "laptop-key.txt"), "utf8")),
    )
    await p.nb.answer(q.id, "submit", { pin: PIN }, p.signer, { secretRecipient })
    const r = await asking
    expect(r.code).toBe(0)
    const out = JSON.parse(r.out) as { values: { pin: { secretFile: string } } }
    expect(readFileSync(out.values.pin.secretFile, "utf8")).toBe(PIN)
  })

  it("forgets everything once the phone signs it out", async () => {
    const { id } = JSON.parse(readFileSync(deviceFile, "utf8")) as { id: string }
    await p.nb.api.revokeDevice(id)
    const r = await wjot(["list"])
    expect(r.code).toBe(1)
    expect(r.err).toContain("signed out")
    expect(existsSync(deviceFile)).toBe(false)
    expect((await wjot(["list"])).err).toContain("jot pair")
  })

  it("keeps nothing when the phone approves every open channel", async () => {
    const r = await pairing(async (link) => {
      const offer = await checkPairing(p.nb.api, link)
      await approvePairing(p.nb.api, offer, parseIdentity(readFileSync(keyFile, "utf8")))
    })
    expect(r.code).toBe(1)
    expect(r.err).toContain("one channel only")
    expect(existsSync(deviceFile)).toBe(false)
    expect((await p.nb.api.devices()).filter((d) => d.agent.startsWith("jot CLI"))).toEqual([])
  })

  it("keeps nothing when the key that arrives isn't its channel's", async () => {
    const r = await pairing(async (link) => {
      const offer = await checkPairing(p.nb.api, link)
      const [agents] = await p.nb.channelKeys([inbox])
      await approveScopedPairing(p.nb.api, offer, [{ id: desk, identity: agents!.identity }])
    })
    expect(r.code).toBe(1)
    expect(r.err).toContain("isn't its channel's")
    expect(existsSync(deviceFile)).toBe(false)
    expect((await p.nb.api.devices()).filter((d) => d.agent.startsWith("jot CLI"))).toEqual([])
  })

  it("unpair signs it out at the server it was paired with", async () => {
    expect((await pairDesk()).code).toBe(0)
    const { id } = JSON.parse(readFileSync(deviceFile, "utf8")) as { id: string }
    const r = await jot(["unpair"], "", { ...workEnv, JOT_SERVER: "http://127.0.0.1:9" })
    expect(r.code).toBe(0)
    expect(r.err).toContain("Signed out")
    expect(existsSync(deviceFile)).toBe(false)
    expect(readdirSync(join(work, ".cache", "jot")).filter((f) => f.startsWith("replica"))).toEqual(
      [],
    )
    expect((await p.nb.api.devices()).map((d) => d.id)).not.toContain(id)
  })

  it("unpair signs it out and deletes its key", async () => {
    expect((await pairDesk()).code).toBe(0)
    expect((await wjot(["pair"])).err).toContain("already paired")
    const { id } = JSON.parse(readFileSync(deviceFile, "utf8")) as { id: string }
    const r = await wjot(["unpair"])
    expect(r.code).toBe(0)
    expect(r.err).toContain("Signed out")
    expect(existsSync(deviceFile)).toBe(false)
    expect((await p.nb.api.devices()).map((d) => d.id)).not.toContain(id)
  })
})
