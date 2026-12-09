# Roadmap

Open work only. Completed phases are in [roadmap-archive.md](roadmap-archive.md).

**Core concept:** one encrypted store for a person's data. Applications never get a copy; they get scoped, revocable, auditable access through a consent layer. Three pillars: **storage** (encrypted, portable, user-controlled), **identity** (DIDs + Verifiable Credentials), **consent** (explicit, scoped, revocable, logged grants).

---

## Phase 3.5 — Desktop app (leftovers)

- [ ] Package and test on Linux, macOS, Windows (`cargo tauri build`)
- [ ] Storage screen: native file-dialog picker (today the path is typed)

## Phase 3.6 — Chrome Web Store publishing

The Web Store assigns a permanent extension ID, different from the dev ID derived from the `key` in `manifest.json`.

- [ ] Create a Chrome Web Store developer account ($5 one-time)
- [ ] Submit for review: upload the zip from `npm run extension:package`, store listing (`extension/STORE_LISTING.md`), screenshots, privacy policy URL
- [ ] After approval, switch to the store ID:
  - remove `"key"` from `extension/manifest.json`
  - `native-host/com.personal_vault.json`: add the store ID to `allowed_origins`, keeping the dev ID during the transition
  - update `install_native_host()` in `desktop/src-tauri/src/commands.rs` if the manifest is embedded
  - re-stage with `node desktop/build-native-host.mjs` and cut a desktop release
- [ ] Auto-update path for the desktop app (Tauri updater or package manager) so the native host manifest stays in sync with the store extension

## Crypto

- [ ] External cryptography review: scope and funding plan in [CRYPTO_REVIEW_PLAN.md](CRYPTO_REVIEW_PLAN.md) (open risk in [THREAT_MODEL.md](THREAT_MODEL.md))
- [ ] Post-quantum `did:key`, SD-JWT and VC proofs: blocked on final ML-DSA multicodec and JOSE/COSE identifiers (#70)
- [ ] `createPushGrant` stores the bundle signature as the grant signature (#69)
- [ ] Bind v2 bundle `ownerKeys` to the owner identity (#71)

## Phase 4 — Validation

- [ ] **4.1 Dogfood.** Use it for every form for a month. Log friction.
- [ ] **4.2 Ten real users.** Watch them onboard without help. Iterate on the passphrase/recovery step until a non-technical user succeeds unassisted.
- [ ] **4.3 One real data consumer.** One counterpart (landlord, clinic, HR, community org) accepts a vault bundle instead of emailed PDFs.

## Phase 5 — Distribution & sustainability

- [ ] **5.1 Open-source the core.** AGPL for the client, permissive (MIT/Apache) for the verifier SDK.
- [ ] **5.2 Monetisation** that keeps the model: hosted ciphertext sync/backup, paid verifier SDK support, grants (NLnet, NGI, Open Tech Fund).
- [ ] **5.3 Interop.** Done: autofill, VC wallet, vCard, Apple Wallet imports. Next: eIDAS wallet interop when EU wallets ship broadly.
- [ ] **5.4 Adjacent products** on the same core: Reputation Passport, Digital Estate Executor.
- [ ] **Mobile apps** (iOS Files picker / Android Storage Access Framework with persisted bookmarks; clear error when the bookmarked file is unreachable).
- [ ] **Verifier page** UI (inherits `src/i18n`).

---

## Risks

- **Chicken-and-egg.** The wedge must deliver value with zero third-party adoption (form-filling does).
- **Key loss = data loss.** No backdoor, so invest in recovery UX (social recovery, printed kit).
- **Regulatory.** Not a data controller for vault contents; get a GDPR/CCPA sanity check once there is revenue.
- **Don't over-standardise early.** Align to Solid/eIDAS only when someone asks.

**Budget:** domain < $10/year (optional), self-distributed desktop app free, security audit $5k–15k (fund via grants).
