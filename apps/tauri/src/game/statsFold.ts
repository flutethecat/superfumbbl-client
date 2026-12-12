// Owner 12-10 (spec-statistics-panel-2026-12-10 section 5, "One computation path"): the live game, the wire-log backfill
// and the FUMBBL replay sync all build a game's statistics through THIS fold, so a game gives identical numbers whichever
// way it was recorded. The fold owns its own copy of the match model: it applies each server frame with the replay
// applier (replayModel.applyReplayCommand - the same applier the replayer and the sync use), then hands the frame and the
// model after it to the dice step (spectatorDiceLedger.tallyDiceCommand, unchanged) and to the statsV2 step.
//
// Frames are taken in the order given and a commandNr already taken is dropped (a reconnect re-sends nothing the fold
// wants twice). A later game state (a reconnect) re-seeds the model; when frames were missed in between (its commandNr
// is past the last frame taken) the result is marked `gaps`.
import type { GameJson } from '@fumbbl40k/ffb-protocol';
import { emptyDiceStats, emptyTally, type DiceStats, type DiceTally } from './diceStats';
import { emptyBucket, likelihoodOf, type LuckBucket } from './diceLuck';
import { applyReplayCommand, normalizeZappedPlayerSnapshots, REPLAY_MODEL_COMMANDS } from './replay/replayModel';
import { commandReports, tallyDiceCommand } from './spectatorDiceLedger';
import { turnSideIsHome } from './blastinSecondBeat';
import {
  emptyStatsV2Fold, stepStatsV2, STATS_V2_VERSION, DODGE_BANDS,
  type DodgeBand, type Pair, type SideIx, type StatsV2Fold, type StatsV2Side, type StatsV2Turn,
} from './statsV2';

type Command = Record<string, unknown>;

/** A side's figures as stored: the statsV2 side plus the dice-luck buckets this game's dice step built for it. */
export interface StatsV2StoredSide extends Omit<StatsV2Side, 'dodge'> {
  dodge: Record<DodgeBand, { b: LuckBucket; rr: number }>;
  /** the dice step's Armour row bucket for this side's rolls against the opponent (the Likelihood row's own) */
  armour: LuckBucket;
  /** the dice step's Block and Injury row buckets (this side's block dice; its injury rolls on the opponents' players):
   *  the luck chain's authority (Sol r4). Absent on records kept before them. */
  block?: LuckBucket;
  injury?: LuckBucket;
}

/** The per-game record block (CoachGameRecord.statsV2). Pairs are [mine, theirs]. */
export interface StatsV2Record {
  v: typeof STATS_V2_VERSION;
  /** how the record was made: the live game, a wire log, a replay */
  source: 'live' | 'wire' | 'replay';
  /** the fold saw the game from before the first kick-off to its final whistle, with no frames missed */
  complete: boolean;
  sides: Pair<StatsV2StoredSide>;
  turns: StatsV2Turn[];
  /** toss winner as 0 (me) / 1 (them) */
  toss: { won: SideIx | null; receive: boolean | null };
  kickoffs: number; received: Pair<number>;
}

export interface GameStatsResult {
  model: GameJson;
  dice: DiceStats;
  v2: StatsV2Fold;
  /** seeded before any dice were rolled (the pre-game state or a replay seed) */
  fromKickoff: boolean;
  gaps: boolean;
  finished: boolean;
  /** the applier refused a frame: everything after it was not taken (the result is partial) */
  broken: boolean;
}

/** The seed is before any rolled dice: no half started, or the first half still in its set-up with no turn played. */
function beforeKickoff(model: GameJson): boolean {
  const turns = Number(model.turnDataHome?.turnNr ?? 0) + Number(model.turnDataAway?.turnNr ?? 0);
  if (turns > 0) return false;
  // Sol r2 #6: only the game's start - a set-up or kick-off snapshot may already be past the toss or a kick-off
  return Number(model.half ?? 0) < 1 || String(model.turnMode ?? '') === 'startGame';
}

export class GameStatsFold {
  private model: GameJson | null = null;
  private readonly dice: DiceStats;
  private readonly v2 = emptyStatsV2Fold();
  private ordinal = 0;
  private lastNr: number | null = null;
  private fromKickoff = false;
  private gaps = false;
  private broken = false;
  /** after a re-seed the snapshot's own position is unknown (FFB sends every game state with commandNr 0): the next
   *  numbered frame must be the one after the last frame taken, or frames were missed (Sol r1 #2) */
  private expectNext: number | null = null;

  constructor(readonly gameId: string) { this.dice = emptyDiceStats(gameId); }

  get seeded(): boolean { return this.model != null; }

  /** The inputs disagree (two wire logs state one frame differently): the result cannot be called complete. */
  markGaps(): void { this.gaps = true; }

  /** A `serverGameState` (or a replay seed). The first seeds the model; a later one re-seeds it. A positive commandNr
   *  newer than the last frame taken says frames were missed; any other re-seed is checked at the next numbered frame. */
  gameState(game: GameJson, commandNr: number | null = null): void {
    if (this.broken) return;
    if (this.model == null) this.fromKickoff = beforeKickoff(game);
    else if (commandNr != null && commandNr > 0 && this.lastNr != null && commandNr > this.lastNr) this.gaps = true;
    else if (this.lastNr != null) this.expectNext = this.lastNr + 1;
    const model = structuredClone(game);
    normalizeZappedPlayerSnapshots(model); // as the shown model and the replay seed (Sol r1 #8)
    this.model = model;
    if (commandNr != null && (this.lastNr == null || commandNr > this.lastNr)) this.lastNr = commandNr;
  }

  /** One server frame. Frames before the first game state, outside the model commands, or already taken are dropped. */
  command(raw: Command): void {
    if (this.broken || !this.model || !REPLAY_MODEL_COMMANDS.has(String(raw.netCommandId))) return;
    const nr = typeof raw.commandNr === 'number' ? raw.commandNr : null;
    if (nr != null && this.lastNr != null && nr <= this.lastNr) return;
    if (nr != null && this.expectNext != null) {
      if (nr > this.expectNext) this.gaps = true;
      this.expectNext = null;
    }
    const command = structuredClone(raw);
    const model = this.model;
    try {
      const homeWas = turnSideIsHome(model);
      applyReplayCommand(model, command as never);
      if (nr != null) this.lastNr = nr;
      const reports = commandReports(command);
      const turnover = tallyDiceCommand(this.dice, ++this.ordinal, homeWas, model, command, reports);
      const changes = (command.modelChangeList as { modelChangeArray?: never[] } | undefined)?.modelChangeArray ?? [];
      stepStatsV2(this.v2, model, changes, reports, turnover);
    } catch (error) {
      console.warn('[statsFold] frame could not be followed; the rest of the game is not taken', error);
      this.broken = true;
    }
  }

  result(): GameStatsResult | null {
    if (!this.model) return null;
    // Sol r2 #2: a re-seed whose continuity no later frame confirmed (the game finished while away) is not complete
    return { model: this.model, dice: this.dice, v2: this.v2, fromKickoff: this.fromKickoff, gaps: this.gaps || this.expectNext != null,
      finished: !!(this.model as { finished?: unknown }).finished, broken: this.broken };
  }
}

/** A whole game through the fold: the seed, then the frames in order. */
export function foldGame(gameId: string, seed: GameJson, commands: Iterable<Command>, seedCommandNr: number | null = null): GameStatsResult | null {
  const fold = new GameStatsFold(gameId);
  fold.gameState(seed, seedCommandNr);
  for (const c of commands) fold.command(c);
  return fold.result();
}

/** Per-turn luck kept to 3 decimals: the record stays a few KB (spec Q15). */
const round3 = (x: number) => Math.round(x * 1000) / 1000;
function bucketOrEmpty(b: LuckBucket | undefined): LuckBucket { return b ? structuredClone(b) : emptyBucket(); }
function storedSide(side: StatsV2Side, tally: DiceTally): StatsV2StoredSide {
  const copy = structuredClone(side);
  // Sol r4: the Dice pane's Block and Injury rows ride along, the authority for the luck chain's block and injury links
  return { ...copy, armour: bucketOrEmpty(tally.luck?.armour), block: bucketOrEmpty(tally.luck?.block), injury: bucketOrEmpty(tally.luck?.injury) };
}

/** The record block for the coach on `mySide`; null when the fold has nothing. */
export function statsV2Record(result: GameStatsResult, mySide: 'home' | 'away', source: StatsV2Record['source']): StatsV2Record | null {
  const { model, dice, v2 } = result;
  const teams = [String(model.teamHome?.teamId ?? ''), String(model.teamAway?.teamId ?? '')];
  const tally = (ix: number) => dice.teams[teams[ix]!] ?? emptyTally();
  const me = mySide === 'home' ? 0 : 1, them = 1 - me;
  const flip = <T>(p: Pair<T>): Pair<T> => [p[me]!, p[them]!];
  const ix = (s: SideIx | null): SideIx | null => (s == null ? null : ((s === me ? 0 : 1) as SideIx));
  return {
    v: STATS_V2_VERSION,
    source,
    complete: result.fromKickoff && !result.gaps && !result.broken && result.finished,
    sides: [storedSide(v2.sides[me]!, tally(me)), storedSide(v2.sides[them]!, tally(them))],
    turns: v2.turnRows.map((r) => ({ ...r, s: ix(r.s)!, on: flip(r.on), blk: flip(r.blk), kd: flip(r.kd), ko: flip(r.ko), cas: flip(r.cas), lk: flip(r.lk).map(round3) as Pair<number> })),
    toss: { won: ix(v2.toss.won), receive: v2.toss.receive },
    kickoffs: v2.kickoffs,
    received: flip(v2.received),
  };
}

/** Both teams' dice tallies from a fold result (the shape the history record and the end screen read). */
export function foldTallies(result: GameStatsResult): { home: DiceTally; away: DiceTally } {
  const { model, dice } = result;
  return { home: dice.teams[String(model.teamHome.teamId)] ?? emptyTally(), away: dice.teams[String(model.teamAway.teamId)] ?? emptyTally() };
}

/** Bands for a dodge table row, re-exported for readers. */
export { DODGE_BANDS };
/** Likelihood of a stored bucket (the same maths as every Likelihood row). */
export const bucketLikelihood = (b: LuckBucket | undefined) => likelihoodOf([b]);
