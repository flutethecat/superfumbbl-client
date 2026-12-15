/**
 * AUTH CHALLENGE — the "does this actually work?" check behind the Login Credentials dialog.
 *
 * Owner ask 2026-08-18: "add an auth-challenge button to these windows — I want the user to confirm
 * their info here so we know it works." Only the Super FUMBBL (fork) account has one: config-web's `POST /api/fork/login`
 * proves coach + password. It reuses configWebAuth's own login path, so the pre-hashed payload (`passwordMd5`, never the
 * clear text) and the single held-token slot are shared. FUMBBL needs none: its login is the website's (fumbblLogin.ts).
 */

import { challengeForkCredentials, type AuthTransport, type ForkLoginOutcome } from './configWebAuth';
import { t } from '../i18n';
import { requireForkBaseUrl } from './forkBase';

/** What the dialog renders under the button. */
export type ChallengeState =
  | { kind: 'idle' }
  | { kind: 'checking'; message: string }
  | { kind: 'ok'; message: string }
  | { kind: 'fail'; message: string };

export const IDLE: ChallengeState = { kind: 'idle' };

/** True while a check is in flight — the button binds `:disabled` to this so it can't be spammed. */
export function isChecking(state: ChallengeState): boolean {
  return state.kind === 'checking';
}

// ─── Super FUMBBL (fork) ────────────────────────────────────────────────────────────────────────────

/**
 * Outcome → what the user reads. Split out from the call so the mapping is testable without a
 * transport, and so every wording change is one edit in one place.
 */
export function forkChallengeState(outcome: ForkLoginOutcome): ChallengeState {
  switch (outcome.kind) {
    case 'ok':
      return { kind: 'ok', message: t('login.text.verifiedAsCoachOn', { coach: outcome.coach }) };
    case 'rejected':
      // The server answered and said no. This is the ONLY branch allowed to blame the credential.
      return { kind: 'fail', message: t('login.text.coachNameOrPassword') };
    case 'unsupported':
      return {
        kind: 'fail',
        message: t('login.text.thisServerCanT'),
      };
    case 'unreachable':
      return {
        kind: 'fail',
        message: t('login.text.couldnTReachThe', { detail: outcome.detail }),
      };
  }
}

/**
 * Challenge the fork account. `coach`/`password` come straight from the dialog's own v-model targets
 * — the password one being credentials.ts's keychain-backed model — and are NEVER cleared by this
 * function, whatever the answer: a failed check must leave the user's typing exactly as they left it.
 */
export async function runForkChallenge(
  coach: string,
  password: string,
  transport: AuthTransport,
  baseUrl: string,
): Promise<ChallengeState> {
  const trimmed = coach.trim();
  if (!trimmed) return { kind: 'fail', message: t('login.text.enterACoachName') };
  if (!password) return { kind: 'fail', message: t('login.text.enterAPasswordFirst') };
  try { requireForkBaseUrl(baseUrl); } catch (error) { return { kind: 'fail', message: (error as Error).message }; } // owner 10-31: no fork host
  return forkChallengeState(await challengeForkCredentials({ coach: trimmed, password }, transport, baseUrl));
}

export function forkCheckingMessage(coach: string): string {
  return t('login.text.checkingP0AgainstThe', { p0: coach.trim() });
}
