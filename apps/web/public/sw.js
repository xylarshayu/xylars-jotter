/*
 * Jotter service worker.
 * - App shell: served from cache, refreshed in the background (only ever
 *   caches our own index.html, never an Access login page). When the refresh
 *   brings a new build, open pages are told ("updated"), and move to it.
 * - /assets/*: hashed, immutable, cache-first.
 * - Icons and the manifest: cache-first, refreshed along with the shell.
 * - /api/attachments/* and /device-api/attachments/*: immutable ciphertext, cache-first (works
 *   offline), except from a temporary device (x-jot-no-store), which leaves nothing behind.
 * - Other /api/*, /device-api/* and /cdn-cgi/* (Access sign-in and logout): always network.
 * - end-session: a temporary device's closing tab hands its sign-out here, so it isn't lost.
 * - POST /share (Web Share Target): kept in memory until the app takes it.
 *   Shared text is plaintext, so it is never written to storage.
 * - push (ADR-0024): pushes are empty. The notification says only that a question is waiting,
 *   never which: showing it would need the open key here and would put it on the lock screen.
 *   Tapping it opens the app at the newest open question, where the card shows what will run.
 */
const SHELL = "jot-shell-v1"
const FILES = "jot-files-v1"
const STATIC = /\.(png|svg|ico|webmanifest)$/
let pendingShare = null

function assetsIn(html) {
  return [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1])
}

async function refreshShell() {
  // "/" rather than "/index.html": the asset server redirects the latter.
  const res = await fetch("/", { cache: "no-store", redirect: "manual" })
  const type = res.headers.get("content-type") || ""
  if (!res.ok || res.type !== "basic" || res.redirected || !type.includes("text/html")) return
  const html = await res.clone().text()
  if (!html.includes('name="jot-shell"')) return
  const cache = await caches.open(SHELL)
  const old = await cache.match("/index.html")
  const before = old ? assetsIn(await old.text()) : null
  const assets = assetsIn(html)
  await cache.addAll([...assets, "/boot.js"])
  await cache.put("/index.html", res)
  // Drop assets of older builds, and refresh the unhashed files (icons, manifest): they keep
  // their names when they change, so the cached copies would otherwise stay forever.
  const keep = new Set(assets)
  await Promise.all(
    (await cache.keys()).map(async (req) => {
      const path = new URL(req.url).pathname
      if (path.startsWith("/assets/")) {
        if (!keep.has(path)) await cache.delete(req)
      } else if (STATIC.test(path)) {
        const fresh = await fetch(req.url, { cache: "no-cache", redirect: "manual" })
        if (fresh.ok && fresh.type === "basic" && !fresh.redirected) await cache.put(req, fresh)
      }
    }),
  )
  // A new build is cached: each page compares its own script with these and reloads if older.
  if (before && before.join(" ") !== assets.join(" "))
    for (const w of await self.clients.matchAll({ type: "window", includeUncontrolled: true }))
      w.postMessage({ type: "updated", assets })
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      try {
        await refreshShell()
        const cache = await caches.open(SHELL)
        await cache.addAll(["/manifest.webmanifest", "/icon.svg", "/icon-192.png"])
      } catch {
        /* first load offline or behind a login: cache on the next visit */
      }
      await self.skipWaiting()
    })(),
  )
})

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const k of await caches.keys()) if (k !== SHELL && k !== FILES) await caches.delete(k)
      await self.clients.claim()
    })(),
  )
})

// Attachments above this are fetched when opened, not kept for offline (ADR-0017).
const MAX_CACHED_FILE = 25 * 1024 * 1024

async function cacheFirst(cacheName, request, key = request) {
  const cache = await caches.open(cacheName)
  const hit = await cache.match(key)
  if (hit) return hit
  const res = await fetch(request)
  const size = Number(res.headers.get("content-length") ?? Infinity)
  if (res.ok && res.type === "basic" && !res.redirected && size <= MAX_CACHED_FILE)
    await cache.put(key, res.clone())
  return res
}

async function navigate(event) {
  const cache = await caches.open(SHELL)
  const shell = await cache.match("/index.html")
  if (shell) {
    event.waitUntil(refreshShell().catch(() => {}))
    return shell
  }
  return fetch(event.request)
}

async function receiveShare(request) {
  const form = await request.formData()
  const str = (k) => (typeof form.get(k) === "string" ? form.get(k) : "")
  pendingShare = {
    title: str("title"),
    text: str("text"),
    url: str("url"),
    files: form.getAll("files").filter((f) => typeof f !== "string"),
  }
  setTimeout(() => (pendingShare = null), 60_000)
  return Response.redirect("/?share=1", 303)
}

self.addEventListener("fetch", (event) => {
  const req = event.request
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  if (req.method === "POST" && url.pathname === "/share") {
    event.respondWith(receiveShare(req))
    return
  }
  if (req.method !== "GET") return
  const api = /^\/(api|device-api)\//.exec(url.pathname)
  if (api && url.pathname.startsWith(`${api[0]}attachments/`)) {
    if (req.headers.has("x-jot-no-store")) return
    // Keyed by the path without the prefix, so either session finds the same ciphertext.
    event.respondWith(cacheFirst(FILES, req, url.pathname.slice(api[0].length - 1)))
    return
  }
  // Access's sign-in callback and logout: answering them with the cached shell would drop the
  // sign-in cookie, so the installed app could never sign in.
  if (api || url.pathname.startsWith("/cdn-cgi/")) return
  if (req.mode === "navigate") {
    event.respondWith(navigate(event))
    return
  }
  if (
    url.pathname.startsWith("/assets/") ||
    url.pathname === "/boot.js" ||
    STATIC.test(url.pathname)
  ) {
    event.respondWith(cacheFirst(SHELL, req))
  }
})

self.addEventListener("message", (event) => {
  const d = event.data
  if (d?.type === "take-share" && event.ports[0]) {
    event.ports[0].postMessage(pendingShare)
    pendingShare = null
  }
  // A temporary device's tab is closing: end its session from here, where the request outlives
  // the page. The token is used for this one request and not kept.
  if (d?.type === "end-session" && typeof d.deviceId === "string" && typeof d.token === "string")
    event.waitUntil(
      fetch(`/device-api/devices/${encodeURIComponent(d.deviceId)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${d.token}` },
      }).catch(() => {}),
    )
})

self.addEventListener("push", (event) => {
  event.waitUntil(
    self.registration.showNotification("Jotter", {
      body: "A question is waiting for your answer.",
      tag: "jot-ask",
      renotify: true,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
    }),
  )
})

self.addEventListener("notificationclick", (event) => {
  event.notification.close()
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true })
      const win = wins.find((w) => new URL(w.url).origin === self.location.origin)
      if (win) {
        await win.focus().catch(() => {})
        win.postMessage({ type: "open-asks" })
      } else {
        await self.clients.openWindow("/#/asks")
      }
    })(),
  )
})
