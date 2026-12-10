# personal-vault

Own your data. Control who reads it. Revoke access at any time.

An encrypted, user-owned store for identity attributes, documents and credentials. Applications never get a permanent copy: they get scoped, revocable, auditable access through a consent layer. The user is the root of trust.

Password managers store and replay credentials for you. personal-vault also lets you grant an application access to one piece of your identity (your date of birth, not your whole profile), logs every read, and lets you revoke that access at any time.

## Why personal-vault?

| Feature | 1Password | Bitwarden | Dashlane | Apple Keychain | Google Password Manager | KeePassXC | WebAuthn / Passkeys | Solid | **personal-vault** |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| Encrypted local storage | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Open source | ❌ | ✅ | ❌ | ❌ | ❌ | ✅ | — | ✅ | ✅ |
| Browser auto-fill | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | ✅ |
| Cross-device sync | ✅ | ✅ | ✅ | ✅ | ✅ | Manual | ✅ | ✅ | ✅ |
| BIP-39 recovery phrase | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ |
| Self-sovereign DID identity | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ |
| W3C Verifiable Credentials | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ | ✅ |
| Granular per-claim consent | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ | ✅ |
| Revocable access grants | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | Partial | ✅ |
| Tamper-evident audit log | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ |
| Vendor holds your data | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | ✅ | ❌ | ❌ |

The key difference: password managers store and replay credentials on your behalf. personal-vault goes further: it lets you grant any application access to a specific piece of your identity (e.g. your date of birth, not your entire profile), log every read, and revoke that access at any time.

Comparison reflects public feature sets as of 2026-12. Re-check before publishing.

## Features

- **Encrypted vault:** one XChaCha20-Poly1305 blob; scrypt-derived master key held in memory only while unlocked.
- **Claims:** any attribute (name, email, address, documents…) with source and verification badges.
- **Consent:** per-claim grants, signed with hybrid Ed25519 + ML-DSA-65 keys, validated on every read, revocable.
- **Audit log:** tamper-evident hash chain of every vault operation.
- **Identity:** `did:key`, W3C Verifiable Credential import, SD-JWT.
- **Sharing:** signed push bundles, optionally sealed to the recipient with X-Wing (X25519 + ML-KEM-768).
- **Recovery:** 12-word BIP-39 phrase; only a SHA-256 commitment is stored.
- **Browser extension (Chrome):** form filling with per-site, per-field approval; credential capture.
- **Desktop app (Tauri):** full vault UI; owns the vault file; native messaging host for the extension.
- **Sync:** point the app at any synced folder or flash drive (iCloud Drive, Dropbox, Google Drive). The provider sees only ciphertext. Diverged copies are merged.
- **Imports:** browser autofill, VC wallets, vCard, Apple Wallet passes.
- **Languages:** English and Brazilian Portuguese.

## Quick start

Node.js 20+.

```bash
npm install
npm test                    # run the test suite
npm run extension:build     # → extension/dist/ (load unpacked in chrome://extensions, Developer Mode)
npm run desktop:dev         # desktop app (needs Rust + Tauri prerequisites)
```

Library examples: [docs/USAGE.md](docs/USAGE.md).

## Security

| Purpose | Primitive |
|---|---|
| Vault encryption | XChaCha20-Poly1305, 256-bit key (libsodium) |
| Key derivation | scrypt N=2^16, r=8, p=1 |
| Signatures | Ed25519 + ML-DSA-65 hybrid (both must verify) |
| Key encapsulation | X-Wing (X25519 + ML-KEM-768) |
| Recovery | BIP-39, 128-bit entropy |

The symmetric vault blob is already quantum-safe. `did:key`, SD-JWT and VC proofs are still Ed25519 only, waiting on standards. All asymmetric algorithms sit behind one registry (`src/algorithms.ts`), so they can be swapped.

The code has **not** had an external cryptography review yet. See [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) and [docs/CRYPTO_REVIEW_PLAN.md](docs/CRYPTO_REVIEW_PLAN.md).

## Docs

- [docs/ROADMAP.md](docs/ROADMAP.md): open work ([archive](docs/roadmap-archive.md) of completed steps)
- [docs/USAGE.md](docs/USAGE.md): library API examples
- [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md): STRIDE threat model
- [docs/CRYPTO_REVIEW_PLAN.md](docs/CRYPTO_REVIEW_PLAN.md): external review plan

## License

MIT
