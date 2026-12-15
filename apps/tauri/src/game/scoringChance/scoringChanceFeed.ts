// Turns shown positions into the number on the scoreboard: one search at a time, the newest position wins, five seconds at most.
import { shallowRef } from 'vue';
import type { EnginePosition } from './engine';
import type { ChanceGoal, ScoringMoment } from './position';

/** Owner 12-14: no answer after this long and the box reads ??% ("Unable to Calculate!" on hover). */
export const SCORING_CHANCE_LIMIT_MS = 5000;
/** A position must stand this long before it is worth a search (fast replays, seeking). */
const SETTLE_MS = 120;
const KEEP = 200;

export type ScoringChanceView =
  | { kind: 'hidden' }
  | { kind: 'working'; side: 'home' | 'away'; goal: ChanceGoal }
  | { kind: 'unable'; side: 'home' | 'away'; goal: ChanceGoal; stale: boolean }
  | { kind: 'value'; side: 'home' | 'away'; goal: ChanceGoal; chance: number; stale: boolean };

type WorkerLike = Pick<Worker, 'postMessage' | 'terminate'> & { onmessage: ((e: MessageEvent) => void) | null; onerror: ((e: ErrorEvent) => void) | null };

export function createScoringChanceFeed(makeWorker: () => WorkerLike) {
  const view = shallowRef<ScoringChanceView>({ kind: 'hidden' });
  const known = new Map<string, number | null>();
  let worker: WorkerLike | null = null, searching = false, id = 0;
  let settle: ReturnType<typeof setTimeout> | undefined, limit: ReturnType<typeof setTimeout> | undefined;
  let shownTurn = '', wanted = '';

  const stop = () => {
    clearTimeout(settle); clearTimeout(limit);
    id++;
    if (searching) { worker?.terminate(); worker = null; searching = false; } // a running search cannot be interrupted, only dropped
  };
  const show = (side: 'home' | 'away', goal: ChanceGoal, chance: number | null) => { view.value = chance === null ? { kind: 'unable', side, goal, stale: false } : { kind: 'value', side, goal, chance, stale: false }; };
  const dim = (side: 'home' | 'away', goal: ChanceGoal, turn: string) => {
    const v = view.value;
    if (shownTurn !== turn || v.kind === 'hidden' || v.kind === 'working' || v.goal !== goal) { if (v.kind !== 'working' || v.side !== side || v.goal !== goal) view.value = { kind: 'working', side, goal }; }
    else if (!v.stale) view.value = { ...v, stale: true };
  };
  /** Neon r1: while a player acts nothing new may appear: this turn's last number stays (dimmed, under its own label, even if
   *  the ball changes hands mid-activation), and with no number for this turn the box stays empty. */
  const hold = (turn: string) => {
    const v = view.value;
    if ((v.kind === 'value' || v.kind === 'unable') && shownTurn === turn) { if (!v.stale) view.value = { ...v, stale: true }; }
    else if (v.kind !== 'hidden') view.value = { kind: 'hidden' };
  };
  const usable = (c: unknown): number | null => (typeof c === 'number' && Number.isFinite(c) && c >= 0 && c <= 1 ? c : null);
  const search = (key: string, side: 'home' | 'away', goal: ChanceGoal, turn: string, position: EnginePosition) => {
    const mine = ++id;
    const done = (chance: number | null, keep: boolean) => {
      if (mine !== id || !searching) return; // Neon r2: nothing late from an idle worker
      clearTimeout(limit); searching = false;
      if (keep) { known.set(key, chance); if (known.size > KEEP) known.delete(known.keys().next().value!); }
      shownTurn = turn; show(side, goal, chance);
    };
    // the clock is the same for every viewer, so an over-time answer is kept; a broken worker is not, and is tried afresh next time
    const fail = (keep: boolean) => { if (mine !== id || !searching) return; worker?.terminate(); worker = null; done(null, keep); };
    searching = true;
    limit = setTimeout(() => fail(true), SCORING_CHANCE_LIMIT_MS);
    try {
      worker ??= makeWorker();
      worker.onmessage = (e) => { if ((e.data as { id: number }).id === mine) done(usable((e.data as { chance?: unknown }).chance), true); };
      worker.onerror = () => fail(false);
      worker.postMessage({ id: mine, position, maxMs: SCORING_CHANCE_LIMIT_MS, goal });
    } catch { fail(false); }
  };
  return {
    view,
    /** `null`: this viewer may not see it, or it is switched off. Nothing runs and nothing is kept. */
    update(moment: ScoringMoment | null) {
      if (!moment || moment.kind === 'none') {
        if (!moment) { known.clear(); stop(); worker?.terminate(); worker = null; } else stop();
        wanted = ''; shownTurn = '';
        if (view.value.kind !== 'hidden') view.value = { kind: 'hidden' };
        return;
      }
      const { side, turn, goal } = moment;
      // Owner 12-14: the number never changes while a player is acting. An unfinished search is dropped, not shown late.
      if (moment.kind === 'busy') { stop(); wanted = ''; hold(turn); return; }
      const { position } = moment, key = `${goal}|${turn}|${JSON.stringify(position)}`;
      if (key === wanted) return;
      stop();
      wanted = key;
      const old = known.get(key);
      if (old !== undefined) { shownTurn = turn; show(side, goal, old); return; }
      dim(side, goal, turn);
      settle = setTimeout(() => search(key, side, goal, turn, position), SETTLE_MS);
    },
    dispose() { stop(); worker?.terminate(); worker = null; known.clear(); wanted = ''; shownTurn = ''; view.value = { kind: 'hidden' }; },
  };
}
