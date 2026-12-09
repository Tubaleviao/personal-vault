# Library usage

Everything is exported from the package root (`src/index.ts`).

## Create, seal, reopen

```typescript
import { Vault, generateMnemonicBundle, didFromSeed, publicKeysOf } from 'personal-vault'

// Recovery phrase → Ed25519 did:key + hybrid (Ed25519 + ML-DSA-65) signing keys
const bundle = await generateMnemonicBundle()          // show bundle.mnemonic to the user once
const { did } = await didFromSeed(bundle.keypair.privateKey.slice(0, 32))

const vault = await Vault.create({
  passphrase: 'my-strong-passphrase',
  did,
  mnemonicCommitment: bundle.mnemonicCommitment,      // only the SHA-256 commitment is stored
  signingKeys: publicKeysOf(bundle.signingKeys),
})

const persisted = await vault.seal()                   // encrypted PersistedVault (JSON-safe)
const reopened = await Vault.open(persisted, 'my-strong-passphrase')
await reopened.lock()                                  // zeroes the master key
```

## Claims

```typescript
const claim = vault.addClaim({ type: 'email', value: 'alice@example.com', source: 'self-attested', verification: 'self',
  expiresAt: undefined, issuerDid: undefined })
```

## Grants

```typescript
import { createGrant, validateGrant, revokeGrant } from 'personal-vault'

const { grant } = await createGrant(
  { granteeRef: 'com.example.app', claimIds: [claim.id], purpose: 'signup', mode: 'pull', singleUse: false, expiresAt: null },
  vault.owner.id, did, bundle.signingKeys,
)
vault.addGrant(grant)
await validateGrant(grant, did, vault.owner.signingKeys)   // { valid: true }; PQ keys given → no classical downgrade
revokeGrant(vault, grant.id)
```

## Push bundles

```typescript
import { createBundle, verifyBundle, generateKemKeypair } from 'personal-vault'

const recipient = generateKemKeypair()                      // X-Wing (X25519 + ML-KEM-768)
const { bundle: shared } = await createBundle({
  claims: [claim], granteeRef: 'landlord', purpose: 'rental application',
  expiresAt: null, ownerKeys: bundle.signingKeys, recipientPublicKey: recipient.publicKey,
})
const result = await verifyBundle(shared, recipient.secretKey, { requirePostQuantum: true })
```

## Audit log

```typescript
import { verifyChain, formatAuditLog } from 'personal-vault'

const log = vault.getAuditLog()
verifyChain(log)        // detects broken linkage and content tampering
formatAuditLog(log)     // display lines for the UI
```
