import { playerHasSkill, type GameJson } from '@fumbbl40k/ffb-protocol';
import { injuryTypeName } from './casualtyRollProjection';

/**
 * Owner 12-12: "add in a splash popup like we do for team captain ... '<Player> has nowhere to hit and run to!' when
 * there are no valid squares to move to."
 *
 * The server says nothing when it passes Hit and Run over: StepEndBlocking sets `useHitAndRun = false` and goes on. So
 * this repeats its own test (bb2025 and bb2020 StepEndBlocking / StepHitAndRun.findSquares) at the moment it makes it,
 * the frame that clears `defenderId` at the end of the block:
 *  - the player really blocked (a `blockChoice` report) or Stabbed (an `injury` report of type stab) in this activation
 *    and was never offered the move: other special attacks and a block that never happened are not Hit and Run;
 *  - he is still up, has the skill, and is neither rooted nor chomped (then the squares are not the reason);
 *  - no empty square next to him is free of opponents next to IT. `UtilPlayer.findAdjacentPlayers` counts every
 *    opponent there, a Prone or Stunned one too.
 * Every attack starts the evidence again, so a Frenzy second block that Foul Appearance stops says nothing.
 * Multiple Block clears `defenderId` between its targets, so it is left out: silence, never a wrong line.
 */
const HIT_AND_RUN = 'Hit and Run';
const BASE_STANDING = 0x01;
const BASE_MOVING = 0x02;
const PINNED_BITS = 0x00400 | 0x40000; // PlayerState.isPinned: rooted or chomped
const FIELD_WIDTH = 26;
const FIELD_HEIGHT = 15;

/** What the detector needs from the model at the start of a frame (the live model is changed in place). */
export interface HitAndRunBefore { actingId: string | null; defenderId: string | null; action: string; /** he already moved with it in this activation */ used: boolean }
/** The player whose block is still to end, carried from frame to frame (null: none, or he was offered the move). */
export type HitAndRunPending = string | null;

const idOf = (value: unknown): string | null => (value == null || value === '' ? null : String(value));
const isHitAndRun = (skill: unknown): boolean => String(skill ?? '').replace(/[^a-z]/gi, '').toLowerCase() === 'hitandrun';

export function hitAndRunBefore(model: GameJson | null | undefined): HitAndRunBefore | null {
  if (!model) return null;
  return {
    actingId: idOf(model.actingPlayer?.playerId), defenderId: idOf((model as { defenderId?: unknown }).defenderId),
    action: String(model.actingPlayer?.playerAction ?? ''),
    used: (model.actingPlayer?.usedSkills ?? []).some(isHitAndRun),
  };
}

const onField = (x: number, y: number) => x >= 0 && x < FIELD_WIDTH && y >= 0 && y < FIELD_HEIGHT;

/** StepHitAndRun.findSquares: the empty squares next to `playerId` with no opponent next to them. */
export function hitAndRunSquares(model: GameJson, playerId: string): [number, number][] {
  const own = new Set((model.teamAway?.playerArray?.some((p) => p.playerId === playerId) ? model.teamAway : model.teamHome)
    .playerArray.map((p) => String(p.playerId)));
  const occupied = new Map<string, boolean>(); // square -> an opponent stands / lies there
  let from: readonly number[] | null = null;
  for (const data of model.fieldModel?.playerDataArray ?? []) {
    const square = data.playerCoordinate;
    if (!square || !onField(square[0], square[1])) continue;
    if (data.playerId === playerId) from = square;
    const key = `${square[0]},${square[1]}`;
    occupied.set(key, occupied.get(key) === true || !own.has(String(data.playerId)));
  }
  if (!from) return [];
  const around = ([x, y]: readonly number[]): [number, number][] => [-1, 0, 1].flatMap((dx) => [-1, 0, 1]
    .filter((dy) => dx !== 0 || dy !== 0).map((dy): [number, number] => [x! + dx, y! + dy])).filter(([a, b]) => onField(a, b));
  return around(from).filter((square) => !occupied.has(square.join(','))
    && !around(square).some((next) => occupied.get(next.join(',')) === true));
}

/** One applied frame: the player to name (null: none) and the block still to end. */
export function hitAndRunStep(
  before: HitAndRunBefore | null, pending: HitAndRunPending,
  reports: readonly Record<string, unknown>[], after: GameJson | null | undefined,
): { nowhere: { playerId: string; defenderId: string } | null; pending: HitAndRunPending } {
  const none = { nowhere: null, pending: null };
  if (!before?.actingId || !after) return none;
  const playerId = before.actingId;
  const actingAfter = idOf(after.actingPlayer?.playerId);
  let blocked = pending === playerId;
  let defenderId = before.defenderId;
  for (const report of reports) {
    const id = String(report.reportId ?? '');
    if (id === 'foulAppearanceRoll' || id === 'bloodLustRoll' || id === 'block') blocked = false; // a new attack: not made yet
    else if (id === 'blockChoice' || (id === 'injury' && String(report.attackerId ?? '') === playerId && /^stab/i.test(injuryTypeName(report.injuryType)))) {
      blocked = true;
      defenderId = idOf(report.defenderId) ?? defenderId;
    }
    else if (id === 'turnEnd') return none;
  }
  const dialog = (after.dialogParameter ?? null) as Record<string, unknown> | null;
  if (dialog?.dialogId === 'skillUse' && String(dialog.playerId ?? '') === playerId && isHitAndRun(dialog.skill)) return none; // offered
  if (after.turnMode === 'hitAndRun' || reports.some((r) => r.reportId === 'hitAndRun' || (r.reportId === 'skillUse' && isHitAndRun(r.skill)))) return none;
  if (!blocked || before.used) return none;
  // The defender goes when the block is over; `defenderId` also covers one set and cleared inside a single frame.
  const ended = defenderId !== null && idOf((after as { defenderId?: unknown }).defenderId) === null;
  if (!ended) return { nowhere: null, pending: actingAfter === playerId ? playerId : null };
  if (/^(multipleBlock|putridRegurgitation)/i.test(before.action)) return none; // the vomit follow-up replaces the move
  const team = [after.teamHome, after.teamAway].find((t) => t?.playerArray?.some((p) => p.playerId === playerId));
  const player = team?.playerArray.find((p) => p.playerId === playerId);
  const state = Number((after.fieldModel?.playerDataArray?.find((p) => p.playerId === playerId) as { playerState?: unknown } | undefined)?.playerState);
  if (!player || !Number.isFinite(state) || !playerHasSkill(player, HIT_AND_RUN)) return none;
  const base = state & 0xff;
  // He is MOVING until the server lets him go; a frame that also ends his activation has him STANDING.
  if (base !== BASE_MOVING && !(base === BASE_STANDING && actingAfter !== playerId)) return none;
  if (state & PINNED_BITS) return none;
  if (hitAndRunSquares(after, playerId).length) return none;
  return { nowhere: { playerId, defenderId: defenderId! }, pending: null };
}
