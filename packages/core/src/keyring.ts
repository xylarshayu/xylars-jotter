/**
 * Holds decrypted channel identities in memory only.
 *
 * - Open channels: unwrapped with the account open key, or, on a device paired to some channels
 *   only (ADR-0027), given as they are: that device never holds the open key.
 * - Locked channels: unwrapped with a passphrase that is used once and dropped.
 *
 * Fail closed: a channel is only ever treated as open if the server says
 * "open" AND its wrapped key is not passphrase-wrapped AND the open key can
 * unwrap it. Nothing here is persisted.
 */
import {
  type AgeIdentity,
  type AgeRecipient,
  fromBase64,
  isPassphraseWrapped,
  recipientOf,
  unwrapWithIdentity,
  unwrapWithPassphrase,
} from "@jot/crypto"
import type { ChannelRow } from "./model.ts"

export class LockedError extends Error {
  override name = "LockedError"
  constructor(message = "channel is locked") {
    super(message)
  }
}

// wrappedKey → "not passphrase-wrapped". Asked once per note when listing, so it is worth
// remembering; the answer depends on nothing else. Small: one entry per channel key.
const notPassphrase = new Map<string, boolean>()

/** True only for channels that are safely readable with the open key. */
export function isOpenChannel(row: Pick<ChannelRow, "lock" | "wrappedKey">): boolean {
  if (row.lock !== "open") return false
  let ok = notPassphrase.get(row.wrappedKey)
  if (ok === undefined) {
    try {
      ok = !isPassphraseWrapped(fromBase64(row.wrappedKey))
    } catch {
      ok = false
    }
    if (notPassphrase.size >= 256) notPassphrase.clear()
    notPassphrase.set(row.wrappedKey, ok)
  }
  return ok
}

export class KeyRing {
  #openIdentity: AgeIdentity | undefined
  #openRecipient: AgeRecipient | undefined
  #open = new Map<string, AgeIdentity>()
  #unlocked = new Map<string, AgeIdentity>()
  /** A scoped device's channel identities, by their recipient (ADR-0027). */
  #given = new Map<AgeRecipient, AgeIdentity>()
  #listeners = new Set<(channelId: string | null) => void>()

  async setOpenKey(identity: AgeIdentity | undefined): Promise<void> {
    this.#open.clear()
    this.#openIdentity = identity?.trim()
    this.#openRecipient = this.#openIdentity ? await recipientOf(this.#openIdentity) : undefined
  }

  get hasOpenKey(): boolean {
    return this.#openIdentity !== undefined
  }

  /**
   * Sets the channel identities a scoped device was given in place of the open key (ADR-0027).
   * Each one reads only the open channel whose recipient it matches.
   */
  async setChannelKeys(identities: readonly AgeIdentity[]): Promise<void> {
    const given = new Map<AgeRecipient, AgeIdentity>()
    for (const i of identities) given.set(await recipientOf(i), i.trim())
    this.#given = given
  }

  /** The identities set with setChannelKeys, for keeping them on a non-temporary device. */
  get channelKeys(): AgeIdentity[] {
    return [...this.#given.values()]
  }

  /** True on a device that holds some channels' keys and not the open key (ADR-0027). */
  get scoped(): boolean {
    return this.#openIdentity === undefined && this.#given.size > 0
  }

  /** True once there is anything to read with: the open key or a scoped device's channel keys. */
  get hasKeys(): boolean {
    return this.#openIdentity !== undefined || this.#given.size > 0
  }

  get openRecipient(): AgeRecipient | undefined {
    return this.#openRecipient
  }

  /** The account open key, for reading what is sealed to it directly (channel names). */
  get openIdentity(): AgeIdentity | undefined {
    return this.#openIdentity
  }

  /** Returns the channel identity if it is available without a passphrase prompt. */
  async identityFor(row: ChannelRow): Promise<AgeIdentity | undefined> {
    const unlocked = this.#unlocked.get(row.id)
    if (unlocked) return unlocked
    if (!isOpenChannel(row)) return undefined
    const given = this.#given.get(row.recipient)
    if (given) return given
    if (!this.#openIdentity) return undefined
    const cached = this.#open.get(row.id)
    if (cached) return cached
    try {
      const identity = await unwrapWithIdentity(fromBase64(row.wrappedKey), this.#openIdentity)
      if ((await recipientOf(identity)) !== row.recipient) return undefined
      this.#open.set(row.id, identity)
      return identity
    } catch {
      return undefined
    }
  }

  /** Unlocks a locked channel for this session. Throws CryptoError on a wrong passphrase. */
  async unlock(row: ChannelRow, passphrase: string): Promise<void> {
    const identity = await unwrapWithPassphrase(fromBase64(row.wrappedKey), passphrase)
    if ((await recipientOf(identity)) !== row.recipient)
      throw new LockedError("key does not match channel")
    this.#unlocked.set(row.id, identity)
    this.#emit(row.id)
  }

  isUnlocked(channelId: string): boolean {
    return this.#unlocked.has(channelId)
  }

  unlockedIds(): string[] {
    return [...this.#unlocked.keys()]
  }

  lock(channelId: string): void {
    if (this.#unlocked.delete(channelId)) this.#emit(channelId)
  }

  lockAll(): void {
    if (this.#unlocked.size === 0) return
    this.#unlocked.clear()
    this.#emit(null)
  }

  /** Forget everything, including the open key. */
  clear(): void {
    this.#open.clear()
    this.#given.clear()
    this.#unlocked.clear()
    this.#openIdentity = undefined
    this.#openRecipient = undefined
    this.#emit(null)
  }

  /** Called with the channel id that was locked/unlocked, or null for "all". */
  onChange(fn: (channelId: string | null) => void): () => void {
    this.#listeners.add(fn)
    return () => this.#listeners.delete(fn)
  }

  #emit(channelId: string | null): void {
    for (const fn of this.#listeners) fn(channelId)
  }
}
