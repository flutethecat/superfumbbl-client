/**
 * Owner 2026-12-13: who is logged in to FUMBBL through the website. State only; the actions are in fumbblLogin.ts and
 * everything secret stays in the shell (src-tauri/src/fumbbl_login.rs).
 */
import { reactive, ref } from 'vue';
import { settings } from './settings';

export interface FumbblLoginInfo {
  coachName: string;
  coachId: number;
  /** 'session' = this computer cannot keep the login: it lasts until the app closes */
  kept: 'saved' | 'session';
}

export const fumbblLogin = reactive({
  /** false in an older installer and in a browser: no login is possible, the coach has to update */
  supported: false,
  login: null as FumbblLoginInfo | null,
});

/** The website login, when it is this coach's (FUMBBL names ignore ASCII case). */
export function fumbblLoginFor(coach: string): FumbblLoginInfo | null {
  const lower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return fumbblLogin.login && lower(fumbblLogin.login.coachName) === lower(coach) ? fumbblLogin.login : null;
}

/** Can the stored FUMBBL coach get into a game: only when logged in on the website (owner 2026-12-14). */
export function officialLoginReady(): boolean {
  return !!fumbblLoginFor(settings.coach);
}

/** Counts requests to open the login window; App.vue watches it. */
export const fumbblLoginRequests = ref(0);
export function askForFumbblLogin(): void { fumbblLoginRequests.value += 1; }
