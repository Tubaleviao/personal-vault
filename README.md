# personal-vault

Own your data. Control who reads it. Revoke access at any time.

An encrypted, user-owned store for identity attributes, documents and credentials. Applications never get a permanent copy: they get scoped, revocable, auditable access through a consent layer. The user is the root of trust.

Password managers store and replay credentials for you. personal-vault also lets you grant an application access to one piece of your identity (your date of birth, not your whole profile), logs every read, and lets you revoke that access at any time.

## How it compares

What the other tools on the market do not do that personal-vault does:

| Application | What it does well | What it does not do (that personal-vault does) |
|---|---|---|
| [1Password](https://1password.com) | Polished password manager: autofill, sharing, cross-device sync | Closed source. Your data lives on the vendor's servers. No per-claim grants to apps that you can revoke, no audit chain you can verify yourself, no DID or Verifiable Credential support, no BIP-39 recovery phrase |
| [Bitwarden](https://bitwarden.com) | Open-source password manager with autofill and temporary Send links | No per-claim consent for apps, no revocable grants or read logging, no DID or Verifiable Credential support, no BIP-39 recovery phrase |
| [Apple Passwords / Keychain](https://support.apple.com/guide/security/keychain-data-protection-secb0694df1a) | Built into Apple devices, passkeys, syncs through iCloud | Closed source and tied to the Apple ecosystem. No claims-level consent, no tamper-evident audit log, no DID or Verifiable Credential support, no user-held BIP-39 recovery phrase |
| [Solid](https://solidproject.org) (Pods) | Open standard for personal data stores with WebID-based access control | Data sits in a pod hosted by a provider you pick, not in a file you own. Revocation is only partial, no tamper-evident audit log, no BIP-39 recovery phrase, no local-first vault that syncs through any folder |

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
