# ADR-0024: Web push for questions: empty pushes, generic notifications

Status: accepted (2026-12-05). Amends invariant 1 of the [brief](../BRIEF.md), approved by the
owner.

## Context

A question (ADR-0022) is only useful if the owner sees it soon, and the phone's app is usually
closed. Web push can wake it, but a push goes through the browser vendor's service (Google,
Apple, Mozilla, Microsoft), and the server has to know where to send it. Invariant 1 limits the
server's plaintext to ids, timestamps, sizes and lock kinds, so storing push endpoints needs the
owner's approval.

## Decision

- **Pushes are empty.** No payload, so nothing about a note reaches the push service and the
  subscription's encryption keys (`p256dh`, `auth`) are neither needed nor stored. The Worker
  signs each push with VAPID (RFC 8292): an ES256 JWT for the push service's origin, valid for
  12 hours, with the server's own origin as `sub`. Headers: `TTL` (the ask's expiry, at most 7
  days), `Urgency: high` and `Topic: jot-ask`, so a burst of questions collapses into one.
- **The notification says only "A question is waiting for your answer."** It has no buttons.
  Showing the question would need the open key in the service worker and would put open content
  on the lock screen. Buttons in the notification would sign an answer without the card that
  shows "Runs X on Y". Tapping it opens the app at `#/asks`, which syncs and opens the newest
  open question (trust requests excluded).
- **What the server stores:** a `push_subscriptions` row per browser: the endpoint, the device
  that subscribed, and when it was created and last pushed. At most 20 per user, the oldest
  dropped first. A browser signed in with a device session is tied to it: signing that device
  out, or its session running out, deletes the subscription. Endpoints are never logged.
- **Endpoint allowlist.** Only `https` URLs on the push services' hosts (`fcm.googleapis.com`,
  `*.push.apple.com`, `updates.push.services.mozilla.com`, `*.notify.windows.com`), with no port
  or credentials, up to 1,024 characters. A local `http://127.0.0.1` receiver is allowed only
  in dev mode, for tests. The Worker re-checks the list before each push and doesn't follow
  redirects. Answers of 404 or 410 delete the subscription.
- **Who pushes.** `POST /push/notify` from any non-temporary session; `jot ask` calls it after
  posting (`--no-notify` to skip). Each browser gets at most one push per 10 seconds. Menus,
  trust requests and results don't push. Temporary devices can't subscribe or push.
- **The key** is a Worker secret, `VAPID_KEY` (a P-256 private JWK, base64url). `pnpm provision`
  generates it when missing and sends it to Cloudflare without printing or saving it. Without
  it, push is off and Settings says so. The local server makes a new one per run. If the key
  changes, each browser subscribes again the next time the app starts.
- **Web app.** Settings → Notifications, off by default, not shown on a temporary device. On
  iPhone and iPad it works only in the installed home-screen app (iOS 16.4+), and Settings says
  so in a browser tab. Turning it off, forgetting the device and signing out unsubscribe.

## Consequences

- Invariant 1 now also allows push endpoints, which device they belong to, and when a push was
  last sent. The server already saw the timing of every write; it now also knows which writes
  asked to notify. The push services see when a push arrives for a browser, and nothing else.
  Invariant 5 holds: nothing encrypted travels this way.
- Anyone with a session (including agents) can make the owner's phone buzz, at most every 10
  seconds per browser, with a message that carries no content they control.
- A compromised server could stop sending pushes or send extra ones. Neither reveals or changes
  notes. Pushes only go to the push services' hosts, so the endpoint table can't be used to
  make the Worker fetch other URLs.
- Tested against a local receiver and a stubbed `PushManager`; delivery through each real push
  service depends on the owner's browser and is not covered by the tests.
