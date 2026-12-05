/**
 * Hybrid signatures for answers to actionable notes (ADR-0022): Ed25519 and ML-DSA-65, both over
 * the same message, and both must verify. A forger has to break both schemes.
 *
 * Keys are kept as two 32-byte seeds; the ML-DSA key pair is re-derived from its seed to sign.
 * Encodings, all base64:
 *   secret key  = ed25519 seed (32) ‖ ML-DSA-65 seed (32)
 *   public key  = ed25519 public (32) ‖ ML-DSA-65 public (1952)
 *   signature   = ed25519 signature (64) ‖ ML-DSA-65 signature (3309)
 */
import { ed25519 } from "@noble/curves/ed25519.js"
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js"
import { fromBase64, toBase64 } from "./index.ts"

const SEED = 32
const ED_PUB = 32
const ED_SIG = 64
const DSA_PUB = 1952
const DSA_SIG = 3309
export const SIGNING_PUBLIC_KEY_BYTES = ED_PUB + DSA_PUB
export const SIGNATURE_BYTES = ED_SIG + DSA_SIG

export interface SigningKeyPair {
  /** Secret: base64 of both seeds. Never leaves the device that made it. */
  secret: string
  /** Public: base64. */
  public: string
}

function random(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n))
}

function publicFromSeeds(seeds: Uint8Array): Uint8Array {
  const ed = ed25519.getPublicKey(seeds.subarray(0, SEED))
  const dsa = ml_dsa65.keygen(seeds.subarray(SEED, 2 * SEED)).publicKey
  const out = new Uint8Array(SIGNING_PUBLIC_KEY_BYTES)
  out.set(ed, 0)
  out.set(dsa, ED_PUB)
  return out
}

function seedsOf(secret: string): Uint8Array {
  const seeds = fromBase64(secret)
  if (seeds.length !== 2 * SEED) throw new Error("bad signing key")
  return seeds
}

export function generateSigningKey(): SigningKeyPair {
  const seeds = random(2 * SEED)
  return { secret: toBase64(seeds), public: toBase64(publicFromSeeds(seeds)) }
}

export function signingPublicKey(secret: string): string {
  return toBase64(publicFromSeeds(seedsOf(secret)))
}

export function sign(secret: string, message: Uint8Array): string {
  const seeds = seedsOf(secret)
  const ed = ed25519.sign(message, seeds.subarray(0, SEED))
  const dsa = ml_dsa65.sign(message, ml_dsa65.keygen(seeds.subarray(SEED, 2 * SEED)).secretKey)
  const out = new Uint8Array(SIGNATURE_BYTES)
  out.set(ed, 0)
  out.set(dsa, ED_SIG)
  return toBase64(out)
}

/** True only if both halves verify. Never throws on malformed input. */
export function verify(publicKey: string, message: Uint8Array, signature: string): boolean {
  try {
    const pub = fromBase64(publicKey)
    const sig = fromBase64(signature)
    if (pub.length !== SIGNING_PUBLIC_KEY_BYTES || sig.length !== SIGNATURE_BYTES) return false
    const edOk = ed25519.verify(sig.subarray(0, ED_SIG), message, pub.subarray(0, ED_PUB), {
      zip215: false,
    })
    const dsaOk = ml_dsa65.verify(sig.subarray(ED_SIG), message, pub.subarray(ED_PUB))
    return edOk && dsaOk
  } catch {
    return false
  }
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

/** 100 bits of SHA-256 over the public key, as four groups of five Crockford base32 characters. */
export async function signingFingerprint(publicKey: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", fromBase64(publicKey) as Uint8Array<ArrayBuffer>),
  )
  let bits = 0
  let acc = 0
  let s = ""
  for (const b of digest) {
    acc = (acc << 8) | b
    bits += 8
    while (bits >= 5 && s.length < 20) {
      s += CROCKFORD[(acc >> (bits - 5)) & 31]
      bits -= 5
    }
    acc &= (1 << bits) - 1
    if (s.length >= 20) break
  }
  return s.match(/.{5}/g)!.join("-")
}

export async function hmacSha256(key: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey(
    "raw",
    key as Uint8Array<ArrayBuffer>,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, message as Uint8Array<ArrayBuffer>))
}

/** Constant-time comparison for MACs. */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!
  return d === 0
}

export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export function fromBase64Url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/")
  return fromBase64(b64 + "=".repeat((4 - (b64.length % 4)) % 4))
}

export function randomBytes(n: number): Uint8Array {
  return random(n)
}
