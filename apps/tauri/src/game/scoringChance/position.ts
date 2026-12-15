// Reads the shown game into the plain position the scoring-chance engine works on. Read only.
import { effectiveStat, playerSkillNames, playerSkillValue, type GameJson } from '@fumbbl40k/ffb-protocol';
import type { EnginePosition } from './engine';

const BASE = ['unknown', 'standing', 'moving', 'prone', 'stunned', 'ko', 'bh', 'si', 'rip', 'reserve', 'missing', 'falling', 'blocked'];
const ACTIVE = 0x100;
const onPitch = (c: unknown): c is [number, number] =>
  Array.isArray(c) && Number.isInteger(c[0]) && Number.isInteger(c[1]) && c[0] >= 0 && c[0] <= 25 && c[1] >= 0 && c[1] <= 14;
/** Neon r2: only these base states stand or lie on the pitch; any other (KO box, casualties, reserves, sent off, unknown) is
 *  left out, whatever square the server last gave him. */
const ON_PITCH = new Set(['standing', 'moving', 'prone', 'stunned', 'falling', 'blocked']);

/** Who may see the number. Anything unknown means no. */
export interface ScoringChanceViewer {
  enabled: boolean;
  mode: 'spectate' | 'play' | 'replay';
  /** This client holds a seat in a game. */
  playing: boolean;
  /** Every coach name this client is signed in or watching as. */
  names: readonly (string | null | undefined)[];
  /** The name the live game's server knows this spectator by; null when not known. */
  watchingAs: string | null;
  /** The replay on screen is of a game that has ended. */
  finishedReplay: boolean;
}

/**
 * Owner 12-14: nobody who is in a game may ever get this number. A seat in any game bars it, and so does being one of the two
 * coaches of the live game on screen (a coach could otherwise watch his own match). A live game whose coaches or viewer are
 * not known is barred too, and so is the replay of a game that has not ended: a coach could open his own match that way.
 */
export function mayShowScoringChance(viewer: ScoringChanceViewer, game: Pick<GameJson, 'teamHome' | 'teamAway'> | null): boolean {
  if (!viewer.enabled || viewer.playing || viewer.mode === 'play' || !game) return false;
  if (viewer.mode === 'replay') return viewer.finishedReplay;
  if (viewer.mode !== 'spectate') return false;
  const plain = (s: unknown) => String(s ?? '').trim().toLowerCase();
  const coaches = [plain((game.teamHome as { coach?: unknown })?.coach), plain((game.teamAway as { coach?: unknown })?.coach)];
  if (coaches.some((c) => !c) || !plain(viewer.watchingAs)) return false;
  // Neon r1: the viewer must be one of this client's own signed-in names (never a stand-in such as a dev fallback account).
  if (!viewer.names.some((n) => plain(n) && plain(n) === plain(viewer.watchingAs))) return false;
  return ![...viewer.names, viewer.watchingAs].some((n) => plain(n) && coaches.includes(plain(n)));
}

/** Owner 12-14: 'score' = Scoring chance (the acting team has the ball, or it is loose); 'recover' = Recover chance (the other
 *  team holds it, and the acting team tries to knock it loose). */
export type ChanceGoal = 'score' | 'recover';
export type ScoringMoment =
  | { kind: 'none' }
  /** Somebody is in the middle of his activation: the last number stays, dimmed. */
  | { kind: 'busy'; side: 'home' | 'away'; turn: string; goal: ChanceGoal }
  | { kind: 'ready'; side: 'home' | 'away'; turn: string; goal: ChanceGoal; position: EnginePosition };

/** Turns 6 to 8 of a half, between two activations: the acting team's chance to score, or to knock the other team's ball loose. */
export function scoringMoment(game: GameJson | null): ScoringMoment {
  const none: ScoringMoment = { kind: 'none' };
  if (!game || !(game.half >= 1) || game.turnMode !== 'regular') return none;
  const options = (game as { gameOptions?: { gameOptionArray?: { gameOptionId?: string; gameOptionValue?: unknown }[] } }).gameOptions?.gameOptionArray;
  if (options?.find((o) => o?.gameOptionId === 'rulesVersion')?.gameOptionValue !== 'BB2025') return none;
  const side = game.homePlaying ? 'home' : 'away', data = game.homePlaying ? game.turnDataHome : game.turnDataAway, field = game.fieldModel;
  const nr = Number(data?.turnNr ?? 0);
  if (!field || !(nr >= 6 && nr <= 8)) return none;
  const turn = `${(game as { gameId?: unknown }).gameId}:${game.half}:${side}:${nr}`;
  const who = new Map<string, { side: 'home' | 'away'; p: GameJson['teamHome']['playerArray'][number] }>();
  for (const p of game.teamHome?.playerArray ?? []) who.set(String(p.playerId), { side: 'home', p });
  for (const p of game.teamAway?.playerArray ?? []) who.set(String(p.playerId), { side: 'away', p });
  const players: EnginePosition['players'] = [];
  for (const d of field.playerDataArray ?? []) {
    const known = who.get(String(d.playerId)), at = d.playerCoordinate as unknown;
    if (!known || !onPitch(at)) continue;
    const raw = Number(d.playerState ?? 0) || 0, p = known.p, state = BASE[raw & 0xff] ?? 'unknown';
    if (!ON_PITCH.has(state)) continue;
    // skills with every temporary grant (prayers, cards), stats with every temporary modifier, as the server applies them
    players.push({ id: String(d.playerId), side: known.side, x: at[0], y: at[1], state, stateRaw: raw,
      ma: effectiveStat(p, 'MA'), st: effectiveStat(p, 'ST'), ag: effectiveStat(p, 'AG'), pa: effectiveStat(p, 'PA'),
      skills: playerSkillNames(p), loner: playerSkillValue(p, 'Loner') ?? undefined,
      used: known.side === side && !(raw & ACTIVE) });
  }
  const at = field.ballCoordinate as unknown;
  if (!field.ballInPlay || !onPitch(at)) return none;
  const up = players.find((p) => p.x === at[0] && p.y === at[1] && (p.state === 'standing' || p.state === 'moving' || p.state === 'blocked'));
  const holder = field.ballMoving ? null : up ?? null;
  const goal: ChanceGoal = holder && holder.side !== side ? 'recover' : 'score';
  if (game.actingPlayer?.playerId) return { kind: 'busy', side, turn, goal };
  return { kind: 'ready', side, turn, goal, position: {
    acting: side, players, ball: [at[0], at[1]], holder: holder?.id ?? null, rerolls: Number(data?.reRolls ?? 0) || 0, weather: field.weather ?? null,
    blitzUsed: !!data?.blitzUsed, passUsed: !!data?.passUsed, handOffUsed: !!data?.handOverUsed, throwUsed: !!data?.ttmUsed,
  } };
}
