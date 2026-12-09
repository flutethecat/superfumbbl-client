import { isMobile } from '../platform';

/** The browser build's and Android's account token: session memory only. Android has no secure store yet (the shell's
 *  save_account_session refuses there), so the token lives until sign-out or until the app is closed, and the coach
 *  signs in again on the next launch - never a weaker on-disk copy (owner 11-12). */
let memorySession = '';

function inTauri(): boolean {
  return typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);
}

/** True where the token is held in memory only (browser preview, Android). */
function memoryOnly(): boolean {
  return !inTauri() || isMobile;
}

export async function saveAccountSession(token: string): Promise<void> {
  if (memoryOnly()) {
    memorySession = token;
    return;
  }
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('save_account_session', { token });
}

export async function loadAccountSession(): Promise<string> {
  if (memoryOnly()) return memorySession;
  const { invoke } = await import('@tauri-apps/api/core');
  return ((await invoke('load_account_session')) as string | null) ?? '';
}

export async function clearAccountSession(): Promise<void> {
  memorySession = '';
  if (memoryOnly()) return;
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('clear_account_session');
}
