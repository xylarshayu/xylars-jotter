/**
 * Moves to a new build as soon as the service worker has cached it (sw.js posts "updated").
 *
 * The shell is served from cache so the app opens at once, which means the first launch after a
 * deploy runs the build before it. Left alone, that old build can do things the new one does
 * differently (an old app once answered a trust request without the laptop key). So:
 * - not touched yet (still opening): reload now, into the new build;
 * - in use: reload the next time the app comes back into view.
 * Either way only if nothing would be lost (`canReload`).
 * Each page compares its own script with the new build's, so a reload can't loop.
 */
export function watchUpdates(opts: { script: string; canReload: () => boolean }): void {
  if (!("serviceWorker" in navigator)) return
  let touched = false
  let waiting = false
  const touch = () => (touched = true)
  for (const t of ["pointerdown", "keydown"])
    addEventListener(t, touch, { capture: true, once: true, passive: true })
  const reload = () => location.reload()
  navigator.serviceWorker.addEventListener("message", (e: MessageEvent) => {
    const d = e.data as { type?: string; assets?: unknown } | null
    if (d?.type !== "updated" || !Array.isArray(d.assets) || d.assets.includes(opts.script)) return
    waiting = true
    if (!touched && opts.canReload()) reload()
  })
  document.addEventListener("visibilitychange", () => {
    if (waiting && document.visibilityState === "visible" && opts.canReload()) reload()
  })
}
