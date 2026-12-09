import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Vault } from '../src/vault'
import { base64urlToBytes } from '../src/crypto'

const PW = 'correct horse battery staple'

test('session key reopens the vault without the passphrase', async () => {
  const v = await Vault.create({ passphrase: PW, did: 'did:key:z', mnemonicCommitment: 'm' })
  v.addClaim({ type: 'schema:email', value: 'a@b.c' } as never)
  const persisted = await v.seal()
  const key = v.sessionKey()
  await v.lock()

  const reopened = await Vault.openWithSessionKey(persisted, base64urlToBytes(key), { recordUnlock: false })
  assert.equal(reopened.listClaims().length, 1)
  await reopened.lock()
})

test('a wrong session key is rejected', async () => {
  const v = await Vault.create({ passphrase: PW, did: 'did:key:z', mnemonicCommitment: 'm' })
  const persisted = await v.seal()
  await v.lock()
  const wrong = new Uint8Array(32).fill(7)
  await assert.rejects(
    Vault.openWithSessionKey(persisted, wrong, { recordUnlock: false }),
    /Incorrect passphrase/,
  )
})

test('session key is unavailable once the vault is locked', async () => {
  const v = await Vault.create({ passphrase: PW, did: 'did:key:z', mnemonicCommitment: 'm' })
  await v.lock()
  assert.throws(() => v.sessionKey())
})

test('the session key does not equal the passphrase', async () => {
  const v = await Vault.create({ passphrase: PW, did: 'did:key:z', mnemonicCommitment: 'm' })
  const key = v.sessionKey()
  assert.notEqual(key, PW)
  assert.ok(!key.includes(PW))
  await v.lock()
})

test('passphrase open and session-key open reach the same vault', async () => {
  const v = await Vault.create({ passphrase: PW, did: 'did:key:z', mnemonicCommitment: 'm' })
  const persisted = await v.seal()
  const key = v.sessionKey()
  await v.lock()
  const byPw = await Vault.open(persisted, PW, { recordUnlock: false })
  const byKey = await Vault.openWithSessionKey(persisted, base64urlToBytes(key), { recordUnlock: false })
  assert.equal(byPw.owner.did, byKey.owner.did)
  await byPw.lock()
  await byKey.lock()
})
