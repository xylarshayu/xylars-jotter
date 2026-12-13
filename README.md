# Xylar's Jotter

[![CI](https://github.com/xylarshayu/xylars-jotter/actions/workflows/ci.yml/badge.svg)](https://github.com/xylarshayu/xylars-jotter/actions/workflows/ci.yml)

End-to-end encrypted notes that are as quick to jot into as a chat: a web app for your phone and
laptop, a `jot` CLI for scripts and AI agents, and a Cloudflare Worker on your own account that
stores your content only as ciphertext.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.png">
    <img src="docs/assets/hero-light.png" alt="The web app on a laptop: a sidebar listing six open channels and two locked ones, and a Reading channel whose notes each hold a link with a preview card" width="900">
  </picture>
</p>

<p align="center"><sub>Every screenshot in this README is the real app running against a local server, with a demo notebook of invented notes. Link previews are fetched by the Worker, then encrypted on the device like the note itself.</sub></p>

Notes live in channels. **Open channels** are all opened by one account key that your devices and
agents hold, so agents can read and write them. **Locked channels** each have their own passphrase,
which is never stored: the server and your agents cannot read their notes, though any signed-in
client can still add to them without unlocking. Channel names, locked ones included, are readable
with the open key.

Capture is as fast as sending a message. What is stored is plain [age](https://age-encryption.org)
files, which the reference `age` tool can open without this app. An agent can write to a channel it
can never read.

It is a v1 personal tool with one maintainer, built for one person per deployment: no accounts, no
sharing, no collaboration. It has not had an independent security audit. Read the
[threat model](docs/threat-model.md) before trusting it with anything. To try it locally without a
Cloudflare account, jump to the [quick start](#quick-start-local-no-cloudflare-account).

## What you get

- **Capture like a chat.** Type and press Enter, on your phone or a laptop. Share into it from
  Android. Notes written offline wait in an outbox and send when you are back online.
- **Everything is an age file.** Every note, link preview, channel name and attachment is encrypted
  on the device to hybrid ML-KEM-768 + X25519 keys and stored as an age file. `jot export` writes
  open channels as Markdown and locked notes as age files that plain `age -d` opens with the
  passphrase.
- **Locked channels.** A passphrase per channel, append without unlocking, auto-lock after idle time
  or when the app is hidden. The web app never stores locked plaintext in IndexedDB, Cache Storage
  or localStorage, and the CLI mirror refuses to write it.
- **A CLI for agents and scripts.** `jot add`, `list`, `search`, `read`, `edit`, `mv`, `rm`,
  `files`, `import`, `export` and a one-way Markdown `mirror`, with `--json` output.
- **Agents can ask, you answer on your phone.** `jot ask` posts buttons, a form or a secret field to
  a channel. The answer comes back signed by a device that laptop trusts.
- **Pairing without a password.** A new browser shows a QR code, your phone approves it and sends
  the open key sealed to that browser. It can be a temporary device that stores nothing and forgets
  everything when the tab closes.
- **A device for one channel.** On a work laptop, approve it for one open channel only. It gets
  that channel's key, never the open key, and the server sends it nothing from other channels: not
  notes, files or names, only a change counter that shows how many writes happened elsewhere
  ([ADR-0027](docs/adr/0027-scoped-devices.md)). `jot pair` does the same for a laptop's CLI, and
  _Rotate key…_ cuts such a device off for good
  ([ADR-0028](docs/adr/0028-rotate-a-channel-key.md)).
- **Yours to run.** A Worker, D1 and R2 on your own Cloudflare account, with the API behind
  Cloudflare Access (the pairing and paired-device routes sit outside it and check their own tokens,
  [ADR-0019](docs/adr/0019-device-sessions.md)). No hosted version and no telemetry.
  `pnpm provision` sets it up ([DEPLOY.md](DEPLOY.md)).

## Locked channels and pairing

<table>
  <tr>
    <td width="33%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/phone-locked-dark.png">
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/phone-locked-light.png">
        <img src="docs/assets/phone-locked-light.png" alt="A locked Journal channel on a phone: a passphrase field, an Unlock button, and a composer that says the note is added without unlocking">
      </picture>
    </td>
    <td width="33%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/phone-unlocked-dark.png">
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/phone-unlocked-light.png">
        <img src="docs/assets/phone-unlocked-light.png" alt="The same Journal channel unlocked, showing its notes, including one appended by an agent that cannot read the channel">
      </picture>
    </td>
    <td width="33%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/phone-pairing-dark.png">
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/phone-pairing-light.png">
        <img src="docs/assets/phone-pairing-light.png" alt="The phone's pairing approval screen with the new device's browser, rough location, a six-digit code and a warning to approve only a device in front of you">
      </picture>
    </td>
  </tr>
  <tr>
    <td valign="top"><sub><b>Locked.</b> You can write into the channel without the passphrase. Reading needs it.</sub></td>
    <td valign="top"><sub><b>Unlocked in this tab only.</b> The last note was appended from the CLI by an agent that can never read it back.</sub></td>
    <td valign="top"><sub><b>Pairing.</b> The phone shows what is asking, roughly where it is, and a code to compare, with a plain warning about phishing.</sub></td>
  </tr>
</table>

The same rules hold in the CLI:

```console
$ echo 'Synthetic: appended by an agent, which can never read this channel back' | jot add -c Journal
01M9QRWMS5QPYYJY1ZJ0X72SPQ
$ jot list -c Journal
jot: channel is locked; use `jot unlock <channel> list ...`
$ printf 'maple harbor velvet cobalt 91\n' | jot unlock Journal mirror
jot: mirror never writes locked plaintext; run it without unlock
```

## Agents ask, you answer

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/phone-asks-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/phone-asks-light.png">
  <img align="right" width="250" src="docs/assets/phone-asks-light.png" alt="An Agents channel on a phone: a request to let this device answer for demo-laptop, the merge question answered with Merge and marked as received by demo-laptop, and a deploy question with a region choice, a checkbox and Deploy and Not now buttons">
</picture>

A script or agent on a laptop can ask a question and wait for the answer. This is the session behind
the middle card in the screenshot:

```console
$ jot ask -c Agents --no-wait --no-notify \
    "Merge the dependency update PR? CI is green, 14 packages bumped." \
    -b Merge -b Hold
01M9QRN769496VB5SVSA4NRTXB
$ jot wait 01M9QRN769496VB5SVSA4NRTXB --json | jq .
{
  "id": "01M9QRN769496VB5SVSA4NRTXB",
  "status": "answered",
  "button": "merge",
  "label": "Merge",
  "values": {},
  "device": "Chrome on Android",
  "key": "H7C9D-X4E1Y-P2N3B-PMGGS",
  "at": "2026-12-13T13:14:48.984Z",
  "trusted": "phone"
}
```

Notes are encrypted but not signed, so anyone who can write to the server, including the server
itself, could write a fake answer. Answers to asks are therefore signed by the answering device, and
the asking laptop accepts one only from a device key it pinned when that phone scanned the laptop's
QR code (`jot trust add`), for that exact question, before it expires. A tap can also run an action,
but only one the laptop lists in its own `actions.json`, never a command taken from the note. Secret
fields are encrypted on the phone to that one laptop's key, not to the open key, and arrive as a
file with mode 600 that is deleted after five minutes, or on the next `jot` run if the laptop was
asleep.

Design: [ADR-0022](docs/adr/0022-actionable-notes.md), [ADR-0023](docs/adr/0023-action-listener.md),
[ADR-0025](docs/adr/0025-secret-fields.md).

<br clear="right">

## Crypto at a glance

| Part            | What it is                                                                                                                                                                                                                                                                                                                    |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| File format     | age v1, written by `age-encryption` 0.3.1 (typage). No homemade primitives.                                                                                                                                                                                                                                                   |
| Recipients      | Hybrid ML-KEM-768 + X25519 (`age1pq1…`) only. Each channel has its own identity.                                                                                                                                                                                                                                              |
| Server check    | The Worker parses the age header of each upload and rejects anything whose recipient stanzas are not all `mlkem768x25519`; a locked channel's key file must instead be exactly one `scrypt` stanza ([ADR-0004](docs/adr/0004-server-rejects-non-pq-ciphertext.md)). It checks the header only and never holds a key.          |
| Open channels   | The channel identity is encrypted to the account open key, which your devices and agents hold.                                                                                                                                                                                                                                |
| Locked channels | The channel identity is an age passphrase file (scrypt, work factor 2^18). The passphrase is read from stdin in the CLI and kept in one tab's memory on the web.                                                                                                                                                              |
| Payload         | ChaCha20-Poly1305. age's file key is 128 bits; [ADR-0001](docs/adr/0001-everything-is-an-age-file.md) says why that is accepted.                                                                                                                                                                                              |
| Signed answers  | Ed25519 and ML-DSA-65 together, both checked, from `@noble/curves` and `@noble/post-quantum` ([ADR-0022](docs/adr/0022-actionable-notes.md)).                                                                                                                                                                                 |
| Interop         | CI installs Go age 1.3.2 and sets `REQUIRE_AGE_INTEROP=1`, so the interop tests fail instead of skipping when the reference implementation is missing.                                                                                                                                                                        |
| Server can see  | Ids, timestamps, sizes, counts, which note is in which channel, which channels are locked, each channel's public key, each paired device's browser, OS and city, push endpoints if notifications are on, and a URL while the Worker fetches its preview. Not note text, stored links, previews, attachments or channel names. |

The export keeps locked channels encrypted. This is Go age opening one of them, with no `jot`
involved (demo notebook, invented passphrase typed at the prompt):

```console
$ jot export backup
exported 28 open and 7 locked notes to backup
$ cd backup/locked/01M9QQZH2M1YACDQDTJ6G9P95D
$ head -2 key.age
age-encryption.org/v1
-> scrypt 1VGfiZydeWeZT/nHm/49wA 18
$ head -2 2026/11/01M8QB35J0DGBZBGK4WPEFS01T.age | cut -c1-48
age-encryption.org/v1
-> mlkem768x25519 Ds+qAvy92jC5DZlATxhH+gjHUdyqK8
$ age -d -i key.age 2026/11/01M8QB35J0DGBZBGK4WPEFS01T.age
Enter passphrase for identity file "key.age":
{"v":1,"text":"Synthetic journal entry. Shipped the sync rewrite today. Tired, but the graphs look right.","links":[],"attachments":[]}
```

## How it works

```mermaid
flowchart LR
  subgraph dev["Your devices hold the keys"]
    pwa["Web app<br/>Svelte 5 PWA"]
    cli["jot CLI<br/>scripts and agents"]
  end
  subgraph cf["Your Cloudflare account holds ciphertext and metadata"]
    worker["Worker (Hono)<br/>checks the caller, accepts only<br/>hybrid age ciphertext"]
    d1[("D1<br/>notes, previews,<br/>wrapped keys")]
    r2[("R2<br/>attachments")]
    worker --> d1
    worker --> r2
  end
  pwa -- "age files, through Access<br/>or a paired device session" --> worker
  cli -- "age files, through an<br/>Access service token" --> worker
```

Encryption and decryption happen only on the left. The Worker checks who is calling and that what
they upload carries a post-quantum age header, and stores it. The web app keeps a ciphertext replica
and an outbox in IndexedDB, which is what makes it work offline. `jot mirror` can keep a one-way
copy on a laptop: Markdown for open channels, still-encrypted age files for locked ones.

The reasoning is written down: 26 short [design decisions](docs/adr/) and a threat model that goes
actor by actor, including a stolen phone, a compromised Cloudflare account and a laptop agent with a
shell.

## Quick start (local, no Cloudflare account)

Needs Node 24 and pnpm (`corepack enable`). Go `age` 1.3 or newer is optional and only used by the
interop tests. There is no published package: the web app and the CLI are built from this
repository.

```sh
pnpm install
pnpm nx build @jot/web
pnpm nx build @jot/cli

# Worker, API and the built web app on http://127.0.0.1:8787 (local D1 and R2, dev auth)
node apps/worker/scripts/local-server.mjs 8787 .wrangler/local
```

In a second terminal, make a key and a first note with the CLI:

```sh
alias jot="node $PWD/apps/cli/dist/jot.mjs"
export JOT_SERVER=http://127.0.0.1:8787
jot keygen -o /tmp/jot-open-key.txt && export JOT_OPEN_KEY_FILE=/tmp/jot-open-key.txt
jot channels create Inbox
jot add -c Inbox "a synthetic note https://example.com"
jot search synthetic
```

Then open http://127.0.0.1:8787, paste the contents of `/tmp/jot-open-key.txt` and choose "Use this
key". The note is there, with its link preview. The browser and the CLI must use the same open key:
if you choose "Create a new key" in the browser first, give that key to the CLI instead of running
`jot keygen`.

Locked channels, from the same terminal:

```sh
printf 'a synthetic passphrase\n' | jot channels create Vault --locked
echo "appended without unlocking" | jot add -c Vault
jot list -c Vault                                                    # refused: the channel is locked
printf 'a synthetic passphrase\n' | jot unlock Vault list -c Vault   # passphrase on stdin only
```

[docs/cli.md](docs/cli.md) has more of the CLI, a permanent `jot` command for macOS (which ships an
unrelated `/usr/bin/jot`), and the JSONL import format.

To try pairing locally, open the same address in a second browser (or another browser profile),
choose "Pair with your phone", and open its "Can't scan?" link in the first one. Dev auth is
localhost-only, so a real phone can't reach a local server. For hot reload while working on the UI,
run the Worker (`pnpm --filter @jot/worker migrate:local && pnpm --filter @jot/worker dev`) and
`pnpm --filter @jot/web dev` (Vite proxies `/api` and `/device-api` to the Worker).

## Deploy your own

See [DEPLOY.md](DEPLOY.md). In short: log in with wrangler, run
`pnpm provision --host notes.example.com`, set up Cloudflare Access in the dashboard, then run
`pnpm provision` again with the four values it asks for. [AGENTS.md](AGENTS.md) has the rules for
agents working in this repository.

## Tests

```sh
pnpm check                                   # lint, typecheck, test and build every project
pnpm --filter @jot/web exec playwright install chromium   # downloads a browser into your user cache
pnpm --filter @jot/web e2e                   # Playwright against the local Worker
```

There are 187 unit and integration tests (crypto 22, core 30, worker 72, web 13, CLI 50), run with
vitest, and a Playwright end-to-end suite that drives the built PWA against the local Worker. On
every pull request and push to `main`, one CI job runs the format check, then lint, typecheck, tests
and build for the projects the change affects, with Go age installed so the crypto tests check
against the reference implementation. A second job runs the end-to-end suite. The end-to-end suite
also reads back everything in IndexedDB, Cache Storage and localStorage to check that locked
plaintext never lands there.

## Status and limits

The [threat model](docs/threat-model.md) lists the limits in full. The ones that matter most:

- **No independent audit.** The primitives come from `age-encryption` and `@noble/*`; how they are
  put together here has been reviewed by nobody but the author.
- **The web app's code is trusted on each load**, like any end-to-end encrypted web app. A
  compromised Cloudflare account could serve modified code. The CLI and plain `age` do not have this
  problem.
- **The server sees metadata**: counts, sizes, timing, which note is in which channel, each paired
  device's browser, OS and city, and the URL of a link while it fetches the preview.
- **Appended notes are not authenticated.** Anyone signed in can append to any channel. Only answers
  to asks are signed.
- **Lose every copy of the open key and the open channels are gone.** There is no recovery.
- **Signing a device out cannot take back the key it already has**: the open key, or for a device
  paired to one channel, that channel's key. An open channel's key can be rotated, which deletes
  the server's copies under the old key. There is no in-place open-key rotation yet. `jot migrate`
  moves you to a fresh deployment with a new open key, but it re-wraps the existing channel keys and
  does not replace them.
- **Pairing can be phished** if you approve a code someone sent you. The approval screen is the
  defence, and it says so.
- **A locked passphrase is only as strong as you make it.** The wrapped key can be attacked offline
  at scrypt 2^18 per guess, and the web app enforces only an 8 character minimum, the CLI none.
- **Moving a note into a locked channel leaves its attachments readable with the open key.** Its old
  versions are purged; the attachment blobs in R2 are not.
- **Export and mirror leave out locked-channel attachments.** Locked notes and previews are written
  as age files; their attachments stay only in R2.
- **No Markdown rendering in the web app.** Notes are shown as plain text.

## Layout

| Path              | What                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------ |
| `packages/crypto` | age wrapper: hybrid keys, encrypt/decrypt, passphrase-wrapped identities                   |
| `packages/core`   | schemas, API client, replica + sync, notebook (keys, notes, outbox, search), import/export |
| `apps/worker`     | Cloudflare Worker (Hono): REST API, D1, R2, link unfurl, static assets                     |
| `apps/web`        | Svelte 5 + Vite PWA                                                                        |
| `apps/cli`        | `jot` CLI, mirror, launchd template                                                        |
| `tools/telegram`  | Telegram export to JSONL converter (Python, standard library)                              |
| `tools/provision` | `pnpm provision`: creates and deploys your own instance (DEPLOY.md)                        |

## Docs

- [docs/threat-model.md](docs/threat-model.md): who can learn what
- [docs/adr/](docs/adr/): design decisions
- [docs/cli.md](docs/cli.md): more CLI commands, the macOS wrapper, the JSONL import format
- [DEPLOY.md](DEPLOY.md): deploying your own copy to Cloudflare with Access
- [docs/BRIEF.md](docs/BRIEF.md): the build contract
- [SECURITY.md](SECURITY.md): how to report a vulnerability

## Licence

[Apache-2.0](LICENSE). See also [NOTICE](NOTICE).
