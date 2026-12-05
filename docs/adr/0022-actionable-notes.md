# ADR-0022: Actionable notes: signed answers from devices a laptop trusts

Status: accepted (2026-12-05)

## Context

Agents on the owner's laptops need a human's answer ("merge this?", "which account?"), and the
owner wants a tap on the phone to make one laptop run a named action (re-authorize a CLI login,
"start an agent thread"). The answer must get back to whoever asked, from any device, usually the phone.

Notes are not authenticated: anything with the open key or a session can write them. Every agent
holds the open key and a service token, and a service token can approve a pairing and so mint
itself a device session (ADR-0019). So neither "it came through a device session" nor "it was
encrypted to the open key" tells the owner's tap apart from an agent's write. The server, or
Cloudflare, could also simply assert either.

## Decision

- **An ask is part of the note.** `NoteBody` gains an optional `ask`: a nonce, kind
  (`ask`, `trust`, `menu`), buttons (1–6), fields (text, choice, checkbox), an optional action
  `{name, host}`, who asked (`from`) and an expiry. Answering and reporting are ordinary edits that
  add `answer` and `result` as new versions. No new tables, no new plaintext; the outbox,
  `baseVersion` conflicts, history, search, mirror and `age -d` work as before. `v` stays 1.
- **Answers are signed.** Each device that answers has its own signing key: Ed25519 and ML-DSA-65
  together (`@noble/curves`, `@noble/post-quantum`, already in the lockfile through age), and both
  signatures must verify. The signature covers `"jot-answer-v1\n"` and canonical JSON of the note
  id, a SHA-256 of the question as asked (text, nonce, kind, fields, buttons, action and host,
  who asked, expiry), the button, the values and the time. A different note, edited text, another
  host or a later re-arm all break it.
- **Each laptop decides whom it trusts.** `jot trust add` posts a `trust` ask and shows a QR of
  `https://<host>/#/trust/<note>.<key>`, where the 256-bit key exists only in the URL fragment,
  which browsers never send (as with pairing, ADR-0016). The phone answers with its public key and
  an HMAC over the note, nonce and public key under that key; the laptop checks it and the
  signature, then pins `{name, fingerprint, public key}` in `<config dir>/trusted-devices.json`
  (mode 600). The fingerprint is 100 bits of the key's SHA-256 in Crockford base32 and shows on
  both screens. `jot trust list` and `jot trust rm` manage the file.
- **Checking an answer** (`verifyAnswer`): a pinned key signed this exact question, the values
  fit the form, the time is before the expiry and at most 5 minutes ahead of the laptop's clock.
  An answer that fails is recorded as `rejected` with the reason, which clears it and reopens the
  question for a trusted device.
- **One-shot.** A second answer is an edit on a stale `baseVersion`, so the server refuses it
  and the device shows "Already answered on another device". A listener that runs actions also
  keeps the nonces it acted on until they expire (ADR-0023), so a server that rolls a note back
  can't replay one.
- **Expiry** is set by the asker: 1 hour by default, at most 30 days, 10 minutes for trust
  requests. The signer refuses after it, and so does the verifier.
- **Open channels only.** An answer is useful only to the agent that asked, which holds only the
  open key. In a locked channel it could read the answer only with a persisted passphrase,
  which invariant 2 forbids, and copying answers out of the channel would break invariant 3. So
  `Notebook.ask` refuses locked channels, the app shows an ask moved into one as inert, and
  `jot ask` and the CLI never act on one.
- **Buttons name actions, never commands.** An action ask names an action and one host
  (`--on`, required). Only that host's listener acts, and only on names in its own allowlist
  (ADR-0023). The asker waits for that host's result rather than verifying the answer itself.
- **A question can't be edited** (the answer is signed over its text); delete it and ask again.
- **Waiting** uses `GET /sync/wait?since=&timeout=` (also under `/device-api`), a long-poll that
  checks the account's change counter every second for up to 20 seconds. The CLI waits on it;
  the app runs it while visible in place of its 30-second timer, backing off to a 30-second sync
  on errors. A Durable Object would save under a second and needs new bindings: deferred.
- **CLI.** `jot ask` (buttons, fields, `--spec`, `--action/--on`, `--expires`, `--timeout`,
  `--no-wait`, `--json`) waits for an answer and exits 0 answered or done, 2 expired or timed
  out (the question stays open; `jot wait <id>` resumes), 3 deleted or closed, 4 the action
  failed. It refuses to start without a trusted device. `list`, `read`, `show` and `--json` show
  the ask, never the signature or keys.
- **Export** keeps asks: in the age-encrypted JSON as they are, and in Markdown as an `ask:`
  front-matter block plus a checklist. Import drops them.

## Consequences

- The server learns nothing new except when edits happen. Agents with the open key read questions
  and answers (they are open content) and can post misleading questions, so the card shows the
  action and host from the structured fields, not the asker's text.
- An agent with shell on a laptop can edit that laptop's trust list, but it can already run that
  laptop's commands. It can't make another laptop accept its answers.
- A stolen, unlocked phone can answer until each laptop runs `jot trust rm`. Forgetting the
  device in the app deletes its signing key with the rest of its storage. A temporary device has
  no signing key and can't answer.
- A signing key in a laptop's browser is readable by agents on that laptop: enroll phones.
- A compromised web deploy could sign answers with the phone's key; the listener's allowlist
  bounds what that can do.
- Each answer adds about 5 KB (a 1,984-byte public key on trust answers, a 3,373-byte signature).
- App versions older than this drop `ask` when they edit such a note, because unknown keys are
  stripped. With one owner whose PWA updates itself, this is acceptable.
- Notifications for new questions need web push, which amends invariant 1; it is a separate,
  later decision (ADR-0024).
