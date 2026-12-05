/**
 * Web push for questions (ADR-0024). The browser subscribes with the Worker's VAPID key and the
 * Worker keeps only the endpoint. Pushes are empty; the service worker shows a notification
 * that says a question is waiting, and tapping it opens the newest open question.
 */
import type { Api } from "@jot/core"
import { fromBase64Url } from "@jot/crypto"

export type PushState =
  /** This browser can't receive pushes. */
  | "unsupported"
  /** iPhone or iPad in a browser tab: only the installed home-screen app gets pushes. */
  | "needs-install"
  /** The server has no push key (`pnpm provision` sets one). */
  | "unavailable"
  /** The owner said no in the browser's permission prompt; only the site settings undo it. */
  | "blocked"
  | "off"
  | "on"

const standalone = () =>
  matchMedia("(display-mode: standalone)").matches ||
  (navigator as { standalone?: boolean }).standalone === true

const apple = () =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)

function supported(): boolean {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window
}

async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (!("serviceWorker" in navigator)) return null
  return (await navigator.serviceWorker.getRegistration("/")) ?? null
}

const fromB64url = (s: string) => fromBase64Url(s) as Uint8Array<ArrayBuffer>

function sameKey(sub: PushSubscription, key: string): boolean {
  const k = sub.options.applicationServerKey
  if (!k) return false
  const a = new Uint8Array(k)
  const b = fromB64url(key)
  return a.length === b.length && a.every((x, i) => x === b[i])
}

export async function pushState(api: Api): Promise<PushState> {
  if (!supported()) return apple() && !standalone() ? "needs-install" : "unsupported"
  let key: string | null
  try {
    key = await api.pushKey()
  } catch {
    key = null
  }
  if (!key) return "unavailable"
  if (Notification.permission === "denied") return "blocked"
  const sub = await (await registration())?.pushManager.getSubscription()
  return sub && Notification.permission === "granted" && sameKey(sub, key) ? "on" : "off"
}

/** Asks for permission, subscribes and registers the endpoint. Returns the new state. */
export async function enablePush(api: Api): Promise<PushState> {
  const key = await api.pushKey()
  if (!key) return "unavailable"
  const permission = await Notification.requestPermission()
  if (permission === "denied") return "blocked"
  if (permission !== "granted") return "off"
  const reg = await navigator.serviceWorker.ready
  const old = await reg.pushManager.getSubscription()
  if (old && !sameKey(old, key)) await old.unsubscribe()
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: fromB64url(key),
  })
  try {
    await api.pushSubscribe(sub.endpoint)
  } catch (e) {
    await sub.unsubscribe().catch(() => {})
    throw e
  }
  return "on"
}

/** Unsubscribes this browser, here and on the server. */
export async function disablePush(api: Api | null): Promise<void> {
  const sub = await (await registration())?.pushManager.getSubscription()
  if (!sub) return
  await api?.pushUnsubscribe(sub.endpoint).catch(() => {})
  await sub.unsubscribe().catch(() => false)
}

/**
 * On start: re-sends a live subscription (the server may have dropped it, or the device paired
 * again), and renews it if the server's key changed. Never prompts.
 */
export async function resyncPush(api: Api): Promise<void> {
  if (!supported() || Notification.permission !== "granted") return
  const sub = await (await registration())?.pushManager.getSubscription()
  if (!sub) return
  const key = await api.pushKey()
  if (!key) return
  if (sameKey(sub, key)) await api.pushSubscribe(sub.endpoint)
  else {
    await sub.unsubscribe()
    await enablePush(api)
  }
}
