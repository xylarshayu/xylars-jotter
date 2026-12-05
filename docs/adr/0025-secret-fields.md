# ADR-0025: Secret fields: typed on the phone, readable by one laptop only

Status: accepted (2026-12-05). Amends invariant 1 of the [brief](../BRIEF.md), approved by the
owner.

## Context

Some actions need a value the owner shouldn't leave in an open channel: a PIN, a TOTP code, a
one-off password. Everything in an open note is readable by every agent holding the open key
(ADR-0022), so a text field won't do. Locked channels are no answer either: no agent may read
them. The value has to reach exactly one laptop (the one that asked, or the action's host) and
nobody else, including other agents, the server and the push service.

## Decision

- **A secret field** is a new form field type: `{type: "secret", id, label, otp?, required?,
max ≤ 256}`. CLI: `jot ask --secret <id[:label]>` and `--otp <id[:label]>` (a one-time code).
  In `actions.json`, a param `{"secret": <max>, "otp": true}`.
- **Each laptop has its own key**, a hybrid ML-KEM-768 + X25519 age identity at
  `~/.config/jot/laptop-key.txt` (mode 600), made by `jot trust add`. It is not the open key and
  never leaves the laptop.
- **Pinning.** The trust request carries the laptop's public key, MACed with the QR's one-time
  key (`"jot-laptop-v1\n" + canonical {note, nonce, from, recipient}`). The phone pins
  `host → key` only if the MAC checks, so the server can't swap in its own key. The request hash
  covers it, so the phone's signature does too. Laptops trusted before this need one more
  `jot trust add`; the app says so on a secret field it has no key for. An app older than this
  drops the key when it answers, so `jot trust add` warns when the answer comes back without it.
- **On the phone**, the field is a password input (keyboards don't learn it; password managers
  are asked to keep out, `autocomplete="one-time-code"` for OTP fields), labelled "Encrypted to
  <host> only". On Submit, each value is padded to 512 bytes, bound to the note, the question's
  nonce and the field, encrypted to that laptop's pinned key only, and uploaded. The signed
  answer carries `s1.<id>.<sha256 of the upload>` in place of the value. The value is never
  written to IndexedDB or the outbox, so sending needs the network. The input is cleared after.
- **The server** keeps an upload for 5 minutes at most, 4 KB at most, 20 live per account, none
  from temporary devices. `POST /secrets/:id/take` deletes it as it hands it over (`DELETE …
RETURNING`), so it can be taken once. Upload ids are 128 random bits.
- **The laptop** verifies the answer's signature first, then takes each upload, checks its hash
  against the signed reference, decrypts with its own key and checks the binding. Any failure
  records `rejected` with a reason, which reopens the question for a fresh answer.
- **Delivery.** To an action: in the stdin JSON only, never in `JOT_PARAM_*` (the environment
  leaks to `ps`, crash reports and child processes); if the program prints it, the reply posted
  to the note has it replaced with `•••`. To a waiting agent (`jot ask`/`jot wait`): a path, never
  the value: a fresh file in `~/.local/state/jot/secrets/` (directory 700, file 600), as
  `{"secretFile": path, "expiresAt": …}` in `--json` or `pin: (secret) <path>`. A detached
  process deletes it after 5 minutes, and every `jot` run deletes files past their time.
- **Declining.** A form asked with no `--button` gets Submit and Decline; Decline is a skip
  button, and a skip button never seals or sends a secret.
- **Expiry.** A question with a secret field expires in 15 minutes by default and within a day at
  most. Menus are exempt: nothing is uploaded until they are run.
- **Not in**: the note body, its history, search, the mirror, export (`(secret, sent to <host>)`),
  `jot read`, logs, results or push text.
- Locked channels stay refused, as for every question.

## Consequences

- Invariant 1 now also allows sealed secret uploads: age ciphertext to one laptop's key, kept at
  most 5 minutes, with their size (fixed by padding) and timing. Invariant 5 holds: the
  encryption is hybrid post-quantum.
- Agents with the open key see that a secret was sent and to which laptop, not what it was. One
  with a session could take an upload before the laptop does; it can't open it, and the laptop
  refuses the answer, which reopens the question. That is a denial of service, like deleting the
  note.
- An agent with shell on the receiving laptop can read the laptop key and the delivered file:
  the secret is for that laptop, so this adds nothing. The file is the agent's to delete after use.
- A compromised web deploy could read what is typed, as it could read any open note (see the
  threat model's "Cloudflare compromise").
- The browser may still offer to save a password field; the attributes ask it not to, and the
  field has no form to submit.
