import { describe, expect, it } from "vitest"
import {
  SIGNATURE_BYTES,
  SIGNING_PUBLIC_KEY_BYTES,
  equalBytes,
  fromBase64,
  fromBase64Url,
  generateSigningKey,
  hmacSha256,
  sign,
  signingFingerprint,
  signingPublicKey,
  toBase64,
  toBase64Url,
  verify,
} from "../src/index.ts"

const msg = new TextEncoder().encode("synthetic answer for tests")

describe("hybrid signatures", () => {
  it("signs and verifies", () => {
    const k = generateSigningKey()
    expect(fromBase64(k.public)).toHaveLength(SIGNING_PUBLIC_KEY_BYTES)
    expect(signingPublicKey(k.secret)).toBe(k.public)
    const sig = sign(k.secret, msg)
    expect(fromBase64(sig)).toHaveLength(SIGNATURE_BYTES)
    expect(verify(k.public, msg, sig)).toBe(true)
  })

  it("rejects a changed message, another key and garbage", () => {
    const k = generateSigningKey()
    const other = generateSigningKey()
    const sig = sign(k.secret, msg)
    expect(verify(k.public, new TextEncoder().encode("synthetic answer for test"), sig)).toBe(false)
    expect(verify(other.public, msg, sig)).toBe(false)
    expect(verify(k.public, msg, "not base64!")).toBe(false)
    expect(verify("AAAA", msg, sig)).toBe(false)
  })

  it("needs both halves", () => {
    const k = generateSigningKey()
    const other = generateSigningKey()
    const a = fromBase64(sign(k.secret, msg))
    const b = fromBase64(sign(other.secret, msg))
    // Ed25519 half from k, ML-DSA half from another key, and the reverse.
    const mixed1 = new Uint8Array(a)
    mixed1.set(b.subarray(64), 64)
    const mixed2 = new Uint8Array(b)
    mixed2.set(a.subarray(64), 64)
    expect(verify(k.public, msg, toBase64(mixed1))).toBe(false)
    expect(verify(k.public, msg, toBase64(mixed2))).toBe(false)
    // A flipped bit in either half.
    for (const i of [3, 64 + 100]) {
      const bad = new Uint8Array(a)
      bad[i]! ^= 1
      expect(verify(k.public, msg, toBase64(bad))).toBe(false)
    }
  })

  it("fingerprints are stable and short", async () => {
    const k = generateSigningKey()
    const f = await signingFingerprint(k.public)
    expect(f).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/)
    expect(await signingFingerprint(k.public)).toBe(f)
    expect(await signingFingerprint(generateSigningKey().public)).not.toBe(f)
  })

  it("HMAC and base64url helpers", async () => {
    const key = new Uint8Array(32).fill(7)
    const a = await hmacSha256(key, msg)
    expect(a).toHaveLength(32)
    expect(equalBytes(a, await hmacSha256(key, msg))).toBe(true)
    expect(equalBytes(a, await hmacSha256(new Uint8Array(32), msg))).toBe(false)
    const bytes = new Uint8Array([251, 255, 0, 1, 2])
    expect(toBase64Url(bytes)).not.toMatch(/[+/=]/)
    expect(fromBase64Url(toBase64Url(bytes))).toEqual(bytes)
  })
})
