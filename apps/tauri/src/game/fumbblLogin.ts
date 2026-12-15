/**
 * Owner 2026-12-13: log in to FUMBBL on its website instead of typing the password here. The shell does the work
 * (src-tauri/src/fumbbl_login.rs) and tells the page a coach name, short error codes and one-time game answers; the
 * page never sees a token and never contacts fumbbl.com for this itself (that would break the game sockets: HSTS).
 * Owner 2026-12-14: it is the only FUMBBL login. An older installer cannot do it and has to be updated.
 */
import type { ChallengeAnswerer } from '@fumbbl40k/ffb-protocol';
import { fumbblLogin, fumbblLoginFor, type FumbblLoginInfo } from './fumbblLoginState';
import { clearOfficialRejoinTarget, peekOfficialRejoinTarget, setOfficialRejoinTarget } from './officialRejoinTarget';
import { settings } from './settings';
import { t } from '../i18n';

async function shell<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(command, args);
}

/** The shell's codes in the coach's language (fumbbl_login.rs `code`). */
export function fumbblLoginErrorText(code: string): string {
  switch (code) {
    case 'timeout': return t('login.website.timeout');
    case 'refused': return t('login.website.refused');
    case 'ended':
    case 'not-logged-in': return t('login.website.ended');
    case 'unreachable': return t('login.website.unreachable');
    case 'other-coach': return t('login.website.otherCoach', { coach: fumbblLogin.login?.coachName ?? '?' });
    case 'browser': return t('login.website.browser');
    case 'storage': return t('login.website.storage');
    case 'update': return t('login.website.update');
    default: return t('login.website.failed');
  }
}
export const codeOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Counts logins and log-outs here, so a slower question to the shell cannot undo one. */
let changes = 0;

/** The login is the account now: its exact name. A game of the same coach can still be rejoined. */
function adopt(login: FumbblLoginInfo): void {
  changes += 1;
  fumbblLogin.login = login;
  const kept = peekOfficialRejoinTarget();
  const sameCoach = kept && fumbblLoginFor(kept.coach);
  if (settings.coach !== login.coachName) settings.coach = login.coachName;
  if (kept && sameCoach) setOfficialRejoinTarget(kept);
}

/** Ask the shell who is logged in (no network). Another client window may have logged in or out since. */
export async function refreshFumbblLogin(): Promise<void> {
  const before = changes;
  let login: FumbblLoginInfo | null;
  try {
    login = await shell<FumbblLoginInfo | null>('fumbbl_login_status');
  } catch {
    return; // an older installer, or a browser
  }
  fumbblLogin.supported = true;
  if (before !== changes) return;
  if (login) adopt(login);
  else fumbblLogin.login = null;
}

let attempt = '';

/** Opens the website. `url` is for "Open again"; `done` settles when the login is over: null, or an error text ('' when
 *  it was canceled). */
export async function beginFumbblLogin(): Promise<{ url: string; done: Promise<string | null> }> {
  const begun = await shell<{ attempt: string; url: string }>('fumbbl_login_begin');
  attempt = begun.attempt;
  const done = shell<FumbblLoginInfo>('fumbbl_login_finish', { attempt: begun.attempt }).then(
    (login) => { adopt(login); return null; },
    (error) => (codeOf(error) === 'canceled' ? '' : fumbblLoginErrorText(codeOf(error))),
  );
  return { url: begun.url, done };
}

export function cancelFumbblLogin(): void {
  if (!attempt) return;
  const id = attempt;
  attempt = '';
  void shell('fumbbl_login_cancel', { attempt: id }).catch(() => undefined);
}

/** Forget the login on this computer. Returns an error text when the computer's storage did not let it go. */
export async function logOutOfFumbbl(): Promise<string | null> {
  const loggedIn = !!fumbblLoginFor(settings.coach); // asked first: a refresh during the wait clears the login
  try {
    await shell('fumbbl_login_forget');
  } catch (error) {
    await refreshFumbblLogin();
    return fumbblLoginErrorText(codeOf(error));
  }
  changes += 1;
  // the name came with the login, and there is no field left to change it in
  if (loggedIn) settings.coach = '';
  fumbblLogin.login = null;
  clearOfficialRejoinTarget();
  return null;
}

/** For FUMBBL's own game server only (gameSessionFactory.ts). */
export const fumbblChallengeAnswerer: ChallengeAnswerer = (coach) => {
  const login = fumbblLoginFor(coach);
  return async (challenge) => {
    // Not logged in as far as this window knows: another window may have logged in since.
    if (!login) await refreshFumbblLogin();
    const now = login ?? fumbblLoginFor(coach);
    if (!now) throw new Error(fumbblLoginErrorText(!fumbblLogin.supported ? 'update' : fumbblLogin.login ? 'other-coach' : 'not-logged-in'));
    if (!challenge) throw new Error('The server sent an empty password challenge');
    try {
      return await shell<string>('fumbbl_game_answer', { coach: now.coachName, challenge });
    } catch (error) {
      const code = codeOf(error);
      if (code === 'ended' || code === 'not-logged-in' || code === 'other-coach') await refreshFumbblLogin();
      throw new Error(fumbblLoginErrorText(code));
    }
  };
};
