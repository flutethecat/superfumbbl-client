import { injuryModificationWaitingFromGame } from './injuryModificationChoice';
import { blastinChoosingText } from './blastinSecondBeat';
import { playerHasSkill, type GameJson } from '@fumbbl40k/ffb-protocol';
import { interceptors } from '@fumbbl40k/ffb-pitch';
import { actionRollFor, type ActionRollProjection } from './actionRollProjection';
import { PRAYER_TABLE, type PrayerCatalogEntry } from './prayerCatalog';
import { dialogInstanceKey } from './logic/dialogDispatch';
import { staleDialogOutlivedPhase } from './logic/staleDialog';
import { prettySkillName } from './logic/prettySkillName';
import { projectOnTheBallWaiting } from './onTheBallController';
import type { SpectatorCheckpoint } from './replay/spectatorCheckpoint';
import { hmpScatterMarksFrom } from './hmpScatterTrail';
import { bullseyeScatterMarks } from './bullseyeScatter';
import { wireInducementTypes } from './inducementUse';
import { inducementDisplayName } from './useInducementPrompt';
import { $t } from '../i18n';
const normKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const PRAYER_PLAYER_CHOICE_MODES = new Set(['ironman', 'knuckledusters']);
const rulesVersionOf = (g: GameJson): string => normKey(String(
  g.gameOptions?.gameOptionArray?.find((option) => option.gameOptionId === 'rulesVersion')?.gameOptionValue ?? '',
));
export const isPrayerPlayerChoiceMode = (mode: unknown, g: GameJson) => {
  const key = normKey(String(mode ?? ''));
  // BB2025 Blessing is random. The similarly-named BB2020 prayer is coach-selected and still uses this mode.
  return PRAYER_PLAYER_CHOICE_MODES.has(key) || (key === 'blessedstatueofnuffle' && rulesVersionOf(g) !== 'bb2025');
};
export const isIntensiveTrainingMode = (mode: unknown) => normKey(String(mode ?? '')) === 'intensivetraining';
export type InteractivePrayerDialog = {
  kind: 'player' | 'skill';
  instanceKey: string;
  ownerTeamId: string;
  coach: string;
  team: string;
  entry: PrayerCatalogEntry | null;
};

export function interactivePrayerDialog(g: GameJson): InteractivePrayerDialog | null {
  const dp = g.dialogParameter as {
    dialogId?: string; teamId?: string; playerId?: string;
    playerChoiceMode?: string; skillChoiceMode?: string;
  } | null;
  const playerMode = dp?.dialogId === 'playerChoice' && isPrayerPlayerChoiceMode(dp.playerChoiceMode, g);
  const skillMode = dp?.dialogId === 'selectSkill' && isIntensiveTrainingMode(dp.skillChoiceMode);
  if (!playerMode && !skillMode) return null;
  const ownerTeam = playerMode
    ? [g.teamHome, g.teamAway].find((team) => team.teamId === dp!.teamId)
    : [g.teamHome, g.teamAway].find((team) => team.playerArray.some((player) => player.playerId === dp!.playerId));
  if (!ownerTeam?.teamId) return null;
  const modeKey = normKey(String(dp?.playerChoiceMode ?? ''));
  const entry = skillMode ? PRAYER_TABLE[15] ?? null
    : modeKey === 'ironman' ? PRAYER_TABLE[3] ?? null
      : modeKey === 'knuckledusters' ? PRAYER_TABLE[4] ?? null
        : null;
  const instanceKey = dialogInstanceKey(g)
    ?? `${dp!.dialogId}|${dp!.teamId ?? ''}|${dp!.playerId ?? ''}|${dp!.playerChoiceMode ?? dp!.skillChoiceMode ?? ''}`;
  return {
    kind: playerMode ? 'player' : 'skill',
    instanceKey,
    ownerTeamId: ownerTeam.teamId,
    coach: ownerTeam.coach || ownerTeam.teamName || $t('hud.waiting.text.theOpposingCoach'),
    team: ownerTeam.teamName || ownerTeam.coach || 'Team',
    entry,
  };
}

export function passDestinationFromGame(
  g: GameJson | null,
): { square: [number, number]; kind: 'ball' | 'bomb' | 'stunty' } | null {
  if (!g) return null;
  const square = g.passCoordinate;
  if (!Array.isArray(square) || square.length < 2) return null;
  const x = square[0];
  const y = square[1];
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= 26 || y < 0 || y >= 15) return null;
  // Owner 10-19 (g1058, "pass markers after a dumpoff are persisting"): the bb2025 Dump-Off pass never reaches a
  // clearing step - DumpOffBehaviour.java:47-50 only restores the turn mode and nulls throwerId, so passCoordinate (and
  // throwerAction 'dumpOff') stay in the model until a later pass, hand-off, bomb or TTM clears them. The server's own
  // end-of-dump-off signal is that throwerId clear: from then on the coordinate is history, not a destination. Not the
  // turn mode (Astra review): StepIntercept.java:153/177 parks turnMode 'interception' mid-throw with the thrower and
  // destination still set, then restores the old mode. Derived from each received model (no latch), so a resync or a
  // dropped frame cannot strand it.
  if (String((g as { throwerAction?: unknown }).throwerAction ?? '') === 'dumpOff'
    && !String((g as { throwerId?: unknown }).throwerId ?? '')) return null;
  const actions = [
    String((g as { throwerAction?: unknown }).throwerAction ?? ''),
    String((g.actingPlayer as { playerAction?: unknown } | undefined)?.playerAction ?? ''),
  ].map((action) => action.toLowerCase().replace(/[^a-z]/g, ''));
  const kind = actions.some((action) => action.includes('bomb'))
    ? 'bomb'
    : actions.some((action) => action === 'swoop' || action.includes('throwteammate') || action.includes('kickteammate'))
      ? 'stunty'
      : 'ball';
  return { square: [x, y], kind };
}

export function penaltyShootoutPresentation(g: GameJson, payload: Readonly<Record<string, unknown>>) {
  const nums = (value: unknown) => Array.isArray(value) ? value.map(Number) : [];
  const homeRolls = nums(payload.rollsHome);
  const awayRolls = nums(payload.rollsAway);
  const wins = Array.isArray(payload.penaltyWins) ? payload.penaltyWins.map(Boolean) : [];
  const labels = Array.isArray(payload.descriptions) ? payload.descriptions.map(String) : [];
  return {
    rounds: homeRolls.map((home, index) => ({
      home,
      away: awayRolls[index] ?? 0,
      homeWon: !!wins[index],
      label: labels[index] ?? String(index + 1),
    })),
    scoreHome: Number(payload.penaltyScoreHome ?? 0),
    scoreAway: Number(payload.penaltyScoreAway ?? 0),
    homeWins: !!payload.homeTeam,
    homeName: g.teamHome?.teamName ?? 'Home',
    awayName: g.teamAway?.teamName ?? 'Away',
  };
}

export function concedeNoticeFromGame(g: GameJson): { teamName: string; coach: string; side: 'home' | 'away' } | null {
  const gr = g.gameResult as { teamResultHome?: { conceded?: boolean }; teamResultAway?: { conceded?: boolean } } | undefined;
  const side = gr?.teamResultHome?.conceded ? 'home' : gr?.teamResultAway?.conceded ? 'away' : null;
  if (!side) return null;
  const team = side === 'home' ? g.teamHome : g.teamAway;
  return { teamName: team.teamName ?? '', coach: team.coach ?? '', side };
}

export function interceptionWaitFromGame(g: GameJson, rolls: ActionRollProjection, ownedPlayerIds: ReadonlySet<string> = new Set()) {
  const dialog = g.dialogParameter as Record<string, unknown> | null;
  if (dialog?.dialogId !== 'interception') return null;
  const throwerId = String(dialog.throwerId ?? (g as { throwerId?: string | null }).throwerId ?? '');
  const target = g.passCoordinate as [number, number] | null;
  const from = g.fieldModel.playerDataArray.find((d) => d.playerId === throwerId)?.playerCoordinate;
  if (!throwerId || !from || !target) return null;
  const candidates = interceptors(g, throwerId, from, target);
  if (candidates.some((c) => ownedPlayerIds.has(c.playerId))) return null;
  // Owner 09-15: the viewer (passer's coach, spectators) sees WHO may intercept — the same candidate set the
  // chooser is offered (upstream UtilServerCatchScatterThrowIn / interceptors(): every opponent within 1.5 squares
  // of the pass line who may catch), with the interference roll each would need.
  return {
    throwerId, target: [...target] as [number, number], passRoll: actionRollFor(rolls, throwerId)?.pass ?? null,
    candidates: candidates.map((c) => ({ playerId: c.playerId, square: [c.square[0], c.square[1]] as [number, number], roll: c.roll })),
  };
}

/** Owner 11-01: a server-sent player count usable in a waiting line - a positive integer, else null. */
export function usablePlayerCount(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}
/** Owner 11-01: the one rule every "coach is picking players" card shares - the counted line when the server sent a
 *  usable count, else the plain fallback line ("Waiting for <subject>" unless the card names its own). */
export function playerCountLine(
  subject: string, count: unknown, countedKey: string, plainKey = 'hud.waiting.text.waitingForSubject',
): string {
  const n = usablePlayerCount(count);
  return n !== null ? $t(countedKey, { subject, n }) : $t(plainKey, { subject });
}

/** S48: the standing `playerChoice` dialog with mode `charge` belongs to the kicking team; every seat that is NOT that team
 *  (the other coach, spectators, replay) is told who is choosing. Pure read of the model; the choosing seat gets the pick rail instead.
 *  The wire (corpus-charge cmd 43) leaves the answered dialog in the model and only flips the turn mode to blitz, so the notice also ends with `kickoff`. */
export function chargeWaitingFromGame(g: GameJson, myTeamId: string | null): { message: string } | null {
  const dialog = g.dialogParameter as Record<string, unknown> | null;
  if (g.turnMode !== 'kickoff' || dialog?.dialogId !== 'playerChoice' || dialog.playerChoiceMode !== 'charge') return null;
  const teamId = String(dialog.teamId ?? '');
  const team = [g.teamHome, g.teamAway].find((t) => String(t?.teamId ?? '') === teamId);
  if (!team || (myTeamId !== null && myTeamId === teamId)) return null;
  const subject = String(team.coach ?? '').trim() || String(team.teamName ?? '').trim() || $t('hud.waiting.subject.yourOpponent');
  // Owner 11-01: name how many players the coach may pick - the dialog's own maxSelects (server: min(D3+3, eligible)).
  // A dialog without a usable count keeps the plain line.
  return { message: playerCountLine(subject, dialog.maxSelects, 'hud.waiting.text.selectingUpToPlayers') }; // owner 10-07: the red title names the action
}

/** Owner 10-01 (S62): Solid Defence - the kicking coach first PICKS up to D3+3 players (`playerChoice` mode `solidDefence`,
 *  teamId = the kicking team; corpus-soliddefence cmd 41), then RE-SETS them in turn mode `solidDefence` (cmd 42-49; the
 *  answered dialog stays in the model until cmd 51). Every other seat is told who is choosing / repositioning. */
export function solidDefenceWaitingFromGame(
  g: GameJson, myTeamId: string | null, amountByTeam?: ReadonlyMap<string, number> | null,
): { message: string } | null {
  const dialog = g.dialogParameter as Record<string, unknown> | null;
  const pickDialog = dialog?.dialogId === 'playerChoice' && dialog.playerChoiceMode === 'solidDefence';
  const repositioning = g.turnMode === 'solidDefence';
  const picking = !repositioning && g.turnMode === 'kickoff' && pickDialog;
  if (!picking && !repositioning) return null;
  const dialogTeamId = pickDialog ? String(dialog!.teamId ?? '') : '';
  const team = [g.teamHome, g.teamAway].find((t) => String(t?.teamId ?? '') === dialogTeamId) ?? (g.homePlaying ? g.teamHome : g.teamAway);
  const teamId = String(team?.teamId ?? '');
  if (!team || (myTeamId !== null && myTeamId === teamId)) return null;
  const subject = String(team.coach ?? '').trim() || String(team.teamName ?? '').trim() || $t('hud.waiting.subject.yourOpponent');
  // Owner 11-01: name how many players - the dialog's maxSelects (server: min(D3+3, eligible)); while repositioning the
  // answered dialog usually lingers, else the store's latched `solidDefenceRoll.nrOfPlayers` for this team (none on a reconnect).
  if (!repositioning) return { message: playerCountLine(subject, pickDialog ? dialog!.maxSelects : null, 'hud.waiting.text.selectingUpToPlayers') };
  const lingering = pickDialog && String(dialog!.teamId ?? '') === teamId ? usablePlayerCount(dialog!.maxSelects) : null;
  return { message: playerCountLine(subject, lingering ?? amountByTeam?.get(teamId) ?? null,
    'hud.waiting.text.repositioningUpToPlayers', 'hud.waiting.text.waitingForSubjectRepositioning') };
}

/** Owner 10-30 (BB2025 Swarming): StepSwarming sets turn mode `swarming` for the team placing its Swarming players
 *  (kicking team first, then the receiving team with `homePlaying` flipped), so the playing side is the choosing team
 *  on both passes. Every other seat is told who is placing. The amount is the latched D3 of that team's
 *  `swarmingPlayersRoll` report (store-side; a reconnect mid-swarming has none, so the plain line shows). */
export function swarmingWaitingFromGame(
  g: GameJson, myTeamId: string | null, amountByTeam?: ReadonlyMap<string, number> | null,
): { title: string; message: string } | null {
  if (g.turnMode !== 'swarming') return null;
  const team = g.homePlaying ? g.teamHome : g.teamAway;
  const teamId = String(team?.teamId ?? '');
  if (!team || !teamId || (myTeamId !== null && myTeamId === teamId)) return null;
  const subject = String(team.coach ?? '').trim() || String(team.teamName ?? '').trim() || $t('hud.waiting.subject.yourOpponent');
  const amount = amountByTeam?.get(teamId);
  return {
    title: $t('hud.swarming'),
    message: playerCountLine(subject, amount, 'hud.waiting.text.waitingForSubjectSwarming'),
  };
}

/** Owner 11-01 (BB2025 Quick Snap): StepApplyKickoffResult.handleQuickSnap sets turn mode `quickSnap` with the RECEIVING
 *  team as the playing side (corpus-quicksnap commandNr 44: homePlaying flips true with the turn mode, and the frame's
 *  `quickSnapRoll` names that home team) and opens no dialog. Every other seat is told who is moving; the moving seat has
 *  the Quick Snap surface instead. The count is the latched `quickSnapRoll.nrOfPlayers` (D3+3, fixed for the phase;
 *  store-side, so a reconnect mid-phase shows the plain line). */
export function quickSnapWaitingFromGame(
  g: GameJson, myTeamId: string | null, amountByTeam?: ReadonlyMap<string, number> | null,
): { title: string; message: string } | null {
  if (g.turnMode !== 'quickSnap') return null;
  const team = g.homePlaying ? g.teamHome : g.teamAway;
  const teamId = String(team?.teamId ?? '');
  if (!team || !teamId || (myTeamId !== null && myTeamId === teamId)) return null;
  const subject = String(team.coach ?? '').trim() || String(team.teamName ?? '').trim() || $t('hud.waiting.subject.yourOpponent');
  return { title: $t('hud.quickSnap'), message: playerCountLine(subject, amountByTeam?.get(teamId), 'hud.waiting.text.movingUpToPlayers') };
}

/** Owner 09-30 (S57): the standing `touchback` dialog (turn mode `touchback`, corpus-block-hatred cmd 41-42) is answered by the
 *  RECEIVING coach - the side NOT playing (upstream DialogTouchbackHandler:25, StepApplyKickoffResult skips the flip) - who
 *  nominates the player who takes the ball. Every other seat is told who is choosing. The dialog carries no teamId. */
export function touchbackWaitingFromGame(g: GameJson, myTeamId: string | null): { message: string } | null {
  const dialog = g.dialogParameter as Record<string, unknown> | null;
  if (dialog?.dialogId !== 'touchback') return null;
  const team = g.homePlaying ? g.teamAway : g.teamHome;
  const teamId = String(team?.teamId ?? '');
  if (!team || (myTeamId !== null && myTeamId === teamId)) return null;
  const subject = String(team.coach ?? '').trim() || String(team.teamName ?? '').trim() || $t('hud.waiting.subject.yourOpponent');
  return { message: $t('hud.waiting.text.waitingForSubject', { subject }) }; // owner 10-07 copy
}

/** Owner 10-01 (S91): "Your opponent is choosing the kick-off destination". Turn mode `kickoff` opens the kick: the
 *  KICKING coach (the playing side - the store's own `myKick = homePlaying === iAmHome`) aims, and the ball has no
 *  coordinate until the kick lands (corpus-block-hatred cmd 36 -> 37 sets ballCoordinate + kickoffScatter; every
 *  recorded kickoff opens with ballCoordinate null). Later `kickoff` frames (Charge / Solid Defence choices) carry
 *  the ball, so they never show this. A live dialog means the kicker is answering something else (an inducement);
 *  a leftover `setupError` is informational and does not count, nor does a Dwarfen Wisdom offer the server left
 *  behind on a decline (g1104) - see staleDialogOutlivedPhase. Every seat but the kicker is told. */
export function kickoffWaitingFromGame(g: GameJson, myTeamId: string | null): { message: string } | null {
  if (g.turnMode !== 'kickoff') return null;
  const ball = (g.fieldModel as { ballCoordinate?: unknown } | undefined)?.ballCoordinate;
  if (ball != null) return null;
  const dialog = g.dialogParameter as Record<string, unknown> | null;
  if (dialog && !staleDialogOutlivedPhase(String(dialog.dialogId ?? ''), g.turnMode, g)) return null;
  const team = g.homePlaying ? g.teamHome : g.teamAway;
  const teamId = String(team?.teamId ?? '');
  if (!team || (myTeamId !== null && myTeamId === teamId)) return null;
  const subject = myTeamId !== null ? $t('hud.waiting.subject.yourOpponent') : (String(team.coach ?? '').trim() || String(team.teamName ?? '').trim() || $t('hud.waiting.subject.theKickingCoach'));
  return { message: $t('hud.waiting.text.waitingForSubject', { subject }) }; // owner 10-07 copy
}

/** Owner 10-02 (S99): Pick-Me-Up - the standing `playerChoice` dialog with mode `pickMeUp` (wire g1919953 cmd 1278:
 *  teamId = the team whose prone players may stand, answered by that coach) - every other seat is told who is choosing. */
export function pickMeUpWaitingFromGame(g: GameJson, myTeamId: string | null): { message: string } | null {
  const dialog = g.dialogParameter as Record<string, unknown> | null;
  if (dialog?.dialogId !== 'playerChoice' || dialog.playerChoiceMode !== 'pickMeUp') return null;
  const teamId = String(dialog.teamId ?? '');
  const team = [g.teamHome, g.teamAway].find((t) => String(t?.teamId ?? '') === teamId);
  if (!team || (myTeamId !== null && myTeamId === teamId)) return null;
  const subject = myTeamId !== null ? $t('hud.waiting.subject.yourOpponent') : (String(team.coach ?? '').trim() || String(team.teamName ?? '').trim() || $t('hud.waiting.subject.theOtherCoach'));
  // Owner 11-01: the dialog's maxSelects (server: the number of eligible prone players); plain line without one.
  return { message: playerCountLine(subject, dialog.maxSelects, 'hud.waiting.text.selectingUpToPlayers') };
}

/** Owner g1957941 (1.0.296): BB2025 Getting Even - the server's `selectKeyword` dialog (playerId = the casualtied player,
 *  keywordChoiceMode GETTING_EVEN) is answered by that player's coach, who picks the keyword to hate. Every other seat
 *  (the opponent, spectators, replay) is told who is choosing; the owning seat sees the keyword card instead. Derived
 *  from the published dialog each frame - no latch, never an answer. */
export function keywordWaitingFromGame(g: GameJson, myTeamId: string | null): { title: string; message: string } | null {
  const dialog = g.dialogParameter as Record<string, unknown> | null;
  if (dialog?.dialogId !== 'selectKeyword' || dialog.playerId == null || dialog.playerId === '') return null;
  const playerId = String(dialog.playerId);
  const team = [g.teamHome, g.teamAway].find((t) => t?.playerArray?.some((pl) => String(pl.playerId) === playerId));
  if (!team || (myTeamId !== null && myTeamId === String(team.teamId ?? ''))) return null;
  const player = team.playerArray.find((pl) => String(pl.playerId) === playerId);
  const coach = String(team.coach ?? '').trim() || String(team.teamName ?? '').trim() || $t('hud.waiting.subject.theOtherCoach');
  const playerName = String(player?.playerName ?? '').trim() || playerId;
  const gettingEven = String(dialog.keywordChoiceMode ?? '').toUpperCase() === 'GETTING_EVEN';
  return gettingEven
    ? { title: $t('hud.gettingEven'), message: $t('hud.waiting.text.choosingHatred', { coach, player: playerName }) }
    : { title: $t('hud.keyword'), message: $t('hud.waiting.text.choosingKeyword', { coach, player: playerName }) };
}

/** Bretonnian Pastries lane (10-23): an upstream `useInducement` dialog aimed at a named player (DialogUseInducementParameter
 *  teamId + playerId: Pastries on a Knocked-out player, Igor on a dead one) is answered by that team's coach; every other
 *  seat (the other coach, spectators, replay) is told who is deciding. The title names the inducement when one type is
 *  offered. Player-less offers (the Wizard's between-turn window) stay silent, as before. */
export function useInducementWaitingFromGame(g: GameJson, myTeamId: string | null): { title: string; message: string } | null {
  const dialog = g.dialogParameter as Record<string, unknown> | null;
  if (dialog?.dialogId !== 'useInducement' || dialog.playerId == null || dialog.playerId === '') return null;
  const teamId = String(dialog.teamId ?? '');
  const team = [g.teamHome, g.teamAway].find((t) => String(t?.teamId ?? '') === teamId);
  if (!team || (myTeamId !== null && myTeamId === teamId)) return null;
  const types = wireInducementTypes(dialog.inducementTypeArray);
  const title = types.length === 1 ? inducementDisplayName(types[0]!) : $t('cards.inducementsPhase.blades.inducements');
  const subject = myTeamId !== null ? $t('hud.waiting.subject.yourOpponent') : (String(team.coach ?? '').trim() || String(team.teamName ?? '').trim() || $t('hud.waiting.subject.theOtherCoach'));
  return { title, message: $t('hud.waiting.text.waitingForSubject', { subject }) };
}

/** Owner 10-05: "Waiting for <Coach> to choose a push direction" for every seat but the choosing coach - while the
 *  server has more than one open pushback square out. The chooser is the Side Step defender's coach on the first
 *  link when the pushed player carries Side Step, else the attacking coach (a chain push stays theirs). On a coach's
 *  seat an open square with homeChoice=true means the pick is MINE (no notice). */
export function pushWaitingFromGame(g: GameJson, myTeamId: string | null): { message: string } | null {
  const squares = (g.fieldModel?.pushbackSquareArray ?? []) as { coordinate?: [number, number] | null; locked?: boolean; selected?: boolean; homeChoice?: boolean }[];
  const open = squares.filter((sq) => !sq.locked && !sq.selected && Array.isArray(sq.coordinate)
    && sq.coordinate[0] >= 0 && sq.coordinate[0] < 26 && sq.coordinate[1] >= 0 && sq.coordinate[1] < 15);
  if (open.length < 2) return null;
  if (myTeamId !== null && open.some((sq) => sq.homeChoice === true)) return null;
  const teams = [g.teamHome, g.teamAway] as ({ teamId?: string; coach?: string; teamName?: string; playerArray?: { playerId: string }[] } | undefined)[];
  const teamOf = (playerId: string) => (playerId ? teams.find((t) => t?.playerArray?.some((p) => p.playerId === playerId)) : undefined);
  const actingId = String((g.actingPlayer as { playerId?: string | null } | undefined)?.playerId ?? '');
  const defenderId = String((g as { defenderId?: string | null }).defenderId ?? '');
  const defender = defenderId ? teams.map((t) => t?.playerArray?.find((p) => p.playerId === defenderId)).find(Boolean) : undefined;
  const firstLink = !squares.some((sq) => sq.locked);
  const chooser = firstLink && defender && playerHasSkill(defender as never, 'Side Step') ? teamOf(defenderId) : teamOf(actingId);
  if (!chooser) return null;
  if (myTeamId !== null && String(chooser.teamId ?? '') === myTeamId) return null;
  const name = String(chooser.coach ?? '').trim() || String(chooser.teamName ?? '').trim() || 'the other coach';
  return { message: $t('hud.waiting.text.waitingForName', { name }) }; // owner 10-07: "Push / Waiting for Elyod is sufficient"
}

/** Owner 10-07: "<Coach> is deciding whether to reroll" for a failed PASS or CATCH (a scattered / bouncing ball's
 *  catch included). Dodge / rush / pickup dice are held on the pitch with their marker while the reroll offer is
 *  open, but pass and catch rolls show through the pass/catch pill, which gives the watching seat nothing - so the
 *  other coach's open reroll dialog for one of those surfaces as a waiting notice. `myTeamId` = the local coach's
 *  team (null = spectator); the deciding coach's own seat never shows it (their prompt is up instead). */
export function reRollWaitingFromGame(g: GameJson, myTeamId: string | null): { message: string } | null {
  const dp = g.dialogParameter as { dialogId?: unknown; playerId?: unknown; reRolledAction?: unknown } | null | undefined;
  const dialogId = String(dp?.dialogId ?? '').toLowerCase().replace(/[^a-z]/g, '');
  const modifierChoice = dialogId === 'rerollmodifierchoice'; // S36 Sol r1 #3 (DialogReRollModifierChoiceHandler:29-45)
  if (dialogId !== 'reroll' && dialogId !== 'rerollproperties' && !modifierChoice) return null;
  // The wire carries "Catch" for every catch (scatter / bounce included) but the PASS action as the FQ skill class
  // `com.fumbbl.ffb.skill.common.Pass` (Astra 10-07) - match the last dotted segment.
  const action = String(dp?.reRolledAction ?? '').toLowerCase().split('.').pop() ?? '';
  // S36: on reRollModifierChoice the interception is decided by the OTHER team's coach, with no die held on the pitch.
  if (!(modifierChoice ? /^(pass|catch|interception)$/ : /^(pass|catch)$/).test(action)) return null;
  const playerId = String(dp?.playerId ?? '');
  if (!playerId) return null;
  const teams = [g.teamHome, g.teamAway] as ({ teamId?: string; coach?: string; teamName?: string; playerArray?: { playerId: string }[] } | undefined)[];
  const team = teams.find((t) => t?.playerArray?.some((pl) => pl.playerId === playerId));
  if (!team) return null;
  if (myTeamId !== null && String(team.teamId ?? '') === myTeamId) return null;
  const name = String(team.coach ?? '').trim() || String(team.teamName ?? '').trim() || $t('hud.waiting.name.theOtherCoach');
  return { message: $t('hud.waiting.text.waitingForName', { name }) }; // owner 10-07 copy (the title reads Reroll)
}

/** A playerChoice dialog serialises PLAYER_IDS (no singular playerId): the shadower is the first entry — the same
 *  fallback the live applier uses (store: dp.playerId ?? dp.playerIds[0]). */
function shadowingPlayerId(dialog: Record<string, unknown> | null): string | null {
  if (!dialog) return null;
  if (typeof dialog.playerId === 'string' && dialog.playerId) return dialog.playerId;
  const ids = dialog.playerIds;
  return Array.isArray(ids) && typeof ids[0] === 'string' && ids[0] ? ids[0] : null;
}
/** Closed passive content projection. All inputs belong to one checkpoint; no live
 * caches, player capabilities, animation counters or dismissal state are consulted. */
export function passiveSpectatorProjection(checkpoint: SpectatorCheckpoint) {
  const g = checkpoint.model;
  const p = checkpoint.durableProjection;
  const dialog = g.dialogParameter as Record<string, unknown> | null;
  const offered = p.pendingDecision?.state === 'offered';
  const prayer = offered ? interactivePrayerDialog(g) : null;
  const usingCard = p.skillDecision.current?.using ? p.skillDecision.current : null;
  const skill = offered && dialog?.dialogId === 'skillUse' ? {
    playerId: String(dialog.playerId ?? ''), skill: String(dialog.skill ?? ''),
    label: prettySkillName(String(dialog.skill ?? '')), minimumRoll: Number(dialog.minimumRoll ?? 0),
    ...(p.skillDecision.current?.details ?? {}),
  } : usingCard ? { // owner 09-15: "<Coach> is using <Skill>" while the follow-up choice (push square) is open
    playerId: usingCard.playerId, skill: usingCard.skill, label: prettySkillName(usingCard.skill), minimumRoll: 0, using: true,
  } : null;
  const shadowTeam = offered && dialog?.dialogId === 'playerChoice' && dialog.playerChoiceMode === 'shadowing'
    ? [g.teamHome, g.teamAway].find((team) => team.teamId === dialog.teamId) : null;
  const followupTeam = offered && dialog?.dialogId === 'followupChoice'
    ? [g.teamHome, g.teamAway].find((team) => team.playerArray.some((player) => player.playerId === g.actingPlayer?.playerId)) : null;
  const followupWaiting = offered && dialog?.dialogId === 'followupChoice'
    ? (followupTeam?.coach || followupTeam?.teamName || $t('hud.waiting.followupWaiting.theBlockingCoach')) + ' is deciding whether to follow up' : null;
  // S46: the Blastin' second beat carries no dialog; the waiting line names the choosing coach and parks on the shooter.
  const blastinWaiting = blastinChoosingText(g);
  return {
    passDestination: passDestinationFromGame(g),
    // owner 09-28 (S16): Hail Mary scatter squares; FFB 3.6.0: the Bullseye target / would-be landing and scatter start
    hmpScatterMarks: hmpScatterMarksFrom(p.skillDecision.hmpTrail) ?? bullseyeScatterMarks(g),
    interceptWait: offered ? interceptionWaitFromGame(g, p.actionRolls) : null,
    prayerChoiceWait: prayer ? { coach: prayer.coach, instanceKey: prayer.instanceKey } : null,
    skillChoice: skill,
    opponentReviewingDice: !!(g as Record<string, unknown>).waitingForOpponent && !!p.blockCard && !!dialog?.choosingTeamId,
    opponentChoicePending: shadowTeam ? (shadowTeam.coach || shadowTeam.teamName || 'Opponent') + ' is deciding whether to use Shadowing' : followupWaiting ?? blastinWaiting,
    // Owner 09-14: the pending pill parks at this player's token (the blocker for a follow-up decision, the named
    // shadower for Shadowing); without it the review-to-live HUD fell back to the top-centre band.
    opponentChoicePendingPlayerId: shadowTeam ? shadowingPlayerId(dialog)
      : followupWaiting || blastinWaiting ? String(g.actingPlayer?.playerId ?? '') || null : null,
    // Existing On-the-Ball copy is opponent-player-only; spectators have no owned reaction turn.
    chargeWaiting: chargeWaitingFromGame(g, null),
    touchbackWaiting: touchbackWaitingFromGame(g, null),
    kickoffWaiting: kickoffWaitingFromGame(g, null),
    solidDefenceWaiting: solidDefenceWaitingFromGame(g, null),
    swarmingWaiting: swarmingWaitingFromGame(g, null), // no report latch in a closed checkpoint projection: the store HUD adds it
    quickSnapWaiting: quickSnapWaitingFromGame(g, null), // likewise: the store HUD adds the latched roll
    pickMeUpWaiting: pickMeUpWaitingFromGame(g, null),
    pushWaiting: pushWaitingFromGame(g, null),
    reRollWaiting: reRollWaitingFromGame(g, null),
    injuryModificationWaiting: offered ? injuryModificationWaitingFromGame(g, null) : null,
    useInducementWaiting: useInducementWaitingFromGame(g, null),
    keywordWaiting: keywordWaitingFromGame(g, null),
    onTheBallWaiting: projectOnTheBallWaiting({ audience: 'spectator', turnMode: String(g.turnMode ?? ''), homePlaying: !!g.homePlaying, teamHome: g.teamHome, teamAway: g.teamAway }),
    penaltyShootout: p.endGame.dialog?.id === 'penaltyShootout' ? penaltyShootoutPresentation(g, p.endGame.dialog.payload ?? {}) : null,
    concedeNotice: concedeNoticeFromGame(g),
    endGameSettled: p.endGame.finalPresentationReady,
  };
}
