/**
 * FFB 3.7.0 `injuryModificationChoice` (DialogInjuryModificationChoiceParameter): during a BB2025 injury the server asks
 * ONE coach (dialog `teamId`) which optional armour / injury modification to use, or none. Wire (toJsonValue):
 *   { dialogId, teamId, defenderId, title, message, modifierOptions: [{ skillArray, playerIds, name, text }] }
 * Answer (ClientCommandInjuryModificationChoice): { netCommandId, skillArray } with the picked option's skills exactly
 * as sent, or an empty array to decline. Options stay in the server's order. Everything here is pure.
 */
import { NetCommandId, type GameJson } from '@fumbbl40k/ffb-protocol';
import { $t, data } from '../i18n';

export const INJURY_MODIFICATION_DIALOG = 'injuryModificationChoice';

export interface InjuryModificationOption {
  /** Wire skill names, sent back unchanged. */
  skillArray: string[];
  /** The owner of each skill, same order. */
  playerIds: string[];
  /** "Skill + Skill" as the server labels it. */
  name: string;
  /** What the option does ("Breaks Armour", "Re-roll Injury" ...); '' when the server sent none. */
  text: string;
}
export interface InjuryModificationOffer {
  teamId: string;
  defenderId: string | null;
  title: string;
  message: string;
  options: InjuryModificationOption[];
}

const strings = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry) ? [...value as string[]] : null;

/** The offer, or null when this is not the dialog. An option without skills is left out (sent back it would be a decline);
 *  None always remains, so a payload this client cannot read still leaves the coach an answer. */
export function injuryModificationOffer(dialog: unknown): InjuryModificationOffer | null {
  const dp = dialog as Record<string, unknown> | null | undefined;
  if (dp?.dialogId !== INJURY_MODIFICATION_DIALOG) return null;
  const teamId = dp.teamId == null ? '' : String(dp.teamId);
  if (!teamId) return null;
  const options: InjuryModificationOption[] = [];
  for (const raw of (Array.isArray(dp.modifierOptions) ? dp.modifierOptions : []) as (Record<string, unknown> | null)[]) {
    const skillArray = strings(raw?.skillArray);
    if (!skillArray?.length) continue;
    options.push({
      skillArray,
      playerIds: strings(raw?.playerIds) ?? [],
      name: typeof raw?.name === 'string' && raw.name ? raw.name : skillArray.join(' + '),
      text: typeof raw?.text === 'string' ? raw.text : '',
    });
  }
  return {
    teamId, defenderId: dp.defenderId == null ? null : String(dp.defenderId),
    title: typeof dp.title === 'string' ? dp.title : '', message: typeof dp.message === 'string' ? dp.message : '', options,
  };
}

export function buildInjuryModificationCommand(option: InjuryModificationOption | null): Record<string, unknown> {
  return { netCommandId: NetCommandId.CLIENT_INJURY_MODIFICATION_CHOICE, skillArray: option ? [...option.skillArray] : [] };
}

/** Which roll the dialog modifies, from the server's title; null = a title this client does not know. */
function rollKind(title: unknown): 'armor' | 'injury' | null {
  if (title === 'Modify Armour') return 'armor';
  return title === 'Modify Injury' ? 'injury' : null;
}
/** Server prose this client has no translation for, shown as sent (house spelling "reroll"). */
const serverText = (text: string): string => data(text.replace(/\b(r)e-(roll)/gi, '$1e$2'));

export function injuryModificationTitle(offer: Pick<InjuryModificationOffer, 'title'>): string {
  const kind = rollKind(offer.title);
  if (kind === 'armor') return $t('hud.injuryModification.armourTitle');
  return kind === 'injury' ? $t('hud.injuryModification.injuryTitle') : serverText(offer.title);
}
/** The question. `defender` = the defender's name when the model knows him; without it the server's own line stands. */
export function injuryModificationMessage(offer: Pick<InjuryModificationOffer, 'title' | 'message'>, defender: string | null): string {
  const kind = rollKind(offer.title);
  if (!kind || !defender) return serverText(offer.message);
  return kind === 'armor'
    ? $t('hud.injuryModification.armourMessage', { player: defender })
    : $t('hud.injuryModification.injuryMessage', { player: defender });
}
/** An option's result line (InjuryModificationCombinationService.description); unknown text is shown as sent. */
export function injuryModificationResult(text: string): string {
  switch (text) {
    case 'Breaks Armour': return $t('hud.injuryModification.breaksArmour');
    case 'Armour Holds': return $t('hud.injuryModification.armourHolds');
    case 'Re-roll Armour': return $t('hud.injuryModification.rerollArmour');
    case 'Re-roll Injury': return $t('hud.injuryModification.rerollInjury');
    case 'Stunned': return $t('hud.injuryModification.stunned');
    case 'Knocked Out': return $t('hud.injuryModification.knockedOut');
    case 'Badly Hurt': return $t('hud.text.badlyHurt');
    case 'Casualty': return $t('hud.injuryModification.casualty');
    case 'Placed Prone': return $t('hud.injuryModification.placedProne');
    default: return serverText(text);
  }
}

/** Upstream DialogInjuryModificationChoice keys: 1-9 pick that option, N declines. null = not an answer key. */
export function injuryModificationKeyAnswer(
  event: Pick<KeyboardEvent, 'code' | 'key' | 'repeat' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>, optionCount: number,
): number | 'none' | null {
  if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return null;
  // The N key by its letter; on a non-Latin layout (Cyrillic) by its position.
  if (!event.shiftKey && (event.key.toLowerCase() === 'n' || (event.code === 'KeyN' && !/^[a-z]$/i.test(event.key)))) return 'none';
  // The key must BE the digit: with NumLock off the numpad sends End / arrows / Page keys under the same codes
  // (and AZERTY types its top-row digits with Shift).
  const digit = /^(?:Digit|Numpad)([1-9])$/.exec(event.code)?.[1];
  if (digit !== event.key) return null;
  const index = digit ? Number(digit) - 1 : -1;
  return index >= 0 && index < optionCount ? index : null;
}

/** Every seat but the asked coach (null = spectator / replay) is told who is choosing. Derived from the dialog alone. */
export function injuryModificationWaitingFromGame(g: GameJson, myTeamId: string | null): { title: string; message: string } | null {
  const dp = g.dialogParameter as Record<string, unknown> | null | undefined;
  if (dp?.dialogId !== INJURY_MODIFICATION_DIALOG) return null;
  const teamId = String(dp.teamId ?? '');
  const team = [g.teamHome, g.teamAway].find((t) => String(t?.teamId ?? '') === teamId);
  if (!team || (myTeamId !== null && myTeamId === teamId)) return null;
  const coach = String(team.coach ?? '').trim() || String(team.teamName ?? '').trim() || $t('hud.waiting.subject.theOtherCoach');
  const title = typeof dp.title === 'string' ? dp.title : '';
  return {
    title: injuryModificationTitle({ title }),
    message: rollKind(title) === 'armor' ? $t('hud.injuryModification.waitingArmour', { coach })
      : rollKind(title) === 'injury' ? $t('hud.injuryModification.waitingInjury', { coach })
      : $t('hud.waiting.text.waitingForName', { name: coach }),
  };
}
