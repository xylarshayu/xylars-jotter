<script lang="ts">
  import { askStatus, type NoteView } from "@jot/core"
  import { ALL, app } from "../lib/app.svelte.ts"
  import { deviceLabel } from "../lib/device.ts"

  // `jot trust add` on a laptop shows a QR of #/trust/<note>.<one-time key> (ADR-0022). Trusting
  // signs the laptop's request with this device's key; the laptop then accepts this device's
  // answers. The one-time key proves the answer came from someone who saw that laptop's screen.
  const route = $derived(app.route.view === "trust" ? app.route : null)
  let request = $state.raw<NoteView | null>(null)
  let looked = $state(false)
  let busy = $state(false)
  let sent = $state(false)

  $effect(() => {
    void app.loadSigningKey()
  })

  // Re-read the request on every change: it arrives with a sync, then the laptop's result.
  $effect(() => {
    void app.changes
    const id = route?.note
    if (!id) return
    void app.trustRequest(id).then((r) => {
      request = r
      looked = true
    })
  })
  $effect(() => {
    if (route) void app.sync()
  })

  const status = $derived(request?.ask ? askStatus(request.ask) : null)
  const host = $derived(request?.ask?.from ?? "a laptop")

  async function trust() {
    if (!request || !route) return
    busy = true
    sent = await app.trustThisDevice(request, route.mac)
    busy = false
  }

  const done = () => app.go({ view: "feed", channel: ALL })
</script>

<div class="trust">
  <section>
    <h2>Trust this device</h2>
    {#if app.temporary}
      <p class="hint">
        A temporary device can't be trusted: its key is gone when the tab closes. Use your phone.
      </p>
      <button class="btn ghost" onclick={done}>Close</button>
    {:else if !request}
      <p class="hint">
        {looked && !app.syncing
          ? "That code expired or was already used. Run jot trust add on the laptop again."
          : "Looking for the request…"}
      </p>
      <button class="btn ghost" onclick={done}>Close</button>
    {:else if status === "done"}
      <p role="status" class="ok">✓ {host} trusts this device now.</p>
      {#if request.ask?.result?.text}<p class="hint">{request.ask.result.text}</p>{/if}
      <button class="btn" onclick={done}>Done</button>
    {:else if status === "open" && request.ask?.result?.status === "rejected"}
      <p class="warn" role="alert">
        {host} didn't accept it ({request.ask.result.text ?? "no reason given"}). Run jot trust add
        again and scan the new code.
      </p>
      <button class="btn ghost" onclick={done}>Close</button>
    {:else if status === "answered" || sent}
      <p role="status">Sent. Waiting for {host} to confirm…</p>
      <p class="hint">Its terminal shows this fingerprint: <code>{app.signingKey}</code></p>
    {:else if status !== "open"}
      <p class="hint">That code expired. Run jot trust add on the laptop again.</p>
      <button class="btn ghost" onclick={done}>Close</button>
    {:else}
      <p class="ask">
        Let this device answer questions and run actions on <b>{host}</b>?
      </p>
      <dl class="who">
        <dt>This device</dt>
        <dd>{deviceLabel(navigator.userAgent)}</dd>
        <dt>Fingerprint</dt>
        <dd><code data-testid="signing-fingerprint">{app.signingKey ?? "…"}</code></dd>
      </dl>
      <p class="warn" role="note">
        Only for a code on your own laptop's screen, shown just now by <code>jot trust add</code>.
        If someone sent you this link or asked you to scan it, close it.
      </p>
      <p class="hint">
        {host} will act on answers this device signs, including running the actions it lists. Stop that
        any time with <code>jot trust rm</code> on {host}.
      </p>
      <div class="row">
        <button class="btn ghost" disabled={busy} onclick={done}>Not now</button>
        <button class="btn" disabled={busy || !app.signingKey} onclick={trust}
          >{busy ? "Trusting…" : `Trust ${host}`}</button
        >
      </div>
    {/if}
  </section>
</div>

<style>
  .trust {
    flex: 1;
    overflow-y: auto;
    padding: 16px 16px calc(32px + env(safe-area-inset-bottom));
  }
  section {
    max-width: 640px;
    margin: 0 auto;
    padding: 16px;
    border-radius: var(--radius);
    background: var(--surface);
    box-shadow: var(--shadow);
    display: grid;
    gap: 12px;
  }
  h2 {
    margin: 0;
    font-size: 1.1rem;
  }
  p {
    margin: 0;
  }
  .ask {
    font-size: 1.05rem;
  }
  .hint {
    color: var(--muted);
    font-size: 0.92rem;
  }
  .warn {
    color: var(--lock);
    font-size: 0.92rem;
  }
  .ok {
    color: var(--accent);
    font-weight: 560;
  }
  .who {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 4px 12px;
    margin: 0;
  }
  dt {
    color: var(--muted);
  }
  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  code {
    font-family: var(--mono);
    font-size: 0.9em;
  }
  .row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
</style>
