import type { GameJson } from '@fumbbl40k/ffb-protocol';
import type { HmpScatterMarks, HmpSquare } from './hmpScatterTrail';

/**
 * FFB 3.6.0 Bullseye (upstream bb2025 StepInitScatterPlayer / StepSwoop, 3d4a1f1db .. 93d2af347). The thrower's coach
 * is asked with a plain `skillUse` dialog:
 *  A  `skillUse: "reduceTtmScatter"` before the first scatter of a superb throw, with one MoveSquare on the target;
 *  B  `skillUse: "reRollDirection"` after each scatter roll until Bullseye is used, with `messageArray`
 *     ["This is scatter n of 2|3.", ("The player would land out of bounds!")], `playerCoordinate` = the square the
 *     player scatters FROM and one MoveSquare on the would-be landing (none when it is out of bounds);
 *  C  a Swoop dialog with `modifyingSkill: "Bullseye"` (answered by the three-way card; its text is the messageArray).
 * This module reads those fields only (server-derived law): it predicts no roll, no landing and sends nothing.
 */
export type BullseyeSkillUse = 'reduceTtmScatter' | 'reRollDirection';

const norm = (value: unknown): string => {
  const raw = value && typeof value === 'object' && 'name' in value ? (value as { name: unknown }).name : value;
  return String(raw ?? '').toLowerCase().replace(/[^a-z]/g, '');
};

/** The Bullseye skillUse of a live dialog (A or B), else null. */
export function bullseyeSkillUseOf(dialog: Readonly<Record<string, unknown>> | null | undefined): BullseyeSkillUse | null {
  if (!dialog || dialog.dialogId !== 'skillUse' || norm(dialog.skill) !== 'bullseye') return null;
  return dialog.skillUse === 'reduceTtmScatter' || dialog.skillUse === 'reRollDirection' ? dialog.skillUse : null;
}

/** A Bullseye reroll offer (B): the scatter reported in the same frame is partial, the player has not landed. */
export function isBullseyeScatterPause(dialog: Readonly<Record<string, unknown>> | null | undefined): boolean {
  return bullseyeSkillUseOf(dialog) === 'reRollDirection';
}

function square(raw: unknown): HmpSquare | null {
  if (Array.isArray(raw) && raw.length >= 2 && Number.isInteger(raw[0]) && Number.isInteger(raw[1])) return [raw[0], raw[1]];
  if (raw && typeof raw === 'object' && Number.isInteger((raw as { x?: unknown }).x) && Number.isInteger((raw as { y?: unknown }).y)) {
    return [(raw as { x: number }).x, (raw as { y: number }).y];
  }
  return null;
}

/** "This is scatter n of m." (StepInitScatterPlayer.offerScatterReRoll), read from the server's own line. */
export function bullseyeScatterOrdinal(dialog: Readonly<Record<string, unknown>> | null | undefined): { ordinal: number; of: number } | null {
  const lines = Array.isArray(dialog?.messageArray) ? (dialog!.messageArray as unknown[]) : [];
  for (const line of lines) {
    const match = typeof line === 'string' ? /scatter\s+(\d+)\s+of\s+(\d+)/i.exec(line) : null;
    if (match) return { ordinal: Number(match[1]), of: Number(match[2]) };
  }
  return null;
}

/** The pitch marks for a live Bullseye dialog: the server's MoveSquare (A: the target; B: the would-be landing, absent
 *  when out of bounds), B's scatter start (`playerCoordinate`, where upstream draws the thrown player while deciding),
 *  and the throw's target as the aim. Null when no Bullseye dialog is up. */
export function bullseyeScatterMarks(game: GameJson | null | undefined): HmpScatterMarks | null {
  const dialog = game?.dialogParameter as Record<string, unknown> | null | undefined;
  const use = bullseyeSkillUseOf(dialog);
  if (!game || !use) return null;
  const moveSquares = ((game.fieldModel as { moveSquareArray?: { coordinate?: unknown }[] } | undefined)?.moveSquareArray ?? [])
    .map((entry) => square(entry?.coordinate)).filter((s): s is HmpSquare => !!s);
  const marked = moveSquares.length === 1 ? moveSquares[0]! : null;
  const origin = use === 'reRollDirection' ? square(dialog!.playerCoordinate) : null;
  const aim = square((game as { passCoordinate?: unknown }).passCoordinate) ?? (use === 'reduceTtmScatter' ? marked : origin);
  if (!aim) return null;
  const ordinal = use === 'reRollDirection' ? bullseyeScatterOrdinal(dialog)?.ordinal ?? 0 : 0;
  return { aim, steps: [], decision: { ordinal, square: marked }, final: false, ...(origin ? { origin } : {}) };
}

const TEAM_MATE_THROW_ACTIONS = new Set(['throwteammate', 'throwteammatemove', 'kickteammate', 'kickteammatemove']);

/** Dialog C's Bullseye belongs to the THROWER, not the thrown player the dialog names. Upstream StepSwoop asks while
 *  the thrower is still the acting player (findBullseye reads `game.getActingPlayer()`), so the thrower is the acting
 *  player of a Throw / Kick Team-Mate action, other than the thrown player, on the thrown player's team. Anything
 *  else (no acting player, another action, an unknown player, another team) is null: the caller keeps its current
 *  presentation rather than guessing. */
export function teamMateThrowerId(game: GameJson | null | undefined, thrownPlayerId: string | null | undefined): string | null {
  const acting = game?.actingPlayer as { playerId?: string | null; playerAction?: string | null } | undefined;
  const throwerId = String(acting?.playerId ?? '');
  const thrownId = String(thrownPlayerId ?? '');
  if (!game || !throwerId || !thrownId || throwerId === thrownId) return null;
  if (!TEAM_MATE_THROW_ACTIONS.has(norm(acting?.playerAction))) return null;
  for (const team of [game.teamHome, game.teamAway]) {
    const ids = new Set((team?.playerArray ?? []).map((p) => p.playerId));
    if (ids.has(throwerId)) return ids.has(thrownId) ? throwerId : null;
  }
  return null;
}
