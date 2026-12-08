import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  deriveSuiteKeys, publicKeysOf, signWithSuite, verifyWithSuite, decodePublicKeys,
  signatureSuiteOf, postQuantumSuites, generateKemKeypair, sealToRecipient, openFromSender,
  DEFAULT_SIGNATURE_SUITE, SIGNATURE_SUITES, isPostQuantumSuite,
} from '../src/algorithms'
import { generateMnemonicBundle, restoreFromMnemonic } from '../src/recovery'
import { didFromSeed, signWithDID } from '../src/did'
import { createGrant, validateGrant } from '../src/consent'
import { createBundle, verifyBundle, encodeToken, decodeToken } from '../src/sharing'
import type { ShareableBundleV1, ShareableBundleV2 } from '../src/sharing'
import { Vault } from '../src/vault'
import type { Claim } from '../src/vault'
import { sign as ed25519Sign, encrypt, to_base64, bytesToBase64url, base64urlToBytes } from '../src/crypto'

const seedOf = (n: number) => new Uint8Array(64).fill(n)
const msg = new TextEncoder().encode('grant payload')

// ── Keys ─────────────────────────────────────────────────────────────────────

test('suite keys are deterministic and keep the legacy Ed25519 key', async () => {
  const a = await deriveSuiteKeys(seedOf(1))
  const b = await deriveSuiteKeys(seedOf(1))
  const c = await deriveSuiteKeys(seedOf(2))
  assert.equal(a.suite, DEFAULT_SIGNATURE_SUITE)
  assert.deepEqual(publicKeysOf(a), publicKeysOf(b))
  assert.notDeepEqual(publicKeysOf(a), publicKeysOf(c))
  const legacy = await didFromSeed(seedOf(1).slice(0, 32))
  assert.deepEqual(a.keys['ed25519'].publicKey, legacy.publicKey)
  assert.equal(a.keys['ml-dsa-65'].publicKey.length, 1952)
})

test('recovery phrase restores the same hybrid keys', async () => {
  const created = await generateMnemonicBundle()
  const restored = await restoreFromMnemonic(created.mnemonic)
  assert.ok(restored)
  assert.deepEqual(publicKeysOf(restored.signingKeys), publicKeysOf(created.signingKeys))
  assert.deepEqual(restored.signingKeys.keys['ed25519'].publicKey, created.keypair.publicKey)
})

// ── Signatures ───────────────────────────────────────────────────────────────

test('hybrid signature verifies and is self-describing', async () => {
  const keys = await deriveSuiteKeys(seedOf(3))
  const sig = await signWithSuite(msg, keys)
  assert.ok(sig.startsWith('pv-sig.ed25519+ml-dsa-65.'))
  assert.equal(signatureSuiteOf(sig), 'ed25519+ml-dsa-65')
  assert.equal(await verifyWithSuite(msg, sig, decodePublicKeys(publicKeysOf(keys))), true)
  assert.equal(await verifyWithSuite(new TextEncoder().encode('other'), sig, decodePublicKeys(publicKeysOf(keys))), false)
})

test('a hybrid signature fails if either component is wrong', async () => {
  const keys = await deriveSuiteKeys(seedOf(4))
  const other = await deriveSuiteKeys(seedOf(5))
  const pub = decodePublicKeys(publicKeysOf(keys))
  const [pfx, suite, edSig, pqSig] = (await signWithSuite(msg, keys)).split('.')
  const [, , edOther, pqOther] = (await signWithSuite(msg, other)).split('.')
  assert.equal(await verifyWithSuite(msg, [pfx, suite, edOther, pqSig].join('.'), pub), false)
  assert.equal(await verifyWithSuite(msg, [pfx, suite, edSig, pqOther].join('.'), pub), false)
  assert.equal(await verifyWithSuite(msg, [pfx, suite, edSig].join('.'), pub), false)
  // Both keys must be supplied.
  assert.equal(await verifyWithSuite(msg, [pfx, suite, edSig, pqSig].join('.'), { ed25519: pub['ed25519'] }), false)
})

test('the Ed25519 component cannot be stripped out and replayed as a legacy signature', async () => {
  const keys = await deriveSuiteKeys(seedOf(6))
  const pub = decodePublicKeys(publicKeysOf(keys))
  const edComponent = (await signWithSuite(msg, keys)).split('.')[2]
  assert.equal(await verifyWithSuite(msg, edComponent, pub), false)
})

test('legacy Ed25519 signatures still verify, unless policy demands PQ', async () => {
  const keys = await deriveSuiteKeys(seedOf(7))
  const pub = decodePublicKeys(publicKeysOf(keys))
  const legacy = await ed25519Sign(msg, keys.keys['ed25519'].secretKey)
  assert.equal(signatureSuiteOf(legacy), 'ed25519')
  assert.equal(await verifyWithSuite(msg, legacy, pub), true)
  assert.equal(await verifyWithSuite(msg, legacy, pub, { acceptSuites: postQuantumSuites() }), false)
})

test('unknown suites and garbage fail closed', async () => {
  const keys = await deriveSuiteKeys(seedOf(8))
  const pub = decodePublicKeys(publicKeysOf(keys))
  const sig = await signWithSuite(msg, keys)
  assert.equal(await verifyWithSuite(msg, sig.replace('ed25519+ml-dsa-65', 'ed25519+ml-dsa-99'), pub), false)
  assert.equal(await verifyWithSuite(msg, 'pv-sig.ed25519+ml-dsa-65.!!.??', pub), false)
  assert.equal(await verifyWithSuite(msg, '', pub), false)
})

test('prototype property names are not suites or KEMs', async () => {
  const keys = await deriveSuiteKeys(seedOf(8))
  const pub = decodePublicKeys(publicKeysOf(keys))
  for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal(await verifyWithSuite(msg, `pv-sig.${id}.AA`, pub), false)
    assert.equal(isPostQuantumSuite(id), false)
    assert.throws(() => generateKemKeypair(id), /Unknown KEM/)
  }
})

test('signing with the legacy suite is refused', async () => {
  const keys = await deriveSuiteKeys(seedOf(9), 'ed25519')
  await assert.rejects(() => signWithSuite(msg, keys), /verify-only/)
})

test('every registered suite names registered algorithms', () => {
  for (const [id, algs] of Object.entries(SIGNATURE_SUITES)) assert.ok(algs.length > 0, id)
  assert.ok(postQuantumSuites().includes(DEFAULT_SIGNATURE_SUITE))
  assert.ok(!postQuantumSuites().includes('ed25519'))
})

// ── KEM ──────────────────────────────────────────────────────────────────────

test('X-Wing seal/open round-trips and rejects the wrong recipient', async () => {
  const alice = generateKemKeypair()
  const mallory = generateKemKeypair()
  const env = await sealToRecipient(msg, alice.publicKey)
  assert.equal(env.kem, 'x-wing')
  assert.deepEqual(await openFromSender(env, alice.secretKey), msg)
  await assert.rejects(() => openFromSender(env, mallory.secretKey))
  await assert.rejects(() => openFromSender({ ...env, kem: 'nope' }, alice.secretKey), /Unknown KEM/)
})

// ── Grants ───────────────────────────────────────────────────────────────────

async function owner(n: number) {
  const keys = await deriveSuiteKeys(seedOf(n))
  const { did } = await didFromSeed(seedOf(n).slice(0, 32))
  return { keys, did, pub: publicKeysOf(keys) }
}

const grantInput = {
  granteeRef: 'https://example.org', claimIds: ['c1'], purpose: 'test',
  mode: 'pull' as const, singleUse: false, expiresAt: null,
}

test('grants are hybrid-signed and validate with or without PQ keys known', async () => {
  const o = await owner(10)
  const { grant } = await createGrant(grantInput, 'owner-1', o.did, o.keys)
  assert.equal(signatureSuiteOf(grant.ownerSig), DEFAULT_SIGNATURE_SUITE)
  assert.deepEqual(await validateGrant(grant, o.did, o.pub), { valid: true })
  // Without the PQ public key, the ML-DSA component cannot be checked: reject.
  assert.deepEqual(await validateGrant(grant, o.did), { valid: false, reason: 'signature-invalid' })
  assert.deepEqual(await validateGrant({ ...grant, purpose: 'changed' }, o.did, o.pub), { valid: false, reason: 'signature-invalid' })
})

test('a legacy Ed25519 grant is rejected once the owner has PQ keys', async () => {
  const o = await owner(11)
  const { grant } = await createGrant(grantInput, 'owner-1', o.did, o.keys)
  const canonical = JSON.stringify({
    id: grant.id, ownerId: grant.ownerId, granteeRef: grant.granteeRef, claimIds: grant.claimIds,
    purpose: grant.purpose, mode: grant.mode, singleUse: grant.singleUse, expiresAt: grant.expiresAt,
    createdAt: grant.createdAt,
  }, ['claimIds', 'createdAt', 'expiresAt', 'granteeRef', 'id', 'mode', 'ownerId', 'purpose', 'singleUse'])
  const legacy = { ...grant, ownerSig: await signWithDID(canonical, o.keys.keys['ed25519'].secretKey) }
  assert.deepEqual(await validateGrant(legacy, o.did), { valid: true })
  assert.deepEqual(await validateGrant(legacy, o.did, o.pub), { valid: false, reason: 'signature-invalid' })
})

test('grant keys must belong to the DID', async () => {
  const o = await owner(12)
  const stranger = await owner(13)
  await assert.rejects(() => createGrant(grantInput, 'owner-1', o.did, stranger.keys), /do not belong/)
  const { grant } = await createGrant(grantInput, 'owner-1', o.did, o.keys)
  assert.deepEqual(await validateGrant(grant, o.did, stranger.pub), { valid: false, reason: 'signature-invalid' })
})

// ── Sharing bundles ──────────────────────────────────────────────────────────

const claim: Claim = {
  id: 'c1', ownerId: 'o', type: 'email', value: 'a@example.org', source: 'self-attested',
  verification: 'none', issuedAt: '2026-01-01T00:00:00Z', expiresAt: null, issuerDid: null,
}

test('v2 bundle with a shared symmetric key', async () => {
  const o = await owner(14)
  const key = new Uint8Array(32).fill(9)
  const { bundle } = await createBundle({
    claims: [claim], granteeRef: 'bob', purpose: 'p', expiresAt: null, ownerKeys: o.keys, encryptionKey: key,
  })
  const decoded = decodeToken(encodeToken(bundle))!
  const r = await verifyBundle(decoded, key, { requirePostQuantum: true })
  assert.ok(r.ok)
  assert.equal(r.signatureSuite, DEFAULT_SIGNATURE_SUITE)
  assert.deepEqual(r.ownerKeys, o.pub)
  assert.equal(r.claims[0].value, 'a@example.org')
})

test('v2 bundle sealed to the recipient with X-Wing', async () => {
  const o = await owner(15)
  const bob = generateKemKeypair()
  const eve = generateKemKeypair()
  const { bundle } = await createBundle({
    claims: [claim], granteeRef: 'bob', purpose: 'p', expiresAt: null, ownerKeys: o.keys, recipientPublicKey: bob.publicKey,
  })
  assert.equal(bundle.kem, 'x-wing')
  assert.ok((await verifyBundle(bundle, bob.secretKey)).ok)
  assert.deepEqual(await verifyBundle(bundle, eve.secretKey), { ok: false, reason: 'decryption-failed' })
})

test('createBundle needs exactly one encryption mode', async () => {
  const o = await owner(16)
  const base = { claims: [claim], granteeRef: 'b', purpose: 'p', expiresAt: null, ownerKeys: o.keys }
  await assert.rejects(() => createBundle(base), /exactly one/)
  await assert.rejects(() => createBundle({ ...base, encryptionKey: new Uint8Array(32), recipientPublicKey: generateKemKeypair().publicKey }), /exactly one/)
})

test('swapping in different owner keys breaks a v2 bundle', async () => {
  const o = await owner(17)
  const mallory = await owner(18)
  const key = new Uint8Array(32).fill(1)
  const { bundle } = await createBundle({
    claims: [claim], granteeRef: 'b', purpose: 'p', expiresAt: null, ownerKeys: o.keys, encryptionKey: key,
  })
  const forged: ShareableBundleV2 = { ...bundle, ownerKeys: mallory.pub }
  assert.deepEqual(await verifyBundle(forged, key), { ok: false, reason: 'signature-invalid' })
  // A v2 bundle that claims the legacy suite is refused under the PQ policy.
  const downgraded: ShareableBundleV2 = { ...bundle, ownerKeys: { suite: 'ed25519', keys: { ed25519: o.pub.keys['ed25519'] } } }
  assert.deepEqual(await verifyBundle(downgraded, key, { requirePostQuantum: true }), { ok: false, reason: 'signature-invalid' })
})

test('legacy v1 bundles still verify, unless PQ is required', async () => {
  const o = await owner(19)
  const key = new Uint8Array(32).fill(2)
  const payload = {
    claims: [{ ...claim, ownerId: undefined }].map(({ ownerId, ...c }) => c),
    expiresAt: null, grantId: 'g1', granteeRef: 'b', issuedAt: '2026-01-01T00:00:00.000Z', purpose: 'p',
  }
  const bytes = new TextEncoder().encode(JSON.stringify(payload))
  const enc = await encrypt(bytes, key)
  const v1: ShareableBundleV1 = {
    version: '1', grantId: 'g1', nonce: enc.nonce, ciphertext: enc.ciphertext,
    ownerPublicKey: await to_base64(o.keys.keys['ed25519'].publicKey),
    ownerSig: await ed25519Sign(bytes, o.keys.keys['ed25519'].secretKey),
  }
  const r = await verifyBundle(v1, key)
  assert.ok(r.ok)
  assert.equal(r.signatureSuite, 'ed25519')
  assert.deepEqual(await verifyBundle(v1, key, { requirePostQuantum: true }), { ok: false, reason: 'signature-invalid' })
})

// ── Vault ────────────────────────────────────────────────────────────────────

test('vault stores PQ keys, round-trips them, and refuses foreign keys', async () => {
  const o = await owner(20)
  const vault = await Vault.create({ passphrase: 'pw', did: o.did, mnemonicCommitment: 'x', signingKeys: o.pub })
  const reopened = await Vault.open(await vault.seal(), 'pw')
  assert.deepEqual(reopened.owner.signingKeys, o.pub)
  assert.equal(reopened.setOwnerSigningKeys(o.pub), false)
  const stranger = await owner(21)
  assert.throws(() => reopened.setOwnerSigningKeys(stranger.pub), /do not belong/)
  await assert.rejects(() => Vault.create({ passphrase: 'pw', did: o.did, mnemonicCommitment: 'x', signingKeys: stranger.pub }), /do not belong/)
})

test('backfill adds PQ keys to an old vault and repairs a missing DID', async () => {
  const o = await owner(22)
  const old = await Vault.create({ passphrase: 'pw', did: o.did, mnemonicCommitment: 'x' })
  assert.equal(old.owner.signingKeys, undefined)
  assert.equal(old.setOwnerSigningKeys(o.pub), true)
  assert.deepEqual(old.owner.signingKeys, o.pub)

  // Older extension builds stored no DID at all.
  const noDid = await Vault.create({ passphrase: 'pw', did: undefined as unknown as string, mnemonicCommitment: 'x' })
  assert.equal(noDid.owner.did, undefined)
  assert.equal(noDid.setOwnerSigningKeys(o.pub), true)
  assert.equal(noDid.owner.did, o.did)
})

test('merge keeps a backfilled DID and PQ keys from the other copy', async () => {
  const o = await owner(23)
  const base = await Vault.create({ passphrase: 'pw', did: undefined as unknown as string, mnemonicCommitment: 'x' })
  const sealed = await base.seal()
  const local = await Vault.open(sealed, 'pw')
  const backfilled = await Vault.open(sealed, 'pw')
  assert.equal(backfilled.setOwnerSigningKeys(o.pub), true)

  local.mergeFrom(backfilled)
  assert.equal(local.owner.did, o.did)
  assert.deepEqual(local.owner.signingKeys, o.pub)
})

test('owner getter does not expose mutable signing keys', async () => {
  const o = await owner(24)
  const vault = await Vault.create({ passphrase: 'pw', did: o.did, mnemonicCommitment: 'x', signingKeys: o.pub })
  const leaked = vault.owner.signingKeys!
  leaked.keys['ml-dsa-65'] = 'attacker'
  assert.deepEqual(vault.owner.signingKeys, o.pub)
})

test('base64url helpers survive ML-DSA sized keys', () => {
  const big = new Uint8Array(1952).map((_, i) => i & 0xff)
  assert.deepEqual(base64urlToBytes(bytesToBase64url(big)), big)
})
