# ADR-0026: Fast start, and moving to a new build at once

Status: accepted (2026-12-05)

## Context

- **The installed app opened slowly.** Android shows its splash until the page first paints, and
  nothing painted until the app had decrypted its notes. With 600 notes and the CPU throttled 6×,
  the first paint came at about 430 ms and the notes at about 465 ms.
- **An old build kept running after a deploy.** The service worker serves the shell from cache so
  the app opens offline and fast. So the first launch after a deploy ran the build before it, and
  the new one only arrived at the launch after that. Once, an old build answered a trust request
  without the laptop key (ADR-0025), and the owner couldn't tell why.

## Decision

- **An outline in `index.html`.** A sidebar, a top bar and the composer are drawn in plain HTML,
  styled in `app.css`, so the page paints before any script runs. `App.svelte` removes the outline
  once the app shows itself. `boot.js`, a same-origin script (the CSP allows no inline script),
  applies the saved theme first, so a dark-mode user never sees a light flash. It reads only the
  theme setting.
- **Moving to a new build.** After its background refresh, `sw.js` compares the new shell's
  `/assets/` list with the one it had cached. If they differ, it posts `{type: "updated", assets}`
  to every window. A page whose own entry script isn't in that list is out of date, and
  `update.ts` acts on it:
  - not touched yet (still opening): it reloads now;
  - in use: it reloads the next time it comes into view.

  It reloads only if nothing would be lost: no draft, no edit in progress, no pairing or trust
  under way, no unlocked channel (its key lives only in memory), and not on a temporary device.
  A page that has just reloaded runs the new build, so a reload can't loop.

- **The open-channel check is remembered.** `isOpenChannel` decodes and parses the channel's
  wrapped key. Listing called it once per note, which took about 40% of the startup time. The
  answer depends only on the wrapped key, so it is kept per key. The server's `lock` is still
  checked on every call, so this changes no invariant: it only remembers a fact that is fixed for
  a given key.

## Results

Same 600 notes, CPU 6×:

|             | Before  | After     |
| ----------- | ------- | --------- |
| First paint | ≈430 ms | ≈35–85 ms |
| Notes shown | ≈465 ms | ≈290 ms   |

What's left is mostly the post-quantum unwrapping of each open channel's key and of the channel
names (≈120 ms), then rendering (≈40 ms). Both are needed.

## Not done

- **Code splitting.** The bundle is 452 KB, and the parts that could load later (the QR scanner,
  settings, import and export) come to about 30 KB. The script is parsed and run within ≈20–75 ms
  at 6×, so splitting would save little and add moving parts.
- **Names from a cache.** Showing cached channel names before decrypting them gained nothing
  measurable, and it delayed a locked channel's name.
