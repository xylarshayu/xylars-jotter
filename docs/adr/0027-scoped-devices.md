# ADR-0027: Scoped devices reach one open channel, and hold only its key

Status: accepted (2026-12-13). Amends [ADR-0016](0016-device-pairing.md) and
[ADR-0019](0019-device-sessions.md). Amended by [ADR-0028](0028-rotate-a-channel-key.md):
rotating a channel's key signs out the devices paired to it.

## Context

The owner wants to use the web app on a company-managed work laptop as a two-way "desk" channel
with his agents. That laptop has MDM, EDR and a SASE proxy that inspects its web traffic. Today a
browser paired by QR gets the open key and a session that reads every open channel and every
channel name (ADR-0014). Hiding channels (ADR-0021) changes only what the screen lists.

The threat is the device and the network around it. Assume the employer sees the browser's
storage, its memory and its traffic. A TLS-inspecting proxy can also change the app code that
browser runs. So whatever that browser holds or is sent belongs to the employer, and whatever
its session can fetch, the employer can fetch.

## Options

1. **Server-side scope only.** The session is limited to one channel, but the device still gets
   the open key. One bug in the scope checks, a leaked database copy, a Cloudflare compromise or
   any other device's token, together with that key, exposes every open channel and every
   name. The key can't be taken back: there is no in-place rotation (ADR-0015), so it would stay
   valid against everything written later.
2. **Crypto scope only.** Send a key that opens one channel, with a normal session. The device
   can't read other channels, but it still downloads their ciphertext and learns how many there
   are, their sizes, timing and public keys.
3. **Re-encrypt the channel to a per-device key.** Every note, preview and attachment, and every
   new write, would need a second copy. The device's view is the whole channel either way, so
   this protects nothing that the channel's own key doesn't, at much more code.
4. **Both 1 and 2, using the key each channel already has.** Chosen.

## Decision

**Every channel already has its own hybrid identity (ADR-0001), wrapped to the open key. A scoped
device gets that identity, never the open key, and a session that reaches only that channel.**

- **Pairing is the same QR flow.** The approval screen adds _It can reach_: every open channel,
  or one open channel picked from a list (channels hidden on the phone, ADR-0021, aren't listed
  until shown). For a scoped device, the phone unwraps that
  channel's identity and seals it (not the open key) to the new device's one-time key. It sends
  the channel ids with the approval: `POST /pairings/:id/approve {key, scope, temporary}`. The
  Worker accepts only live open channels of that user, at most 8.
- **Stays signed in by default**, like any paired device: the owner wants the work laptop
  usable without pairing every morning. The approval screen offers _Keep nothing on that device_
  (temporary, ADR-0016), unticked. The approver can make a pairing temporary, never the reverse:
  the device is temporary if either side asked.
- **The scope lives on the session.** `devices.scope` holds the channel ids (null: everything).
  Every `/device-api` route checks it:
  - `/sync` returns only those channels and their notes. The cursor and `/sync/wait` follow only
    those rows, so the long poll isn't woken by writes elsewhere. The rows still carry the
    account-wide change counter, so between two of its own syncs the device can tell how many
    writes happened elsewhere, not where or what (per-channel counters would close this; not
    built). A note moved out of the channel arrives once as an empty tombstone, so the device
    drops its copy; a device paired later never sees it.
  - Notes, previews, history and attachments outside the scope answer 404, as if they didn't
    exist. A note can't be moved out or have its history purged, and an import `sourceHash` is refused (its duplicate
    check would otherwise return another channel's row).
  - It can't create, rename or delete channels, approve pairings, or subscribe to push.
    Settings → Devices shows it only itself. It can ask questions in its channel: wake the
    owner's browsers with an empty push (the answer carries no counts), and take a secret-field upload sealed to its own
    laptop key (ADR-0025), whose id is only in an answer in its channel.
- **The device reads what the key opens.** The key ring holds channel identities next to (or
  instead of) the open key, matched by recipient. Notes, previews, attachments and the channel's
  name open with the channel identity: names are sealed to the channel and the open key
  (ADR-0014). A normal device stores the identities in IndexedDB where it would keep the open
  key; a temporary one keeps them in memory.
- **Settings → Devices** shows each device's scope by name and signs it out as before.
- **`jot pair` pairs a laptop's CLI the same way.** It prints the QR (and the link and code) in
  the terminal and polls for the approval. It saves the session token, the device id and the
  channel identities in `device.json` (mode 600) next to `config.json`, and uses the device
  session from then on. No open key and no Access service token go on that laptop. Its user
  agent reads `jot CLI`, so the phone offers only single channels for it. If the phone approves
  every open channel anyway, the CLI signs that session out at once and saves nothing. `jot
unpair` signs it out and deletes the file and its caches; a revoked or expired session does
  the same on the next command. A laptop that has the open key refuses `jot pair`.

## Consequences

- What the device's environment can learn is the chosen channel: its notes, files, previews,
  name and key, and its metadata. Nothing from other channels reaches that browser, and nothing
  it could get from a copy of the database opens with what it holds.
- **Signing it out** stops its session at once. It can't take back the channel key. For a clean
  cut, such as leaving the job, rotate the channel's key (ADR-0028).
- The tombstone for a note that left is found from its newest stored version. So a
  non-temporary scoped device keeps its old copy of a note that left, until it pairs again, in
  two cases: the note went into a locked channel (the move purges history), or it was edited
  again in its new channel before the device next synced. It already had that plaintext. A
  temporary device starts empty each time, so neither applies there.
- The server knows which channels each device reaches (ids are already plaintext metadata).
- The worker filters more, with JSON scope lists (`json_each`). Full devices, Access and an
  open-key CLI are unchanged. No invariant changes: channel ids are already plaintext metadata.
- Pairing can still be phished (ADR-0019), but a scoped approval gives away one channel.
- A paired CLI can wake the owner's phone with empty pushes as often as it asks questions.
