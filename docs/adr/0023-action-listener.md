# ADR-0023: The action listener: named actions from a per-laptop allowlist

Status: accepted (2026-12-05)

## Context

ADR-0022 lets an ask name an action and one host. The owner wants a tap on the phone to make that
laptop run something (re-authorize a CLI login, start an agent thread with a prompt) and report
back. Anyone with the open key can write asks, so the ask must not decide what runs. Values the
phone sends (a prompt, a project) are untrusted text in an open channel.

## Decision

- **`jot listen`** runs on a laptop, waits on `/sync/wait` like `jot ask`, and handles answered
  action asks whose host is this laptop's name (`host` in the config, default the hostname).
  `--once` handles what is waiting and exits; `--launchd` prints an agent like `jot.mirror` that
  reads its environment from `<config dir>/env`. One listener per laptop (a lock file).
- **The allowlist is `<config dir>/actions.json`**, on the laptop only:
  `{"actions": {"<name>": {"run": [...], "params": {...}, "maxAge", "timeout", "reply", "menu"}}}`.
  Unknown keys are an error. `run[0]` must be an absolute path to an executable. A name not in the
  file is never run.
- **Before running**, in this order: the answer verifies under a key this laptop pinned (else
  `rejected`, which reopens the ask); the nonce isn't one this laptop already ran (else `failed`);
  the action is in the allowlist; the button isn't a `--skip` button (else `closed`, nothing
  runs); the answer is at most `maxAge` old (default 1 hour, for a laptop that was asleep); and
  each param fits the **config's** rules, not the note's form: a choice must be in the config's
  list, text within its length, a flag a boolean. Values the config doesn't declare are dropped.
- **Claim, then run.** The listener writes `received` and runs only if the server accepted that
  edit (a stale copy or a concurrent writer loses the race). It saves the nonce in
  `<state dir>/consumed.json` before running and keeps it until the ask's expiry plus `maxAge`, so
  neither a crash nor a server that rolls the note back makes it run twice.
- **How it runs.** `spawn` with `shell: false` and the fixed argv from the config. Params never
  go into argv: they arrive as JSON on stdin (`action`, `button`, `params`, `note`, `device`,
  `answeredAt`) and as `JOT_PARAM_<ID>` variables. The child's environment is the listener's minus
  every `JOT_*` and `CF_ACCESS_*` variable. stderr is discarded, stdout is read up to 64 KB, the
  process is killed at `timeout` (default 2 minutes), and actions run one at a time.
- **What goes back.** `done` or `failed` with, per `reply`: nothing (default), the last line of
  stdout, or all of it (up to 2,000 characters). The note is in an open channel, so output is
  readable by every agent with the open key; that is why it is opt-in. The listener's log holds
  action names, device names, exit codes and refusal reasons, never values or output.
- **Menus.** An action with `menu` gets a standing note (kind `menu`) whose form is built from
  its `params`, posted at start to `menu.channel` or the default channel, kept unexpired, and
  re-armed with a new nonce after each answer. A re-armed menu keeps the last result on its card.
  A menu the owner deletes stays deleted until the listener restarts.

## Consequences

- The phone chooses among actions this laptop's owner wrote down, and among values the owner
  allowed. A compromised server, web deploy or agent can at worst trigger one of those with
  allowed values, and only with a trusted device's signature.
- Text params are still untrusted input to the program. Programs must treat them as data (no
  `eval`, no building shell lines from them).
- An agent with shell on the laptop can edit `actions.json`, but it could already run commands.
- A long action delays the others; acceptable for a handful of personal actions.
- Changing `actions.json` needs a restart of the listener.
