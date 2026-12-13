/**
 * Encrypted fallback for saved passwords (owner 12-13: "B yes, encrypt it").
 *
 * The operating system's credential store is where a password belongs. When that store refuses (a Linux desktop with no
 * keyring running, say), credentials.ts keeps the password here instead: AES-256-GCM, a fresh IV for every save, the
 * account name bound in as associated data. Clear text is never written. If this cannot work either, the caller keeps
 * the password in memory only.
 *
 * What this protects: the password cannot be read by opening the settings or local data files. What it does not: the
 * key is on the same computer (IndexedDB, apart from the encrypted text in localStorage), so a program running as the
 * same user could find both. That is the limit of any store without help from the operating system.
 */

export const VAULT_STORAGE_KEY = 'fumbbl40k.credentials.enc';
const DB_NAME = 'sf-credential-vault';
const STORE = 'keys';
const KEY_ID = 'v1';

/** Where the 32 key bytes live. `keep` stores `candidate` only if no key exists and returns the key that won, so two
 *  windows starting at once end up with the same one. */
export interface VaultKeyStore {
  load(): Promise<Uint8Array | null>;
  keep(candidate: Uint8Array): Promise<Uint8Array>;
}

/** The app waits for saved passwords before it opens, so a storage engine that never answers must not hold it. */
const KEY_TIMEOUT_MS = 3_000;
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('credential vault: no answer from storage')), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function indexedDbKeyStore(): VaultKeyStore {
  const open = () => new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore(STORE); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('credential vault: open failed'));
    request.onblocked = () => reject(new Error('credential vault: open blocked'));
  });
  const run = (candidate: Uint8Array | null) => within(KEY_TIMEOUT_MS, access(candidate));
  const access = async (candidate: Uint8Array | null): Promise<Uint8Array | null> => {
    const db = await open();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, candidate ? 'readwrite' : 'readonly');
        const keys = tx.objectStore(STORE);
        let result: Uint8Array | null = null;
        const read = keys.get(KEY_ID);
        read.onsuccess = () => {
          if (read.result instanceof Uint8Array && read.result.length === 32) result = read.result;
          else if (candidate) { keys.put(candidate, KEY_ID); result = candidate; }
        };
        tx.oncomplete = () => resolve(result); // the key counts only once it is committed
        tx.onerror = () => reject(tx.error ?? new Error('credential vault: key access failed'));
        tx.onabort = () => reject(tx.error ?? new Error('credential vault: key access aborted'));
      });
    } finally {
      db.close();
    }
  };
  return { load: () => run(null), keep: async (candidate) => (await run(candidate))! };
}

let keyStore: VaultKeyStore | null = null;
/** Test seam (the test runtime has no IndexedDB). */
export function setVaultKeyStoreForTests(store: VaultKeyStore | null): void { keyStore = store; }
function keys(): VaultKeyStore { return keyStore ??= indexedDbKeyStore(); }

type Entries = Record<string, { iv: string; data: string }>;

function entries(): Entries {
  const raw = localStorage.getItem(VAULT_STORAGE_KEY);
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Entries : {};
  } catch {
    return {};
  }
}

function writeEntries(next: Entries): void {
  if (Object.keys(next).length) localStorage.setItem(VAULT_STORAGE_KEY, JSON.stringify(next));
  else localStorage.removeItem(VAULT_STORAGE_KEY);
}

const toBase64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

const importKey = (raw: Uint8Array): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', new Uint8Array(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);
const gcm = (account: string, iv: Uint8Array<ArrayBuffer>): AesGcmParams =>
  ({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(account) });

/** True when an entry exists for the account, whether or not it can still be read. */
export function vaultHas(account: string): boolean {
  try { return account in entries(); } catch { return false; }
}

/** The saved password, or null when there is none or it can never be decrypted again (its key is gone or different).
 *  THROWS when the key storage did not answer: the entry may be fine, so the caller must leave it alone. */
export async function vaultGet(account: string): Promise<string | null> {
  const entry = entries()[account];
  if (!entry) return null;
  const raw = await keys().load();
  if (!raw) return null;
  try {
    const clear = await crypto.subtle.decrypt(gcm(account, fromBase64(entry.iv)), await importKey(raw), fromBase64(entry.data));
    return new TextDecoder().decode(clear);
  } catch {
    return null;
  }
}

/** Encrypt and save. An empty password is saved too: it records that the coach cleared it. Throws when it cannot. */
export async function vaultSet(account: string, secret: string): Promise<void> {
  const key = await importKey(await keys().load() ?? await keys().keep(crypto.getRandomValues(new Uint8Array(32))));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt(gcm(account, iv), key, new TextEncoder().encode(secret)));
  writeEntries({ ...entries(), [account]: { iv: toBase64(iv), data: toBase64(data) } });
}

/** Forget the account's entry (the operating system's store holds it now). Never throws. */
export function vaultDelete(account: string): void {
  try {
    const next = entries();
    if (!(account in next)) return;
    delete next[account];
    writeEntries(next);
  } catch { /* nothing readable to remove */ }
}
