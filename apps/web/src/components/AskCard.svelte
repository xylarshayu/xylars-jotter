<script lang="ts">
  import {
    answerLabel,
    askStatus,
    checkSecretValue,
    checkValues,
    emptyValues,
    isSecretRef,
    type AskButton,
    type AskValues,
    type NoteView,
  } from "@jot/core"
  import { app } from "../lib/app.svelte.ts"
  import { fullDate, timeLabel } from "../lib/dates.ts"

  let { note }: { note: NoteView } = $props()

  // A question's controls (ADR-0022). What runs where comes from the ask's structured fields,
  // never from its text, which whoever asked could word to mislead.
  const ask = $derived(note.ask!)
  let now = $state(Date.now())
  $effect(() => {
    const t = setInterval(() => (now = Date.now()), 15_000)
    return () => clearInterval(t)
  })
  const status = $derived(askStatus(ask, now))
  const open = $derived(status === "open" && !note.locked)
  // The laptop that checks the answer: the action's host, else whoever asked.
  const host = $derived(ask.action?.host ?? ask.from ?? "the laptop")

  let values = $state<AskValues>({})
  let nonce = ""
  $effect(() => {
    // A fresh form for each question (and each re-armed menu).
    if (ask.nonce !== nonce) {
      nonce = ask.nonce
      values = emptyValues(ask.fields)
    }
  })
  let confirming = $state<AskButton | null>(null)
  let sending = $state(false)

  const shown = $derived(ask.answer?.values ?? values)
  const stack = $derived(ask.buttons.length > 2 || ask.fields.length > 0)

  // Secret fields (ADR-0025): sent encrypted to that laptop only, so they need its pinned key
  // and the network. What is typed stays in this card's memory until it is sealed.
  const secrets = $derived(ask.fields.filter((f) => f.type === "secret"))
  const secretKey = $derived(secrets.length ? app.secretRecipient(note) : null)
  const SAMPLE_REF = `s1.${"A".repeat(22)}.${"0".repeat(64)}`

  /** What a button sends: a skip button (Decline) never seals or sends a secret. */
  function outgoing(b: AskButton): AskValues {
    const v = $state.snapshot(values)
    if (b.skip) for (const f of secrets) v[f.id] = ""
    return v
  }

  function problem(b: AskButton): string | null {
    const values = outgoing(b)
    const probe = { ...values }
    for (const f of secrets) {
      const v = String(values[f.id] ?? "")
      if (!v) continue
      const bad = checkSecretValue(f, v)
      if (bad) return bad
      probe[f.id] = SAMPLE_REF
    }
    if (secrets.some((f) => values[f.id])) {
      if (!secretKey) return `Run jot trust add on ${host} first`
      if (!app.online) return "Secrets are sent only while online"
    }
    return checkValues(ask, b.id, probe)
  }

  function tap(b: AskButton) {
    if (b.confirm || b.style === "danger") confirming = b
    else void send(b)
  }

  async function send(b: AskButton) {
    confirming = null
    sending = true
    await app.answer(note, b.id, outgoing(b))
    // Gone from memory whether it was sent or not; the person types it again to retry.
    for (const f of secrets) values[f.id] = ""
    sending = false
  }
</script>

<div class="ask" data-ask={status}>
  {#if note.locked}
    <p class="hint">A question in a locked channel: actions work only in open channels.</p>
  {:else if ask.kind === "trust"}
    <p class="hint">
      A request to trust a device on <b>{ask.from ?? "a laptop"}</b>. Scan the code on that laptop's
      screen to answer it.
    </p>
  {:else}
    {#if ask.action}
      <p class="action" data-testid="ask-action">
        <span aria-hidden="true">⚡</span> Runs <b>{ask.action.name}</b> on <b>{ask.action.host}</b>
      </p>
    {/if}

    {#each ask.fields as f (f.id)}
      {#if f.type === "checkbox"}
        <label class="check">
          <input
            type="checkbox"
            disabled={!open}
            checked={shown[f.id] === true}
            onchange={(e) => (values[f.id] = e.currentTarget.checked)}
          />
          {f.label}
        </label>
      {:else if f.type === "secret"}
        <label class="fieldrow">
          <span class="flabel">{f.label}{f.required ? " *" : ""}</span>
          {#if ask.answer}
            <input
              class="field"
              type="password"
              disabled
              value=""
              placeholder={isSecretRef(ask.answer.values[f.id]) ? "Sent" : "Not sent"}
            />
          {:else}
            <!-- A password field: keyboards don't learn it. Password managers are told to keep out. -->
            <input
              class="field"
              type="password"
              name={`jot-secret-${note.id}-${f.id}`}
              disabled={!open}
              maxlength={f.max ?? 256}
              autocomplete={f.otp ? "one-time-code" : "off"}
              inputmode={f.otp ? "numeric" : undefined}
              autocapitalize="off"
              spellcheck="false"
              data-1p-ignore
              data-lpignore="true"
              data-bwignore
              data-form-type="other"
              data-testid="secret-input"
              value={String(values[f.id] ?? "")}
              oninput={(e) => (values[f.id] = e.currentTarget.value)}
            />
          {/if}
          <span class="lock" data-testid="secret-note">
            <span aria-hidden="true">🔒</span>
            {#if secretKey || ask.answer}
              Encrypted to <b>{host}</b> only
            {:else}
              This device has no key for <b>{host}</b>: run <code>jot trust add</code> there
            {/if}
          </span>
        </label>
      {:else}
        <label class="fieldrow">
          <span class="flabel">{f.label}{f.required ? " *" : ""}</span>
          {#if f.type === "choice"}
            <select
              class="field"
              disabled={!open}
              value={shown[f.id] ?? ""}
              onchange={(e) => (values[f.id] = e.currentTarget.value)}
            >
              <option value="">Choose…</option>
              {#each f.options as o (o)}<option value={o}>{o}</option>{/each}
            </select>
          {:else if f.multiline}
            <textarea
              class="field area"
              disabled={!open}
              maxlength={f.max ?? 4000}
              placeholder={f.placeholder ?? ""}
              value={String(shown[f.id] ?? "")}
              oninput={(e) => (values[f.id] = e.currentTarget.value)}></textarea>
          {:else}
            <input
              class="field"
              disabled={!open}
              maxlength={f.max ?? 4000}
              placeholder={f.placeholder ?? ""}
              value={String(shown[f.id] ?? "")}
              oninput={(e) => (values[f.id] = e.currentTarget.value)}
            />
          {/if}
        </label>
      {/if}
    {/each}

    {#if open && confirming}
      <div class="confirm" role="group" aria-label="Confirm">
        <p>{confirming.confirm ?? `${confirming.label}?`}</p>
        <div class="row">
          <button class="btn ghost" onclick={() => (confirming = null)}>Cancel</button>
          <button
            class="btn"
            class:danger={confirming.style === "danger"}
            onclick={() => confirming && send(confirming)}>{confirming.label}</button
          >
        </div>
      </div>
    {:else if open}
      <div class="buttons" class:stack>
        {#each ask.buttons as b (b.id)}
          <button
            class="btn"
            class:ghost={b.style !== "primary"}
            class:danger={b.style === "danger"}
            disabled={sending || app.temporary || problem(b) !== null}
            title={problem(b) ?? ""}
            onclick={() => tap(b)}>{b.label}</button
          >
        {/each}
      </div>
      {#if app.temporary}
        <p class="hint">A temporary device can't answer. Use your phone.</p>
      {/if}
      {#if ask.result?.status === "rejected"}
        <p class="warn" role="note">
          {ask.result.by} didn't accept the last answer{ask.result.text
            ? ` (${ask.result.text})`
            : ""}. If that was this device, run <code>jot trust add</code> on {ask.result.by}.
        </p>
      {/if}
    {/if}

    <div class="status" role="status">
      {#if ask.answer}
        <p>
          ✓ <b>{answerLabel(ask)}</b> · {ask.answer.device} · {timeLabel(ask.answer.at)}
          {#if note.pending}· Sending…{/if}
        </p>
      {/if}
      {#if status === "answered" && !note.pending}
        <p class="muted">Waiting for {host}…</p>
      {:else if status === "received" && ask.action}
        <p class="muted">Running on {ask.result!.by}… · {timeLabel(ask.result!.at)}</p>
      {:else if status === "received"}
        <p class="ok">✓ Received by {ask.result!.by} · {timeLabel(ask.result!.at)}</p>
      {:else if status === "done"}
        <p class="ok">✓ Done on {ask.result!.by} · {timeLabel(ask.result!.at)}</p>
      {:else if status === "failed"}
        <p class="bad">✗ Failed on {ask.result!.by} · {timeLabel(ask.result!.at)}</p>
      {:else if status === "expired"}
        <p class="muted">Expired {fullDate(ask.expiresAt)}</p>
      {:else if status === "closed"}
        <p class="muted">Closed by {ask.result!.by}</p>
      {:else if open}
        <p class="muted" title={fullDate(ask.expiresAt)}>
          Answer by {ask.expiresAt - now < 86_400_000
            ? timeLabel(ask.expiresAt)
            : fullDate(ask.expiresAt)}
        </p>
      {/if}
      {#if ask.result?.text && ask.result.status !== "rejected"}
        <p class="result">{ask.result.text}</p>
      {/if}
    </div>
  {/if}
</div>

<style>
  .ask {
    display: grid;
    gap: 8px;
    margin: 8px -70px 2px 0;
    max-width: 560px;
  }
  p {
    margin: 0;
  }
  .action {
    font-size: 0.92rem;
    padding: 6px 10px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--accent) 10%, var(--surface-2));
  }
  .fieldrow {
    display: grid;
    gap: 4px;
  }
  .flabel {
    font-size: 0.86rem;
    color: var(--muted);
  }
  .lock {
    font-size: 0.8rem;
    color: var(--muted);
  }
  .area {
    min-height: 88px;
    padding: 10px 12px;
    resize: vertical;
  }
  .check {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: var(--tap);
  }
  .check input {
    width: 20px;
    height: 20px;
  }
  .buttons {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(0, 1fr));
    gap: 8px;
  }
  .buttons.stack {
    grid-template-columns: 1fr;
  }
  .confirm {
    display: grid;
    gap: 8px;
    padding: 10px;
    border-radius: 12px;
    background: var(--surface-2);
  }
  .row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  .status {
    display: grid;
    gap: 2px;
    font-size: 0.88rem;
  }
  .muted,
  .hint {
    color: var(--muted);
    font-size: 0.88rem;
  }
  .ok {
    color: var(--accent);
  }
  .bad,
  .warn {
    color: var(--danger);
  }
  .warn {
    font-size: 0.88rem;
  }
  .result {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    padding-left: 10px;
    border-left: 3px solid var(--line);
  }
</style>
