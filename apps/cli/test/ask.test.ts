import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, inject, it } from "vitest"
import { Api, askStatus, Notebook, type NoteView, type Signer, withResult } from "@jot/core"
import { fromBase64Url, generateSigningKey, parseIdentity, signingFingerprint } from "@jot/crypto"
import { run } from "../src/main.ts"
import type { Io } from "../src/context.ts"

// Synthetic data only. Its own HOME, so its trust file and replica are separate from cli.test.ts.
const PASS = "synthetic-passphrase-for-tests-only"
const home = mkdtempSync(join(tmpdir(), "jot-cli-ask-"))
const keyFile = join(home, "open-key.txt")
const trustFile = join(home, ".config", "jot", "trusted-devices.json")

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

async function jot(args: string[], stdin = "") {
  const { io, out, err } = makeIo(stdin)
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

describe("jot trust", () => {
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
    })
    expect(statSync(trustFile).mode & 0o777).toBe(0o600)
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
