import { computed, reactive, ref, watch, type WritableComputedRef } from 'vue';
import {
  installCoachPassword40kReader,
  installForkPasswordFallbackReader,
  purgeDamagedPasswordCopies,
  purgeStoredPassword,
  purgeStoredPassword40k,
  settings,
  stampStoredPassword40k,
  takeLegacyPassword40k,
} from './settings';
import { vaultDelete, vaultGet, vaultHas, vaultSet } from './credentialVault';
import { isMobile } from '../platform';

/**
 * The FUMBBL40k (fork) coach password — the ONE holder in the client.
 *
 * At rest it lives in the OS credential store (Windows Credential Manager / macOS Keychain /
 * Secret Service) behind the `keychain_*` Tauri commands, NOT in localStorage: settings.ts
 * serializes its whole object to disk in clear, which is why `password40k` was removed from it.
 *
 * Reads are sync (`coachPassword()`), because every consumer — resolveJoinCreds, the config-web
 * helpers, the challenge/JNLP wires — is sync. The value is pulled into memory once by
 * initCredentials(), awaited before mount.
 *
 * When that store is unreachable (a Linux box with no Secret Service), the password is kept ENCRYPTED in the app's local
 * data instead (credentialVault.ts, owner 12-13), so it survives a restart; if even that fails it stays in memory for
 * the session. Either way the login dialog says so, and NO clear-text copy is written: one left by an older build is
 * moved and then removed. The browser preview (no shell, development only) still keeps its blob copy.
 */

/** keyring service is "FUMBBL40k"; one account row per credential. Owner 08-19: the FUMBBL
 *  (official) password moved here too — the settings FILE never holds a secret. */
const ACCOUNT = 'coach40k';
const ACCOUNT_FUMBBL = 'fumbbl';

const inTauri = typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);

/** Android (owner 11-12): no OS credential store yet, and NEVER a fallback on disk. Both passwords live in session
 *  memory only - never written to localStorage or the settings file, any old clear-text copy is retired - and the
 *  coach types them again after a restart. The keychain commands are not even asked. Desktop is unchanged. */
const sessionOnly = inTauri && isMobile;

async function keychain<T>(command: string, args: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(command, args);
}

/** Where a password is kept: 'normal' = the OS store (also Android and the preview, which have their own rules);
 *  'encrypted' = the OS store refused, so it is in the encrypted fallback; 'session' = memory only. */
export type CredentialKeeping = 'normal' | 'encrypted' | 'session';

/** Non-blocking UI state, one entry per password; the login dialog shows a line for anything but 'normal'. */
export const credentialStore = reactive<{ fork: CredentialKeeping; fumbbl: CredentialKeeping }>({ fork: 'normal', fumbbl: 'normal' });

/** Session copy. A ref so the settings inputs can v-model it. */
const password = ref('');

let ready: Promise<void> | null = null;
let writeTimer: ReturnType<typeof setTimeout> | null = null;

/** One password at rest: its OS store account, its UI state, and how its old clear-text copies are removed. */
interface PasswordRow { account: string; state: 'fork' | 'fumbbl'; purgeClearText: () => void }
const FORK_ROW: PasswordRow = { account: ACCOUNT, state: 'fork', purgeClearText: purgeStoredPassword40k };
const FUMBBL_ROW: PasswordRow = { account: ACCOUNT_FUMBBL, state: 'fumbbl', purgeClearText: purgeStoredPassword };

/** The OS store refused: keep the password encrypted, else in memory only. The clear-text copies go either way. */
async function keepWithoutOsStore(row: PasswordRow, value: string, reason: unknown): Promise<void> {
  try {
    await vaultSet(row.account, value);
    credentialStore[row.state] = 'encrypted';
  } catch {
    vaultDelete(row.account); // an older password must not come back in place of this one
    credentialStore[row.state] = 'session';
  }
  row.purgeClearText();
  try { console.warn(`[credentials] OS credential store unavailable (${(reason as Error)?.message ?? String(reason)}); kept: ${credentialStore[row.state]}`); } catch { /* ignore */ }
}

/** The OS store. An empty password deletes the entry. Throws when the store refuses. */
async function writeOsStore(row: PasswordRow, value: string): Promise<void> {
  if (value) await keychain('keychain_set', { account: row.account, secret: value });
  else await keychain('keychain_delete', { account: row.account });
}

/** Writes are serialized per password, so a slow failed write can never land after a newer one. */
const writes = new Map<string, Promise<void>>();
function savePassword(row: PasswordRow, value: string): Promise<void> {
  const next = (writes.get(row.account) ?? Promise.resolve()).then(async () => {
    try {
      await writeOsStore(row, value);
    } catch (e) {
      await keepWithoutOsStore(row, value, e);
      return;
    }
    credentialStore[row.state] = 'normal';
    vaultDelete(row.account);
    row.purgeClearText();
  });
  writes.set(row.account, next);
  return next;
}

/**
 * The password at startup. Order: the encrypted fallback (present only when the LAST save could not reach the OS store,
 * so it is newer than anything there), the OS store, then a clear-text copy an older build left. Whatever the OS store
 * did not already hold is saved again, which moves it into the OS store as soon as that works.
 */
async function loadPassword(row: PasswordRow, legacy: string): Promise<string> {
  if (vaultHas(row.account)) {
    let kept: string | null;
    try {
      kept = await vaultGet(row.account);
    } catch (e) {
      // The key storage did not answer this time. The entry stays for the next start, and an older password from the OS
      // store, or a clear-text one, must not stand in for it.
      credentialStore[row.state] = 'session';
      try { console.warn(`[credentials] encrypted copy not readable now (${(e as Error)?.message ?? String(e)})`); } catch { /* ignore */ }
      row.purgeClearText();
      return '';
    }
    if (kept !== null) {
      try {
        await writeOsStore(row, kept);
        vaultDelete(row.account);
      } catch {
        credentialStore[row.state] = 'encrypted'; // still refused: the entry just read stays as it is
      }
      row.purgeClearText();
      return kept;
    }
    vaultDelete(row.account); // its key is gone: unreadable for good
  }
  let stored: string | null;
  try {
    stored = await keychain<string | null>('keychain_get', { account: row.account });
  } catch (e) {
    if (legacy) await keepWithoutOsStore(row, legacy, e);
    return legacy;
  }
  // ABSENT (null, keyring's NoEntry) is the only state that may migrate. An entry that exists
  // but is EMPTY is a password the user deliberately cleared: treating it as "nothing stored"
  // would resurrect the legacy clear-text copy the clearing was meant to retire.
  if (stored !== null) {
    row.purgeClearText(); // a stale clear-text copy alongside the keychain entry
    return stored;
  }
  if (legacy) await savePassword(row, legacy);
  return legacy;
}

/** The fork coach password. Sync; '' before initCredentials() resolves. */
export function coachPassword(): string {
  return password.value;
}

installCoachPassword40kReader(coachPassword);

// The browser preview has no OS store, so the blob is the only place its fork password can survive a reload and the
// persist path must keep stamping it. In the app this is always '': no clear-text copy is written.
installForkPasswordFallbackReader(() => (inTauri ? '' : password.value));

/** Write-through: the OS store, else the encrypted fallback (Android: memory only). */
export async function setCoachPassword(value: string): Promise<void> {
  if (writeTimer) { clearTimeout(writeTimer); writeTimer = null; } // an older typed value must not land after this one
  password.value = value;
  if (sessionOnly) {
    purgeStoredPassword40k(); // memory only: any clear-text copy goes
    return;
  }
  if (!inTauri) {
    // Browser preview: no OS store exists, so the blob is the only place this can live.
    stampStoredPassword40k(value);
    return;
  }
  await savePassword(FORK_ROW, value);
}

/** v-model target for the settings password inputs; debounced write-through (per-keystroke
 *  keychain writes would be pointless churn). */
export const coachPasswordModel: WritableComputedRef<string> = computed({
  get: () => password.value,
  set: (value) => {
    password.value = value;
    if (writeTimer) clearTimeout(writeTimer);
    writeTimer = setTimeout(() => { writeTimer = null; void setCoachPassword(value); }, 400);
  },
});

/**
 * Write any debounced edit through NOW. The 400ms window is invisible to the user, so every way
 * of LEAVING a password field has to close it: dismissing the dialog and quitting the app both
 * beat the timer, and a lost write looks exactly like "it didn't save" — silently, because the
 * degrade notice only fires on a keychain error, and a timer that never ran raises none.
 * No-op when nothing is pending, so it is safe to call on every close path.
 */
export function flushCoachPassword(): Promise<void> {
  if (!writeTimer) return writes.get(ACCOUNT) ?? Promise.resolve(); // a save already under way still has to finish
  clearTimeout(writeTimer);
  writeTimer = null;
  return setCoachPassword(password.value);
}

// Quit is the one close path with no Vue handler to hang off: the window can go away between the
// last keystroke and the timer. `pagehide` fires on webview teardown where `beforeunload` may not.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', () => { void flushCoachPassword(); void flushFumbblPassword(); });
}

/**
 * Load the password into memory, migrating a legacy clear-text copy on first run:
 * see loadPassword for the order. Idempotent.
 */
export function initCredentials(): Promise<void> {
  if (ready) return ready;
  ready = (async () => {
    await initForkPassword();
    await initFumbblPassword();
    if (inTauri) purgeDamagedPasswordCopies();
    armFumbblWatcher();
  })();
  return ready;
}

async function initForkPassword(): Promise<void> {
  const legacy = takeLegacyPassword40k();
  if (sessionOnly) {
    password.value = legacy; // usable this session; never written back
    purgeStoredPassword40k();
    return;
  }
  if (!inTauri) {
    password.value = legacy;
    return;
  }
  password.value = await loadPassword(FORK_ROW, legacy);
}

/**
 * FUMBBL (official) password (owner 08-19): same doctrine as the fork row. `settings.password` stays the
 * in-memory/v-model field, and settings.ts never writes it to disk in the app, so this row is its only durable home.
 */
async function initFumbblPassword(): Promise<void> {
  if (!inTauri) return; // browser preview: the localStorage blob keeps holding it, as today
  if (sessionOnly) { purgeStoredPassword(); return; } // Android: the in-memory value only, no clear-text copy kept
  settings.password = await loadPassword(FUMBBL_ROW, settings.password); // legacy: captured from the blob at load
}

let fumbblTimer: ReturnType<typeof setTimeout> | null = null;
let fumbblWatcherArmed = false;

/** Armed AFTER init so the keychain hydrate above cannot echo a write back into the keychain. */
function armFumbblWatcher(): void {
  if (fumbblWatcherArmed || !inTauri) return;
  fumbblWatcherArmed = true;
  watch(() => settings.password, (value) => {
    if (fumbblTimer) clearTimeout(fumbblTimer);
    fumbblTimer = setTimeout(() => { fumbblTimer = null; void writeFumbblPassword(value); }, 400);
  }, { flush: 'sync' }); // sync: a flush in the same tick as the edit must see it pending
}

async function writeFumbblPassword(value: string): Promise<void> {
  if (sessionOnly) { purgeStoredPassword(); return; } // Android: memory only (settings.password), never stamped
  await savePassword(FUMBBL_ROW, value);
}

/** Close-path flush for the FUMBBL row; no-op when nothing is pending. */
export function flushFumbblPassword(): Promise<void> {
  if (!fumbblTimer) return writes.get(ACCOUNT_FUMBBL) ?? Promise.resolve();
  clearTimeout(fumbblTimer);
  fumbblTimer = null;
  return writeFumbblPassword(settings.password);
}
