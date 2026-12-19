# The `jot` CLI

The [README](../README.md#quick-start-local-no-cloudflare-account) builds the CLI and covers the
first commands. This page has the rest.

## More commands

```sh
jot add -c Inbox -f report.pdf archive.zip     # any file, up to 95 MB each
jot files <note-id> -o ~/Downloads             # open channels only; never overwrites
jot show <note-id>                             # images drawn inline in Ghostty, kitty, WezTerm, iTerm2
jot mirror --notes-dir /tmp/notes --locked-dir /tmp/notes-locked
jot trust add                                  # once per laptop: the phone scans the code
jot ask "Merge the synthetic PR?" -b Merge -b Hold   # notifies the phone, waits for its answer
jot listen --once                              # runs actions listed in ~/.config/jot/actions.json
jot ask "PIN?" --secret pin --json             # the answer arrives as a mode 600 file, deleted after 5 minutes
```

## A laptop that reaches one channel

On a laptop that shouldn't hold the open key, such as a work laptop, pair the CLI with your
phone instead ([ADR-0027](adr/0027-scoped-devices.md)). Configure only the server, then:

```sh
jot pair      # prints a QR code; on the phone: Settings → Pair a device → Scan code → Only <channel>
jot list      # that channel only; commands use it when you give no -c
jot unpair    # signs this laptop out and deletes its key and caches
```

It keeps a session and that channel's key in `~/.config/jot/device.json` (mode 600), and needs
no open key and no Access service token. It can add, read, edit, ask (`jot trust add` works as
on any laptop) and listen, in that channel only. If the phone signs it out or rotates the
channel's key ([ADR-0028](adr/0028-rotate-a-channel-key.md)), its next command deletes the file
and says to pair again.

## The `jot` command on macOS

macOS ships an unrelated `/usr/bin/jot` (BSD), so a bare `jot channels` fails with
`jot: bad reps value: channels` wherever the alias isn't defined: a new terminal, a script, or an
agent's non-interactive shell. To fix it for good, put a wrapper earlier on your `PATH`:

```sh
mkdir -p ~/.local/bin
printf '#!/bin/sh\nexec node "%s/apps/cli/dist/jot.mjs" "$@"\n' "$PWD" > ~/.local/bin/jot
chmod +x ~/.local/bin/jot
# in ~/.zshrc, if it isn't there already: export PATH="$HOME/.local/bin:$PATH"
command -v jot   # should print ~/.local/bin/jot
```

## JSONL import format

One note per line; idempotent by `source_id`; channels must exist (import never creates them):

<!-- prettier-ignore -->
```jsonl
{"channel":"Inbox","created_at":"2026-01-02T03:04:05Z","text":"…","links":["https://…"],"attachments":[{"path":"img/1.jpg","mime":"image/jpeg"}],"source_id":"tg-123"}
```

`jot import notes.jsonl --dry-run` validates first. Attachment paths are relative to the file.
Import fetches link previews for notes in open channels (`--no-previews` to skip). `jot previews`
fills in the ones still missing ([ADR-0013](adr/0013-cli-previews.md)), and replaces a stored
preview that only names its site, such as "X"
([ADR-0029](adr/0029-x-posts-and-blank-previews.md)). `jot previews --shrink` shrinks stored
preview images that are too large ([ADR-0020](adr/0020-small-preview-images.md)). Telegram exports:
[tools/telegram](../tools/telegram/README.md).
