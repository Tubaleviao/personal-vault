/**
 * Crypto agility: algorithm registry, hybrid signature suites and hybrid KEMs.
 *
 * Nothing outside this module should name a concrete asymmetric algorithm.
 * Callers pick a *suite* (or take the default), and every signature, public
 * key set and KEM ciphertext carries the identifier of the suite that made it.
 * Swapping or adding an algorithm later is then a registry change:
 *
 *   1. add an entry to SIGNATURE_ALGORITHMS (or KEM_ALGORITHMS),
 *   2. add a suite to SIGNATURE_SUITES that uses it,
 *   3. point DEFAULT_SIGNATURE_SUITE at it.
 *
 * Old suites stay registered so existing signatures keep verifying.
 *
 * ── Signatures ──────────────────────────────────────────────────────────────
 * A suite is a list of algorithms. A hybrid ("composite") signature is valid
 * only if EVERY component verifies, so it stays secure while at least one
 * component is unbroken: Ed25519 covers a flaw found in the young ML-DSA
 * implementations, ML-DSA covers a quantum attacker breaking Ed25519.
 *
 * Each component signs a domain-separated message that names the suite:
 *
 *   "personal-vault/sig/v1" || 0x00 || suiteId || 0x00 || message
 *
 * so a component cannot be lifted out of a hybrid signature and replayed as a
 * weaker suite's signature (stripping attack), and a legacy raw Ed25519
 * signature cannot be passed off as one component of a hybrid.
 *
 * Encoding (a string, so it fits the existing `ownerSig: string` fields):
 *
 *   pv-sig.<suiteId>.<base64url(sig 1)>.<base64url(sig 2)>...
 *
 * Anything without the `pv-sig.` prefix is a legacy bare Ed25519 signature
 * over the raw message (everything signed before this module existed).
 *
 * ── Keys ────────────────────────────────────────────────────────────────────
 * All signing keys derive deterministically from the 64-byte BIP-39 seed, so
 * the 12-word recovery phrase restores every key and nothing new is stored:
 *
 *   ed25519   seed[0..32]            (unchanged: same did:key as before)
 *   others    HKDF-SHA256(seed, salt="personal-vault/keys/v1",
 *                         info="sig:<algId>", L = algorithm seed length)
 *
 * ── KEM ─────────────────────────────────────────────────────────────────────
 * X-Wing (X25519 + ML-KEM-768) for encrypting to a recipient's public key.
 * See sealToRecipient() / openFromSender().
 */

import { ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { slh_dsa_sha2_128s } from '@noble/post-quantum/slh-dsa.js'
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js'
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha256'
import { concatBytes } from '@noble/hashes/utils'
import {
  keypairFromSeed, sign as ed25519Sign, verify as ed25519Verify,
  encrypt, decrypt, bytesToBase64url, base64urlToBytes,
} from './crypto'
import type { EncryptedBlob } from './crypto'

// ── Signature algorithms ─────────────────────────────────────────────────────

export interface KeyPair {
  publicKey: Uint8Array
  secretKey: Uint8Array
}

export interface SignatureAlgorithm {
  id: string
  /** Bytes of seed material keygen() consumes. */
  seedLength: number
  /** Deterministic: same seed, same keys. */
  keygen(seed: Uint8Array): Promise<KeyPair>
  sign(message: Uint8Array, secretKey: Uint8Array): Promise<Uint8Array>
  verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): Promise<boolean>
}

const ed25519: SignatureAlgorithm = {
  id: 'ed25519',
  seedLength: 32,
  async keygen(seed) {
    const kp = await keypairFromSeed(seed)
    return { publicKey: kp.publicKey, secretKey: kp.privateKey }
  },
  async sign(message, secretKey) {
    return base64urlToBytes(await ed25519Sign(message, secretKey))
  },
  async verify(signature, message, publicKey) {
    return ed25519Verify(message, bytesToBase64url(signature), publicKey)
  },
}

/** Wrap a @noble/post-quantum signer (sync API) as a SignatureAlgorithm. */
function noblePQ(
  id: string,
  impl: {
    lengths: { seed?: number }
    keygen(seed?: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array }
    sign(msg: Uint8Array, secretKey: Uint8Array): Uint8Array
    verify(sig: Uint8Array, msg: Uint8Array, publicKey: Uint8Array): boolean
  },
): SignatureAlgorithm {
  const seedLength = impl.lengths.seed
  if (!seedLength) throw new Error(`${id}: unknown seed length`)
  return {
    id,
    seedLength,
    async keygen(seed) { return impl.keygen(seed) },
    async sign(message, secretKey) { return impl.sign(message, secretKey) },
    async verify(signature, message, publicKey) {
      try { return impl.verify(signature, message, publicKey) } catch { return false }
    },
  }
}

/**
 * Every algorithm the vault can verify. Adding one here does not make it used:
 * it only becomes active through a suite in SIGNATURE_SUITES.
 *
 *   ml-dsa-65          FIPS 204, NIST level 3. Default PQ component.
 *   ml-dsa-87          FIPS 204, level 5. Spare, for a future stronger suite.
 *   slh-dsa-sha2-128s  FIPS 205, hash-based. Most conservative assumption, but
 *                      ~8 KB signatures and seconds to sign in JS: kept for
 *                      rare, long-lived signatures, not interactive ones.
 */
export const SIGNATURE_ALGORITHMS: Readonly<Record<string, SignatureAlgorithm>> = Object.freeze({
  'ed25519': ed25519,
  'ml-dsa-65': noblePQ('ml-dsa-65', ml_dsa65),
  'ml-dsa-87': noblePQ('ml-dsa-87', ml_dsa87),
  'slh-dsa-sha2-128s': noblePQ('slh-dsa-sha2-128s', slh_dsa_sha2_128s),
})

// ── Signature suites ─────────────────────────────────────────────────────────

/** Suite id → component algorithm ids. All components must verify. */
export const SIGNATURE_SUITES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  /** Legacy: bare Ed25519, no prefix. Verify-only; never produced for new data. */
  'ed25519': Object.freeze(['ed25519']),
  /** Default hybrid: classical + lattice. */
  'ed25519+ml-dsa-65': Object.freeze(['ed25519', 'ml-dsa-65']),
  /** Long-term hybrid for rare signatures whose size and speed do not matter. */
  'ed25519+slh-dsa-sha2-128s': Object.freeze(['ed25519', 'slh-dsa-sha2-128s']),
})

export const LEGACY_SIGNATURE_SUITE = 'ed25519'
/** The algorithm whose public key the owner's did:key encodes. */
export const DID_KEY_ALGORITHM = 'ed25519'

/**
 * Own-property lookup in a registry. Suite and KEM ids come from untrusted
 * input (signatures, bundles), so 'constructor' or '__proto__' must not
 * resolve to Object.prototype members.
 */
function registryGet<T>(registry: Readonly<Record<string, T>>, id: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(registry, id) ? registry[id] : undefined
}
export const DEFAULT_SIGNATURE_SUITE = 'ed25519+ml-dsa-65'

/** True when the suite has at least one component believed quantum-resistant. */
export function isPostQuantumSuite(suiteId: string): boolean {
  const algs = registryGet(SIGNATURE_SUITES, suiteId)
  return !!algs && algs.some(a => a !== DID_KEY_ALGORITHM)
}

function suiteAlgorithms(suiteId: string): SignatureAlgorithm[] {
  const ids = registryGet(SIGNATURE_SUITES, suiteId)
  if (!ids) throw new Error(`Unknown signature suite: ${suiteId}`)
  return ids.map(id => {
    const alg = registryGet(SIGNATURE_ALGORITHMS, id)
    if (!alg) throw new Error(`Suite ${suiteId} names unknown algorithm ${id}`)
    return alg
  })
}

// ── Suite keys ───────────────────────────────────────────────────────────────

/** Private + public keys for one suite. Lives in memory only. */
export interface SuiteKeys {
  suite: string
  keys: Record<string, KeyPair>
}

/** Public half, safe to store and publish: algId → base64url public key. */
export interface SuitePublicKeys {
  suite: string
  keys: Record<string, string>
}

const KEY_DERIVATION_SALT = new TextEncoder().encode('personal-vault/keys/v1')

/**
 * Derive one suite's keys from the 64-byte BIP-39 seed (bip39.mnemonicToSeed).
 * The Ed25519 key is seed[0..32], so the owner's did:key does not change.
 */
export async function deriveSuiteKeys(
  bip39Seed: Uint8Array,
  suiteId: string = DEFAULT_SIGNATURE_SUITE,
): Promise<SuiteKeys> {
  if (bip39Seed.length !== 64) throw new Error('deriveSuiteKeys expects the 64-byte BIP-39 seed')
  const keys: Record<string, KeyPair> = {}
  for (const alg of suiteAlgorithms(suiteId)) {
    const seed = alg.id === 'ed25519'
      ? bip39Seed.slice(0, 32)
      : hkdf(sha256, bip39Seed, KEY_DERIVATION_SALT, `sig:${alg.id}`, alg.seedLength)
    keys[alg.id] = await alg.keygen(seed)
    seed.fill(0)
  }
  return { suite: suiteId, keys }
}

export function publicKeysOf(keys: SuiteKeys): SuitePublicKeys {
  const out: Record<string, string> = {}
  for (const [id, kp] of Object.entries(keys.keys)) out[id] = bytesToBase64url(kp.publicKey)
  return { suite: keys.suite, keys: out }
}

/** Overwrite every secret key with zeros. */
export function wipeSuiteKeys(keys: SuiteKeys): void {
  for (const kp of Object.values(keys.keys)) kp.secretKey.fill(0)
}

// ── Sign / verify ────────────────────────────────────────────────────────────

const SIG_PREFIX = 'pv-sig.'
const SIG_DOMAIN = new TextEncoder().encode('personal-vault/sig/v1')

function domainSeparated(suiteId: string, message: Uint8Array): Uint8Array {
  return concatBytes(SIG_DOMAIN, new Uint8Array([0]), new TextEncoder().encode(suiteId), new Uint8Array([0]), message)
}

function toBytes(message: Uint8Array | string): Uint8Array {
  return typeof message === 'string' ? new TextEncoder().encode(message) : message
}

/** Produce a hybrid signature string with every key in `keys`. */
export async function signWithSuite(message: Uint8Array | string, keys: SuiteKeys): Promise<string> {
  if (keys.suite === LEGACY_SIGNATURE_SUITE) {
    throw new Error('The legacy ed25519 suite is verify-only; sign with a hybrid suite')
  }
  const algs = suiteAlgorithms(keys.suite)
  const m = domainSeparated(keys.suite, toBytes(message))
  const parts: string[] = []
  for (const alg of algs) {
    const kp = keys.keys[alg.id]
    if (!kp) throw new Error(`Missing ${alg.id} key for suite ${keys.suite}`)
    parts.push(bytesToBase64url(await alg.sign(m, kp.secretKey)))
  }
  return [SIG_PREFIX + keys.suite, ...parts].join('.')
}

/** Which suite produced a signature string (legacy bare signatures → 'ed25519'). */
export function signatureSuiteOf(signature: string): string {
  if (!signature.startsWith(SIG_PREFIX)) return LEGACY_SIGNATURE_SUITE
  return signature.slice(SIG_PREFIX.length).split('.')[0]
}

export interface VerifyPolicy {
  /**
   * Suites accepted. Defaults to every registered suite. Pass only hybrid
   * suites once a verifier knows the signer has PQ keys, so a quantum forger
   * cannot fall back to a classical-only signature (downgrade).
   */
  acceptSuites?: readonly string[]
}

/**
 * Verify a signature string against a signer's public keys.
 * `publicKeys` maps algId → raw public key bytes; it may hold more keys than
 * the suite needs. Fails closed on any unknown suite, missing key or
 * malformed encoding.
 */
export async function verifyWithSuite(
  message: Uint8Array | string,
  signature: string,
  publicKeys: Record<string, Uint8Array>,
  policy: VerifyPolicy = {},
): Promise<boolean> {
  const suiteId = signatureSuiteOf(signature)
  if (!registryGet(SIGNATURE_SUITES, suiteId)) return false
  if (policy.acceptSuites && !policy.acceptSuites.includes(suiteId)) return false
  const msg = toBytes(message)

  if (suiteId === LEGACY_SIGNATURE_SUITE && !signature.startsWith(SIG_PREFIX)) {
    const pk = publicKeys['ed25519']
    return !!pk && ed25519Verify(msg, signature, pk)
  }

  const parts = signature.split('.')
  const algs = suiteAlgorithms(suiteId)
  // parts = ['pv-sig', suiteId, sig1, sig2, ...]
  if (parts.length !== 2 + algs.length) return false
  const m = domainSeparated(suiteId, msg)
  for (let i = 0; i < algs.length; i++) {
    const pk = publicKeys[algs[i].id]
    if (!pk) return false
    let sig: Uint8Array
    try { sig = base64urlToBytes(parts[2 + i]) } catch { return false }
    if (!(await algs[i].verify(sig, m, pk))) return false
  }
  return true
}

/** Decode stored SuitePublicKeys to the byte map verifyWithSuite takes. */
export function decodePublicKeys(pub: SuitePublicKeys): Record<string, Uint8Array> {
  const out: Record<string, Uint8Array> = {}
  for (const [id, b64] of Object.entries(pub.keys)) out[id] = base64urlToBytes(b64)
  return out
}

/** Accept-list that rejects classical-only signatures. */
export function postQuantumSuites(): string[] {
  return Object.keys(SIGNATURE_SUITES).filter(isPostQuantumSuite)
}

// ── KEM (encrypt to a recipient's public key) ────────────────────────────────

export interface KemAlgorithm {
  id: string
  keygen(seed?: Uint8Array): KeyPair
  encapsulate(publicKey: Uint8Array): { cipherText: Uint8Array; sharedSecret: Uint8Array }
  decapsulate(cipherText: Uint8Array, secretKey: Uint8Array): Uint8Array
}

/**
 * x-wing: X25519 + ML-KEM-768 (draft-connolly-cfrg-xwing-kem). The shared
 * secret stays safe while either X25519 or ML-KEM-768 holds.
 */
export const KEM_ALGORITHMS: Readonly<Record<string, KemAlgorithm>> = Object.freeze({
  'x-wing': {
    id: 'x-wing',
    keygen: (seed?: Uint8Array) => ml_kem768_x25519.keygen(seed),
    encapsulate: (pk: Uint8Array) => ml_kem768_x25519.encapsulate(pk),
    decapsulate: (ct: Uint8Array, sk: Uint8Array) => ml_kem768_x25519.decapsulate(ct, sk),
  },
})

export const DEFAULT_KEM = 'x-wing'

/** A message sealed to one recipient public key. */
export interface SealedEnvelope {
  kem: string
  kemCipherText: string   // base64url
  nonce: string           // base64url, XChaCha20-Poly1305
  ciphertext: string      // base64url
}

const KEM_KDF_SALT = new TextEncoder().encode('personal-vault/seal/v1')

function envelopeKey(kemId: string, sharedSecret: Uint8Array, kemCipherText: Uint8Array): Uint8Array {
  // Bind the KEM id and ciphertext into the symmetric key.
  const info = concatBytes(new TextEncoder().encode(`seal:${kemId}:`), sha256(kemCipherText))
  return hkdf(sha256, sharedSecret, KEM_KDF_SALT, info, 32)
}

/** Generate a recipient keypair for sealed sharing. Seed is optional (deterministic when given). */
export function generateKemKeypair(kemId: string = DEFAULT_KEM, seed?: Uint8Array): KeyPair {
  const kem = registryGet(KEM_ALGORITHMS, kemId)
  if (!kem) throw new Error(`Unknown KEM: ${kemId}`)
  return kem.keygen(seed)
}

/** Encrypt plaintext so only the holder of the recipient's KEM secret key can read it. */
export async function sealToRecipient(
  plaintext: Uint8Array,
  recipientPublicKey: Uint8Array,
  kemId: string = DEFAULT_KEM,
): Promise<SealedEnvelope> {
  const kem = registryGet(KEM_ALGORITHMS, kemId)
  if (!kem) throw new Error(`Unknown KEM: ${kemId}`)
  const { cipherText, sharedSecret } = kem.encapsulate(recipientPublicKey)
  const key = envelopeKey(kemId, sharedSecret, cipherText)
  sharedSecret.fill(0)
  try {
    const blob = await encrypt(plaintext, key)
    return { kem: kemId, kemCipherText: bytesToBase64url(cipherText), ...blob }
  } finally {
    key.fill(0)
  }
}

/** Open a SealedEnvelope. Throws on unknown KEM or authentication failure. */
export async function openFromSender(envelope: SealedEnvelope, recipientSecretKey: Uint8Array): Promise<Uint8Array> {
  const kem = registryGet(KEM_ALGORITHMS, envelope.kem)
  if (!kem) throw new Error(`Unknown KEM: ${envelope.kem}`)
  const ct = base64urlToBytes(envelope.kemCipherText)
  const sharedSecret = kem.decapsulate(ct, recipientSecretKey)
  const key = envelopeKey(envelope.kem, sharedSecret, ct)
  sharedSecret.fill(0)
  try {
    const blob: EncryptedBlob = { nonce: envelope.nonce, ciphertext: envelope.ciphertext }
    return await decrypt(blob, key)
  } finally {
    key.fill(0)
  }
}
