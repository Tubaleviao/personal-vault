/**
 * Background service worker — the vault-aware broker for the extension.
 *
 * This is the only part of the extension that ever touches the vault or
 * the FillMap. Content scripts and the popup communicate with it via messages.
 *
 * Lifecycle:
 *   - Service workers are terminated after ~30 s of inactivity (MV3 rule).
 *     The vault is unlocked in memory; locking on termination is handled by
 *     chrome.runtime.onSuspend. Persistence uses chrome.storage.local for
 *     SiteApprovals and the sealed vault blob.
 *
 * Vault state:
 *   - The vault blob is stored in chrome.storage.local under key 'vault'.
 *   - The unlocked Vault instance lives in memory only.
 *   - The owner keypair (for grant signing) is derived from the mnemonic and
 *     held in memory alongside the Vault instance.
 *
 * NOTE: This module imports from the compiled JS output of the vault library.
 * In the extension build step (see extension/build.mjs) a bundler (esbuild)
 * resolves these paths. The import paths reference the source directly for
 * clarity; the build config maps them to the compiled bundle.
 */

import type {
  ContentToBackground, BackgroundToContent,
  PopupToBackground, BackgroundToPopup,
  MsgFormDetected,
  VaultListEntry,
} from './messages'
import type { SiteApproval } from '../src/form-filler'
import {
  buildFillMap, buildSiteApproval, isSiteApprovalValid, FILL_RULES,
  findCredentialsForOrigin, getCredentialById, CREDENTIAL_CLAIM_TYPE,
} from '../src/form-filler'
import type { CredentialValue } from '../src/form-filler'
import { Vault } from '../src/vault'
import { parseVaultFileText } from '../src/vault-file'
import { mergeOrImport, type MergeChanges } from '../src/merge'
import { codedError } from '../src/i18n'
import { loadTranslator } from './i18n'
import type { PersistedVault } from '../src/vault'
import { generateMnemonicBundle, restoreFromMnemonic, verifyMnemonicCommitment } from '../src/recovery'
import { didFromSeed } from '../src/did'
import { publicKeysOf, wipeSuiteKeys } from '../src/algorithms'
import { base64urlToBytes } from '../src/crypto'
import { isNativeHostAvailable, nativeReadVault, nativeWriteVault, nativeListVaults, nativeDeleteVault } from './nativeHost'

// ── Native host availability (cached per service-worker lifetime) ──────────────

/** null = not yet probed; true/false = cached result */
let _nativeHostAvailable: boolean | null = null

// ── Vault source selection ─────────────────────────────────────────────────────

/**
 * Which storage backend to use when loading the vault.
 * null = auto (native if available, local otherwise).
 * Reset to null on lock so each session starts with a fresh discovery.
 */
let _selectedVaultSource: 'native' | 'local' | null = null

/** For native source: the specific vault filename selected by the picker. */
let _selectedNativeVaultName: string | null = null

async function useNativeHost(): Promise<boolean> {
  if (_nativeHostAvailable === null) {
    _nativeHostAvailable = await isNativeHostAvailable()
  }
  return _nativeHostAvailable
}

// ── In-memory vault session ───────────────────────────────────────────────────

interface VaultSession {
  vault: Vault
  ownerDid: string
  ownerPrivateKey: Uint8Array
  ownerPublicKey: Uint8Array
}

let session: VaultSession | null = null

// ── Session persistence & auto-lock ───────────────────────────────────────────
//
// MV3 kills the service worker after ~30 s idle, which drops the in-memory
// `session`. To avoid silently locking, the unlock secrets are mirrored into
// chrome.storage.session (memory-only, never written to disk, cleared when the
// browser closes) and the Vault is re-opened lazily on the next message.
// Locking is then deliberate: an inactivity alarm (user setting) or the Lock
// button. autoLockMinutes: 0 = stay unlocked until the browser is closed.

const AUTOLOCK_ALARM = 'pv-autolock'
const AUTOLOCK_KEY = 'autoLockMinutes'
const DEFAULT_AUTOLOCK_MINUTES = 15

/**
 * What chrome.storage.session keeps while unlocked. Neither the passphrase nor the
 * recovery phrase is stored: `key` is the vault master key (base64url, see
 * Vault.sessionKey), which can re-open this vault but nothing else.
 */
interface PersistedSession {
  key: string
  source: 'native' | 'local' | null
  nativeName: string | null
}

async function getAutoLockMinutes(): Promise<number> {
  const r = await chrome.storage.local.get(AUTOLOCK_KEY)
  const v = r[AUTOLOCK_KEY]
  return typeof v === 'number' && v >= 0 ? v : DEFAULT_AUTOLOCK_MINUTES
}

async function scheduleAutoLock(): Promise<void> {
  await chrome.alarms.clear(AUTOLOCK_ALARM)
  const minutes = await getAutoLockMinutes()
  if (minutes > 0) await chrome.alarms.create(AUTOLOCK_ALARM, { when: Date.now() + minutes * 60_000 })
}

function setBadge(locked: boolean): void {
  chrome.action.setBadgeText({ text: locked ? '!' : '' }).catch(() => { /* ignore */ })
  chrome.action.setBadgeBackgroundColor({ color: '#d97706' }).catch(() => { /* ignore */ })
  loadTranslator()
    .then(tr => chrome.action.setTitle({ title: tr.t(locked ? 'popup.badgeLocked' : 'popup.badgeTitle') }))
    .catch(() => { /* ignore */ })
}

async function onUnlocked(vault: Vault): Promise<void> {
  const data: PersistedSession = { key: vault.sessionKey(), source: _selectedVaultSource, nativeName: _selectedNativeVaultName }
  await chrome.storage.session.set({ pvSession: data })
  await scheduleAutoLock()
  setBadge(false)
}

function wipeMemorySession(): void {
  if (session) {
    session.ownerPrivateKey.fill(0)
    session.ownerPublicKey.fill(0)
    session.vault.lock().catch(() => { /* best effort */ })
    session = null
  }
}

async function lockSession(): Promise<void> {
  wipeMemorySession()
  _selectedVaultSource = null
  _selectedNativeVaultName = null
  await chrome.storage.session.remove('pvSession')
  await chrome.alarms.clear(AUTOLOCK_ALARM)
  setBadge(true)
}

let _restoring: Promise<void> | null = null

/** Re-open the vault from chrome.storage.session after a service-worker restart. */
function ensureSession(): Promise<void> {
  if (session) return Promise.resolve()
  _restoring ??= restoreSession().finally(() => { _restoring = null })
  return _restoring
}

async function restoreSession(): Promise<void> {
  const r = await chrome.storage.session.get('pvSession')
  const saved = r['pvSession'] as (Partial<PersistedSession> & { passphrase?: string }) | undefined
  // No entry, or one from an earlier build (it held the passphrase): stay locked and
  // have the user unlock again. Old entries are removed so no passphrase lingers.
  if (!saved?.key) {
    if (saved) await chrome.storage.session.remove('pvSession')
    setBadge(true)
    return
  }
  try {
    _selectedVaultSource = saved.source ?? null
    _selectedNativeVaultName = saved.nativeName ?? null
    const blob = await loadVaultBlob()
    if (!blob) throw new Error('vault missing')
    const keyBytes = base64urlToBytes(saved.key)
    let vault: Vault
    try {
      vault = await Vault.openWithSessionKey(blob, keyBytes, { recordUnlock: false })
    } finally {
      keyBytes.fill(0)
    }
    session = { vault, ownerDid: vault.owner.did, ownerPrivateKey: new Uint8Array(0), ownerPublicKey: new Uint8Array(0) }
    setBadge(false)
  } catch {
    await lockSession()
  }
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === AUTOLOCK_ALARM) void lockSession()
})

// Setting changed in the popup → re-arm the alarm (only while unlocked).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && AUTOLOCK_KEY in changes) {
    chrome.storage.session.get('pvSession').then(r => { if (r['pvSession']) void scheduleAutoLock() })
  }
})

// Initial badge state on every worker start.
void ensureSession()

// ── Storage helpers ───────────────────────────────────────────────────────────

async function loadApprovals(): Promise<SiteApproval[]> {
  const result = await chrome.storage.local.get('siteApprovals')
  return (result['siteApprovals'] as SiteApproval[] | undefined) ?? []
}

async function saveApprovals(approvals: SiteApproval[]): Promise<void> {
  await chrome.storage.local.set({ siteApprovals: approvals })
}

async function loadVaultBlob(): Promise<PersistedVault | null> {
  if (_selectedVaultSource === 'local') {
    const result = await chrome.storage.local.get('vault')
    return (result['vault'] as PersistedVault | undefined) ?? null
  }
  if (_selectedVaultSource === 'native' || await useNativeHost()) {
    try { return await nativeReadVault(_selectedNativeVaultName ?? undefined) } catch { /* fall through to storage */ }
  }
  const result = await chrome.storage.local.get('vault')
  return (result['vault'] as PersistedVault | undefined) ?? null
}

/**
 * Probe both storage backends and return vault headers without decrypting.
 * Order: native first, local second.
 */
async function discoverVaults(): Promise<VaultListEntry[]> {
  const vaults: VaultListEntry[] = []

  if (await useNativeHost()) {
    try {
      const nativeVaults = await nativeListVaults()
      for (const { name, vault } of nativeVaults) {
        if (vault?.header) vaults.push({ source: 'native', header: vault.header, name })
      }
    } catch { /* host reachable but no vault files */ }
  }

  const local = await chrome.storage.local.get('vault')
  const localBlob = local['vault'] as PersistedVault | undefined
  if (localBlob?.header) vaults.push({ source: 'local', header: localBlob.header })

  return vaults
}

async function saveVaultBlob(blob: PersistedVault): Promise<void> {
  // Always write to the same backend that was selected for loading, so reads
  // and writes can never land in different backends (split-brain).
  if (_selectedVaultSource === 'local') {
    await chrome.storage.local.set({ vault: blob })
    return
  }
  if (await useNativeHost()) {
    try { await nativeWriteVault(blob, _selectedNativeVaultName ?? undefined); return } catch {
      _nativeHostAvailable = null
      _selectedVaultSource = 'local'
    }
  }
  await chrome.storage.local.set({ vault: blob })
}


// ── Available claim types for a detected set of fields ────────────────────────

function matchAvailableClaimTypes(
  detectedFields: MsgFormDetected['detectedFields'],
  vaultClaimTypes: Set<string>,
): string[] {
  const matched = new Set<string>()

  for (const rule of FILL_RULES) {
    if (!vaultClaimTypes.has(rule.claimType)) continue

    const hasMatchingField = detectedFields.some(field => {
      const autocompleteMatch = field.autocomplete
        ? rule.autocompleteTokens.some(t => field.autocomplete!.split(' ').includes(t))
        : false

      const selectorMatch = rule.selectors.some(sel => {
        // We can't run querySelector in the background — match by name/autocomplete heuristics
        if (field.name) {
          const nameLower = field.name.toLowerCase()
          const selectorLower = sel.toLowerCase()
          return selectorLower.includes(nameLower) || nameLower.includes(
            selectorLower.replace(/.*\*=["']?([^"'\]]+)["']?\].*/, '$1')
          )
        }
        return false
      })

      return autocompleteMatch || selectorMatch || field.claimType === rule.claimType
    })

    if (hasMatchingField) matched.add(rule.claimType)
  }

  return [...matched]
}

// ── Message handler ───────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((
  message: ContentToBackground | PopupToBackground,
  _sender,
  sendResponse,
) => {
  handleMessage(message, sendResponse)
  return true // keep message channel open for async response
})

async function handleMessage(
  message: ContentToBackground | PopupToBackground,
  sendResponse: (response: BackgroundToContent | BackgroundToPopup | null) => void,
): Promise<void> {
  // Restore the session after a service-worker restart, and count any real
  // request as activity (status polls from the popup don't extend the timer).
  if (message.type !== 'UNLOCK_VAULT' && message.type !== 'CREATE_VAULT' && message.type !== 'LOCK_VAULT') {
    await ensureSession()
    if (session && message.type !== 'GET_VAULT_STATUS') void scheduleAutoLock()
  }

  // ── Vault lifecycle messages ───────────────────────────────────────────────

  if (message.type === 'UNLOCK_VAULT') {
    if (!message.passphrase) {
      sendResponse({ type: 'UNLOCK_RESULT', ok: false, error: 'NO_PASSPHRASE' })
      return
    }

    const blob = await loadVaultBlob()
    if (!blob) {
      sendResponse({ type: 'UNLOCK_RESULT', ok: false, error: 'NO_VAULT' })
      return
    }

    try {
      const vault = await Vault.open(blob, message.passphrase)

      let ownerPrivateKey = new Uint8Array(0)
      let ownerPublicKey = new Uint8Array(0)

      if (message.mnemonic) {
        const bundle = await restoreFromMnemonic(message.mnemonic)
        if (bundle) {
          if (!verifyMnemonicCommitment(message.mnemonic, vault.header.mnemonicCommitment)) {
            wipeSuiteKeys(bundle.signingKeys)
            sendResponse({ type: 'UNLOCK_RESULT', ok: false, error: 'MNEMONIC_MISMATCH' })
            return
          }
          ownerPrivateKey = bundle.keypair.privateKey
          ownerPublicKey = bundle.keypair.publicKey
          // Backfill post-quantum signing keys for vaults created before PQ support.
          try {
            if (vault.setOwnerSigningKeys(publicKeysOf(bundle.signingKeys))) {
              await saveVaultBlob(await vault.seal())
            }
          } catch (e) {
            console.warn('[pv] could not record PQ signing keys', e)
          } finally {
            wipeSuiteKeys(bundle.signingKeys)
          }
        }
      }

      session = {
        vault,
        ownerDid: vault.owner.did,  // read after the backfill above
        ownerPrivateKey,
        ownerPublicKey,
      }
      await onUnlocked(vault)
      const activeSource = _selectedVaultSource ?? (_nativeHostAvailable ? 'native' : 'local')
      sendResponse({ type: 'UNLOCK_RESULT', ok: true, ownerDid: vault.owner.did, activeSource })
    } catch (err) {
      const wrong = err instanceof Error && err.message === 'Incorrect passphrase'
      sendResponse({ type: 'UNLOCK_RESULT', ok: false, error: wrong ? 'WRONG_PASSPHRASE' : codedError('UNKNOWN', String(err)) })
    }
    return
  }

  if (message.type === 'CREATE_VAULT') {
    if (!message.passphrase) {
      sendResponse({ type: 'CREATE_RESULT', ok: false, error: 'NO_PASSPHRASE' })
      return
    }

    // Check each backend independently so we can route creation to a free slot.
    const nativeAvail = await useNativeHost()
    let nativeHasVault = false
    let nativeProbeOk = false
    if (nativeAvail) {
      try {
        nativeHasVault = !!(await nativeReadVault())
        nativeProbeOk = true
      } catch { /* treat as occupied — clobbering an unread vault is data loss */ }
    }
    const localResult = await chrome.storage.local.get('vault')
    const localHasVault = !!(localResult['vault'])

    // Prefer native when available and confirmed empty; fall back to local.
    let targetSource: 'native' | 'local'
    if (nativeAvail && nativeProbeOk && !nativeHasVault) {
      targetSource = 'native'
    } else if (!localHasVault) {
      targetSource = 'local'
    } else {
      const error = (nativeAvail && nativeProbeOk && nativeHasVault && localHasVault)
        ? 'Both storage backends already have a vault. Use the vault picker to select one to unlock.'
        : 'A vault already exists. Unlock it instead.'
      sendResponse({ type: 'CREATE_RESULT', ok: false, error })
      return
    }

    try {
      const bundle = await generateMnemonicBundle()
      const didDoc = await didFromSeed(bundle.keypair.privateKey.slice(0, 32))

      let vault: Vault
      try {
        vault = await Vault.create({
          passphrase: message.passphrase,
          did: didDoc.did,
          mnemonicCommitment: bundle.mnemonicCommitment,
          signingKeys: publicKeysOf(bundle.signingKeys),
        })
      } finally {
        wipeSuiteKeys(bundle.signingKeys)
      }

      const blob = await vault.seal()

      // Write directly to the chosen backend — do not go through saveVaultBlob
      // so we don't accidentally overwrite the existing vault in the other slot.
      if (targetSource === 'native') {
        await nativeWriteVault(blob)
      } else {
        await chrome.storage.local.set({ vault: blob })
      }
      _selectedVaultSource = targetSource

      session = {
        vault,
        ownerDid: didDoc.did,
        ownerPrivateKey: bundle.keypair.privateKey,
        ownerPublicKey: bundle.keypair.publicKey,
      }

      await onUnlocked(vault)
      sendResponse({ type: 'CREATE_RESULT', ok: true, mnemonic: bundle.mnemonic, ownerDid: didDoc.did, activeSource: targetSource })
    } catch (err) {
      sendResponse({ type: 'CREATE_RESULT', ok: false, error: codedError('UNKNOWN', String(err)) })
    }
    return
  }

  if (message.type === 'LOCK_VAULT') {
    await lockSession()
    sendResponse(null)
    return
  }

  // ── Popup messages ─────────────────────────────────────────────────────────

  if (message.type === 'GET_VAULT_STATUS') {
    sendResponse({
      type: 'VAULT_STATUS',
      unlocked: session !== null,
      ownerDid: session?.ownerDid ?? null,
      activeSource: session !== null ? (_selectedVaultSource ?? ((_nativeHostAvailable) ? 'native' : 'local')) : null,
    })
    return
  }

  if (message.type === 'LIST_APPROVALS') {
    const approvals = await loadApprovals()
    // Only surface non-revoked approvals to the popup
    sendResponse({ type: 'APPROVALS_LIST', approvals: approvals.filter(isSiteApprovalValid) })
    return
  }

  if (message.type === 'LIST_CREDENTIALS') {
    if (!session) { sendResponse({ type: 'VAULT_LOCKED' }); return }
    const credentials = session.vault.listClaims()
      .filter(c => c.type === CREDENTIAL_CLAIM_TYPE)
      .map(c => {
        const v = c.value as CredentialValue
        return { claimId: c.id, origin: v.origin, username: v.username }
      })
    sendResponse({ type: 'CREDENTIALS_LIST', credentials })
    return
  }

  if (message.type === 'REVOKE_APPROVAL') {
    const approvals = await loadApprovals()
    // Mark as revoked (tombstone) rather than deleting so APPROVAL_REVOKED can be sent on revisit
    const updated = approvals.map(a =>
      a.id === message.approvalId ? { ...a, revoked: true } : a
    )
    await saveApprovals(updated)
    // Also revoke the corresponding vault grant if vault is unlocked
    if (session) {
      const target = approvals.find(a => a.id === message.approvalId)
      if (target) {
        try { session.vault.revokeGrant(target.grantId) } catch { /* grant may already be gone */ }
      }
    }
    sendResponse({ type: 'APPROVALS_LIST', approvals: updated.filter(isSiteApprovalValid) })
    return
  }

  // ── Content script messages ────────────────────────────────────────────────

  if (message.type === 'FORM_DETECTED') {
    if (!session) {
      sendResponse({ type: 'VAULT_LOCKED' })
      return
    }

    const approvals = await loadApprovals()
    const existing = approvals.find(a => a.origin === message.origin && isSiteApprovalValid(a))

    if (existing) {
      // Site already approved — deliver fill data immediately
      const allClaims = session.vault.listClaims()
      const approved = allClaims.filter(c => existing.claimTypes.includes(c.type))
      const fillMap = buildFillMap(approved)
      sendResponse({ type: 'FILL_DATA', fillMap })
      return
    }

    // Check if this site was explicitly revoked — send APPROVAL_REVOKED so the
    // content script silently skips rather than re-prompting the user.
    const revoked = approvals.find(a => a.origin === message.origin && a.revoked)
    if (revoked) {
      sendResponse({ type: 'APPROVAL_REVOKED', origin: message.origin })
      return
    }

    // New site — compute which claim types are available and prompt user
    const vaultClaimTypes = new Set(session.vault.listClaims().map(c => c.type))
    const available = matchAvailableClaimTypes(message.detectedFields, vaultClaimTypes)

    if (available.length === 0) {
      sendResponse(null) // nothing to offer
      return
    }

    sendResponse({ type: 'APPROVAL_REQUIRED', availableClaimTypes: available, origin: message.origin })
    return
  }

  if (message.type === 'USER_APPROVED') {
    if (!session) {
      sendResponse({ type: 'VAULT_LOCKED' })
      return
    }

    const allClaims = session.vault.listClaims()
    const approved = allClaims.filter(c => message.claimTypes.includes(c.type))
    const fillMap = buildFillMap(approved)

    if (message.persist) {
      // Record a pull-mode grant in the vault for the audit log
      const grantId = crypto.randomUUID()
      const approval = buildSiteApproval({
        id: crypto.randomUUID(),
        origin: message.origin,
        claimTypes: message.claimTypes,
        grantId,
        expiresAt: null,
      })

      // Record in vault audit log via a minimal grant
      try {
        const grant = {
          id: grantId,
          ownerId: session.vault.owner.id,
          granteeRef: message.origin,
          claimIds: approved.map(c => c.id),
          purpose: 'form-fill',
          mode: 'pull' as const,
          singleUse: false,
          expiresAt: null,
          ownerSig: '',
          status: 'active' as const,
          createdAt: new Date().toISOString(),
          revokedAt: null,
        }
        session.vault.addGrant(grant)
        const blob = await session.vault.seal()
        await saveVaultBlob(blob)
      } catch { /* vault state error — approval still proceeds */ }

      const approvals = await loadApprovals()
      approvals.push(approval)
      await saveApprovals(approvals)
    }

    sendResponse({ type: 'FILL_DATA', fillMap })
    return
  }

  if (message.type === 'USER_DENIED') {
    // No action needed — we simply don't store an approval
    sendResponse(null)
    return
  }

  // ── Credential messages ────────────────────────────────────────────────────

  if (message.type === 'CREDENTIAL_FORM_DETECTED') {
    if (!session) { sendResponse({ type: 'VAULT_LOCKED' }); return }
    const claims = session.vault.listClaims()
    const entries = findCredentialsForOrigin(claims, message.origin)
    if (entries.length === 0) { sendResponse(null); return }
    sendResponse({ type: 'CREDENTIAL_FILL_PROMPT', credentials: entries })
    return
  }

  if (message.type === 'CREDENTIAL_FILL_CONFIRMED') {
    if (!session) { sendResponse({ type: 'VAULT_LOCKED' }); return }
    const cred = getCredentialById(session.vault.listClaims(), message.claimId)
    if (!cred) { sendResponse(null); return }
    sendResponse({ type: 'CREDENTIAL_FILL_DATA', username: cred.username, password: cred.password })
    return
  }

  if (message.type === 'CREDENTIAL_SUBMIT') {
    if (!session) { sendResponse({ type: 'VAULT_LOCKED' }); return }
    const claims = session.vault.listClaims()
    const existing = findCredentialsForOrigin(claims, message.origin)
      .find(e => e.username === message.username)

    if (existing) {
      let existingClaim
      try { existingClaim = session.vault.getClaim(existing.claimId) } catch { sendResponse(null); return }
      const existingValue = existingClaim.value as CredentialValue
      if (existingValue.password === message.password) { sendResponse(null); return }
      sendResponse({ type: 'CREDENTIAL_SAVE_PROMPT', username: message.username, existingClaimId: existing.claimId })
    } else {
      sendResponse({ type: 'CREDENTIAL_SAVE_PROMPT', username: message.username })
    }
    return
  }

  if (message.type === 'CREDENTIAL_SAVE_CONFIRMED') {
    if (!session) { sendResponse({ type: 'VAULT_LOCKED' }); return }
    const value: CredentialValue = {
      origin: message.origin,
      username: message.username,
      password: message.password,
    }

    if (message.existingClaimId) {
      let target
      try { target = session.vault.getClaim(message.existingClaimId) } catch { sendResponse(null); return }
      if (target.type !== CREDENTIAL_CLAIM_TYPE) { sendResponse(null); return }
      session.vault.updateClaim(message.existingClaimId, { value })
    } else {
      session.vault.addClaim({
        type: CREDENTIAL_CLAIM_TYPE,
        value,
        source: 'self-attested',
        verification: 'none',
        expiresAt: null,
        issuerDid: null,
      })
    }

    const blob = await session.vault.seal()
    await saveVaultBlob(blob)
    sendResponse(null)
    return
  }

  if (message.type === 'CREDENTIAL_SAVE_DENIED') {
    sendResponse(null)
    return
  }

  if (message.type === 'REQUEST_FILL') {
    if (!session) { sendResponse({ type: 'VAULT_LOCKED' }); return }

    const approvals = await loadApprovals()
    const existing = approvals.find(a => a.origin === message.origin && isSiteApprovalValid(a))
    if (!existing) { sendResponse(null); return }

    const allClaims = session.vault.listClaims()
    const approved = allClaims.filter(c => existing.claimTypes.includes(c.type))
    const fillMap = buildFillMap(approved)
    sendResponse({ type: 'FILL_DATA', fillMap })
    return
  }

  if (message.type === 'GET_VAULT_LIST') {
    const vaults = await discoverVaults()
    sendResponse({ type: 'VAULT_LIST', vaults })
    return
  }

  if (message.type === 'SELECT_VAULT') {
    // Ignore mid-session source changes — changing backend while unlocked risks split-brain writes.
    if (!session) {
      _selectedVaultSource = message.source
      _selectedNativeVaultName = message.name ?? null
    }
    sendResponse(null)
    return
  }

  if (message.type === 'MERGE_VAULT') {
    if (!session) {
      sendResponse({ type: 'MERGE_RESULT', ok: false, added: 0, error: 'VAULT_LOCKED' })
      return
    }

    let otherBlob: PersistedVault | null = null
    try {
      if (message.source === 'local') {
        const result = await chrome.storage.local.get('vault')
        otherBlob = (result['vault'] as PersistedVault | undefined) ?? null
      } else {
        otherBlob = await nativeReadVault(message.name)
      }
    } catch (err) {
      sendResponse({ type: 'MERGE_RESULT', ok: false, added: 0, error: codedError('VAULT_FILE_UNREADABLE', String(err)) })
      return
    }

    if (!otherBlob) {
      sendResponse({ type: 'MERGE_RESULT', ok: false, added: 0, error: 'SOURCE_NOT_FOUND' })
      return
    }

    try {
      const other = await Vault.open(otherBlob, message.passphrase)
      let added = 0
      let changes: MergeChanges | undefined
      try {
        ;({ added, changes } = mergeOrImport(session.vault, other))
      } finally {
        other.discard().catch(() => { /* best effort */ })
      }

      const blob = await session.vault.seal()
      await saveVaultBlob(blob)

      sendResponse({ type: 'MERGE_RESULT', ok: true, added, changes })
    } catch (err) {
      sendResponse({ type: 'MERGE_RESULT', ok: false, added: 0, error: codedError('UNKNOWN', String(err)) })
    }
    return
  }

  if (message.type === 'IMPORT_VAULT_FILE') {
    const blob = parseVaultFileText(message.text)
    if (!blob) {
      sendResponse({ type: 'IMPORT_FILE_RESULT', ok: false, error: 'INVALID_VAULT_FILE' })
      return
    }
    if (!message.passphrase) {
      sendResponse({ type: 'IMPORT_FILE_RESULT', ok: false, error: 'NO_PASSPHRASE' })
      return
    }

    let other: Vault
    try {
      other = await Vault.open(blob, message.passphrase, { recordUnlock: false })
    } catch (err) {
      const wrong = err instanceof Error && err.message === 'Incorrect passphrase'
      sendResponse({
        type: 'IMPORT_FILE_RESULT', ok: false,
        error: wrong ? 'WRONG_PASSPHRASE' : 'VAULT_FILE_UNREADABLE',
      })
      return
    }

    try {
      if (session) {
        const { added, changes } = mergeOrImport(session.vault, other)
        await saveVaultBlob(await session.vault.seal())
        sendResponse({ type: 'MERGE_RESULT', ok: true, added, changes })
      } else {
        // Locked: only fill an empty browser slot — never overwrite an existing vault.
        if (await useNativeHost()) {
          // _selectedVaultSource resets on lock, so a browser vault would be ignored in favour of the desktop vault.
          sendResponse({ type: 'IMPORT_FILE_RESULT', ok: false, error: 'DESKTOP_AVAILABLE' })
          return
        }
        const existing = await chrome.storage.local.get('vault')
        if (existing['vault']) {
          sendResponse({ type: 'IMPORT_FILE_RESULT', ok: false, error: 'BROWSER_VAULT_EXISTS' })
          return
        }
        await chrome.storage.local.set({ vault: blob })
        _selectedVaultSource = 'local'
        sendResponse({ type: 'IMPORT_FILE_RESULT', ok: true })
      }
    } catch (err) {
      sendResponse({ type: 'IMPORT_FILE_RESULT', ok: false, error: codedError('UNKNOWN', String(err)) })
    } finally {
      other.discard().catch(() => { /* best effort */ })
    }
    return
  }

  if (message.type === 'DELETE_VAULT') {
    try {
      if (message.source === 'local') {
        await chrome.storage.local.remove('vault')
      } else {
        if (!message.name) throw new Error('No vault name provided')
        await nativeDeleteVault(message.name)
      }
      sendResponse({ type: 'DELETE_RESULT', ok: true })
    } catch (err) {
      sendResponse({ type: 'DELETE_RESULT', ok: false, error: codedError('UNKNOWN', String(err)) })
    }
    return
  }

  if (message.type === 'EXPORT_TO_DESKTOP') {
    if (!session) {
      sendResponse({ type: 'EXPORT_RESULT', ok: false, error: 'VAULT_LOCKED' })
      return
    }
    if (_selectedVaultSource !== 'local') {
      sendResponse({ type: 'EXPORT_RESULT', ok: false, error: 'ALREADY_ON_DESKTOP' })
      return
    }
    if (!(await useNativeHost())) {
      sendResponse({ type: 'EXPORT_RESULT', ok: false, error: 'DESKTOP_NOT_CONNECTED' })
      return
    }

    try {
      const blob = await session.vault.seal()

      // Probe whether vault.json is free on disk.
      const existing = await nativeReadVault()
      let targetName: string | undefined

      if (existing) {
        // vault.json is taken — write to a named file so the user can import it from the desktop.
        const ownerId = session.vault.owner.id.replace(/[^a-z0-9]/gi, '').slice(0, 12).toLowerCase()
        targetName = `vault-${ownerId}.json`
      }

      await nativeWriteVault(blob, targetName)

      if (!targetName) {
        // vault.json was free — switch the extension to use native going forward.
        await chrome.storage.local.remove('vault')
        _selectedVaultSource = 'native'
        _selectedNativeVaultName = null
      }

      sendResponse({ type: 'EXPORT_RESULT', ok: true, name: targetName })
    } catch (err) {
      sendResponse({ type: 'EXPORT_RESULT', ok: false, error: codedError('UNKNOWN', String(err)) })
    }
    return
  }

  if (message.type === 'GET_NATIVE_HOST_STATUS') {
    const available = await useNativeHost()
    sendResponse({ type: 'NATIVE_HOST_STATUS', available })
    return
  }

  sendResponse(null)
}

// ── Vault lifecycle ───────────────────────────────────────────────────────────

// Wipe in-memory keys when the service worker is suspended. The vault is NOT
// locked: chrome.storage.session still holds the unlock secrets and
// ensureSession() re-opens it on the next message.
chrome.runtime.onSuspend.addListener(() => { wipeMemorySession() })
