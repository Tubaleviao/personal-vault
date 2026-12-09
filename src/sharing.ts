/**
 * Push sharing: select claims → sign grant → encrypt bundle → shareable token.
 * Verifier: decode token → display claims with self-attested / verified badges.
 *
 * Step 3.2.3 — Push mode is the simplest sharing flow, built first.
 *
 * Bundle format (before encryption):
 *   { grantId, granteeRef, purpose, claims: Claim[], issuedAt, expiresAt | null }
 *
 * Shareable token format: base64url(JSON(ShareableBundle)).
 *
 *   version '2' (created now):
 *     { version, grantId, ownerKeys, ownerSig, nonce, ciphertext, kem?, kemCipherText? }
 *     ownerSig  — hybrid signature (default Ed25519 + ML-DSA-65), see algorithms.ts
 *     ownerKeys — the owner's suite public keys
 *     kem       — present when sealed to the recipient's public key (X-Wing:
 *                 X25519 + ML-KEM-768); absent when a symmetric key is shared
 *                 out of band
 *
 *   version '1' (legacy, verify only):
 *     { version, grantId, nonce, ciphertext, ownerPublicKey, ownerSig }
 *     ownerSig — bare Ed25519
 *
 * The token is self-contained: the recipient can verify and decrypt it without
 * contacting any server. The ownerSig covers the canonical bundle payload,
 * proving the holder of ownerKeys created it. Binding ownerKeys to a person
 * (their DID) is the recipient's job, as before.
 */

import { encrypt, decrypt, strToBase64url, base64urlToStr, base64urlToBytes } from './crypto'
import {
  signWithSuite, verifyWithSuite, publicKeysOf, decodePublicKeys,
  sealToRecipient, openFromSender, isPostQuantumSuite, DEFAULT_KEM, LEGACY_SIGNATURE_SUITE,
  DID_KEY_ALGORITHM,
} from './algorithms'
import type { SuiteKeys, SuitePublicKeys } from './algorithms'
import type { Claim, Grant } from './vault'

// ── Public types ─────────────────────────────────────────────────────────────

export interface ShareableBundleV2 {
  version: '2'
  grantId: string
  nonce: string           // base64url — XChaCha20 nonce for ciphertext
  ciphertext: string      // base64url — encrypted BundlePayload JSON
  ownerKeys: SuitePublicKeys
  ownerSig: string        // hybrid signature string over canonical payload
  /** KEM id when sealed to a recipient public key (e.g. 'x-wing'). */
  kem?: string
  kemCipherText?: string  // base64url
}

/** Legacy format: Ed25519 only. Still accepted by verifyBundle(). */
export interface ShareableBundleV1 {
  version: '1'
  grantId: string
  nonce: string
  ciphertext: string
  ownerPublicKey: string  // base64url — Ed25519 public key
  ownerSig: string        // base64url — Ed25519 signature over canonical payload
}

export type ShareableBundle = ShareableBundleV2 | ShareableBundleV1

export interface BundlePayload {
  grantId: string
  granteeRef: string
  purpose: string
  claims: Array<{
    id: string
    type: string
    value: unknown
    source: Claim['source']
    verification: Claim['verification']
    issuedAt: string
    expiresAt: string | null
    issuerDid: string | null
  }>
  issuedAt: string
  expiresAt: string | null
}

export interface VerificationResult {
  ok: true
  /** Signature suite of ownerSig; 'ed25519' means the bundle is not quantum-safe. */
  signatureSuite: string
  /** The keys that signed the bundle. Compare with the owner you expect. */
  ownerKeys: SuitePublicKeys
  grantId: string
  granteeRef: string
  purpose: string
  issuedAt: string
  expiresAt: string | null
  claims: Array<BundlePayload['claims'][number] & { badge: 'self-attested' | 'verified' | 'imported' }>
}

export interface VerificationFailure {
  ok: false
  reason: 'signature-invalid' | 'decryption-failed' | 'expired' | 'malformed'
}

// ── Bundle creation ───────────────────────────────────────────────────────────

export interface CreateBundleOptions {
  claims: Claim[]
  granteeRef: string
  purpose: string
  expiresAt: Date | null
  ownerKeys: SuiteKeys
  /** Exactly one of: a symmetric key shared out of band, or the recipient's KEM public key. */
  encryptionKey?: Uint8Array
  recipientPublicKey?: Uint8Array
  /** KEM for recipientPublicKey. Defaults to DEFAULT_KEM ('x-wing'). */
  kem?: string
}

/**
 * Build an encrypted, signed push bundle from a list of claims.
 * Returns a ShareableBundle ready to serialise as a QR / link token.
 */
export async function createBundle(opts: CreateBundleOptions): Promise<{ bundle: ShareableBundleV2; grant: Grant }> {
  if (!!opts.encryptionKey === !!opts.recipientPublicKey) {
    throw new Error('createBundle needs exactly one of encryptionKey or recipientPublicKey')
  }
  const grantId = globalThis.crypto.randomUUID()
  const now = new Date().toISOString()
  const ownerId = '(caller supplies in grant)'

  const payload: BundlePayload = {
    grantId,
    granteeRef: opts.granteeRef,
    purpose: opts.purpose,
    claims: opts.claims.map(c => ({
      id: c.id,
      type: c.type,
      value: c.value,
      source: c.source,
      verification: c.verification,
      issuedAt: c.issuedAt,
      expiresAt: c.expiresAt,
      issuerDid: c.issuerDid,
    })),
    issuedAt: now,
    expiresAt: opts.expiresAt?.toISOString() ?? null,
  }

  const canonical = JSON.stringify(sortKeys(payload))
  const canonicalBytes = new TextEncoder().encode(canonical)

  const ownerSig = await signWithSuite(canonicalBytes, opts.ownerKeys)

  let bundle: ShareableBundleV2
  const base = { version: '2' as const, grantId, ownerKeys: publicKeysOf(opts.ownerKeys), ownerSig }
  if (opts.recipientPublicKey) {
    const env = await sealToRecipient(canonicalBytes, opts.recipientPublicKey, opts.kem ?? DEFAULT_KEM)
    bundle = { ...base, nonce: env.nonce, ciphertext: env.ciphertext, kem: env.kem, kemCipherText: env.kemCipherText }
  } else {
    const encrypted = await encrypt(canonicalBytes, opts.encryptionKey!)
    bundle = { ...base, nonce: encrypted.nonce, ciphertext: encrypted.ciphertext }
  }

  const grant: Grant = {
    id: grantId,
    ownerId: '',
    granteeRef: opts.granteeRef,
    claimIds: opts.claims.map(c => c.id),
    purpose: opts.purpose,
    mode: 'push',
    singleUse: true,
    expiresAt: opts.expiresAt?.toISOString() ?? null,
    ownerSig,
    status: 'active',
    createdAt: now,
    revokedAt: null,
  }

  return { bundle, grant }
}

/**
 * Encode a ShareableBundle to a compact URL-safe token (base64url of JSON).
 */
export function encodeToken(bundle: ShareableBundle): string {
  const json = JSON.stringify(bundle)
  return strToBase64url(json)
}

/**
 * Decode a token back to a ShareableBundle. Returns null on parse failure.
 */
export function decodeToken(token: string): ShareableBundle | null {
  try {
    const json = base64urlToStr(token)
    return JSON.parse(json) as ShareableBundle
  } catch {
    return null
  }
}

// ── Verification (recipient side) ─────────────────────────────────────────────

export interface VerifyBundleOptions {
  /**
   * Reject legacy (v1, Ed25519-only) bundles. Turn on once senders have
   * upgraded: a quantum attacker could forge a classical-only bundle.
   */
  requirePostQuantum?: boolean
}

/**
 * Verify and decrypt a ShareableBundle.
 * `key` is the symmetric key shared out of band, or — for a bundle sealed to
 * the recipient (bundle.kem set) — the recipient's KEM secret key.
 */
export async function verifyBundle(
  bundle: ShareableBundle,
  key: Uint8Array,
  options: VerifyBundleOptions = {},
): Promise<VerificationResult | VerificationFailure> {
  if (bundle?.version !== '1' && bundle?.version !== '2') return { ok: false, reason: 'malformed' }
  if (bundle.version === '1' && options.requirePostQuantum) return { ok: false, reason: 'signature-invalid' }

  let plaintext: Uint8Array
  try {
    if (bundle.version === '2' && bundle.kem) {
      if (!bundle.kemCipherText) return { ok: false, reason: 'malformed' }
      plaintext = await openFromSender(
        { kem: bundle.kem, kemCipherText: bundle.kemCipherText, nonce: bundle.nonce, ciphertext: bundle.ciphertext },
        key,
      )
    } else {
      plaintext = await decrypt({ nonce: bundle.nonce, ciphertext: bundle.ciphertext }, key)
    }
  } catch {
    return { ok: false, reason: 'decryption-failed' }
  }

  let ownerKeys: SuitePublicKeys
  let publicKeys: Record<string, Uint8Array>
  try {
    ownerKeys = bundle.version === '1'
      ? { suite: LEGACY_SIGNATURE_SUITE, keys: { [DID_KEY_ALGORITHM]: bundle.ownerPublicKey } }
      : bundle.ownerKeys
    publicKeys = decodePublicKeys(ownerKeys)
    if (bundle.version === '1') base64urlToBytes(bundle.ownerSig)  // v1 sigs are bare base64url
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (options.requirePostQuantum && !isPostQuantumSuite(ownerKeys.suite)) return { ok: false, reason: 'signature-invalid' }
  // v1: only bare Ed25519 is acceptable. v2: only the suite the bundle declares.
  const acceptSuites = [ownerKeys.suite]
  if (bundle.version === '1' && bundle.ownerSig.startsWith('pv-sig.')) return { ok: false, reason: 'signature-invalid' }
  const sigValid = await verifyWithSuite(plaintext, bundle.ownerSig, publicKeys, { acceptSuites })
  if (!sigValid) return { ok: false, reason: 'signature-invalid' }

  let payload: BundlePayload
  try {
    payload = JSON.parse(new TextDecoder().decode(plaintext)) as BundlePayload
  } catch {
    return { ok: false, reason: 'malformed' }
  }

  if (payload.expiresAt && new Date(payload.expiresAt) < new Date()) {
    return { ok: false, reason: 'expired' }
  }

  return {
    ok: true,
    signatureSuite: ownerKeys.suite,
    ownerKeys,
    grantId: payload.grantId,
    granteeRef: payload.granteeRef,
    purpose: payload.purpose,
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
    claims: payload.claims.map(c => ({
      ...c,
      badge: sourceToBadge(c.source, c.verification),
    })),
  }
}

function sourceToBadge(
  source: Claim['source'],
  verification: Claim['verification'],
): 'self-attested' | 'verified' | 'imported' {
  if (source === 'issuer-signed' && verification === 'verified') return 'verified'
  if (source === 'issuer-signed') return 'imported'
  if (source === 'imported') return 'imported'
  return 'self-attested'
}

function sortKeys(val: unknown): unknown {
  if (val === null || typeof val !== 'object') return val
  if (Array.isArray(val)) return (val as unknown[]).map(sortKeys)
  const sorted: Record<string, unknown> = {}
  for (const k of Object.keys(val as object).sort()) {
    sorted[k] = sortKeys((val as Record<string, unknown>)[k])
  }
  return sorted
}
