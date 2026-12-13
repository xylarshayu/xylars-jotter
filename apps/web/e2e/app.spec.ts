import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { type Browser, expect, test, type Page } from "@playwright/test"
import {
  Api,
  type Ask,
  laptopKeyClaim,
  Notebook,
  openSecret,
  secretRefParts,
  TRUST_TTL_MS,
  type TrustedKey,
  verifyAnswer,
  verifyTrustAnswer,
  withResult,
} from "@jot/core"
import { generateKeyPair, randomBytes, toBase64Url } from "@jot/crypto"

// Synthetic data only. One account per run (fresh local D1); tests run in order.
const PASS = "synthetic-e2e-passphrase"
const BASE = "http://127.0.0.1:8799"
let openKey = ""

test.describe.configure({ mode: "serial" })

const composer = (page: Page) => page.getByRole("textbox", { name: "Note text" })
const feed = (page: Page) => page.locator("main")

async function pasteKey(page: Page) {
  await page.goto("/")
  await page.getByRole("textbox", { name: "Open key" }).fill(openKey)
  await page.getByRole("button", { name: "Use this key" }).click()
  await expect(composer(page)).toBeVisible()
}

/** Every string stored in IndexedDB and localStorage, for plaintext checks. */
async function storageDump(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const out: unknown[] = [JSON.stringify(localStorage)]
    for (const info of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((res, rej) => {
        const r = indexedDB.open(info.name!)
        r.onsuccess = () => res(r.result)
        r.onerror = () => rej(r.error)
      })
      for (const name of db.objectStoreNames) {
        const all = await new Promise<unknown[]>((res, rej) => {
          const r = db.transaction(name).objectStore(name).getAll()
          r.onsuccess = () => res(r.result)
          r.onerror = () => rej(r.error)
        })
        out.push(all)
      }
      db.close()
    }
    for (const key of await caches.keys()) {
      const cache = await caches.open(key)
      for (const req of await cache.keys()) {
        const res = await cache.match(req)
        if (res && /text|json/.test(res.headers.get("content-type") ?? ""))
          out.push(await res.text())
      }
    }
    return JSON.stringify(out)
  })
}

test("sets up a new key and captures with Enter", async ({ page }) => {
  await page.goto("/")
  await page.getByRole("button", { name: "Create a new key" }).click()
  const keyBox = page.getByRole("textbox", { name: "Your new open key" })
  await expect(keyBox).toHaveValue(/^AGE-SECRET-KEY-PQ-1/)
  openKey = await keyBox.inputValue()
  await page.getByRole("checkbox").check()
  await page.getByRole("button", { name: "Continue" }).click()

  await composer(page).fill("synthetic first note https://example.com/page")
  await composer(page).press("Enter")
  await expect(feed(page).getByText("synthetic first note")).toBeVisible()
  await expect(composer(page)).toHaveValue("")
  await composer(page).fill("line one")
  await composer(page).press("Shift+Enter")
  await composer(page).pressSequentially("line two")
  await expect(composer(page)).toHaveValue("line one\nline two")
  await composer(page).press("Enter")
  await expect(feed(page).getByText("line two")).toBeVisible()
  // Notes show instantly but upload in the background: the next test's second device only sees
  // what the server has, so wait until both are uploaded (slow CI runners otherwise race). The
  // link's preview is fetched by the Worker (up to 6 s) and uploaded after it, hence the wait.
  await expect(page.getByTitle("Waiting to upload")).toHaveCount(0, { timeout: 15_000 })

  await page.reload()
  await expect(feed(page).getByText("synthetic first note")).toBeVisible()
  const link = feed(page).getByRole("link", { name: "https://example.com/page" })
  await expect(link).toHaveAttribute("rel", /noopener/)
})

test("a second device with the same key sees the notes, and search works", async ({ page }) => {
  await pasteKey(page)
  await expect(feed(page).getByText("synthetic first note")).toBeVisible()
  await page.keyboard.press("/")
  await page.getByRole("searchbox", { name: "Search notes" }).fill("line two")
  await expect(feed(page).getByText("line one")).toBeVisible()
  await expect(feed(page).getByText("synthetic first note")).toHaveCount(0)
})

test("jumps from a search result to the notes around it; hides a channel on this device", async ({
  page,
}) => {
  await pasteKey(page)
  await page.getByRole("button", { name: "New channel" }).click()
  await page.getByRole("textbox", { name: "Channel name" }).fill("Synthetic log")
  await page.getByRole("button", { name: "Create", exact: true }).click()
  await expect(page.getByRole("link", { name: "Synthetic log" })).toBeVisible()

  // 150 old notes, more than two pages, imported through Settings. Older than every other note,
  // so "All notes" still opens on the notes the other tests look for.
  const n = (i: number) => `synthetic log ${String(i).padStart(3, "0")}`
  const lines = Array.from({ length: 150 }, (_, i) =>
    JSON.stringify({
      channel: "Synthetic log",
      created_at: new Date(Date.UTC(2020, 0, 1, 0, i)).toISOString(),
      text: n(i),
      source_id: `e2e-log-${i}`,
    }),
  )
  await page.goto("/#/settings")
  await page.locator('input[type="file"][accept*="jsonl"]').setInputFiles({
    name: "synthetic.jsonl",
    mimeType: "application/jsonl",
    buffer: Buffer.from(lines.join("\n")),
  })
  await expect(page.getByText(/Imported 150|Queued 150/)).toBeVisible({ timeout: 20_000 })

  await page.goto("/#/")
  await page.keyboard.press("/")
  await page.getByRole("searchbox", { name: "Search notes" }).fill(n(20))
  await expect(feed(page).getByText(n(20))).toBeVisible()
  await page.getByRole("button", { name: "Jump to", exact: true }).click()

  // The channel opens at that note with its neighbours on both sides, not at the newest note.
  await expect(page.getByRole("searchbox", { name: "Search notes" })).toHaveCount(0)
  const target = feed(page).locator("article", { hasText: n(20) })
  await expect(target).toHaveClass(/marked/)
  await expect(target).toBeInViewport()
  for (const i of [19, 21]) await expect(feed(page).getByText(n(i), { exact: true })).toBeVisible()
  await expect(feed(page).getByText(n(149))).toHaveCount(0)
  // Scrolling down brings in the newer notes, a page at a time.
  await expect(target).not.toHaveClass(/marked/)
  await expect
    .poll(
      async () => {
        await feed(page).locator("[data-note]").first().scrollIntoViewIfNeeded()
        return feed(page).getByText(n(149)).count()
      },
      { timeout: 15_000 },
    )
    .toBe(1)

  // In a channel, search covers that channel unless switched to all of them.
  await page.keyboard.press("/")
  await page.getByRole("searchbox", { name: "Search notes" }).fill("synthetic")
  await expect(feed(page).getByText(n(149))).toBeVisible()
  await expect(feed(page).getByText("synthetic first note")).toHaveCount(0)
  // On a phone the search bar, with its switch, still fits the screen.
  const size = page.viewportSize()!
  await page.setViewportSize({ width: 360, height: 740 })
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(360)
  await page.setViewportSize(size)
  await page.getByRole("button", { name: "All", exact: true }).click()
  await expect(feed(page).getByText("synthetic first note")).toBeVisible()
  // A right click opens a note's menu, here with Jump to. (On its time: over its link or link
  // preview, the browser's own menu opens, for the link.)
  await feed(page)
    .locator("article", { hasText: "synthetic first note" })
    .locator("time")
    .click({ button: "right" })
  const menu = page.getByRole("menu")
  // (In order; "Fetch preview" may come before Delete, as the note has a link.)
  await expect(menu.getByRole("menuitem")).toContainText([
    "Jump to",
    "Copy",
    "Edit",
    "Move…",
    "History",
    "Delete…",
  ])
  await page.keyboard.press("Escape")
  await expect(menu).toHaveCount(0)
  await page.keyboard.press("Escape")

  // Hidden: out of the sidebar, All notes and search, until shown again. Nothing else changes.
  // The eye is there whether or not anything is hidden, and says nothing about how many are.
  const sidebar = page.getByRole("navigation", { name: "Channels" })
  const channelLink = sidebar.getByRole("link", { name: "Synthetic log" })
  const eye = sidebar.getByRole("button", { name: "Hidden channels" })
  await expect(eye).toHaveAttribute("aria-pressed", "false")
  // On a touch screen, holding a channel opens its menu, without following the link.
  const box = (await channelLink.boundingBox())!
  const touch = { identifier: 1, clientX: box.x + 20, clientY: box.y + 10 }
  await channelLink.dispatchEvent("touchstart", { touches: [touch], changedTouches: [touch] })
  await page.waitForTimeout(600)
  await channelLink.dispatchEvent("touchend", { touches: [], changedTouches: [touch] })
  await expect(page.getByRole("menu")).toBeVisible()
  await page.getByRole("menuitem", { name: "Hide on this device" }).click()
  await expect(channelLink).toHaveCount(0)
  await expect(feed(page).getByText("synthetic first note")).toBeVisible()
  await page.keyboard.press("/")
  await page.getByRole("searchbox", { name: "Search notes" }).fill("synthetic log")
  await expect(feed(page).getByText("No notes match.")).toBeVisible()
  await page.keyboard.press("Escape")
  await page.reload()
  await expect(channelLink).toHaveCount(0)
  await expect(sidebar.getByText(/\d+ hidden/)).toHaveCount(0)
  await eye.click()
  await expect(eye).toHaveAttribute("aria-pressed", "true")
  // Shown again, its notes return to All notes too, each with a link to the channel.
  await channelLink.click()
  await expect(feed(page).getByText(n(149))).toBeVisible()
  await page.getByRole("button", { name: "Channel options" }).click()
  await page.getByRole("button", { name: "Unhide" }).click()
  await eye.click()
  await expect(channelLink).toBeVisible()
})

test("attaches any file type: chips download, GIFs stay inline and untouched", async ({ page }) => {
  await pasteKey(page)
  // A synthetic 2x3 GIF (header, empty colour table, one image block) and an opaque archive.
  const gif = Buffer.from("R0lGODlhAgADAIAAAAAAAP///yH5BAEAAAAALAAAAAACAAMAAAIDhI9WADs=", "base64")
  const zip = Buffer.from("PK\u0003\u0004 synthetic archive bytes")
  await page.locator('input[type="file"]').setInputFiles([
    { name: "synthetic.gif", mimeType: "image/gif", buffer: gif },
    { name: "synthetic.zip", mimeType: "application/zip", buffer: zip },
  ])
  // Dropping anywhere on the page adds to the tray instead of navigating away.
  await page.evaluate(() => {
    const dt = new DataTransfer()
    dt.items.add(new File(["synthetic dropped"], "dropped.txt", { type: "text/plain" }))
    document.body.dispatchEvent(
      new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }),
    )
  })
  await expect(page.getByRole("button", { name: "Remove dropped.txt" })).toBeVisible()
  await composer(page).fill("synthetic files")
  await composer(page).press("Enter")

  const img = feed(page).getByRole("img", { name: "synthetic.gif" })
  await expect(img).toHaveAttribute("src", /^blob:/)
  await expect(img).toHaveAttribute("width", "2")
  // Decoded from the untouched GIF (byte-for-byte passthrough is unit-tested in images.test.ts).
  await expect
    .poll(() => img.evaluate((el: HTMLImageElement) => [el.naturalWidth, el.naturalHeight]))
    .toEqual([2, 3])

  const chip = feed(page).getByRole("button", { name: /synthetic\.zip/ })
  await expect(chip).toContainText("B")
  const [download] = await Promise.all([page.waitForEvent("download"), chip.click()])
  expect(download.suggestedFilename()).toBe("synthetic.zip")
  expect(readFileSync(await download.path())).toEqual(zip)
  await expect(feed(page).getByRole("button", { name: /dropped\.txt/ })).toBeVisible()
})

/** A browser that isn't signed in to Access (dev auth honours this cookie on localhost only). */
async function signedOutBrowser(browser: Browser) {
  const ctx = await browser.newContext()
  await ctx.addCookies([{ name: "jot_dev_signed_out", value: "1", url: BASE }])
  return { ctx, page: await ctx.newPage() }
}

/**
 * Starts pairing on `laptop`; approves it on `phone` (which has the key) after checking the code.
 * With `reach`, the phone limits the laptop to that one channel (ADR-0027).
 */
async function pairWith(
  phone: Page,
  laptop: Page,
  opts: { temporary: boolean; reach?: string; sees?: string },
) {
  await laptop.goto("/")
  await expect(
    laptop.getByRole("button", { name: "Sign in to paste or create a key" }),
  ).toBeVisible()
  await expect(laptop.getByRole("textbox", { name: "Open key" })).toHaveCount(0)
  if (opts.temporary) await laptop.getByRole("checkbox", { name: /Temporary device/ }).check()
  await laptop.getByRole("button", { name: "Pair with your phone" }).click()
  await expect(laptop.getByRole("img", { name: /Pairing code/ })).toBeVisible()
  const code = (await laptop.getByTestId("pair-code").textContent())!
  expect(code).toMatch(/^\d{3} \d{3}$/)
  await laptop.getByText("Can't scan?").click()
  const link = (await laptop.getByTestId("pair-link").textContent())!

  // What a scan does: open the link in the app that holds the key.
  await phone.goto(link)
  await expect(phone.getByTestId("offer-code")).toHaveText(code)
  await expect(phone.getByTestId("offer-agent")).toHaveText(/Chrome/)
  await expect(
    phone.getByText(opts.temporary ? /Temporary: forgets/ : "Stays signed in"),
  ).toBeVisible()
  if (opts.reach) {
    await phone.getByTestId("offer-reach").selectOption({ label: `Only ${opts.reach}` })
    // Limited to one channel, it still stays signed in unless the phone says otherwise.
    await expect(
      phone.getByRole("checkbox", { name: "Keep nothing on that device" }),
    ).not.toBeChecked()
    await expect(phone.getByTestId("offer-kind")).toHaveText("Stays signed in")
    await expect(phone.getByTestId("offer-scope-hint")).toContainText(opts.reach)
  }
  await phone.getByRole("button", { name: "Codes match, approve" }).click()
  await expect(phone.getByText("Approved.")).toBeVisible()
  await expect(feed(laptop).getByText(opts.sees ?? "synthetic first note")).toBeVisible({
    timeout: 10_000,
  })
  return link
}

async function deviceList(phone: Page) {
  await phone.goto("/#/settings")
  await phone.reload()
  return phone.getByTestId("devices")
}

test("pairs a signed-out temporary device with one approval; it stores nothing", async ({
  browser,
  page,
}) => {
  await pasteKey(page) // the phone, signed in through Access
  const { ctx, page: laptop } = await signedOutBrowser(browser)
  const link = await pairWith(page, laptop, { temporary: true })

  const dbs = await laptop.evaluate(async () => (await indexedDB.databases()).map((d) => d.name))
  expect(dbs).toEqual([])
  const dump = await storageDump(laptop)
  expect(dump).not.toContain("synthetic first note")
  expect(dump).not.toContain(openKey)
  expect(dump).not.toContain("jotd_")
  await laptop.goto("/#/settings")
  await expect(laptop.getByTestId("temporary-note")).toBeVisible()
  await expect(laptop.getByTestId("devices")).toHaveCount(0)
  await deviceList(page)
  await expect(page.getByTestId("devices").getByText("Temporary")).toBeVisible()

  // The link was one-time.
  await page.goto("/")
  await page.goto(link)
  await expect(page.getByRole("alert")).toContainText(/expired|already/)

  // Closing or reloading the tab forgets everything and ends its session, also on a slow machine
  // (where a request sent by the unloading page itself was often lost).
  const cdp = await ctx.newCDPSession(laptop)
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 6 })
  await laptop.reload()
  await expect(laptop.getByRole("button", { name: "Pair with your phone" })).toBeVisible()
  await expect(async () => {
    await deviceList(page)
    await expect(page.getByText("No paired devices.")).toBeVisible({ timeout: 1000 })
  }).toPass({ timeout: 10_000 })
  await ctx.close()
})

test("a paired device stays signed in until the phone signs it out; then it wipes itself", async ({
  browser,
  page,
}) => {
  await pasteKey(page)
  const { ctx, page: laptop } = await signedOutBrowser(browser)
  await pairWith(page, laptop, { temporary: false })
  await laptop.reload()
  await expect(feed(laptop).getByText("synthetic first note")).toBeVisible()

  const list = await deviceList(page)
  await expect(list.getByRole("listitem")).toHaveCount(1)
  await list.getByRole("button", { name: "Sign out…" }).click()
  await list.getByRole("button", { name: "Sign out", exact: true }).click()
  await expect(page.getByText("No paired devices.")).toBeVisible()

  await laptop.reload()
  await expect(laptop.getByText("signed out from another device")).toBeVisible({ timeout: 10_000 })
  expect(await storageDump(laptop)).not.toContain("synthetic first note")
  await ctx.close()
})

test("pairs a device to one channel: it gets that channel only, never the open key", async ({
  browser,
  page,
}) => {
  await pasteKey(page)
  await page.getByRole("button", { name: "New channel" }).click()
  await page.getByRole("textbox", { name: "Channel name" }).fill("Synthetic desk")
  await page.getByRole("button", { name: "Create", exact: true }).click()
  await page.getByRole("link", { name: "Synthetic desk" }).click()
  await composer(page).fill("synthetic desk note")
  await composer(page).press("Enter")
  await expect(feed(page).getByText("synthetic desk note")).toBeVisible()

  const { ctx, page: laptop } = await signedOutBrowser(browser)
  const seen: string[] = []
  laptop.on("response", (r) => {
    if (r.url().includes("/device-api/sync") && !r.url().includes("/wait"))
      void r.text().then(
        (t) => seen.push(t),
        () => {},
      )
  })
  await pairWith(page, laptop, {
    temporary: false,
    reach: "Synthetic desk",
    sees: "synthetic desk note",
  })

  // Only that channel. It stays signed in, keeping that channel's key and never the open key.
  await laptop.reload()
  await expect(laptop.getByRole("link", { name: "Synthetic desk" }).first()).toBeVisible()
  await expect(laptop.getByRole("link", { name: "Inbox" })).toHaveCount(0)
  await expect(laptop.getByRole("button", { name: "New channel" })).toHaveCount(0)
  await laptop.goto("/#/")
  await expect(feed(laptop).getByText("synthetic desk note")).toBeVisible()
  await expect(feed(laptop).getByText("synthetic first note")).toHaveCount(0)
  const dump = await storageDump(laptop)
  expect(dump).toContain("AGE-SECRET-KEY-PQ-1")
  expect(dump).not.toContain(openKey)
  expect(dump).not.toContain("synthetic first note")
  await laptop.goto("/#/settings")
  await expect(laptop.getByTestId("scoped-note")).toContainText("Synthetic desk")
  await expect(laptop.getByTestId("temporary-note")).toHaveCount(0)
  await expect(laptop.getByRole("link", { name: "Pair a device" })).toHaveCount(0)

  // What crossed the network: one channel's rows and notes, no other channel's.
  const ids = new Set<string>()
  for (const body of seen) {
    const p = JSON.parse(body) as { channels: { id: string }[]; notes: { channelId: string }[] }
    for (const c of p.channels) ids.add(c.id)
    for (const n of p.notes) ids.add(n.channelId)
  }
  expect(ids.size).toBe(1)

  // The phone lists it with its reach.
  const list = await deviceList(page)
  await expect(list.getByTestId("device-scope")).toHaveText("Only Synthetic desk")

  // Rotating the channel's key (ADR-0028) signs it out; the notes stay, under a new key.
  const sidebar = page.getByRole("navigation", { name: "Channels" })
  await page.goto("/#/")
  await sidebar.getByRole("link", { name: /^Synthetic desk/ }).click()
  await page.getByRole("button", { name: "Channel options" }).click()
  await page.getByRole("button", { name: "Rotate key…" }).click()
  await expect(page.getByTestId("rotate-hint")).toContainText("signed out")
  await page.getByRole("button", { name: "Rotate key", exact: true }).click()
  await expect(page.getByText(/^New key\./)).toBeVisible()
  await expect(feed(page).getByText("synthetic desk note")).toBeVisible()
  await expect(sidebar.getByRole("link", { name: /^Synthetic desk/ })).toHaveCount(1)
  await deviceList(page)
  await expect(page.getByText("No paired devices.")).toBeVisible()
  await laptop.reload()
  await expect(laptop.getByText("signed out from another device")).toBeVisible({ timeout: 10_000 })
  expect(await storageDump(laptop)).not.toContain("AGE-SECRET-KEY-PQ-1")
  await ctx.close()
})

test("rejects a wrong key", async ({ page }) => {
  await page.goto("/")
  await page.getByRole("textbox", { name: "Open key" }).fill("not a key")
  await page.getByRole("button", { name: "Use this key" }).click()
  await expect(page.getByRole("alert").or(page.getByRole("status"))).toContainText(/key/i)
})

test("locked channel: append without unlock, unlock, lock, nothing stored in plaintext", async ({
  page,
}) => {
  await pasteKey(page)
  await page.getByRole("button", { name: "New channel" }).click()
  await page.getByRole("textbox", { name: "Channel name" }).fill("Synthetic vault")
  await page.getByRole("radio", { name: "Locked" }).click()
  await page.getByLabel("Passphrase", { exact: true }).fill(PASS)
  await page.getByLabel("Repeat passphrase").fill(PASS)
  await page.getByRole("button", { name: "Create", exact: true }).click()

  // New locked channel is selected and locked: append without unlocking.
  await expect(page.getByRole("button", { name: "Unlock" })).toBeVisible()
  await composer(page).fill("synthetic locked secret")
  await composer(page).press("Enter")
  await expect(page.getByText("Added to the locked channel.")).toBeVisible()
  await expect(feed(page).getByText("synthetic locked secret")).toHaveCount(0)

  const pass = page.getByLabel("Passphrase", { exact: true })
  await pass.fill("wrong-synthetic-passphrase")
  await page.getByRole("button", { name: "Unlock" }).click()
  await expect(page.getByText("Wrong passphrase.")).toBeVisible()
  await expect(pass).toHaveValue("")

  await pass.fill(PASS)
  await page.getByRole("button", { name: "Unlock" }).click()
  await expect(feed(page).getByText("synthetic locked secret")).toBeVisible()
  await expect(page.getByRole("link", { name: "Synthetic vault" })).toBeVisible()

  const dump = await storageDump(page)
  expect(dump).not.toContain("synthetic locked secret")
  expect(dump).not.toContain(PASS)
  expect(dump).not.toContain("Synthetic vault")
  expect(dump).toContain("synthetic first note") // open plaintext cache works

  await page.getByTitle("Lock now").click()
  await expect(feed(page).getByText("synthetic locked secret")).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Unlock" })).toBeVisible()

  // A reload never brings it back.
  await page.reload()
  await expect(page.getByRole("button", { name: "Unlock" })).toBeVisible()
  await page.goto("/#/")
  await expect(feed(page).getByText("synthetic first note")).toBeVisible()
  await expect(feed(page).getByText("synthetic locked secret")).toHaveCount(0)
})

/** A laptop running `jot` (ADR-0022), played by the core notebook with the open key. */
async function laptop() {
  const nb = new Notebook({ api: new Api({ baseUrl: BASE }) })
  await nb.keys.setOpenKey(openKey)
  await nb.sync()
  const inbox = (await nb.findChannel("Inbox"))!
  /** The question as the laptop sees it after syncing. */
  const view = async (id: string) => {
    await nb.sync()
    const v = (await nb.noteView(nb.replica.notes.get(id)!))!
    return { text: v.text, ask: v.ask as Ask }
  }
  const result = (id: string, status: "received" | "done", text?: string) =>
    nb.updateAsk(id, (a) => withResult(a, { status, by: "synthetic-mbp", at: Date.now(), text }))
  return { nb, inbox, view, result }
}

let phoneKey: TrustedKey | undefined

test("trusts this device for a laptop, then answers its question live", async ({ page }) => {
  const mbp = await laptop()
  // What `jot trust add` does: a trust request, and a QR of its link with a one-time key.
  const macKey = randomBytes(32)
  const req = await mbp.nb.ask(mbp.inbox.id, "Synthetic trust request", {
    kind: "trust",
    from: "synthetic-mbp",
    buttons: [{ id: "trust", label: "Trust", style: "primary" }],
    ttlMs: TRUST_TTL_MS,
  })
  await pasteKey(page)
  // In the feed a trust request has no buttons: only the laptop's code can answer it.
  const inFeed = page.locator(`[data-note="${req.id}"]`)
  await expect(inFeed.getByText("Scan the code on that laptop's screen")).toBeVisible()
  await expect(inFeed.getByRole("button", { name: "Trust" })).toHaveCount(0)

  await page.goto(`/#/trust/${req.id}.${toBase64Url(macKey)}`)
  await expect(page.getByText("Let this device answer questions and run actions on")).toBeVisible()
  const fp = page.getByTestId("signing-fingerprint")
  await expect(fp).toHaveText(/^[0-9A-Z]{5}(-[0-9A-Z]{5}){3}$/)
  const fingerprint = (await fp.textContent())!
  await page.getByRole("button", { name: "Trust synthetic-mbp" }).click()
  await expect(page.getByText("Waiting for synthetic-mbp to confirm")).toBeVisible()

  await expect
    .poll(async () => {
      const v = await mbp.view(req.id)
      const t = await verifyTrustAnswer({ noteId: req.id, ...v, macKey })
      if (t.ok) phoneKey = { ...t.key, name: "phone" }
      return t.ok
    })
    .toBe(true)
  expect(phoneKey!.fingerprint).toBe(fingerprint)
  await mbp.result(req.id, "done", "trusted on synthetic-mbp as phone")
  await expect(page.getByText("synthetic-mbp trusts this device now.")).toBeVisible()
  await page.getByRole("button", { name: "Done" }).click()

  // A question shows up without a reload (long-poll) and is answered with a tap.
  const q = await mbp.nb.ask(mbp.inbox.id, "Synthetic: merge the PR?", {
    kind: "ask",
    from: "synthetic-mbp",
    buttons: [
      { id: "merge", label: "Merge", style: "primary" },
      { id: "hold", label: "Hold" },
    ],
  })
  const card = page.locator(`[data-note="${q.id}"]`)
  await expect(card.getByRole("button", { name: "Merge" })).toBeVisible({ timeout: 10_000 })
  // A question can't be edited: the answer is signed over its text.
  await card.locator("time").click({ button: "right" })
  await expect(page.getByRole("menuitem", { name: "Copy" })).toBeVisible()
  await expect(page.getByRole("menuitem", { name: "Edit" })).toHaveCount(0)
  await page.keyboard.press("Escape")

  await card.getByRole("button", { name: "Merge" }).click()
  await expect(card.getByText("Waiting for synthetic-mbp…")).toBeVisible()
  await expect(card.getByRole("button", { name: "Hold" })).toHaveCount(0)
  await expect
    .poll(async () => {
      const v = await mbp.view(q.id)
      const r = await verifyAnswer({ noteId: q.id, ...v, trusted: [phoneKey!] })
      return r.ok && r.answer.button
    })
    .toBe("merge")
  await mbp.result(q.id, "received")
  await expect(card.getByText("Received by synthetic-mbp")).toBeVisible({ timeout: 10_000 })
})

test("an action shows what runs where; an offline answer waits; expired asks are inert", async ({
  page,
  context,
}) => {
  const mbp = await laptop()
  const old = await mbp.nb.ask(mbp.inbox.id, "Synthetic: too late?", {
    kind: "ask",
    buttons: [{ id: "ok", label: "Too late" }],
    ttlMs: 1000,
  })
  await new Promise((r) => setTimeout(r, 1500))
  const q = await mbp.nb.ask(mbp.inbox.id, "Synthetic: run it?", {
    kind: "ask",
    from: "synthetic-mbp",
    buttons: [{ id: "run", label: "Run", style: "danger", confirm: "Run it now?" }],
    action: { name: "synthetic-action", host: "synthetic-host" },
  })
  await pasteKey(page)
  await expect(page.locator(`[data-note="${old.id}"]`).getByText(/^Expired/)).toBeVisible()
  await expect(page.getByRole("button", { name: "Too late" })).toHaveCount(0)

  const card = page.locator(`[data-note="${q.id}"]`)
  await expect(card.getByTestId("ask-action")).toHaveText(/Runs synthetic-action on synthetic-host/)
  await context.setOffline(true)
  await card.getByRole("button", { name: "Run" }).click()
  await expect(card.getByText("Run it now?")).toBeVisible()
  await card.getByRole("button", { name: "Run" }).click()
  await expect(card.getByText(/Sending…/)).toBeVisible()
  await context.setOffline(false)
  await expect(card.getByText("Waiting for synthetic-host…")).toBeVisible({ timeout: 15_000 })

  await expect.poll(async () => (await mbp.view(q.id)).ask.answer?.button).toBe("run")
  await mbp.nb.updateAsk(q.id, (a) =>
    withResult(a, { status: "done", by: "synthetic-host", at: Date.now(), text: "Synthetic ok" }),
  )
  await expect(card.getByText("Done on synthetic-host")).toBeVisible({ timeout: 10_000 })
  await expect(card.getByText("Synthetic ok")).toBeVisible()
})

test("answers a form: a required choice gates Submit; values reach the laptop", async ({
  page,
}) => {
  const mbp = await laptop()
  const q = await mbp.nb.ask(mbp.inbox.id, "Synthetic: which account?", {
    kind: "ask",
    from: "synthetic-mbp",
    fields: [
      {
        id: "account",
        type: "choice",
        label: "Account",
        options: ["Alpha", "Beta"],
        required: true,
      },
      { id: "note", type: "text", label: "Note", multiline: true },
      { id: "readme", type: "checkbox", label: "Also update the README" },
    ],
    buttons: [
      { id: "submit", label: "Submit", style: "primary" },
      { id: "skip", label: "Skip", skip: true },
    ],
  })
  await pasteKey(page)
  const card = page.locator(`[data-note="${q.id}"]`)
  const submit = card.getByRole("button", { name: "Submit" })
  await expect(submit).toBeDisabled()
  await expect(card.getByRole("button", { name: "Skip" })).toBeEnabled()

  await card.getByLabel("Account").selectOption("Beta")
  await card.getByLabel("Note", { exact: true }).fill("synthetic note text")
  await card.getByLabel("Also update the README").check()
  await submit.click()
  await expect(card.getByText("Waiting for synthetic-mbp…")).toBeVisible()
  // The answered form stays readable, and inert.
  await expect(card.getByLabel("Account")).toHaveValue("Beta")
  await expect(card.getByLabel("Account")).toBeDisabled()

  await expect
    .poll(async () => (await mbp.view(q.id)).ask.answer?.values)
    .toEqual({ account: "Beta", note: "synthetic note text", readme: true })
})

test("a secret field: masked, sent only to the laptop's pinned key, never stored", async ({
  page,
  context,
}) => {
  const PIN = "synthetic-pin-4821"
  const mbp = await laptop()
  const laptopKey = await generateKeyPair()
  // Before this device trusts the laptop it has no key to encrypt to: the field says so.
  const early = await mbp.nb.ask(mbp.inbox.id, "Synthetic: PIN for another laptop?", {
    kind: "ask",
    from: "synthetic-other",
    fields: [{ type: "secret", id: "pin", label: "PIN", required: true }],
    buttons: [
      { id: "submit", label: "Submit", style: "primary" },
      { id: "decline", label: "Decline", skip: true },
    ],
  })
  // Asked before this device trusts synthetic-mbp: the card must catch up without a reload.
  const before = await mbp.nb.ask(mbp.inbox.id, "Synthetic: asked before trust", {
    kind: "ask",
    from: "synthetic-mbp",
    fields: [{ type: "secret", id: "pin", label: "PIN" }],
    buttons: [{ id: "submit", label: "Submit", style: "primary" }],
  })
  await pasteKey(page)
  const earlyCard = page.locator(`[data-note="${early.id}"]`)
  await expect(earlyCard.getByTestId("secret-note")).toContainText(
    "This device has no key for synthetic-other",
  )
  await earlyCard.getByLabel("PIN").fill(PIN)
  await expect(earlyCard.getByRole("button", { name: "Submit" })).toBeDisabled()
  const beforeCard = page.locator(`[data-note="${before.id}"]`)
  await expect(beforeCard.getByTestId("secret-note")).toContainText(
    "This device has no key for synthetic-mbp",
  )

  // `jot trust add`: the request carries the laptop's key, MACed with the code's one-time key.
  const macKey = randomBytes(32)
  const req = await mbp.nb.ask(mbp.inbox.id, "Synthetic trust with key", {
    kind: "trust",
    from: "synthetic-mbp",
    buttons: [{ id: "trust", label: "Trust", style: "primary" }],
    ttlMs: TRUST_TTL_MS,
  })
  const claim = await laptopKeyClaim(macKey, req.id, req.ask!, laptopKey.recipient)
  await mbp.nb.updateAsk(req.id, (a) => ({ ...a, laptop: claim }))
  // Trusted in another window, as when the camera app opens the code in a new tab.
  const tab = await context.newPage()
  await tab.goto(`/#/trust/${req.id}.${toBase64Url(macKey)}`)
  await tab.getByRole("button", { name: "Trust synthetic-mbp" }).click()
  await expect(tab.getByText("Waiting for synthetic-mbp to confirm")).toBeVisible()
  await expect.poll(async () => !!(await mbp.view(req.id)).ask.answer).toBe(true)
  await mbp.result(req.id, "done", "trusted")
  // "Done" shows once the tab has pinned the key; closing earlier could cut that short.
  await expect(tab.getByRole("button", { name: "Done" })).toBeVisible()
  await tab.close()
  await expect(beforeCard.getByTestId("secret-note")).toContainText(
    "Encrypted to synthetic-mbp only",
  )

  // Decline needs no key: it sends no secret, and the required field may stay empty.
  await earlyCard.getByRole("button", { name: "Decline" }).click()
  await expect.poll(async () => (await mbp.view(early.id)).ask.answer?.button).toBe("decline")
  expect((await mbp.view(early.id)).ask.answer!.values.pin).toBe("")

  const q = await mbp.nb.ask(mbp.inbox.id, "Synthetic: PIN please", {
    kind: "ask",
    from: "synthetic-mbp",
    fields: [
      { type: "secret", id: "pin", label: "PIN", required: true },
      { type: "secret", id: "code", label: "Code", otp: true },
    ],
    buttons: [{ id: "submit", label: "Submit", style: "primary" }],
  })
  const card = page.locator(`[data-note="${q.id}"]`)
  const pin = card.getByLabel("PIN")
  await expect(pin).toBeVisible({ timeout: 10_000 })
  await expect(pin).toHaveAttribute("type", "password")
  await expect(pin).toHaveAttribute("autocomplete", "off")
  await expect(card.getByLabel("Code")).toHaveAttribute("autocomplete", "one-time-code")
  await expect(card.getByTestId("secret-note").first()).toHaveText(
    /Encrypted to synthetic-mbp only/,
  )
  const submit = card.getByRole("button", { name: "Submit" })
  await expect(submit).toBeDisabled()
  await pin.fill(PIN)
  // Secrets never wait in the outbox: offline, Submit is off.
  await context.setOffline(true)
  await page.evaluate(() => dispatchEvent(new Event("offline")))
  await expect(submit).toBeDisabled()
  await context.setOffline(false)
  await page.evaluate(() => dispatchEvent(new Event("online")))
  await expect(submit).toBeEnabled()
  await submit.click()
  await expect(card.getByText("Waiting for synthetic-mbp…")).toBeVisible()
  await expect(card.getByLabel("PIN")).toHaveAttribute("placeholder", "Sent")

  // The laptop gets a reference, takes the upload once and opens it with its own key.
  const v = await mbp.view(q.id)
  const ref = v.ask.answer!.values.pin as string
  expect(ref).toMatch(/^s1\./)
  expect(v.ask.answer!.values.code).toBe("")
  const body = await mbp.nb.api.takeSecret(secretRefParts(ref).id)
  expect(
    await openSecret({
      identity: laptopKey.identity,
      body: body!,
      ref,
      noteId: q.id,
      ask: v.ask,
      field: "pin",
    }),
  ).toBe(PIN)
  expect(await mbp.nb.api.takeSecret(secretRefParts(ref).id)).toBeNull()
  // Nowhere in the note, its history, or anything the browser stored.
  expect(JSON.stringify(v)).not.toContain(PIN)
  expect(JSON.stringify(await mbp.nb.history(q.id))).not.toContain(PIN)
  expect(await storageDump(page)).not.toContain(PIN)
})

test("notifications: a question wakes a subscribed browser; tapping opens it", async ({
  page,
  context,
}) => {
  // A stand-in push service on this machine (the dev Worker may push only to 127.0.0.1), and a
  // browser whose PushManager hands out that endpoint: headless Chromium has no push service.
  const pushes: { auth: string; length: number }[] = []
  const receiver = createServer((req, res) => {
    let length = 0
    req.on("data", (b: Buffer) => (length += b.length))
    req.on("end", () => {
      pushes.push({ auth: String(req.headers.authorization), length })
      res.writeHead(201).end()
    })
  })
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r))
  const endpoint = `http://127.0.0.1:${(receiver.address() as { port: number }).port}/synthetic`
  await context.grantPermissions(["notifications"], { origin: BASE })
  await page.addInitScript((endpoint) => {
    const KEY = "synthetic.push"
    // Headless Chromium reports "denied" in pages even with the permission granted.
    Object.defineProperty(Notification, "permission", { get: () => "granted" })
    Notification.requestPermission = async () => "granted"
    const fake = (key: ArrayBuffer) => ({
      endpoint,
      options: { applicationServerKey: key, userVisibleOnly: true },
      unsubscribe: async () => (localStorage.removeItem(KEY), true),
    })
    PushManager.prototype.subscribe = async function (o?: PushSubscriptionOptionsInit) {
      const key = new Uint8Array(o!.applicationServerKey as Uint8Array)
      localStorage.setItem(KEY, JSON.stringify([...key]))
      return fake(key.buffer) as unknown as PushSubscription
    }
    PushManager.prototype.getSubscription = async function () {
      const saved = localStorage.getItem(KEY)
      if (!saved) return null
      return fake(
        new Uint8Array(JSON.parse(saved) as number[]).buffer,
      ) as unknown as PushSubscription
    }
  }, endpoint)
  try {
    const mbp = await laptop()
    await pasteKey(page)
    await page.goto("/#/settings")
    const section = page.getByTestId("notifications")
    const toggle = section.getByRole("checkbox", { name: "Tell me when a question is waiting" })
    await expect(toggle).not.toBeChecked()
    await toggle.check()
    await expect(toggle).toBeChecked()

    // What `jot ask` does after posting: an empty push, signed with the server's VAPID key.
    await mbp.nb.ask(mbp.inbox.id, "Synthetic: older question?", {
      kind: "ask",
      buttons: [{ id: "ok", label: "Older" }],
    })
    const q = await mbp.nb.ask(mbp.inbox.id, "Synthetic: newest question?", {
      kind: "ask",
      buttons: [{ id: "ok", label: "Newest" }],
    })
    expect(await mbp.nb.api.pushNotify()).toMatchObject({ sent: 1, failed: 0 })
    expect(pushes).toHaveLength(1)
    expect(pushes[0]!.auth).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/)
    expect(pushes[0]!.length).toBe(0)

    // The service worker shows a notification that says nothing about the question. Headless
    // Chromium can't display one, so the worker's showNotification is recorded instead.
    const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"))
    type SwScope = {
      shown: string[]
      registration: { showNotification(title: string, o?: { body?: string; tag?: string }): void }
      clients: { matchAll(o: object): Promise<{ postMessage(m: unknown): void }[]> }
    }
    await sw.evaluate(() => {
      const scope = globalThis as unknown as SwScope
      scope.shown = []
      scope.registration.showNotification = (title, o) =>
        void scope.shown.push(`${title} [${o?.tag}]: ${o?.body}`)
    })
    const cdp = await context.newCDPSession(page)
    const regId = new Promise<string>((resolve) => {
      cdp.on("ServiceWorker.workerRegistrationUpdated", (e) => {
        const r = e.registrations.find((x) => x.scopeURL.startsWith(BASE) && !x.isDeleted)
        if (r) resolve(r.registrationId)
      })
    })
    await cdp.send("ServiceWorker.enable")
    await cdp.send("ServiceWorker.deliverPushMessage", {
      origin: BASE,
      registrationId: await regId,
      data: "",
    })
    await expect
      .poll(() => sw.evaluate(() => (globalThis as unknown as SwScope).shown))
      .toEqual(["Jotter [jot-ask]: A question is waiting for your answer."])

    // Tapping it with the app open: the worker tells the window, which opens the newest open
    // question (not a trust request).
    const card = page.locator(`[data-note="${q.id}"]`)
    await sw.evaluate(async () => {
      const scope = globalThis as unknown as SwScope
      // As sw.js does: just after install the page may not be controlled yet.
      for (const w of await scope.clients.matchAll({ type: "window", includeUncontrolled: true }))
        w.postMessage({ type: "open-asks" })
    })
    await expect(card.getByRole("button", { name: "Newest" })).toBeVisible()
    await expect(page).toHaveURL(new RegExp(`#/c/${mbp.inbox.id}$`))
    // With no window open, the worker opens /#/asks, which does the same.
    await page.goto("/#/settings")
    await page.goto("/#/asks")
    await expect(card.getByRole("button", { name: "Newest" })).toBeVisible()
    await expect(page).toHaveURL(new RegExp(`#/c/${mbp.inbox.id}$`))

    // Turning it off unsubscribes here and on the server.
    await page.goto("/#/settings")
    await expect(toggle).toBeChecked()
    await toggle.uncheck()
    await expect(toggle).not.toBeChecked()
    expect(await mbp.nb.api.pushNotify()).toMatchObject({ sent: 0, skipped: 0 })
    expect(pushes).toHaveLength(1)
  } finally {
    receiver.close()
  }
})

test("works offline: queued notes upload when back online, shell loads offline", async ({
  page,
  context,
}) => {
  await pasteKey(page)
  // Wait for the service worker to control the page and cache the shell.
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready
  })
  await page.reload()
  await expect
    .poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller)))
    .toBe(true)
  await expect
    .poll(() => page.evaluate(async () => (await caches.keys()).join(",")))
    .toContain("jot-shell")

  // Access's sign-in callback and logout must reach the network, not the cached shell.
  const shell = await page.goto("/")
  expect(shell?.fromServiceWorker()).toBe(true)
  const callback = await page.goto("/cdn-cgi/access/authorized?synthetic=1")
  expect(callback?.fromServiceWorker()).toBe(false)
  await page.goto("/")

  await context.setOffline(true)
  await composer(page).fill("synthetic offline note")
  await composer(page).press("Enter")
  await expect(feed(page).getByText("synthetic offline note")).toBeVisible()
  await expect(page.getByTitle("Waiting to upload").first()).toBeVisible()

  await page.reload()
  await expect(feed(page).getByText("synthetic offline note")).toBeVisible()
  await expect(page.getByText("Offline").first()).toBeVisible()

  await context.setOffline(false)
  await expect(page.getByTitle("Waiting to upload")).toHaveCount(0, { timeout: 15_000 })

  const other = await context.browser()!.newContext()
  const p2 = await other.newPage()
  await pasteKey(p2)
  await expect(feed(p2).getByText("synthetic offline note")).toBeVisible()
  await other.close()
})

test("moves to a new build once it is cached, never losing a draft", async ({ page, context }) => {
  // A "deploy": "/" names renamed copies of this build's scripts. The service worker's
  // background refresh goes through the context's routes, so it sees the new build.
  let next = ""
  await context.route("/", async (route) => {
    const res = await route.fetch()
    const html = (await res.text()).replace(/(\/assets\/[^"]+)\.js"/g, `$1${next}.js"`)
    await route.fulfill({ response: res, body: html })
  })
  await context.route(/\/assets\/.+-next\d\.js$/, async (route) => {
    const original = route
      .request()
      .url()
      .replace(/-next\d/, "")
    await route.fulfill({ response: await route.fetch({ url: original }) })
  })
  // The deploy also changes the icon, which keeps its name.
  await context.route("/icon.svg", async (route) => {
    const res = await route.fetch()
    await route.fulfill({ response: res, body: (await res.text()) + `<!--icon${next}-->` })
  })
  const cachedIcon = () =>
    page.evaluate(async () => (await (await caches.match("/icon.svg"))?.text()) ?? "")
  // The build a page runs ("" while it is reloading).
  const build = (p: Page) => () =>
    p
      .evaluate(() => document.querySelector("script[type=module]")?.getAttribute("src") ?? "")
      .catch(() => "")
  const shown = (p: Page) =>
    p.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true })
      document.dispatchEvent(new Event("visibilitychange"))
    })
  const marked = () => page.evaluate(() => (window as { marker?: number }).marker)

  await pasteKey(page)
  await page.evaluate(async () => void (await navigator.serviceWorker.ready))
  await page.reload()
  await expect
    .poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller)))
    .toBe(true)
  // The pre-script outline is gone once the app shows itself.
  await expect(composer(page)).toBeVisible()
  await expect(page.locator("#boot")).toHaveCount(0)
  expect(await build(page)()).toMatch(/^\/assets\/.+\.js$/)
  expect(await build(page)()).not.toContain("-next")

  // Opened, not touched yet: it reloads straight into the new build.
  next = "-next1"
  await page.reload()
  await expect.poll(build(page), { timeout: 15_000 }).toContain("-next1")
  await expect(composer(page)).toBeVisible()
  await expect.poll(cachedIcon).toContain("<!--icon-next1-->")

  // In use with a draft: it stays put, even when it comes back into view...
  await composer(page).fill("synthetic draft that must survive")
  await page.evaluate(() => ((window as { marker?: number }).marker = 1))
  next = "-next2"
  const other = await context.newPage()
  await other.goto("/")
  await expect.poll(build(other), { timeout: 15_000 }).toContain("-next2")
  await shown(page)
  expect(await marked()).toBe(1)
  await expect(composer(page)).toHaveValue("synthetic draft that must survive")

  // ...and moves once nothing would be lost and it is next shown.
  await composer(page).fill("")
  await shown(page)
  await expect.poll(build(page), { timeout: 15_000 }).toContain("-next2")
  expect(await marked()).toBeUndefined()
  await other.close()
})

test("serves a strict CSP and no inline script", async ({ request }) => {
  const res = await request.get("/")
  const csp = res.headers()["content-security-policy"] ?? ""
  expect(csp).toContain("script-src 'self'")
  expect(csp).toContain("default-src 'none'")
  expect(csp).not.toContain("unsafe")
  expect(res.headers()["x-frame-options"]).toBe("DENY")
  const html = await res.text()
  expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/)
  expect(html).not.toMatch(/<style|style=/)
})

test("no CSP violations while using the app", async ({ page }) => {
  const violations: string[] = []
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to/.test(m.text())) violations.push(m.text())
  })
  await pasteKey(page)
  await page
    .getByRole("link", { name: "Settings" })
    .or(page.getByRole("button", { name: "Settings" }))
    .first()
    .click()
  await expect(page.getByText("Forget this device")).toBeVisible()
  expect(violations).toEqual([])
})
