// Owner 12-10 (spec-statistics-panel-2026-12-10): the per-game statistics the merged Statistics panel reads, beyond the
// dice tallies. ONE fold: the live game, the wire-log backfill and the FUMBBL replay sync all feed the same server
// frames, in order, through GameStatsFold (statsFold.ts), which applies each frame to its own copy of the match model
// and then calls `step` here with that model. Nothing here predicts anything: every figure is a count of what the
// server reported (server-derived law), and every "expected" uses the dice maths of diceLuck.ts.
//
// The record keeps counts and expectation sums, never raw rolls, so a game costs a few KB (spec Q15).
//
// Spec section 6 traps, and where each is handled:
//  - paired / repeated injury reports: `injuryKey` dedupe per frame (one injury per defender + dice + type, the highest
//    stated result kept) - the knockdown and injury counts never see the CAS part twice.
//  - journeymen / stars / mercenaries missing from the opening state: `sideOfPlayer` reads the live model's rosters
//    first (serverAddPlayer puts them there) and falls back to the team-id prefix.
//  - block report and its injury in different frames: `blockTarget` lives across frames; it is cleared at every turn end
//    and whenever a different player is activated.
//  - gameSetThrowerAction & co. sent only on change: nothing here reads them; the model is the applied one.
//  - Pro-rerolled block dice: a frame carrying a `blockReRoll` report is left out of the block-face figures.
//  - regenerated players in reserve until the next drive: counted as missing (reserve), never as available.
import type { GameJson } from '@fumbbl40k/ffb-protocol';
import { addTrial, binaryKey, emptyBucket, type LuckBucket } from './diceLuck';
import { injuryReportTrial } from './diceStats';
import { injuryTypeFamily } from './diceLuck';

export const STATS_V2_VERSION = 1;

type Report = Record<string, unknown>;
export type SideIx = 0 | 1;
/** [home, away] while folding; [mine, theirs] in the stored record. */
export type Pair<T> = [T, T];

export const DODGE_BANDS = ['2', '3', '4', '5'] as const;
export type DodgeBand = typeof DODGE_BANDS[number];
/** "5" = 5+ or higher. */
export function dodgeBand(minimumRoll: number): DodgeBand { return minimumRoll <= 2 ? '2' : minimumRoll === 3 ? '3' : minimumRoll === 4 ? '4' : '5'; }

/** A success-tested roll row: the passes as a luck bucket (diceLuck: x6 = 6 per pass), plus the rerolled rolls. */
export interface RollRow { b: LuckBucket; rr: number }
export const KNOCKDOWN_CAUSES = ['oppBlock', 'ownBlock', 'dodge', 'rush', 'foul', 'stab', 'other'] as const;
export type KnockdownCause = typeof KNOCKDOWN_CAUSES[number];
export const MISSING_CAUSES = ['cas', 'ko', 'sentOff', 'reserve', 'none'] as const;
export type MissingCause = typeof MISSING_CAUSES[number];

/** One side's figures. Rows about what a side's players SUFFERED are keyed by the victim; rolls by the roller. */
export interface StatsV2Side {
  /** dodge rolls by target band (every roll, a reroll is a roll of its own), rush rolls */
  dodge: Record<DodgeBand, RollRow>;
  rush: RollRow;
  /** block dice this side rolled as the attacker (Pro-rerolled frames left out): a knockdown face available to the
   *  chooser (attacker chooses: any POW / Stumble; defender chooses: all), and only skull / Both Down available */
  blockKd: LuckBucket;
  blockBad: LuckBucket;
  /** blocks this side's players threw / had thrown at them, inside regular turns */
  blocksGiven: number; blocksReceived: number;
  /** this side's players knocked down (an armour roll against them), by cause */
  knockdowns: Record<KnockdownCause, number>;
  /** this side's players' injury outcomes, as the server stated them (deduped): stuns, KOs, casualties */
  injured: { stun: number; ko: number; cas: number };
  /** every injury roll on this side's players (any cause: blocks, fouls, own falls, crowd pushes) as two binary trials
   *  from the Injury row's table (diceStats.injuryReportTrial): knocked out, casualty. Unmeasurable rolls are
   *  `unmeasured`. The 2D6 totals of those rolls, histogram 2..12 (index = total). */
  ko: LuckBucket; cas: LuckBucket;
  injuryRaw: number[];
  /** players on the pitch at the first activation of each of this side's regular turns: histogram 0..11 */
  pitch: number[];
  turns: number; shortTurns: number; down2Turns: number;
  /** player-turns missing (11 - on the pitch) by cause */
  missing: Record<MissingCause, number>;
}

/** One regular team turn, at its first activation. Pairs are [home, away] while folding, [mine, theirs] stored. */
export interface StatsV2Turn {
  /** half (1, 2; 3 = overtime), the acting side's turn number, the acting side (0 / 1 as the pairs) */
  h: number; t: number; s: SideIx;
  /** players on the pitch at the first activation */
  on: Pair<number>;
  /** blocks thrown by each side, knockdowns / KOs / casualties suffered by each side in this turn */
  blk: Pair<number>; kd: Pair<number>; ko: Pair<number>; cas: Pair<number>;
  /** the turn ended in a turnover (the shared turnover heuristic, as the dice tallies read it) */
  to: boolean;
  /** each side's tested rolls in this turn: passes minus their fair expectation */
  lk: Pair<number>;
}

export interface StatsV2Toss {
  /** who won the toss (the side whose team the receive choice names), and whether they chose to receive */
  won: SideIx | null; receive: boolean | null;
}

export interface StatsV2Fold {
  sides: Pair<StatsV2Side>;
  turnRows: StatsV2Turn[];
  toss: StatsV2Toss;
  /** kick-offs the server reported, and how many each side received (the side whose regular turn follows) */
  kickoffs: number; received: Pair<number>;
  // -- carried across frames (not stored) --
  pending: SideIx | null;
  row: StatsV2Turn | null;
  blockTarget: string | null;
  actingId: string | null;
  awaitingReceiver: boolean;
  /** armour / injury events already booked in this activation (Sol r1 #4: BB2025's skipInjuryParts twins can arrive in
   *  different frames, around an apothecary decision); key -> the injury level booked (null = none) */
  booked: Record<string, { level: InjuryLevel | null; report: Report }>;
  /** Neon 12-11: the block-dice trial, read as the Dice pane reads it (diceStats noteBlockRollLuck): a `block` arms one
   *  roll; a re-stated roll (no `block` before it: a declined reroll), a roll after a failed reroll gate, a partial
   *  reroll (`blockReRoll`) and every Multiple Block roll are not trials; a roll is settled at its `blockChoice`, whose
   *  dice count's sign says who picks (choosingTeamId names who answers the reroll dialog, not who picks). */
  blockArmed?: boolean; blockPartial?: boolean; blockGateFailed?: boolean;
  blockRolls?: { attacker: SideIx; dice: number[] }[];
  /** the defender of the block counted and not yet settled by its `blockChoice` (a reroll states the `block` again) */
  blockOpen?: string | null;
}

function rollRow(): RollRow { return { b: emptyBucket(), rr: 0 }; }
function emptySide(): StatsV2Side {
  return {
    dodge: { 2: rollRow(), 3: rollRow(), 4: rollRow(), 5: rollRow() } as Record<DodgeBand, RollRow>,
    rush: rollRow(), blockKd: emptyBucket(), blockBad: emptyBucket(), blocksGiven: 0, blocksReceived: 0,
    knockdowns: Object.fromEntries(KNOCKDOWN_CAUSES.map((k) => [k, 0])) as Record<KnockdownCause, number>,
    injured: { stun: 0, ko: 0, cas: 0 }, ko: emptyBucket(), cas: emptyBucket(), injuryRaw: new Array(13).fill(0),
    pitch: new Array(12).fill(0), turns: 0, shortTurns: 0, down2Turns: 0,
    missing: Object.fromEntries(MISSING_CAUSES.map((k) => [k, 0])) as Record<MissingCause, number>,
  };
}
export function emptyStatsV2Fold(): StatsV2Fold {
  return {
    sides: [emptySide(), emptySide()], turnRows: [], toss: { won: null, receive: null }, kickoffs: 0, received: [0, 0],
    pending: null, row: null, blockTarget: null, actingId: null, awaitingReceiver: false, booked: {},
  };
}

// ---- the model ----

const HOME = 0 as SideIx, AWAY = 1 as SideIx;
const other = (s: SideIx): SideIx => (s === HOME ? AWAY : HOME);
function teamIds(game: GameJson): Pair<string> { return [String(game.teamHome?.teamId ?? ''), String(game.teamAway?.teamId ?? '')]; }

export function sideOfPlayer(game: GameJson, playerId: unknown): SideIx | null {
  if (typeof playerId !== 'string' || !playerId) return null;
  if (game.teamHome?.playerArray?.some((p) => p.playerId === playerId)) return HOME;
  if (game.teamAway?.playerArray?.some((p) => p.playerId === playerId)) return AWAY;
  // a journeyman / star / mercenary the frames have not added to a roster: its id carries the team id
  const [home, away] = teamIds(game);
  const h = !!home && playerId.startsWith(home), a = !!away && playerId.startsWith(away);
  return h && !a ? HOME : a && !h ? AWAY : null;
}
function sideOfTeam(game: GameJson, teamId: unknown): SideIx | null {
  const [home, away] = teamIds(game);
  const id = String(teamId ?? '');
  return id && id === home ? HOME : id && id === away ? AWAY : null;
}

const onPitch = (c: unknown): boolean => Array.isArray(c) && c[0] >= 0 && c[0] <= 25 && c[1] >= 0 && c[1] <= 14;
/** Player state low byte (upstream PlayerState): 5 KO, 6-8 casualty, 9 reserve, 13 banned (sent off). */
function missingCause(state: number): MissingCause | 'other' {
  const s = state & 0xff;
  return s === 5 ? 'ko' : s >= 6 && s <= 8 ? 'cas' : s === 13 ? 'sentOff' : s === 9 ? 'reserve' : 'other';
}

interface PitchCount { on: number; reserve: number; missing: Record<'cas' | 'ko' | 'sentOff', number> }
function pitchCount(game: GameJson, side: SideIx): PitchCount {
  const team = side === HOME ? game.teamHome : game.teamAway;
  const ids = new Set((team?.playerArray ?? []).map((p) => p.playerId));
  const out: PitchCount = { on: 0, reserve: 0, missing: { cas: 0, ko: 0, sentOff: 0 } };
  for (const d of game.fieldModel?.playerDataArray ?? []) {
    if (!ids.has(d.playerId) && sideOfPlayer(game, d.playerId) !== side) continue;
    if (onPitch(d.playerCoordinate)) { out.on += 1; continue; }
    const cause = missingCause(Number(d.playerState ?? 0));
    if (cause === 'reserve') out.reserve += 1;
    else if (cause !== 'other' && cause !== 'none') out.missing[cause] += 1;
  }
  return out;
}

/** The turn's opening snapshot into the side's pitch figures (spec 4 "Game flow"). The shortfall from 11 is put down to
 *  casualties, then KOs, then sent-off players; what is left is a reserve not fielded (Regeneration, a crowd push, a
 *  coach's choice) when one was in reserve, else nobody left. */
function bookPitch(target: StatsV2Side, count: PitchCount): void {
  const on = Math.max(0, Math.min(11, count.on));
  target.turns += 1;
  target.pitch[on] = (target.pitch[on] ?? 0) + 1;
  const short = 11 - on;
  if (short <= 0) return;
  target.shortTurns += 1;
  if (short >= 2) target.down2Turns += 1;
  let left = short;
  for (const k of ['cas', 'ko', 'sentOff'] as const) { const n = Math.min(left, count.missing[k]); target.missing[k] += n; left -= n; }
  // Neon 12-11: no more put down to a reserve not fielded than there were players in reserve
  const reserve = Math.min(left, Math.max(0, count.reserve));
  target.missing.reserve += reserve;
  target.missing.none += left - reserve;
}

// ---- the reports ----

const pTest = (minimumRoll: number): number => Math.min(5, Math.max(1, 7 - minimumRoll)) / 6;
function testRoll(row: RollRow, r: Report): number {
  const p = pTest(Number(r.minimumRoll));
  addTrial(row.b, binaryKey(Math.round(p * 6), 6), r.successful === true ? 6 : 0);
  if (r.reRolled === true) row.rr += 1;
  return (r.successful === true ? 1 : 0) - p;
}
/** Rolls tested against a minimum that the per-turn luck counts (as luck.js: the reroll and captain rolls are not tests). */
const TEST_SKIP = new Set(['passRoll', 'reRoll', 'blockReRoll', 'teamCaptainRoll']);
function isTest(r: Report): boolean {
  return !TEST_SKIP.has(String(r.reportId)) && typeof r.roll === 'number' && typeof r.minimumRoll === 'number' && typeof r.successful === 'boolean'
    && typeof r.playerId === 'string' && r.roll >= 1 && r.roll <= 6 && r.minimumRoll >= 2;
}

const KD_FACE = (d: number) => d >= 5; // Stumble (POW/DODGE) or POW
const SAFE_FACE = (d: number) => d >= 3; // anything but skull / Both Down
function blockDice(side: StatsV2Side, dice: number[], attackerChooses: boolean): void {
  const n = dice.length;
  const pKd = attackerChooses ? 1 - (4 / 6) ** n : (2 / 6) ** n;
  const pBad = attackerChooses ? (2 / 6) ** n : 1 - (4 / 6) ** n;
  const kd = attackerChooses ? dice.some(KD_FACE) : dice.every(KD_FACE);
  const bad = attackerChooses ? !dice.some(SAFE_FACE) : dice.some((d) => !SAFE_FACE(d));
  // of 6^n outcomes: the chances are exact multiples of 1 / 6^n
  const den = 6 ** n;
  addTrial(side.blockKd, binaryKey(Math.round(pKd * den), den), kd ? 6 : 0);
  addTrial(side.blockBad, binaryKey(Math.round(pBad * den), den), bad ? 6 : 0);
}

/** by injury-type FAMILY (diceLuck.injuryTypeFamily: "ForSpp" / "WithChainsaw" stripped) */
const FALL_CAUSE: Readonly<Record<string, KnockdownCause>> = { dropDodge: 'dodge', dropGfi: 'rush', foul: 'foul', stab: 'stab' };
/** the block families (diceStats BLOCK_FALL_FAMILIES): a knock-down from a block, whatever the result it states */
const BLOCK_FAMILIES = new Set(['block', 'blockProne', 'blockStunned']);
/** Ball & Chain's injury roll is a fixed [5,5], never rolled (InjuryTypeBallAndChain): no dice to count */
const syntheticRoll = (r: Report): boolean => injuryTypeFamily(String(r.injuryType ?? '')) === 'ballAndChain';
type InjuryLevel = 'stun' | 'ko' | 'cas';
function injuryLevel(r: Report): InjuryLevel | null {
  const code = Number(r.injury) & 0xff;
  return code === 5 ? 'ko' : code >= 6 && code <= 8 ? 'cas' : code === 4 || code === 9 ? 'stun' : null;
}
const LEVEL_RANK: Readonly<Record<InjuryLevel, number>> = { stun: 1, ko: 2, cas: 3 };
/** One armour / injury event: the defender, its dice and the kind of injury. Its twin reports (the CAS part and the
 *  casualty part) and repeats share the key, in one frame or across frames of one activation. */
/** The KO / casualty trial of one injury roll (+1 books it, -1 takes it back when its twin states a worse result). */
function injuryTrialOf(side: StatsV2Side, game: GameJson, r: Report, sign: 1 | -1): void {
  if (syntheticRoll(r)) return;
  const roll = Array.isArray(r.injuryRoll) ? (r.injuryRoll as unknown[]).map(Number) : [];
  if (roll.length !== 2) return;
  const trial = injuryReportTrial(game, r);
  if (!trial) { side.ko.unmeasured += sign; side.cas.unmeasured += sign; return; }
  for (const [bucket, level] of [[side.ko, 1], [side.cas, 2]] as const) {
    const key = binaryKey(trial.counts[level], 36);
    bucket.n += sign;
    bucket.x6 += sign * (trial.level === level ? 6 : 0);
    bucket.kinds[key] = (bucket.kinds[key] ?? 0) + sign;
    if (bucket.kinds[key] === 0) delete bucket.kinds[key];
  }
}
function addInjuryRaw(side: StatsV2Side, r: Report): void {
  if (syntheticRoll(r)) return;
  const roll = Array.isArray(r.injuryRoll) ? (r.injuryRoll as unknown[]).map(Number) : [];
  if (roll.length !== 2) return;
  const total = roll[0]! + roll[1]!;
  if (total >= 2 && total <= 12) side.injuryRaw[total] = (side.injuryRaw[total] ?? 0) + 1;
}
const eventKey = (r: Report): string => `${r.defenderId}|${JSON.stringify(r.armorRoll ?? null)}|${JSON.stringify(r.injuryRoll ?? null)}|${r.injuryType}`;

type Changes = readonly { modelChangeId?: unknown; modelChangeKey?: unknown; modelChangeValue?: unknown }[];

/**
 * One server frame, after it was applied to `game` (the fold's own model). `reports` = the frame's reports with echoed
 * twins dropped (spectatorDiceLedger.commandReports, the dice step's own input). `turnover` = the dice step's verdict on
 * this frame's turn end (null when the frame ends no turn).
 */
export function stepStatsV2(fold: StatsV2Fold, game: GameJson, changes: Changes, reports: readonly Report[], turnover: boolean | null): void {
  let turnStart: SideIx | null = null;
  let activated: string | null = null;
  const started = new Set<SideIx>();
  for (const c of changes) {
    if (c.modelChangeId === 'turnDataSetTurnNr' && Number(c.modelChangeValue) > 0) {
      turnStart = c.modelChangeKey === 'home' ? HOME : c.modelChangeKey === 'away' ? AWAY : turnStart;
      if (turnStart != null) started.add(turnStart);
    } else if (c.modelChangeId === 'actingPlayerSetPlayerId' && typeof c.modelChangeValue === 'string' && c.modelChangeValue) activated = c.modelChangeValue;
  }
  // Neon 12-11: both sides' turn numbers in one frame is a kick-off event moving both markers (Riot, Time-out), not a
  // turn start: the side whose turn the server starts next is still to come (g1972211 #1815 Time-out, #1818 away starts)
  if (started.size > 1) turnStart = null;
  if (activated && activated !== fold.actingId) { fold.blockTarget = null; fold.booked = {}; fold.blockRolls = []; fold.blockOpen = null; fold.blockArmed = false; }
  if (activated) fold.actingId = activated;
  const regular = String(game.turnMode ?? '') === 'regular';
  // the turn's opening snapshot: its side's first activation in a regular turn
  if (fold.pending != null && activated && sideOfPlayer(game, activated) === fold.pending && regular) {
    const s = fold.pending;
    const home = pitchCount(game, HOME), away = pitchCount(game, AWAY);
    bookPitch(fold.sides[s], s === HOME ? home : away);
    fold.row = { h: Number(game.half ?? 0), t: Number((s === HOME ? game.turnDataHome : game.turnDataAway)?.turnNr ?? 0), s,
      on: [home.on, away.on], blk: [0, 0], kd: [0, 0], ko: [0, 0], cas: [0, 0], to: false, lk: [0, 0] };
    fold.turnRows.push(fold.row);
    fold.pending = null;
  }

  const row = fold.row;
  fold.blockGateFailed = false; // Neon r2: the gate and its dice share a frame (diceStats, frame start)
  const multiBlock = String((game.actingPlayer as { playerAction?: unknown } | undefined)?.playerAction ?? '') === 'multipleBlock';
  for (const r of reports) {
    const id = String(r.reportId ?? '');
    if (id === 'coinThrow' || id === 'receiveChoice') {
      if (id === 'receiveChoice' && fold.toss.won == null) {
        fold.toss.won = sideOfTeam(game, r.teamId);
        fold.toss.receive = typeof r.receiveChoice === 'boolean' ? r.receiveChoice : null;
      }
    } else if (id === 'kickoffResult') {
      fold.kickoffs += 1;
      fold.awaitingReceiver = true;
    } else if (id === 'block') {
      const defender = typeof r.defenderId === 'string' ? r.defenderId : null;
      fold.blockTarget = defender;
      fold.blockArmed = true; fold.blockPartial = false; fold.blockGateFailed = false;
      // Sol r1 #5 / Neon 12-11: a reroll of the block dice states the `block` again - the same block until its
      // `blockChoice` settles it (a Frenzy second block comes after that choice and counts)
      const repeat = defender != null && fold.blockOpen === defender;
      fold.blockOpen = defender;
      const victim = sideOfPlayer(game, defender);
      if (row && victim != null && !repeat) {
        fold.sides[victim].blocksReceived += 1;
        fold.sides[other(victim)].blocksGiven += 1;
        row.blk[other(victim)] += 1;
      }
    } else if (id === 'reRoll' && fold.blockArmed) {
      // the reroll GATE of the block dice (diceStats, Astra N4): a reroll that needed its own roll and failed it
      fold.blockGateFailed = Number(r.roll) > 0 && r.successful === false;
    } else if (id === 'mascotUsed' && fold.blockArmed) {
      fold.blockGateFailed = r.successful === false && r.reRollUsed !== true;
    } else if (id === 'blockReRoll') {
      fold.blockPartial = true; fold.blockGateFailed = false; // some dice kept: not a fair trial
    } else if (id === 'blockRoll' && Array.isArray(r.blockRoll) && r.blockRoll.length > 0) {
      const gateFailed = fold.blockGateFailed === true;
      fold.blockGateFailed = false;
      // Multiple Block reports only its rerolls (StepBlockRollMultiple.java:223-263): never a fair sample
      if (multiBlock || typeof r.defenderId === 'string') { fold.blockArmed = false; fold.blockPartial = false; continue; }
      // Neon r2: a failed gate disarms too - a later restated roll (no new `block`) is the same dice again
      if (gateFailed) { fold.blockArmed = false; fold.blockPartial = false; continue; }
      if (!fold.blockArmed) continue; // the same dice stated again
      fold.blockArmed = false;
      if (fold.blockPartial) { fold.blockPartial = false; continue; }
      const victim = sideOfPlayer(game, fold.blockTarget);
      const dice = (r.blockRoll as unknown[]).map(Number);
      if (victim == null || !dice.every((d) => d >= 1 && d <= 6)) continue;
      (fold.blockRolls ??= []).push({ attacker: other(victim), dice });
    } else if (id === 'blockChoice') {
      const nr = typeof r.nrOfDice === 'number' ? r.nrOfDice : null;
      for (const p of fold.blockRolls ?? []) {
        if (nr != null && nr !== 0 && Math.abs(nr) === p.dice.length && p.dice.length <= 3) blockDice(fold.sides[p.attacker], p.dice, nr > 0);
      }
      fold.blockRolls = [];
      fold.blockOpen = null;
      fold.blockArmed = false; fold.blockPartial = false; fold.blockGateFailed = false;
    } else if (id === 'dodgeRoll' || id === 'goForItRoll') {
      const s = sideOfPlayer(game, r.playerId);
      if (s == null || typeof r.roll !== 'number' || typeof r.minimumRoll !== 'number') continue;
      const side = fold.sides[s];
      testRoll(id === 'dodgeRoll' ? side.dodge[dodgeBand(r.minimumRoll)] : side.rush, r);
    }
    if (row && isTest(r)) {
      const s = sideOfPlayer(game, r.playerId);
      if (s != null) row.lk[s] += (r.successful === true ? 1 : 0) - pTest(Number(r.minimumRoll));
    }
  }

  for (const r of reports) {
    if (r.reportId !== 'injury') continue;
    const victim = sideOfPlayer(game, r.defenderId);
    if (victim == null) continue;
    const key = eventKey(r);
    const level = injuryLevel(r);
    const side = fold.sides[victim];
    const twin = fold.booked[key];
    if (twin) {
      // the twin: it changes the booking only when it states a worse injury than the first report
      const was = twin.level;
      if (!level || (was && LEVEL_RANK[was] >= LEVEL_RANK[level])) continue;
      if (!was) addInjuryRaw(side, r); // Neon 12-11: the first report stated no result, so its roll was not counted
      if (was) {
        side.injured[was] -= 1;
        if (row && was !== 'stun') row[was][victim] -= 1;
        injuryTrialOf(side, game, twin.report, -1);
      }
      side.injured[level] += 1;
      if (row && level !== 'stun') row[level][victim] += 1;
      injuryTrialOf(side, game, r, 1);
      fold.booked[key] = { level, report: r };
      continue;
    }
    fold.booked[key] = { level, report: r };
    if (Array.isArray(r.armorRoll)) {
      const family = injuryTypeFamily(String(r.injuryType ?? ''));
      let cause: KnockdownCause = FALL_CAUSE[family] ?? 'other';
      if (BLOCK_FAMILIES.has(family)) {
        const targetSide = sideOfPlayer(game, fold.blockTarget);
        cause = r.defenderId === fold.blockTarget ? 'oppBlock' : targetSide != null && targetSide !== victim ? 'ownBlock' : 'other';
      }
      side.knockdowns[cause] += 1;
      if (row) row.kd[victim] += 1;
    }
    if (!level) continue;
    side.injured[level] += 1;
    addInjuryRaw(side, r);
    injuryTrialOf(side, game, r, 1);
    if (row && level !== 'stun') row[level][victim] += 1;
  }

  if (reports.some((r) => r.reportId === 'turnEnd')) {
    if (row && turnover != null) row.to = turnover;
    fold.row = null;
    fold.blockTarget = null;
    fold.booked = {};
    fold.blockRolls = []; fold.blockOpen = null; fold.blockArmed = false;
  }
  // a turn start takes effect for the NEXT activation (the frame that starts it may carry the last one's reports)
  if (turnStart != null) {
    fold.pending = turnStart; fold.row = null;
    // Sol r1 #9: the receiver is the side whose turn the server starts after the kick-off (a Blitz! kick-off's free
    // turn for the kicking side is not a turn start), whether or not its coach activates anyone
    if (fold.awaitingReceiver && String(game.turnMode ?? '') !== 'blitz') { fold.received[turnStart] += 1; fold.awaitingReceiver = false; }
  }
}
