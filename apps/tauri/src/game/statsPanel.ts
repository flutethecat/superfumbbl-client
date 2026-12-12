// Owner 12-10 (spec-statistics-panel-2026-12-10): the merged Statistics panel's model. Everything here is read from the
// games' `statsV2` blocks (statsFold.ts: one fold for live, wire-log and replay games) and summed; luck figures go
// through diceLuck.likelihoodOf, the same maths as the end-of-game Likelihood rows, so the numbers never disagree.
// Pure: the panel (views/console/play/CoachStatsPanel.vue) only lays these figures out.
//
// Verdict bands (owner 12-10, spec section 10): about average = 1 in 2 or more common; normal = more common than
// 1 in 5; unlucky / lucky = from 1 in 5 to 1 in 100; abnormal = rarer than 1 in 100.
import { emptyBucket, likelihoodOf, binaryKey, oneInOdds, type Likelihood, type LuckBucket } from './diceLuck';
import type { CoachGameRecord } from './coachGameHistory';
import type { StatsV2Record, StatsV2StoredSide } from './statsFold';
import { DODGE_BANDS, KNOCKDOWN_CAUSES, MISSING_CAUSES, type DodgeBand, type KnockdownCause, type MissingCause, type StatsV2Turn } from './statsV2';

// ---- range and filters ----

export type StatsRange = 'game' | 'last10' | 'last25' | 'all';
export const HISTORY_RANGES: readonly StatsRange[] = ['last10', 'last25', 'all'];
const RANGE_SIZE: Record<Exclude<StatsRange, 'game'>, number | null> = { last10: 10, last25: 25, all: null };

/** '' = any. Matched case-insensitively against the record's own names. */
export interface StatsFilters { team: string; race: string; oppRace: string }
export const NO_FILTERS: StatsFilters = { team: '', race: '', oppRace: '' };

const key = (s: string) => s.trim().toLowerCase();
function distinct(values: readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const v of values) if (v.trim() && !seen.has(key(v))) seen.set(key(v), v.trim());
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}
/** The choices each filter offers: the teams, races and opponent races the history holds. */
export function filterChoices(games: readonly CoachGameRecord[]): { teams: string[]; races: string[]; oppRaces: string[] } {
  return { teams: distinct(games.map((g) => g.myTeam.name)), races: distinct(games.map((g) => g.myTeam.race)), oppRaces: distinct(games.map((g) => g.opponent.race)) };
}
export function matchesFilters(g: CoachGameRecord, f: StatsFilters): boolean {
  return (!f.team || key(g.myTeam.name) === key(f.team)) && (!f.race || key(g.myTeam.race) === key(f.race)) && (!f.oppRace || key(g.opponent.race) === key(f.oppRace));
}
/** The range's games, newest first: the filters first, then the last 10 / 25 / all of what is left. */
export function gamesInRange(games: readonly CoachGameRecord[], range: Exclude<StatsRange, 'game'>, filters: StatsFilters): CoachGameRecord[] {
  const kept = games.filter((g) => matchesFilters(g, filters)).sort((a, b) => b.savedAt - a.savedAt);
  const size = RANGE_SIZE[range];
  return size == null ? kept : kept.slice(0, size);
}

/** A block written from one side ([that side, the other]) read from the other side: sides, turn rows, toss and kick-offs
 *  swapped. The end-of-game snapshot keeps home's side first; an away coach reads it flipped. */
export function flipStatsV2(r: StatsV2Record): StatsV2Record {
  const swap = <T>(p: readonly [T, T]): [T, T] => [p[1], p[0]];
  return {
    ...r, sides: swap(r.sides),
    turns: r.turns.map((t) => ({ ...t, s: (t.s === 0 ? 1 : 0) as 0 | 1, on: swap(t.on), blk: swap(t.blk), kd: swap(t.kd), ko: swap(t.ko), cas: swap(t.cas), lk: swap(t.lk) })),
    toss: { won: r.toss.won == null ? null : ((r.toss.won === 0 ? 1 : 0) as 0 | 1), receive: r.toss.receive },
    received: swap(r.received),
  };
}

// ---- verdicts ----

export type Verdict = 'none' | 'average' | 'normal' | 'lucky' | 'unlucky' | 'abnormalLucky' | 'abnormalUnlucky';
export const NORMAL_TAIL = 1 / 5;
export const ABNORMAL_TAIL = 1 / 100;
/** The verdict of a likelihood, for the side whose figure it is: `highIsGood` says whether more than expected is luck. */
export function verdictOf(like: Likelihood, highIsGood = true): Verdict {
  if (!like.measured || like.n === 0) return 'none';
  if (like.average) return 'average';
  if (like.tail > NORMAL_TAIL) return 'normal'; // Neon 12-11: "from 1 in 5" (section 10) - exactly 1 in 5 is lucky / unlucky
  const good = (like.score > like.expected) === highIsGood;
  if (like.tail < ABNORMAL_TAIL) return good ? 'abnormalLucky' : 'abnormalUnlucky';
  return good ? 'lucky' : 'unlucky';
}
export interface LuckFigure {
  like: Likelihood;
  verdict: Verdict;
  /** "1 in N" (null = about average or not measured) */
  odds: { n: number; capped: boolean } | null;
  got: number; expected: number; n: number; unmeasured: number;
}
export function luckFigure(buckets: readonly LuckBucket[], highIsGood = true): LuckFigure {
  const like = buckets.length ? likelihoodOf(buckets) : likelihoodOf([emptyBucket()]);
  return { like, verdict: verdictOf(like, highIsGood), odds: oneInOdds(like), got: like.score, expected: like.expected, n: like.n, unmeasured: like.unmeasured };
}

// ---- sums ----

export function sumBuckets(buckets: readonly (LuckBucket | undefined)[]): LuckBucket {
  const out = emptyBucket();
  for (const b of buckets) {
    if (!b) continue;
    out.n += b.n; out.x6 += b.x6; out.unmeasured += b.unmeasured;
    for (const [k, v] of Object.entries(b.kinds)) out.kinds[k] = (out.kinds[k] ?? 0) + v;
    for (const [k, v] of Object.entries(b.c ?? {})) out.c[k] = (out.c[k] ?? 0) + v;
  }
  return out;
}
const sumCounts = <K extends string>(keys: readonly K[], rows: readonly Record<K, number>[]): Record<K, number> =>
  Object.fromEntries(keys.map((k) => [k, rows.reduce((a, r) => a + (r[k] ?? 0), 0)])) as Record<K, number>;
const sumLists = (length: number, rows: readonly number[][]): number[] => Array.from({ length }, (_, i) => rows.reduce((a, r) => a + (r[i] ?? 0), 0));

export function sumSides(sides: readonly StatsV2StoredSide[]): StatsV2StoredSide {
  const roll = (pick: (s: StatsV2StoredSide) => { b: LuckBucket; rr: number }) => ({ b: sumBuckets(sides.map((s) => pick(s).b)), rr: sides.reduce((a, s) => a + pick(s).rr, 0) });
  return {
    dodge: Object.fromEntries(DODGE_BANDS.map((band) => [band, roll((s) => s.dodge[band])])) as Record<DodgeBand, { b: LuckBucket; rr: number }>,
    rush: roll((s) => s.rush),
    blockKd: sumBuckets(sides.map((s) => s.blockKd)), blockBad: sumBuckets(sides.map((s) => s.blockBad)),
    armour: sumBuckets(sides.map((s) => s.armour)), ko: sumBuckets(sides.map((s) => s.ko)), cas: sumBuckets(sides.map((s) => s.cas)),
    // only when every game carries them: a range never mixes the Dice pane's rows with games kept before them
    ...(sides.length && sides.every((s) => s.block) ? { block: sumBuckets(sides.map((s) => s.block!)) } : {}),
    ...(sides.length && sides.every((s) => s.injury) ? { injury: sumBuckets(sides.map((s) => s.injury!)) } : {}),
    blocksGiven: sides.reduce((a, s) => a + s.blocksGiven, 0), blocksReceived: sides.reduce((a, s) => a + s.blocksReceived, 0),
    knockdowns: sumCounts(KNOCKDOWN_CAUSES, sides.map((s) => s.knockdowns)),
    injured: sumCounts(['stun', 'ko', 'cas'] as const, sides.map((s) => s.injured)),
    missing: sumCounts(MISSING_CAUSES, sides.map((s) => s.missing)),
    injuryRaw: sumLists(13, sides.map((s) => s.injuryRaw)), pitch: sumLists(12, sides.map((s) => s.pitch)),
    turns: sides.reduce((a, s) => a + s.turns, 0), shortTurns: sides.reduce((a, s) => a + s.shortTurns, 0), down2Turns: sides.reduce((a, s) => a + s.down2Turns, 0),
  };
}

// ---- the view ----

export interface StatsCoverage {
  /** games in the range */
  games: number;
  /** of them, with a statistics block */
  recorded: number;
  /** of those, a block that did not see the whole game (joined late, frames missed) */
  partial: number;
}
export interface TossFigures { games: number; won: number; wonReceive: number; receivedFirst: number; luck: LuckFigure }
export interface StatsView {
  coverage: StatsCoverage;
  /** [you, opponents] summed over the range's recorded games */
  sides: [StatsV2StoredSide, StatsV2StoredSide];
  turns: StatsV2Turn[];
  toss: TossFigures;
  kickoffs: number;
  received: [number, number];
}

/** The records' blocks as one view. `blocks` are already [mine, theirs] (statsFold.statsV2Record). */
export function statsView(records: readonly (StatsV2Record | null | undefined)[]): StatsView {
  const held = records.filter((r): r is StatsV2Record => !!r);
  const tossGames = held.filter((r) => r.toss.won != null);
  const won = tossGames.filter((r) => r.toss.won === 0).length;
  const toss = emptyBucket();
  for (const r of tossGames) { toss.n += 1; toss.x6 += r.toss.won === 0 ? 6 : 0; toss.kinds[binaryKey(1, 2)] = (toss.kinds[binaryKey(1, 2)] ?? 0) + 1; }
  // received first: I won and chose to receive, or they won and chose to kick
  const receivedFirst = tossGames.filter((r) => r.toss.receive != null && (r.toss.won === 0) === r.toss.receive).length;
  return {
    coverage: { games: records.length, recorded: held.length, partial: held.filter((r) => !r.complete).length },
    sides: [sumSides(held.map((r) => r.sides[0])), sumSides(held.map((r) => r.sides[1]))],
    turns: held.flatMap((r) => r.turns),
    toss: { games: tossGames.length, won, wonReceive: tossGames.filter((r) => r.toss.won === 0 && r.toss.receive === true).length, receivedFirst, luck: luckFigure([toss]) },
    kickoffs: held.reduce((a, r) => a + r.kickoffs, 0),
    received: [held.reduce((a, r) => a + r.received[0], 0), held.reduce((a, r) => a + r.received[1], 0)],
  };
}

const pct = (part: number, whole: number) => (whole > 0 ? (100 * part) / whole : null);
const avg = (sum: number, count: number) => (count > 0 ? sum / count : null);

// ---- summary tiles ----

export type TileKey = 'casSuffered' | 'casDealt' | 'shortHanded' | 'down2' | 'tosses' | 'receivedFirst' | 'drives' | 'blocks';
export interface Tile {
  key: TileKey;
  /** the headline figure for you, and the figure it is compared with (expected, or the opponents') */
  value: number | null; compare: number | null;
  /** how the comparison reads: 'expected' (a luck figure), 'opponents' (the same figure for them), 'of' (a share of a count) */
  against: 'expected' | 'opponents' | 'of';
  unit: 'count' | 'percent';
  verdict: Verdict;
  odds: LuckFigure['odds'];
  /** rolls left out of the comparison (their result could not be measured); 0 for tiles without one */
  unmeasured: number;
}
export function summaryTiles(v: StatsView): Tile[] {
  const [me, them] = v.sides;
  const cas = (side: StatsV2StoredSide, highIsGood: boolean): Pick<Tile, 'value' | 'compare' | 'verdict' | 'odds' | 'unmeasured'> => {
    const f = luckFigure([side.cas], highIsGood);
    // Sol r4: the casualties from the measured rolls against the fair expectation over those same rolls; the rest disclosed
    return { value: f.n ? f.got : null, compare: f.n ? f.expected : null, verdict: f.verdict, odds: f.odds, unmeasured: f.unmeasured };
  };
  const share = (count: number, of: number, theirCount: number, theirOf: number): Pick<Tile, 'value' | 'compare'> => ({ value: pct(count, of), compare: pct(theirCount, theirOf) });
  return [
    { key: 'casSuffered', against: 'expected', unit: 'count', ...cas(me, false) },
    { key: 'casDealt', against: 'expected', unit: 'count', ...cas(them, true) },
    { key: 'shortHanded', against: 'opponents', unit: 'percent', verdict: 'none', odds: null, unmeasured: 0, ...share(me.shortTurns, me.turns, them.shortTurns, them.turns) },
    { key: 'down2', against: 'opponents', unit: 'percent', verdict: 'none', odds: null, unmeasured: 0, ...share(me.down2Turns, me.turns, them.down2Turns, them.turns) },
    { key: 'tosses', against: 'of', unit: 'count', value: v.toss.won, compare: v.toss.games, verdict: v.toss.luck.verdict, odds: v.toss.luck.odds, unmeasured: 0 },
    { key: 'receivedFirst', against: 'of', unit: 'count', value: v.toss.receivedFirst, compare: v.toss.games, verdict: 'none', odds: null, unmeasured: 0 },
    { key: 'drives', against: 'of', unit: 'count', value: v.received[0], compare: v.kickoffs, verdict: 'none', odds: null, unmeasured: 0 },
    { key: 'blocks', against: 'opponents', unit: 'count', value: me.blocksGiven, compare: me.blocksReceived, verdict: 'none', odds: null, unmeasured: 0 },
  ];
}

// ---- "where the luck sits" ----

export type ChainKey = 'toss' | 'blocks' | 'dodges' | 'armour' | 'injuries';
/** `scored`: the figure is the Dice pane's own row (a weighted score, not a count), so it shows its rolls, not "x of n" */
export interface ChainLink { key: ChainKey; figure: LuckFigure; scored?: boolean }
/** Your rolls along the game's chain of chances: each link's luck for you (more knockdowns, passes, breaks and serious
 *  injuries than expected is luck; the injury link is your injury rolls on the opponents' players). */
export function luckChain(v: StatsView): ChainLink[] {
  const [me, them] = v.sides;
  return [
    { key: 'toss', figure: v.toss.luck },
    // Sol r4 / spec section 4: the Dice pane's Block row is the authority for the block luck (knockdowns AND skull /
    // Both Down, scored together per roll); records kept before it carry only the knockdown figure
    me.block ? { key: 'blocks', figure: luckFigure([me.block]), scored: true } : { key: 'blocks', figure: luckFigure([me.blockKd]) },
    { key: 'dodges', figure: luckFigure([...DODGE_BANDS.map((b) => me.dodge[b].b), me.rush.b]) },
    { key: 'armour', figure: luckFigure([me.armour]) },
    // Sol r4: the Dice pane's Injury row (stun / KO / casualty scored together per roll; the KO and casualty buckets share
    // their rolls, so they are not independent trials); records kept before it: the casualty figure alone
    me.injury ? { key: 'injuries', figure: luckFigure([me.injury]), scored: true } : { key: 'injuries', figure: luckFigure([them.cas]) },
  ];
}

// ---- dice luck section ----

export interface RollFigures { attempts: number; passed: number; expectedPassed: number; failed: number; expectedFailed: number; rerolls: number; figure: LuckFigure }
function rollFigures(row: { b: LuckBucket; rr: number }): RollFigures {
  const figure = luckFigure([row.b]);
  return { attempts: figure.n, passed: figure.got, expectedPassed: figure.expected, failed: figure.n - figure.got, expectedFailed: figure.n - figure.expected, rerolls: row.rr, figure };
}
export interface DiceSide {
  blockKd: LuckFigure;
  /** skull / Both Down only: fewer than expected is luck */
  blockBad: LuckFigure;
  dodges: { band: DodgeBand; roll: RollFigures }[];
  rush: RollFigures;
  /** your armour rolls on the opponents' players */
  armour: LuckFigure;
  /** knockouts and casualties SUFFERED by this side (the opponents' injury rolls: more than expected is bad luck) */
  ko: LuckFigure; cas: LuckFigure;
  injured: { stun: number; ko: number; cas: number };
  /** the injury 2d6 totals rolled on this side's players, 2..12 */
  injuryRaw: number[];
}
export function diceSide(side: StatsV2StoredSide): DiceSide {
  return {
    blockKd: luckFigure([side.blockKd]), blockBad: luckFigure([side.blockBad], false),
    dodges: DODGE_BANDS.map((band) => ({ band, roll: rollFigures(side.dodge[band]) })), rush: rollFigures(side.rush),
    armour: luckFigure([side.armour]), ko: luckFigure([side.ko], false), cas: luckFigure([side.cas], false),
    injured: { ...side.injured }, injuryRaw: side.injuryRaw.slice(2, 13),
  };
}

// ---- game flow ----

export interface FlowSide {
  /** turns with N players on the pitch at the first activation: index 0 = 4 or fewer, then 5 .. 11 */
  pitch: number[];
  average: number | null;
  shortPct: number | null; down2Pct: number | null;
  missing: Record<MissingCause, number>;
  knockdowns: Record<KnockdownCause, number>;
  turns: number;
}
export function flowSide(side: StatsV2StoredSide): FlowSide {
  const total = side.pitch.reduce((a, c) => a + c, 0);
  const sum = side.pitch.reduce((a, c, i) => a + c * i, 0);
  return {
    pitch: [side.pitch.slice(0, 5).reduce((a, c) => a + c, 0), ...side.pitch.slice(5, 12)],
    average: avg(sum, total), shortPct: pct(side.shortTurns, side.turns), down2Pct: pct(side.down2Turns, side.turns),
    missing: { ...side.missing }, knockdowns: { ...side.knockdowns }, turns: side.turns,
  };
}
export type PitchBucket = '11' | '10' | '9-';
export const PITCH_BUCKETS: readonly PitchBucket[] = ['11', '10', '9-'];
const pitchBucket = (on: number): PitchBucket => (on >= 11 ? '11' : on === 10 ? '10' : '9-');
/** Blocks per turn by YOUR players on the pitch: given in your turns, received in theirs. */
export function blocksByPitch(turns: readonly StatsV2Turn[]): { bucket: PitchBucket; myTurns: number; given: number | null; theirTurns: number; received: number | null }[] {
  return PITCH_BUCKETS.map((bucket) => {
    const mine = turns.filter((t) => t.s === 0 && pitchBucket(t.on[0]) === bucket);
    const theirs = turns.filter((t) => t.s === 1 && pitchBucket(t.on[0]) === bucket);
    return { bucket, myTurns: mine.length, given: avg(mine.reduce((a, t) => a + t.blk[0], 0), mine.length),
      theirTurns: theirs.length, received: avg(theirs.reduce((a, t) => a + t.blk[1], 0), theirs.length) };
  });
}

// ---- by turn number ----

export type TurnSeries = 'pitch' | 'blocks' | 'knockdowns' | 'injuries' | 'luck' | 'turnovers';
export const TURN_SERIES: readonly TurnSeries[] = ['pitch', 'blocks', 'knockdowns', 'injuries', 'luck', 'turnovers'];
export interface TurnCell {
  /** turns of this side at this half and number */
  turns: number;
  pitch: number | null;
  /** in this side's own turns, per turn: blocks it threw, knockdowns and KOs + casualties it caused on the other side */
  blocks: number | null; knockdowns: number | null; injuries: number | null;
  /** passes minus expected on tested rolls, per turn */
  luck: number | null;
  /** share of turns that ended in a turnover, 0..100 */
  turnovers: number | null;
}
export interface TurnRow { half: 1 | 2; turn: number; you: TurnCell; them: TurnCell }
/** Per half (turns 1-8 of each): each side's own turns at that number. Overtime is left out. */
export function byTurn(turns: readonly StatsV2Turn[]): TurnRow[] {
  const cell = (rows: StatsV2Turn[], s: 0 | 1): TurnCell => {
    const n = rows.length;
    const sum = (f: (t: StatsV2Turn) => number) => rows.reduce((a, t) => a + f(t), 0);
    const o = s === 0 ? 1 : 0;
    return { turns: n, pitch: avg(sum((t) => t.on[s]), n), blocks: avg(sum((t) => t.blk[s]), n), knockdowns: avg(sum((t) => t.kd[o]), n),
      injuries: avg(sum((t) => t.ko[o] + t.cas[o]), n), luck: avg(sum((t) => t.lk[s]), n), turnovers: pct(rows.filter((t) => t.to).length, n) };
  };
  const out: TurnRow[] = [];
  for (const half of [1, 2] as const) {
    for (let turn = 1; turn <= 8; turn++) {
      const at = turns.filter((t) => t.h === half && t.t === turn);
      out.push({ half, turn, you: cell(at.filter((t) => t.s === 0), 0), them: cell(at.filter((t) => t.s === 1), 1) });
    }
  }
  return out;
}
