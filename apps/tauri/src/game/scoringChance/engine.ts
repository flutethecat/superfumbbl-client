// @ts-nocheck - this package checks array reads (noUncheckedIndexedAccess); the solver indexes flat number arrays in every
// inner loop and is checked without that flag, and by its own tests and dice simulation, in the study it comes from.
// Scoring chance: the best chance the acting team scores a touchdown before this team turn ends, if its coach goes for it.
// Spec: docs/artifact-orchestration/spec-spectator-scoring-chance-2026-12-14.md. Pure: no I/O, no Vue, no renderer.
//
// How it works. A turn is a chain of activations. Each link is solved exactly by backward induction over (square, squares
// of movement left, Break Tackle / Dodge / Sure Feet left, team rerolls left), with the next link's value as its
// terminal value, so rerolls are always spent where they are worth most along the chain. The chains searched:
//   run / hand-off / pass, pass then hand-off, hand-off then pass, a receiver who first walks into the end zone,
//   picking up a loose ball first, and before any of those ONE blitz by another player (from every square round the
//   target, with or without one team-mate walked in to assist), or a blitz by the player with the ball on his way.
// A chain nobody searched can only make the true chance higher, so the number is a floor, not an exact value.
//
// Rules: BB2025, FFB upstream/Live. Cited classes: mechanics/bb2025/PassMechanic (ranges, accuracy),
// modifiers/PassModifierCollection, modifiers/bb2025/CatchModifierCollection, mechanics/bb2025/JumpMechanic,
// factory/bb2025/JumpModifierFactory, server/util/ServerUtilPlayer#findBlockStrength, server/util/UtilServerPushback,
// skill/bb2025/{Dodge,SteadyFooting,BreakTackle,CloudBurster}.

export interface EnginePlayer {
  id: string; side: 'home' | 'away'; x: number | null; y: number | null; state: string; stateRaw?: number;
  ma: number; st: number; ag: number; pa: number; skills: string[];
  /** Loner's roll (2..6); 4 when not given. */
  loner?: number;
  /** Already activated this turn. */
  used?: boolean;
}
export interface EnginePosition {
  acting: 'home' | 'away'; players: EnginePlayer[]; ball: [number, number] | null; holder: string | null;
  rerolls: number; weather: string | null;
  blitzUsed?: boolean; passUsed?: boolean; handOffUsed?: boolean; throwUsed?: boolean;
}
/**
 * `maxSolves` stops starting new plans after that many; what has been found by then still holds as a floor (`capped`).
 * `maxMs` gives up altogether: a search cut off by the clock would show different viewers different numbers.
 */
export interface Options { maxSolves?: number; maxMs?: number }

const W = 26, H = 15, N = W * H, GOAL = 25;
const DX = [-1, 0, 1, -1, 1, -1, 0, 1], DY = [-1, -1, -1, 0, 0, 1, 1, 1];
export const at = (x: number, y: number) => y * W + x;
const inside = (x: number, y: number) => x >= 0 && x < W && y >= 0 && y < H;
const cheb = (a: number, b: number) => Math.max(Math.abs((a % W) - (b % W)), Math.abs(((a / W) | 0) - ((b / W) | 0)));
export const chance = (target: number) => (7 - Math.max(2, Math.min(6, target))) / 6;
const ROOTED = 0x0400, CONFUSED = 0x0200, HYPNOTIZED = 0x0800;

/** A player on the solver's board. x is mirrored so the acting team always scores at x = 25. */
export interface Pl {
  i: number; id: string; mine: boolean; sq: number; up: boolean; prone: boolean; used: boolean;
  ma: number; st: number; ag: number; pa: number; sk: Set<string>; loner: number; tz: boolean; rooted: boolean;
}
type Vec = Float64Array;
/** What happens when a player stops on a square. `v` is indexed by rerolls left, or by the walker's whole state. */
export interface Term { v: Vec; act: Act; /** the choice for each number of rerolls left, when it differs */ acts?: Act[] }
export type Act =
  | { t: 'score' } | { t: 'hand' | 'pass'; to: number; p: number; after: Vec }
  | { t: 'stop' } | { t: 'throw'; who: number; aim: number; q: [number, number]; land: (sq: number, sub: boolean) => Vec } | { t: 'block'; target: number; from: number; blk: Block; /** an ordinary block: no move, no rush, the blitz is still there */ stand?: boolean } | { t: 'pickup'; p: number; next: Walk; k: number };

interface Board { pl: Pl[]; occ: Int8Array; mk: Int8Array; tz: Int8Array; tackle: Uint8Array; tail: Int8Array; dt: Uint8Array; dp: Int8Array; down: Uint8Array }

function makeBoard(pl: Pl[]): Board {
  const b: Board = { pl, occ: new Int8Array(N).fill(-1), mk: new Int8Array(N), tz: new Int8Array(N), tackle: new Uint8Array(N), tail: new Int8Array(N), dt: new Uint8Array(N), dp: new Int8Array(N), down: new Uint8Array(N) };
  for (const p of pl) {
    if (p.sq < 0) continue;
    b.occ[p.sq] = p.i;
    if (!p.up) b.down[p.sq] = 1;
    if (p.mine || !p.up) continue;
    const x = p.sq % W, y = (p.sq / W) | 0;
    if (p.sk.has('Disturbing Presence')) for (let Y = Math.max(0, y - 3); Y <= Math.min(H - 1, y + 3); Y++) for (let X = Math.max(0, x - 3); X <= Math.min(W - 1, x + 3); X++) b.dp[at(X, Y)]++;
    if (!p.tz) continue;
    for (let d = 0; d < 8; d++) if (inside(x + DX[d], y + DY[d])) {
      const j = at(x + DX[d], y + DY[d]);
      b.mk[j]++;
      if (!p.sk.has('Titchy')) b.tz[j]++;
      if (p.sk.has('Tackle')) b.tackle[j] = 1;
      if (p.sk.has('Prehensile Tail')) b.tail[j]++;
      if (p.sk.has('Diving Tackle')) b.dt[j] = 1;
    }
  }
  return b;
}

/** One solved activation: value at the start, and (when kept) every layer, so a simulator can follow the same choices. */
export interface Walk {
  p: Pl; start: number; v: Vec; S: number; T: number; nb: number; nd: number; nf: number; budget: number; gfi: number; pg: number;
  rec: Vec[]; layers: Vec[] | null; term: (i: number, k: number) => Term | null; b: Board; activation: number; o: WalkOptions;
}
export interface WalkOptions { goal?: (x: number, y: number) => number; from?: { sq: number; max: number }; hitting?: boolean; all?: boolean }

const RANGE = ['TQQQSSSLLLLBBB', 'QQQQSSSLLLLBBB', 'QQQSSSSLLLLBBB', 'QQSSSSSLLLBBB ', 'SSSSSSLLLLBBB ', 'SSSSSLLLLBBB  ', 'SSSSLLLLLBBB  ',
  'LLLLLLLLBBB   ', 'LLLLLLLBBBB   ', 'LLLLLBBBBB    ', 'LLLBBBBBB     ', 'BBBBBBB       ', 'BBBBB         ', 'BBB           '];

/** UtilPassing.canIntercept, relative to the thrower. */
function inLane(rx: number, ry: number, ix: number, iy: number): boolean {
  const a = (rx - ix) ** 2 + (ry - iy) ** 2, b = ix * ix + iy * iy, c = rx * rx + ry * ry;
  let d = Infinity;
  for (const u of [0.5, -0.5]) for (const v of [0.5, -0.5]) d = Math.min(d, Math.abs(ry * (ix + u) - rx * (iy + v)));
  return c > a && c > b && 1.74 > 2 * d / Math.sqrt(c);
}

/** The same answers, looked up: for each throw (rx, ry), which relative squares are in its lane. */
const LANES = new Map<number, Uint8Array>();
function lanesOf(rx: number, ry: number): Uint8Array {
  const key = (rx + 13) * 27 + ry + 13;
  let t = LANES.get(key);
  if (!t) { t = new Uint8Array(729); for (let a = -13; a <= 13; a++) for (let c = -13; c <= 13; c++) if (inLane(rx, ry, a, c)) t[(a + 13) * 27 + c + 13] = 1; LANES.set(key, t); }
  return t;
}

export type Face = 'skull' | 'both' | 'push' | 'stumble' | 'pow';
export const FACES: Face[] = ['skull', 'both', 'push', 'push', 'stumble', 'pow'];
export interface Outcome { v: Vec; moves: { i: number; sq: number; up: boolean }[]; next?: Walk; k?: number; /** the choice for each index of v */ alts?: Outcome[] }
/** plans[t] = the first activation to make with t rerolls left. */
export interface Solved { v: Vec; plans: (Walk | null)[]; labels: string[] }
export interface Block { dice: number; mineChooses: boolean; face: Record<Face, Outcome | null>; even?: Block; dauntless?: number }

const UNSUPPORTED_NOTE = ['Leap', 'Pogo', 'Swoop', 'Hypnotic Gaze', 'Ball and Chain', 'Hail Mary Pass', 'Frenzy'];

/** A team-mate who can take the ball: `v` when the giver stays on his own square, `open` when he has left it. */
/** A plan that starts with a walk: `again` repeats the walk on a board where somebody has moved. `by` is who walks, when it is not the receiver. */
interface Approach { v: Vec; w: Walk; by: number; again: (bd: Board) => Vec }
interface Give { p: Pl; v: Vec; open: Vec; after: Vec; pass: boolean; wide: boolean; redo: (bd: Board, giver: number) => Vec; seen: Map<number, Vec> }

export class OutOfTime extends Error {}
class Wall extends Error {}

export class Solver {
  readonly R: number; readonly T: number; readonly pl: Pl[]; readonly weather: string;
  readonly ball: number; readonly holder: number; readonly pos: EnginePosition;
  readonly ones: Vec; readonly zeros: Vec; readonly rain: number;
  solves = 0; walks = 0; capped = false; readonly max: number; readonly until: number;
  private memo = new Map<string, Solved>();
  private depth = 0;
  private wall = Infinity;
  private pool: Float64Array[][] = [];
  private runs = new Map<string, Walk>();

  constructor(pos: EnginePosition, opt: Options = {}) {
    this.pos = pos; this.R = Number.isFinite(pos.rerolls) ? Math.max(0, Math.min(3, Math.floor(pos.rerolls))) : 0; this.T = this.R + 1;
    this.weather = pos.weather ?? ''; this.rain = this.weather === 'Pouring Rain' ? 1 : 0;
    this.max = opt.maxSolves ?? Infinity; this.until = opt.maxMs ? performance.now() + opt.maxMs : Infinity;
    this.ones = new Float64Array(this.T).fill(1); this.zeros = new Float64Array(this.T);
    const mx = (x: number) => (pos.acting === 'home' ? x : 25 - x);
    this.pl = pos.players.filter((p) => Number.isInteger(p.x) && Number.isInteger(p.y) && inside(p.x!, p.y!)).map((p, i) => {
      const raw = p.stateRaw ?? 0, up = p.state === 'standing' || p.state === 'moving' || p.state === 'blocked';
      const sk = new Set(p.skills);
      return {
        i, id: p.id, mine: p.side === pos.acting, sq: at(mx(p.x!), p.y!), up, prone: p.state === 'prone', used: !!p.used,
        ma: p.ma ?? 0, st: p.st ?? 3, ag: p.ag ?? 4, pa: p.pa ?? 0, sk, loner: sk.has('Loner') ? chance(p.loner ?? 4) : 1,
        tz: up && !(raw & (CONFUSED | HYPNOTIZED)), rooted: !!(raw & ROOTED),
      };
    });
    this.ball = pos.ball && Number.isInteger(pos.ball[0]) && Number.isInteger(pos.ball[1]) && inside(pos.ball[0], pos.ball[1]) ? at(mx(pos.ball[0]), pos.ball[1]) : -1;
    this.holder = pos.holder ? this.pl.findIndex((p) => p.id === pos.holder) : -1;
  }

  // ---- single rolls on a value vector (rerolls left is the lowest dimension) ----

  /** One roll with success chance q. `free`: a skill reroll only this roll can use. */
  private roll(q: number, next: Vec, free: boolean, loner: number): Vec {
    const T = this.T, out = new Float64Array(next.length);
    for (let s = 0; s < next.length; s++) {
      const t = s % T;
      const again = Math.max(free ? q * next[s] : 0, t ? loner * q * next[s - 1] : 0);
      out[s] = q * next[s] + (1 - q) * again;
    }
    return out;
  }
  private catchChance(m: Pl, b: Board, sq: number, thrown: boolean): number {
    return chance(m.ag + (m.sk.has('Nerves of Steel') ? 0 : b.tz[sq]) + this.rain + b.dp[sq] - (m.sk.has('Extra Arms') ? 1 : 0) - (thrown && m.sk.has('Diving Catch') ? 1 : 0));
  }
  private caught(m: Pl, b: Board, sq: number, next: Vec, thrown: boolean): Vec {
    return this.roll(this.catchChance(m, b, sq, thrown), next, m.sk.has('Catch'), m.loner);
  }
  /** Chance one throw is accurate and not intercepted: [pass chance, chance it is stolen]. Null when out of range. */
  private passChance(c: Pl, b: Board, i: number, j: number): [number, number] | null {
    const x = i % W, y = (i / W) | 0, X = j % W, Y = (j / W) | 0, dx = Math.abs(X - x), dy = Math.abs(Y - y);
    if (dx > 13 || dy > 13 || !(c.pa > 0)) return null;
    const r = RANGE[dy][dx];
    if (r === ' ' || r === 'T' || (this.weather === 'Blizzard' && (r === 'L' || r === 'B'))) return null;
    const far = r === 'L' || r === 'B';
    const target = c.pa + 'QSLB'.indexOf(r) + (c.sk.has('Nerves of Steel') ? 0 : b.tz[i]) + b.dp[i] + (this.weather === 'Very Sunny' ? 1 : 0)
      - (c.sk.has('Accurate') && !far ? 1 : 0) - (c.sk.has('Cannoneer') && far ? 1 : 0);
    let stolen = 0;
    const lane = lanesOf(X - x, Y - y);
    if (!c.sk.has('Cloud Burster')) for (const f of b.pl) if (!f.mine && f.tz && f.sq >= 0 && Math.abs((f.sq % W) - x) <= 13 && Math.abs(((f.sq / W) | 0) - y) <= 13 && lane[((f.sq % W) - x + 13) * 27 + ((f.sq / W) | 0) - y + 13] && !f.sk.has('No Ball')) stolen = Math.max(stolen, chance(f.ag + 3 + this.rain));
    return [chance(target), stolen];
  }
  private thrown(c: Pl, b: Board, i: number, j: number, next: Vec): { v: Vec; p: number } | null {
    const q = this.passChance(c, b, i, j);
    if (!q) return null;
    const v = this.roll(q[0], next, c.sk.has('Pass'), c.loner);
    if (q[1]) for (let s = 0; s < v.length; s++) v[s] *= 1 - q[1];
    return { v, p: q[0] };
  }

  /** Chance the activation itself goes ahead (negative traits). */
  private activation(p: Pl, b: Board, hitting: boolean): number {
    const has = (s: string) => p.sk.has(s);
    if (has('Bone Head')) return 5 / 6;
    if (has('Take Root')) return p.rooted ? 1 : 5 / 6;
    if (has('Really Stupid')) {
      for (const m of b.pl) if (m.mine && m.i !== p.i && m.up && m.sq >= 0 && cheb(m.sq, p.sq) === 1 && !m.sk.has('Really Stupid')) return 5 / 6;
      return 3 / 6;
    }
    if (has('Unchannelled Fury') || has('Animal Savagery')) return hitting ? 5 / 6 : 3 / 6;
    if (has('Bloodlust')) return 4 / 6;
    return 1;
  }

  // ---- one activation ----

  /** term(square, squares left) = what stopping there is worth. `from`: start elsewhere with `left` squares (mid-activation). */
  walk(p: Pl, b: Board, term: (i: number, k: number) => Term | null, o: WalkOptions = {}, keep = false): Walk {
    if (performance.now() > this.until) throw new OutOfTime();
    if (++this.walks > this.wall) throw new Wall();
    const T = this.T, sk = p.sk, start = o.from ? o.from.sq : p.sq;
    let ma = p.rooted ? 0 : p.ma;
    const gfi = p.rooted ? 0 : sk.has('Sprint') ? 3 : 2;
    let budget = ma + gfi;
    if (!o.from && p.prone) { ma = sk.has('Jump Up') ? ma : ma - 3; budget = ma < 0 ? -1 : ma + gfi; }
    if (o.from) budget = Math.min(budget, o.from.max);
    const nb = sk.has('Break Tackle') ? 2 : 1, nd = sk.has('Dodge') ? 2 : 1, nf = sk.has('Sure Feet') ? 2 : 1, S = nb * nd * nf * T;
    const pg = chance((this.weather === 'Blizzard' ? 3 : 2) + (sk.has('Drunkard') ? 1 : 0)), act = o.from ? 1 : this.activation(p, b, !!o.hitting);
    const w: Walk = { p, start, v: new Float64Array(S), S, T, nb, nd, nf, budget, gfi, pg, rec: [], layers: keep ? [] : null, term, b, activation: act, o };
    const goal = o.goal;
    const sx = start % W, sy = (start / W) | 0;
    if (budget < 0 || (goal && !o.all && goal(sx, sy) > budget)) return w;
    const bonus = (sk.has('Two Heads') ? 1 : 0), stunty = sk.has('Stunty');
    const bt = nb === 2 ? (p.st >= 5 ? 3 : p.st === 4 ? 2 : 1) : 0, steady = sk.has('Steady Footing') ? 1 / 6 : 0, lf = p.loner;
    // squares are only ever read after they were written for that layer, so the working arrays can be used again
    const fresh = keep || !!o.all, depth = this.depth++, own = (this.pool[depth] ??= [new Float64Array(0), new Float64Array(0), new Float64Array(0)]);
    for (let n = 0; n < 3; n++) if (own[n].length < N * S) own[n] = new Float64Array(N * S * 2);
    let [p1, p2, cur] = fresh ? [new Float64Array(N * S), new Float64Array(N * S), new Float64Array(N * S)] : own;
    const U = new Float64Array(S), hi = S - 1;
    for (let k = 0; k <= budget; k++) {
      if (fresh) cur.fill(0); else for (let s = 0; s < S; s++) cur[start * S + s] = 0;
      const r = o.all ? W : budget - k;
      for (let y = Math.max(0, sy - r); y <= Math.min(H - 1, sy + r); y++) for (let x = Math.max(0, sx - r); x <= Math.min(W - 1, sx + r); x++) {
        const i = at(x, y);
        if ((b.occ[i] >= 0 && b.occ[i] !== p.i) || (goal && goal(x, y) > k)) continue;
        const o0 = i * S, tm = term(i, k);
        if (tm) { const v = tm.v; if (v.length === S) for (let s = 0; s < S; s++) cur[o0 + s] = v[s]; else for (let s = 0; s < S; s++) cur[o0 + s] = v[s % T]; }
        else for (let s = 0; s < S; s++) cur[o0 + s] = 0;
        if (k === 0) continue;
        const marked = b.mk[i] > 0, rush = k <= gfi;
        let nearDown = false;
        for (let d = 0; d < 8; d++) {
          const X = x + DX[d], Y = y + DY[d];
          if (!inside(X, Y)) continue;
          const j = at(X, Y);
          if (b.down[j] && b.occ[j] !== p.i) nearDown = true;
          if ((b.occ[j] >= 0 && b.occ[j] !== p.i) || (goal && goal(X, Y) > k - 1)) continue;
          const oj = j * S;
          if (p1[oj + hi] <= cur[o0]) continue; // the most that square is worth is no better than the least this one already is
          if (!rush && !marked) { for (let s = 0; s < S; s++) if (p1[oj + s] > cur[o0 + s]) cur[o0 + s] = p1[oj + s]; continue; }
          if (rush) for (let s = 0; s < S; s++) {
            const v = p1[oj + s], f = nf === 2 && ((s / T) | 0) % 2 === 1;
            let a = steady * v;
            if (f) { const u = p1[oj + s - T]; a = Math.max(a, (pg + (1 - pg) * steady) * u); }
            if (s % T) { const u = p1[oj + s - 1]; a = Math.max(a, lf * (pg + (1 - pg) * steady) * u + (1 - lf) * steady * v); }
            U[s] = pg * v + (1 - pg) * a;
          } else for (let s = 0; s < S; s++) U[s] = p1[oj + s];
          if (!marked) { for (let s = 0; s < S; s++) if (U[s] > cur[o0 + s]) cur[o0 + s] = U[s]; continue; }
          const target = p.ag + (stunty ? 0 : b.tz[j]) + b.tail[i] + (b.dt[i] ? 2 : 0) - bonus, pd = chance(target), pb = bt ? chance(target - bt) : pd;
          const strideD = nf * T, strideB = nd * nf * T, tackled = b.tackle[i] === 1;
          const once = (s: number) => { // one throw of the die from state s, no reroll
            const hb = nb === 2 && s >= strideB;
            return pd * U[s] + (hb ? (pb - pd) * U[s - strideB] + (1 - pb) * steady * U[s] : (1 - pd) * steady * U[s]);
          };
          for (let s = 0; s < S; s++) {
            const hb = nb === 2 && s >= strideB, hd = nd === 2 && ((s / strideD) | 0) % 2 === 1 && !tackled;
            let a = steady * U[s];
            if (hd) a = Math.max(a, once(s - strideD));
            if (s % T) a = Math.max(a, lf * once(s - 1) + (1 - lf) * steady * U[s]);
            const v = pd * U[s] + (hb ? (pb - pd) * U[s - strideB] + (1 - pb) * a : (1 - pd) * a);
            if (v > cur[o0 + s]) cur[o0 + s] = v;
          }
        }
        // a jump over a player on the ground: two squares, AG roll, one modifier per marker on the worse square
        if (nearDown && k >= 2) for (let d = 0; d < 8; d++) {
          const mxx = x + DX[d], my = y + DY[d];
          if (!inside(mxx, my) || !b.down[at(mxx, my)] || b.occ[at(mxx, my)] === p.i) continue;
          for (let e = 0; e < 8; e++) {
            const X = mxx + DX[e], Y = my + DY[e];
            if (!inside(X, Y) || Math.max(Math.abs(X - x), Math.abs(Y - y)) !== 2) continue;
            const j = at(X, Y);
            if ((b.occ[j] >= 0 && b.occ[j] !== p.i) || (goal && goal(X, Y) > k - 2)) continue;
            if (p2[j * S + hi] <= cur[o0]) continue;
            const q = chance(p.ag + Math.max(b.mk[i], b.mk[j]) + (b.tail[i] ? 1 : 0)), rushes = (k <= gfi ? 1 : 0) + (k - 1 <= gfi ? 1 : 0), g = pg ** rushes;
            for (let s = 0; s < S; s++) {
              const v0 = p2[j * S + s];
              let a = steady * v0;
              if (s % T) a = Math.max(a, lf * (q + (1 - q) * steady) * p2[j * S + s - 1] + (1 - lf) * steady * v0);
              const v = g * (q * v0 + (1 - q) * a);
              if (v > cur[o0 + s]) cur[o0 + s] = v;
            }
          }
        }
      }
      const rec = cur.slice(start * S, start * S + S);
      w.rec.push(rec);
      if (w.layers) w.layers.push(cur.slice()); else if (o.all && k === budget) w.layers = [cur.slice()];
      [p2, p1, cur] = [p1, cur, p2];
    }
    this.depth--;
    const raw = w.rec[budget];
    w.v = act < 1 ? this.roll(act, raw, false, lf) : raw;
    return w;
  }
  /** The same activation again with every layer kept, for following its choices move by move. */
  /** Let go of everything remembered between plans; the plan itself still works. */
  forget() { this.loose.clear(); this.memo.clear(); this.turns.clear(); this.runs.clear(); this.pool = []; }
  detailed(w: Walk): Walk { const d = this.walk(w.p, w.b, w.term, w.o, true); d.activation = w.activation; d.v = w.v; return d; }
  /** Value with every skill reroll unused, by team rerolls left. */
  top(w: Walk): Vec { return w.v.slice(w.S - w.T, w.S); }

  /** A plain run to the end zone. A block somewhere out of his reach does not change it, so it is kept between positions. */
  private dash(p: Pl, b: Board, hole = -1, to = -1): Walk {
    let key = `${to}:${p.i}:${p.sq}${p.up ? 'u' : ''}:`;
    const reach = p.ma + 5;
    for (const q of b.pl) if (q.i !== p.i && q.sq >= 0 && q.sq !== hole && cheb(q.sq, p.sq) <= reach) key += `${q.i},${q.sq}${q.up ? (q.tz ? 'u' : 'n') : 'd'};`;
    let w = this.runs.get(key);
    if (!w && to >= 0) { const X = to % W, Y = (to / W) | 0; w = this.walk(p, b, (i) => (i === to ? { v: this.ones, act: { t: 'stop' } } : null), { goal: (x, y) => Math.max(Math.abs(x - X), Math.abs(y - Y)) }); this.runs.set(key, w); }
    if (!w) { w = this.walk(p, b, (i) => (i % W === GOAL ? { v: this.ones, act: { t: 'score' } } : null), { goal: (x) => GOAL - x }); this.runs.set(key, w); }
    return w;
  }
  private nothing(label = 'none'): Solved { return { v: new Float64Array(this.T), plans: new Array(this.T).fill(null), labels: new Array(this.T).fill(label) }; }
  private offer(best: Solved, v: Vec, plan: Walk | null, label: string) { for (let s = 0; s < this.T; s++) if (v[s] > best.v[s] + 1e-12) { best.v[s] = v[s]; best.plans[s] = plan; best.labels[s] = label; } }
  private higher(a: Vec, b: Vec): Vec { const o = a.slice(); for (let s = 0; s < o.length; s++) if (b[s] > o[s]) o[s] = b[s]; return o; }

  // ---- everything that can happen once a lane is settled ----

  private key(pl: Pl[]): string { let s = ''; for (const p of pl) s += `${p.sq}${p.up ? 'u' : p.prone ? 'p' : 's'}${p.used ? 'x' : ''},`; return s; }

  /** Best chance with no further blitz by a player who is not carrying. `blitz`: the ball carrier may still blitz. */
  /** When false, a giver is never in the next player's way: much quicker, and never lower than the exact value. */
  exact = true;
  private quickly<X>(f: () => X): X { const was = this.exact; this.exact = false; try { return f(); } finally { this.exact = was; } }
  solve(pl: Pl[], blitz = false, held = this.holder, ballSq = this.ball): Solved {
    const key = `${this.key(pl)}|${held}|${blitz ? 1 : 0}${this.exact ? 'e' : 'q'}`, known = this.memo.get(key);
    if (known) return known;
    this.solves++;
    const deep = pl === this.pl, T = this.T, b = makeBoard(pl), mates = pl.filter((p) => p.mine && p.sq >= 0);
    const can = (p: Pl) => !p.used && (p.up || p.prone);
    const holds = (p: Pl) => !p.sk.has('No Ball') && !p.sk.has('No Hands');
    const endGoal = (x: number) => GOAL - x;
    const scored: Term = { v: this.ones, act: { t: 'score' } };
    const carrierPl = held >= 0 ? pl[held] : null;
    if (held >= 0 && !carrierPl!.mine) { const r = this.nothing('opponent has the ball'); this.memo.set(key, r); return r; }
    // a receiver can use the carrier's old square only when the carrier gave the ball away from somewhere else
    const open = carrierPl ? { ...b, occ: b.occ.slice() as Int8Array } : b;
    if (carrierPl) open.occ[carrierPl.sq] = -1;

    // V0: this player, holding the ball at the start of his activation, runs it in (or blitzes his way in)
    const V0 = new Map<number, Solved>();
    const retry = new Map<number, Approach[]>(); // each player's blitzes and throws, ready to be walked to again round a giver
    const rerun = (p: Pl, bd: Board, giver: number): Vec => {
      if (p.sq % W === GOAL && p.up) return this.ones;
      if (!can(p)) return this.zeros;
      let v = this.top(this.walk(p, bd, (i) => (i % W === GOAL ? scored : null), { goal: endGoal }));
      for (const x of retry.get(p.i) ?? []) if (x.by !== giver && x.v.some((q, n) => q > v[n] + 1e-12)) v = this.higher(v, x.again(bd));
      return v;
    };
    const runner = (p: Pl, bd: Board): Solved => {
      if (p.sq % W === GOAL && p.up) return { ...this.nothing('score'), v: this.ones };
      if (!can(p)) return this.nothing();
      const w = this.dash(p, bd);
      const best = this.nothing(), list: Approach[] = [];
      retry.set(p.i, list);
      this.offer(best, this.top(w), w, 'run');
      if (blitz && best.v[T - 1] < 0.95) for (const x of this.blitzRuns(p, bd, pl, best.v[T - 1])) { list.push(x); this.offer(best, x.v, x.w, 'blitz and run'); }
      if (deep && best.v[0] < 0.95) for (const x of this.throws(p, bd, pl, can(p))) { list.push(x); this.offer(best, x.v, x.w, 'throw team-mate'); }
      return best;
    };
    const receivers: { p: Pl; hand: Vec; thrown: Vec; handO: Vec; thrownO: Vec; wide: boolean; redo: Give['redo']; seenH: Map<number, Vec>; seenP: Map<number, Vec> }[] = [];
    for (const p of mates) {
      if (p.i === held || !holds(p) || !p.up || !p.tz) continue;
      const r = runner(p, b);
      let o = r.v;
      if (carrierPl && can(p) && r.v[0] < 0.999 && cheb(p.sq, carrierPl.sq) <= p.ma + 2) o = this.higher(r.v, this.top(this.dash(p, open, carrierPl.sq)));
      if (o[T - 1] <= 0) continue;
      V0.set(p.i, r);
      receivers.push({ p, hand: this.caught(p, b, p.sq, r.v, false), thrown: this.caught(p, b, p.sq, r.v, true), handO: this.caught(p, b, p.sq, o, false), thrownO: this.caught(p, b, p.sq, o, true), wide: r.labels.includes('throw team-mate'), redo: (bd, giver) => rerun(p, bd, giver), seenH: new Map(), seenP: new Map() });
    }
    /** What `h` is worth when the giver ends his move on square i: he can be in the way, and he cannot act again. */
    const given = (h: Give, i: number, giver: Pl): Vec => {
      const home = carrierPl ? carrierPl.sq : -1, quick = i === home ? h.v : h.open, x = h.p.sq % W;
      if (!this.exact || quick[T - 1] <= 0 || (!h.wide && !h.p.sk.has('Really Stupid') && (i % W < x || cheb(i, h.p.sq) > 3 || !can(h.p)))) return quick;
      const key = i * 32 + giver.i;
      let v = h.seen.get(key);
      if (!v) {
        const redo = (cells: number[]) => {
          // he has left his old square too, where a Really Stupid team-mate may have been counting on him
          const bd = { ...b, occ: b.occ.slice() as Int8Array, pl: b.pl.map((q) => (q.i === giver.i ? { ...q, sq: cells.length === 1 ? i : -1 } : q)) };
          if (giver.i === held) bd.occ[home] = -1;
          for (const j of cells) if (bd.occ[j] < 0) bd.occ[j] = giver.i;
          return this.caught(h.p, b, h.p.sq, h.redo(bd, giver.i), h.pass);
        };
        if (!h.wide && !h.p.sk.has('Really Stupid')) { // block a whole side at once: when that costs nothing, no single square on it does
          const y = (h.p.sq / W) | 0, side = Math.sign(((i / W) | 0) - y), group = -(giver.i * 3 + side + 2);
          let all = h.seen.get(group);
          if (!all) {
            const cells: number[] = [];
            for (let Y = Math.max(0, y - 3); Y <= Math.min(H - 1, y + 3); Y++) if (Math.sign(Y - y) === side) for (let X = x; X <= Math.min(W - 1, x + 3); X++) if (at(X, Y) !== h.p.sq) cells.push(at(X, Y));
            h.seen.set(group, all = redo(cells));
          }
          if (all.every((q, n) => q >= quick[n] - 1e-12)) return quick;
        }
        v = redo([i]);
        h.seen.set(key, v);
      }
      return v;
    };
    /** What a ball holder can do from square i: score, hand off to one of `hs`, throw to one of `ts`. */
    const terms = (c: Pl, bd: Board, hs: Give[], ts: Give[]) => {
      const memo = new Map<number, Term | null>(), stuck = c.sk.has('My Ball');
      return (i: number): Term | null => {
        const m = memo.get(i);
        if (m !== undefined) return m;
        let best: Term | null = i % W === GOAL ? scored : null;
        const add = (v: Vec, act: Act) => {
          if (!best) best = { v: v.slice(), act, acts: new Array(T).fill(act) };
          else for (let s = 0; s < T; s++) if (v[s] > best.v[s]) { best.v[s] = v[s]; best.acts![s] = act; }
        };
        if (!best && !stuck) {
          for (const h of hs) if (h.p.i !== c.i && cheb(i, h.p.sq) === 1) { const q = h.open[T - 1] > (best ? (best as Term).v[0] : 0) ? given(h, i, c) : null; if (q) add(q, { t: 'hand', to: h.p.i, p: 1, after: h.after }); }
          for (const r of ts) if (r.p.i !== c.i && (!best || r.open[T - 1] > (best as Term).v[0])) { const guess = this.thrown(c, bd, i, r.p.sq, i === (carrierPl ? carrierPl.sq : -1) ? r.v : r.open); if (!guess || (best && (best as Term).v.every((x, n) => x >= guess.v[n]))) continue; const q = this.exact ? this.thrown(c, bd, i, r.p.sq, given(r, i, c)) : guess; if (q) add(q.v, { t: 'pass', to: r.p.i, p: q.p, after: r.after }); }
        }
        memo.set(i, best);
        return best;
      };
    };
    const H0: Give[] = receivers.map((r) => ({ p: r.p, v: r.hand, open: r.handO, after: V0.get(r.p.i)!.v, pass: false, wide: r.wide, redo: r.redo, seen: r.seenH })), P0: Give[] = receivers.map((r) => ({ p: r.p, v: r.thrown, open: r.thrownO, after: V0.get(r.p.i)!.v, pass: true, wide: r.wide, redo: r.redo, seen: r.seenP }));
    const shut = (g: Give[]) => g.map((r) => ({ ...r, open: r.v, seen: new Map<number, Vec>() }));
    const canHand = !this.pos.handOffUsed, canPass = !this.pos.passUsed;
    // relays: a team-mate who gets the ball and moves it on with the other ball action
    // `gone` picked the ball up and left his square, so nobody may hand it back to him there
    const relays = (gone: number): { HF: Give[]; PF: Give[] } => {
      if (!receivers.length || !canHand || !canPass) return { HF: canHand ? H0 : [], PF: canPass ? P0 : [] };
      const HF: Give[] = [], PF: Give[] = [], R = receivers.filter((r) => r.p.i !== gone), HG = H0.filter((r) => r.p.i !== gone), PG = P0.filter((r) => r.p.i !== gone);
      for (const m of mates) {
        if (m.i === gone || m.i === held || !holds(m) || !m.up || !m.tz) continue;
        const v0 = V0.get(m.i)?.v ?? this.zeros;
        let vh = v0, vp = v0, th: ReturnType<typeof terms> | null = null, tp: ReturnType<typeof terms> | null = null;
        if (can(m) && v0[T - 1] < 0.999) {
          const bestR = Math.max(0, ...R.filter((r) => r.p.i !== m.i).map((r) => r.hand[T - 1]));
          if (bestR > v0[T - 1]) {
            const reach = (m.rooted ? 0 : m.ma + 2) + 1;
            const hs = HG.filter((r) => cheb(r.p.sq, m.sq) <= reach);
            if (hs.length) { th = terms(m, b, shut(hs), []); const u = this.top(this.walk(m, b, th)); vh = this.higher(vh, u); }
            if (m.pa > 0 && m.pa < 6) { tp = terms(m, b, [], shut(PG)); const u = this.top(this.walk(m, b, tp)); vp = this.higher(vp, u); }
          }
        }
        const own = receivers.find((r) => r.p.i === m.i), again = (next: typeof th): Give['redo'] => (bd, giver) => { const v = own ? own.redo(bd, giver) : this.zeros; return next ? this.higher(v, this.top(this.walk(m, bd, next))) : v; };
        if (vp[T - 1] > 0 || own) { const v = this.caught(m, b, m.sq, vp, false); HF.push({ p: m, v, open: own ? this.higher(v, own.handO) : v, after: vp, pass: false, wide: !!own?.wide, redo: again(tp), seen: new Map() }); }
        if (vh[T - 1] > 0 || own) { const v = this.caught(m, b, m.sq, vh, true); PF.push({ p: m, v, open: own ? this.higher(v, own.thrownO) : v, after: vh, pass: true, wide: !!own?.wide, redo: again(th), seen: new Map() }); }
      }
      const first = (x: Give, y: Give) => y.open[T - 1] - x.open[T - 1]; // likeliest first, so the rest can be skipped
      return { HF: HF.sort(first), PF: PF.sort(first) };
    };
    const { HF, PF } = relays(-1);

    const best = this.nothing(), offer = (v: Vec, plan: Walk | null, label: string) => this.offer(best, v, plan, label);
    if (carrierPl) {
      if (carrierPl.up && carrierPl.sq % W === GOAL) { best.v.fill(1); best.labels.fill('pushed over the line'); }
      else if (can(carrierPl)) {
        const r = runner(carrierPl, b);
        for (let s = 0; s < T; s++) if (r.v[s] > best.v[s]) { best.v[s] = r.v[s]; best.plans[s] = r.plans[s]; best.labels[s] = r.labels[s]; }
        if (r.v[0] < 0.999 && (HF.length || PF.length)) { const w = this.walk(carrierPl, b, terms(carrierPl, b, HF, PF)); offer(this.top(w), w, 'move the ball'); }
      }
    } else if (ballSq >= 0) {
      const gd = (x: number, y: number) => Math.max(Math.abs(x - (ballSq % W)), Math.abs(y - ((ballSq / W) | 0)));
      // no picker can do better than: reach it, pick it up, then the best thing anybody could do with the ball from there
      const most = Math.max(0, ...HF.map((h) => h.open[T - 1]), ...PF.map((h) => h.open[T - 1]));
      const pickers = mates.filter((p) => can(p) && holds(p) && gd(p.sq % W, (p.sq / W) | 0) <= p.ma + 3).map((p) => {
        const big = p.sk.has('Big Hand'), q = chance(p.ag + (big ? 0 : b.tz[ballSq]) + (big ? 0 : this.rain) - (p.sk.has('Extra Arms') ? 1 : 0));
        const once = this.roll(q, this.ones, p.sk.has('Sure Hands'), p.loner)[T - 1], there = this.dash({ ...p, sq: ballSq, up: true, prone: false }, b, p.sq), run = there.rec[there.budget]?.[there.S - 1] ?? 0;
        return { p, bound: this.top(this.dash(p, b, -1, ballSq))[T - 1] * once * Math.max(most, run) };
      }).sort((x, y) => y.bound - x.bound);
      for (const { p, bound } of pickers) {
        if (bound <= best.v[0] + 1e-12) break;
        const free = { ...b, occ: b.occ.slice() as Int8Array };
        free.occ[p.sq] = -1;
        const big = p.sk.has('Big Hand');
        const q = chance(p.ag + (big ? 0 : b.tz[ballSq]) + (big ? 0 : this.rain) - (p.sk.has('Extra Arms') ? 1 : 0));
        const grab = (hf: Give[], pf: Give[]) => {
          const after = this.walk({ ...p, sq: ballSq, up: true, prone: false }, free, terms(p, free, hf, pf), { from: { sq: ballSq, max: p.ma + 3 } });
          if (!after.rec.length || after.rec[after.rec.length - 1][after.S - 1] <= best.v[0]) return null;
          const pick = after.rec.map((v) => this.roll(q, v, p.sk.has('Sure Hands'), p.loner));
          return this.walk(p, b, (i, k) => (i === ballSq && pick[k] ? { v: pick[k], act: { t: 'pickup', p: q, next: after, k } } : null), { goal: gd });
        };
        // with the shared relays first, which can only flatter him; then without the ones that hand the ball back to him
        let w = grab(HF, PF);
        if (!w || this.top(w).every((x, n) => x <= best.v[n])) continue;
        if (this.exact && V0.has(p.i) && canHand && canPass) { const mine = relays(p.i); w = grab(mine.HF, mine.PF); }
        if (w) offer(this.top(w), w, 'pick up');
      }
    }
    this.memo.set(key, best);
    return best;
  }

  // ---- Throw Team-Mate (mechanics/bb2025/TtmMechanic, ThrowTeamMateBehaviour, StepInitScatterPlayer, StepRightStuff) ----

  /** A team-mate walks next to `g`, who has the ball, and throws him. He scatters three times, lands on an AG roll and runs. */
  private *throws(g: Pl, b: Board, pl: Pl[], fresh: boolean): Generator<Approach & { w: Walk }> {
    if (this.pos.throwUsed || !g.sk.has('Right Stuff') || g.rooted) return;
    const T = this.T, throwers = pl.filter((p) => p.mine && !p.used && p.up && p.i !== g.i && p.i !== this.holder && p.sq >= 0 && p.pa > 0 && p.sk.has('Throw Team-Mate') && cheb(p.sq, g.sq) <= p.ma + 3);
    const legs = fresh ? g.ma + 2 : 0;
    if (!throwers.length || GOAL - (g.sq % W) > 1 + 6 + 3 + legs) return;
    const bd = { ...b, occ: this.without(b.occ, g.sq) }, scored: Term = { v: this.ones, act: { t: 'score' } };
    const run = fresh ? this.walk(g, bd, (i) => (i % W === GOAL ? scored : null), { goal: (x) => GOAL - x, all: true }) : null;
    const last = run?.layers?.[run.layers.length - 1], act = run ? run.activation : 1;
    const after = (i: number): Vec => { if (i % W === GOAL) return this.ones; if (!last || !run) return this.zeros; const v = last.slice(i * run.S + run.S - T, i * run.S + run.S); return act < 1 ? this.roll(act, v, false, g.loner) : v; };
    const memo = new Map<number, Vec>();
    const land = (i: number, sub: boolean): Vec => {
      if (bd.occ[i] >= 0) return this.zeros; // he hits whoever is there and falls
      const k = i * 2 + (sub ? 1 : 0);
      let v = memo.get(k);
      if (!v) { v = this.roll(chance(g.ag + bd.tz[i] + (sub ? 1 : 0)), after(i), false, g.loner); memo.set(k, v); }
      return v;
    };
    const scatter = (sub: boolean, n: number): Vec => { // value of aiming at each square
      let f = new Float64Array(N * T);
      for (let i = 0; i < N; i++) { const v = land(i, sub); for (let t = 0; t < T; t++) f[i * T + t] = v[t]; }
      for (let s = 0; s < n; s++) {
        const h = new Float64Array(N * T);
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let d = 0; d < 8; d++) if (inside(x + DX[d], y + DY[d])) { const i = at(x, y), j = at(x + DX[d], y + DY[d]); for (let t = 0; t < T; t++) h[i * T + t] += f[j * T + t] / 8; }
        f = h;
      }
      return f;
    };
    const subpar = scatter(true, 3), superb = scatter(false, 3);
    for (const p of throwers) {
      const top = p.sk.has('Bullseye') ? scatter(false, 2) : superb, fed = p.sk.has('Always Hungry') ? 5 / 6 : 1, table = new Map<number, Term>();
      for (const from of this.around(g.sq)) {
        if (b.occ[from] >= 0 && b.occ[from] !== p.i) continue;
        const x = from % W, y = (from / W) | 0, best: Vec = new Float64Array(T), acts: Act[] = new Array(T).fill({ t: 'stop' });
        for (let Y = Math.max(0, y - 6); Y <= Math.min(H - 1, y + 6); Y++) for (let X = Math.max(0, x - 6); X <= Math.min(W - 1, x + 6); X++) {
          const r = RANGE[Math.abs(Y - y)][Math.abs(X - x)], j = at(X, Y);
          if ((r !== 'Q' && r !== 'S') || top[j * T + T - 1] <= best[0]) continue;
          const mod = (r === 'S' ? 1 : 0) + (p.sk.has('Nerves of Steel') ? 0 : b.tz[from]) + b.dp[from] - (p.sk.has('Strong Arm') ? 1 : 0) + (this.weather === 'Very Sunny' ? 1 : 0);
          let hi = 0, lo = 0;
          for (let n = 2; n <= 6; n++) if (n === 6 || n - mod >= p.pa) hi++; else if (n - mod > 1) lo++;
          hi /= 6; lo /= 6;
          for (let t = 0; t < T; t++) {
            const once = hi * top[j * T + t] + lo * subpar[j * T + t];
            let v = once;
            if (t) { const again = p.loner * (hi * top[j * T + t - 1] + lo * subpar[j * T + t - 1]), keep = (w: number) => Math.max(w, again + (1 - p.loner) * w); v = hi * top[j * T + t] + lo * keep(subpar[j * T + t]) + (1 - hi - lo) * again; }
            v *= fed;
            if (v > best[t]) { best[t] = v; acts[t] = { t: 'throw', who: g.i, aim: j, q: [hi, lo], land }; }
          }
        }
        if (best[T - 1] > 0) table.set(from, { v: best, act: acts[T - 1], acts });
      }
      if (!table.size) continue;
      const go = (on: Board) => this.walk(p, on, (i) => table.get(i) ?? null, { goal: (x, y) => Math.max(0, Math.max(Math.abs(x - (g.sq % W)), Math.abs(y - ((g.sq / W) | 0))) - 1) }), w = go(b);
      yield { v: this.top(w), w, by: p.i, again: (on) => this.top(go(on)) };
    }
  }

  // ---- blocks ----

  /** ServerUtilPlayer#findBlockStrength for both sides, attacker standing on `from`. */
  private strength(a: Pl, from: number, d: Pl, pl: Pl[], blitzing = true): [number, number] {
    let sa = a.st + (blitzing && a.sk.has('Horns') ? 1 : 0), sd = d.st;
    const live = pl.filter((p) => p.tz && p.sq >= 0 && p.i !== a.i && p.i !== d.i);
    for (const p of live) {
      const foes = live.filter((o) => o.mine !== p.mine && cheb(o.sq, p.sq) === 1);
      const guard = p.sk.has('Guard') && !(p.mine && [...foes, d].some((o) => o.sk.has('Defensive') && cheb(o.sq, p.sq) === 1));
      if (p.mine && cheb(p.sq, d.sq) === 1 && (guard || !foes.length)) sa++;
      if (!p.mine && cheb(p.sq, from) === 1 && (guard || !foes.length)) sd++;
    }
    return [sa, sd];
  }
  private diceFor(sa: number, sd: number): [number, boolean] { return sa === sd ? [1, true] : sa > sd ? [sa > 2 * sd ? 3 : 2, true] : [sd > 2 * sa ? 3 : 2, false]; }

  /** Where the target can be pushed: squares, or 'crowd', or 'stuck' (a chain push, see `chains`). */
  private pushes(from: number, d: Pl, occ: Int8Array): number[] | 'crowd' | 'stuck' {
    const dx = Math.sign((d.sq % W) - (from % W)), dy = Math.sign(((d.sq / W) | 0) - ((from / W) | 0)), x = d.sq % W, y = (d.sq / W) | 0;
    const dirs = dx === 0 ? [[-1, dy], [0, dy], [1, dy]] : dy === 0 ? [[dx, -1], [dx, 0], [dx, 1]] : [[dx, 0], [dx, dy], [0, dy]];
    const inb = dirs.filter(([a, c]) => inside(x + a, y + c)).map(([a, c]) => at(x + a, y + c)), free = inb.filter((j) => occ[j] < 0);
    return free.length ? free : inb.length < 3 ? 'crowd' : 'stuck';
  }

  /**
   * Every way a chain push can end when all three squares behind `d` are taken (StepPushback, UtilServerPushback). Each list
   * holds d's new square and everybody moved behind him. The acting coach picks each direction. Left out: chains that need an
   * opponent with Stand Firm or Sidestep to move, that push our ball carrier off the pitch, or that land on a loose ball.
   */
  private chains(from: number, d: Pl, pl: Pl[], occ: Int8Array, blitzer: number, depth = 4): Outcome['moves'][] {
    const out: Outcome['moves'][] = [];
    const go = (src: number, p: Pl, left: number, taken: number[], done: Outcome['moves']) => {
      if (out.length >= 60) return;
      const x = p.sq % W, y = (p.sq / W) | 0, dx = Math.sign(x - (src % W)), dy = Math.sign(y - ((src / W) | 0));
      const dirs = dx === 0 ? [[-1, dy], [0, dy], [1, dy]] : dy === 0 ? [[dx, -1], [dx, 0], [dx, 1]] : [[dx, 0], [dx, dy], [0, dy]];
      const inb = dirs.filter(([a, c]) => inside(x + a, y + c)).map(([a, c]) => at(x + a, y + c));
      const full = (j: number) => j === from || taken.includes(j) || (occ[j] >= 0 && occ[j] !== blitzer);
      const free = inb.filter((j) => !full(j));
      if (free.length) { for (const j of free) if (this.holder >= 0 || j !== this.ball) out.push([...done, { i: p.i, sq: j, up: p.up }]); return; }
      if (inb.length < 3) { if (p.i !== this.holder || this.recovering) out.push([...done, { i: p.i, sq: -1, up: false }]); return; }
      if (!left) return;
      for (const j of inb) {
        const e = j === from || taken.includes(j) ? null : pl[occ[j]];
        if (!e || e.i === blitzer || (!e.mine && (e.sk.has('Stand Firm') || (e.sk.has('Sidestep') && e.tz)))) continue;
        go(p.sq, e, left - 1, [...taken, j], [...done, { i: p.i, sq: j, up: p.up }]);
      }
    };
    go(from, d, depth, [], []);
    return out;
  }

  /** The value of every block-die face. `value` prices the board that results. */
  private block(a: Pl, from: number, d: Pl, pl: Pl[], occ: Int8Array, blitzing: boolean, value: (moves: Outcome['moves'], at: number, up: boolean) => Outcome): Block {
    const best = (list: Outcome[], worst = false): Outcome => {
      if (list.length === 1) return list[0];
      const n = Math.max(...list.map((o) => o.v.length)), v = new Float64Array(n), alts: Outcome[] = [];
      for (let s = 0; s < n; s++) {
        let m = list[0], mv = m.v[s % m.v.length];
        for (const o of list) { const ov = o.v[s % o.v.length]; if (worst ? ov < mv : ov > mv) { m = o; mv = ov; } }
        v[s] = mv; alts.push(m.alts ? m.alts[s % m.alts.length] : m);
      }
      return { v, moves: alts[n - 1].moves, alts };
    };
    /** The best of several results, pricing exactly only those whose quick price could still win. */
    const pick = (opts: (() => Outcome)[]): Outcome => {
      if (!this.exact || opts.length < 3) return best(opts.map((f) => f()));
      const order = opts.map((f) => ({ f, q: this.quickly(f).v })).sort((x, y) => y.q[y.q.length - 1] - x.q[x.q.length - 1]), kept: Outcome[] = [];
      let top: Vec | null = null;
      for (const { f, q } of order) {
        if (top && q.every((z, n) => z <= top![n % top!.length] + 1e-12)) continue;
        const o = f();
        kept.push(o);
        top = top && top.length === o.v.length ? this.higher(top, o.v) : top ?? o.v;
      }
      return best(kept);
    };
    const where = this.pushes(from, d, occ), jugg = blitzing && a.sk.has('Juggernaut');
    // Frenzy (skill/bb2025/Frenzy): he must follow up. Only the recover search plays his second block.
    const follows = this.recovering && a.sk.has('Frenzy');
    const firm = d.sk.has('Stand Firm') && !jugg, fend = d.sk.has('Fend') && !jugg, side = d.sk.has('Sidestep') && !jugg && where !== 'crowd';
    const noMove = () => value([{ i: a.i, sq: from, up: true }], from, true);
    const pushed = (down: boolean): Outcome => {
      const chain = where === 'stuck' && !firm ? this.chains(from, d, pl, occ, a.i) : [];
      if (chain.length) return pick(chain.flatMap((c) => {
        const t = c.map((m) => (m.i === d.i ? { ...m, up: m.up && !down } : m)), opts = fend || !follows ? [() => value([{ i: a.i, sq: from, up: true }, ...t], from, true)] : [];
        if (!fend) opts.push(() => value([{ i: a.i, sq: d.sq, up: true }, ...t], d.sq, true));
        return opts;
      }));
      if (firm || where === 'stuck') return down ? value([{ i: a.i, sq: from, up: true }, { i: d.i, sq: d.sq, up: false }], from, true) : noMove();
      if (!side && where !== 'crowd') return pick((where as number[]).flatMap((j) => {
        const t = { i: d.i, sq: j, up: !down }, opts = fend || !follows ? [() => value([{ i: a.i, sq: from, up: true }, t], from, true)] : [];
        if (!fend) opts.push(() => value([{ i: a.i, sq: d.sq, up: true }, t], d.sq, true));
        return opts;
      }));
      const list: Outcome[] = [], spots = where === 'crowd' ? [-1] : side ? this.around(d.sq).filter((j) => occ[j] < 0 && j !== from) : where;
      for (const j of spots) {
        const t = { i: d.i, sq: j, up: !down }, opts = fend || !follows ? [value([{ i: a.i, sq: from, up: true }, t], from, true)] : [];
        if (!fend) opts.push(value([{ i: a.i, sq: d.sq, up: true }, t], d.sq, true));
        list.push(best(opts));
      }
      return best(list, side);
    };
    const push = pushed(false), pow = pushed(true);
    const dodges = d.sk.has('Dodge') && !a.sk.has('Tackle');
    const floor = (ups: boolean) => value([{ i: a.i, sq: from, up: ups }, { i: d.i, sq: d.sq, up: false }], from, ups);
    let both: Outcome | null;
    const ab = a.sk.has('Block'), dbk = d.sk.has('Block'), dw = d.sk.has('Wrestle');
    if (ab && !dbk) both = dw ? best([floor(true), floor(false)], true) : floor(true);
    else if (ab) both = dw ? best([noMove(), floor(false)], true) : noMove();
    else both = this.recovering && !dbk ? floor(false) : null; // both down: the target falls too, and with him the ball
    if (a.sk.has('Wrestle')) { const o = floor(false); both = both ? best([both, o]) : o; }
    if (jugg) both = both ? best([both, push]) : push;
    const [sa, sd] = this.strength(a, from, d, pl, blitzing), [dice, mineChooses] = this.diceFor(sa, sd);
    const face = { skull: null, both, push, stumble: dodges ? push : pow, pow } as Record<Face, Outcome | null>;
    const blk: Block = { dice, mineChooses, face };
    if (a.sk.has('Dauntless') && a.st < d.st) {
      const need = d.st - a.st + 1; // D6 + ST must beat the target's ST
      const [n2, m2] = this.diceFor(sa + d.st - a.st, sd);
      blk.dauntless = need > 6 ? 0 : (7 - need) / 6; blk.even = { dice: n2, mineChooses: m2, face };
    }
    return blk;
  }
  private around(i: number): number[] { const x = i % W, y = (i / W) | 0, out: number[] = []; for (let d = 0; d < 8; d++) if (inside(x + DX[d], y + DY[d])) out.push(at(x + DX[d], y + DY[d])); return out; }

  /** Chance-weighted value of throwing the block, rerolling the whole throw when that is worth more. */
  blockValue(blk: Block, len: number, loner: number): Vec {
    const T = this.T, out = new Float64Array(len), once = new Float64Array(len), vals = new Float64Array(6), total = 6 ** blk.dice;
    const picks: number[][] = [];
    for (let n = 0; n < total; n++) { let m = n; const c: number[] = []; for (let d = 0; d < blk.dice; d++) { c.push(m % 6); m = (m / 6) | 0; } picks.push(c); }
    for (let s = 0; s < len; s++) {
      for (let f = 0; f < 6; f++) { const o = blk.face[FACES[f]]; vals[f] = o ? (o.v.length === len ? o.v[s] : o.v[s % T]) : 0; }
      const got = picks.map((c) => c.reduce((m, f) => (blk.mineChooses ? Math.max(m, vals[f]) : Math.min(m, vals[f])), blk.mineChooses ? 0 : 1));
      once[s] = got.reduce((a, v) => a + v, 0) / total;
      const again = s % T ? loner * once[s - 1] : -1;
      out[s] = again < 0 ? once[s] : got.reduce((a, v) => a + Math.max(v, again + (1 - loner) * v), 0) / total;
    }
    if (!blk.even) return out;
    const e = this.blockValue(blk.even, len, loner), q = blk.dauntless!;
    for (let s = 0; s < len; s++) out[s] = q * e[s] + (1 - q) * out[s];
    return out;
  }
  private rushToHit(w: { gfi: number; pg: number }, v: Vec, k: number, loner: number): Vec { return k > w.gfi ? v : this.roll(w.pg, v, false, loner); }

  private moved(pl: Pl[], moves: { i: number; sq: number; up: boolean }[], used: number[]): Pl[] {
    const out = pl.slice();
    for (const m of moves) { const p = out[m.i]; out[m.i] = { ...p, sq: m.sq, up: m.up, prone: m.up === p.up ? p.prone : !m.up, tz: m.up && p.tz }; }
    for (const i of used) out[i] = { ...out[i], used: true };
    return out;
  }

  /** The ball holder blitzes someone on his way to the end zone. */
  private *blitzRuns(p: Pl, b: Board, pl: Pl[], floor: number): Generator<Approach & { w: Walk }> {
    if (this.pos.blitzUsed || p.sk.has('Frenzy')) return;
    const T = this.T, gfi = p.rooted ? 0 : p.sk.has('Sprint') ? 3 : 2, budget = p.ma + gfi, x0 = p.sq % W;
    if (GOAL - x0 > budget) return;
    const scored: Term = { v: this.ones, act: { t: 'score' } }, endGoal = (x: number) => GOAL - x;
    for (const d of pl) {
      if (d.mine || !d.up || d.sq < 0 || (d.sq % W) < x0 - 1 || cheb(d.sq, p.sq) > budget) continue;
      const tx = d.sq % W, ty = (d.sq / W) | 0;
      const gone = this.walk(p, makeBoard(this.moved(pl, [{ i: d.i, sq: -1, up: false }], [])), (i) => (i % W === GOAL ? scored : null), { goal: endGoal });
      if (this.top(gone)[T - 1] <= floor + 0.005) continue; // this player is not in the way
      const squares = this.around(d.sq).filter((a) => b.occ[a] < 0 || a === p.sq), table = new Map<number, Term[]>();
      for (const a of squares) {
        const max = budget - cheb(a, p.sq) - 1;
        if (max < 0) continue;
        const blkAt = (k: number) => this.block(p, a, d, pl, this.without(b.occ, p.sq), true, (moves, pos, up) => {
          if (!up) return { v: this.zeros, moves };
          const key = moves.map((m) => `${m.i}:${m.sq}:${m.up}`).join();
          let w = runs.get(key);
          if (!w) { const q = { ...p, sq: pos, up: true, prone: false }; w = this.walk(q, makeBoard(this.moved(pl, moves, [])), (i) => (i % W === GOAL ? scored : null), { goal: endGoal, from: { sq: pos, max } }); runs.set(key, w); }
          return { v: w.rec[k - 1] ?? this.zeros, moves, next: w, k: k - 1 };
        });
        const runs = new Map<string, Walk>(), list: Term[] = [];
        const S = (p.sk.has('Break Tackle') ? 2 : 1) * (p.sk.has('Dodge') ? 2 : 1) * (p.sk.has('Sure Feet') ? 2 : 1) * T;
        const pg = chance((this.weather === 'Blizzard' ? 3 : 2) + (p.sk.has('Drunkard') ? 1 : 0));
        for (let k = 1; k <= max + 1; k++) { const blk = blkAt(k), v = this.rushToHit({ gfi, pg }, this.blockValue(blk, S, p.loner), k, p.loner); list[k] = { v, act: { t: 'block', target: d.i, from: a, blk } }; }
        table.set(a, list);
      }
      const go = (on: Board) => this.walk(p, on, (i, k) => table.get(i)?.[k] ?? null, { hitting: true, goal: (x, y) => Math.max(0, Math.max(Math.abs(x - tx), Math.abs(y - ty)) - 1) + 1 }), w = go(b);
      yield { v: this.top(w), w, by: -1, again: (on) => this.top(go(on)) };
    }
  }
  private without(occ: Int8Array, sq: number): Int8Array { const o = occ.slice() as Int8Array; o[sq] = -1; return o; }

  // ---- knocking the ball loose (the defending team's turn) ----

  /** Recover search: the acting team is not holding the ball and wants it out of the carrier's hands this turn. */
  recovering = false;
  private loose = new Map<string, Vec>();
  /**
   * The best chance the carrier is on the ground, in the crowd or stripped of the ball before this turn ends. Each step is an
   * ordinary block on him by a player beside him, the turn's one blitz on him, or a team-mate walking in beside him to
   * assist. `blocks` and `helpers` bound how many more of each are searched.
   */
  private knock(pl: Pl[], blitz: boolean, helpers: number, blocks: number): Vec {
    if (blocks <= 0) return this.zeros;
    const key = `${this.key(pl)}${blitz ? 1 : 0}${helpers}${blocks}`, known = this.loose.get(key);
    if (known) return known;
    const T = this.T, c = pl[this.holder], b = makeBoard(pl), near = (sq: number) => (x: number, y: number) => Math.max(Math.abs(x - (sq % W)), Math.abs(y - ((sq / W) | 0)));
    let best = this.zeros;
    const take = (v: Vec) => { best = this.higher(best, v); };
    const after = (a: Pl, used: number[], blitzLeft: boolean, frenzy: boolean, blitzing: boolean) => (moves: Outcome['moves'], _at: number, up: boolean): Outcome => {
      const cm = moves.find((m) => m.i === c.i);
      if (cm && (cm.sq < 0 || !cm.up)) return { v: this.ones, moves };
      if (cm && cm.sq !== c.sq && a.sk.has('Strip Ball') && !c.sk.has('Sure Hands')) return { v: this.ones, moves };
      if (!up) return { v: this.zeros, moves }; // he fell: turnover, and the carrier still has it
      const next = this.moved(pl, moves, used), me = next[a.i], them = next[c.i];
      if (frenzy && them.up && cheb(me.sq, them.sq) === 1) {
        const bd = makeBoard(next), blk = this.block(me, me.sq, them, next, this.without(bd.occ, me.sq), blitzing, after(me, used, blitzLeft, false, blitzing));
        return { v: this.blockValue(blk, T, a.loner), moves };
      }
      return { v: this.knock(next, blitzLeft, helpers, blocks - 1), moves };
    };
    const ready = (a: Pl) => a.mine && !a.used && a.sq >= 0 && !a.sk.has('Ball and Chain');
    // ordinary blocks by a player already beside him
    for (const a of pl) {
      if (!ready(a) || !a.up || !a.tz || cheb(a.sq, c.sq) !== 1) continue;
      const blk = this.block(a, a.sq, c, pl, this.without(b.occ, a.sq), false, after(a, [a.i], blitz, a.sk.has('Frenzy'), false));
      take(this.roll(this.activation(a, b, true), this.blockValue(blk, T, a.loner), false, a.loner));
    }
    // the blitz: walk beside him from anywhere, then block
    if (blitz) for (const a of pl) {
      if (!ready(a) || !(a.up || a.prone) || cheb(a.sq, c.sq) > a.ma + 4) continue;
      const g = { gfi: a.rooted ? 0 : a.sk.has('Sprint') ? 3 : 2, pg: chance((this.weather === 'Blizzard' ? 3 : 2) + (a.sk.has('Drunkard') ? 1 : 0)) }, table = new Map<number, Vec>();
      for (const from of this.around(c.sq)) {
        if (b.occ[from] >= 0 && from !== a.sq) continue;
        const blk = this.block(a, from, c, pl, this.without(b.occ, a.sq), true, after(a, [a.i], false, a.sk.has('Frenzy'), true));
        table.set(from, this.blockValue(blk, T, a.loner));
      }
      const w = this.walk(a, b, (i, k) => { const v = k >= 1 ? table.get(i) : undefined; return v ? { v: this.rushToHit(g, v, k, a.loner), act: { t: 'stop' } } : null; }, { hitting: true, goal: (x, y) => Math.max(0, near(c.sq)(x, y) - 1) + 1 });
      take(this.top(w));
    }
    // a team-mate walks in beside him first, to add his assist (or to block him next)
    if (helpers > 0 && best[T - 1] < 0.99) {
      const cands: { x: Pl; q: number; r: number }[] = [];
      for (const x of pl) {
        if (!ready(x) || !x.up || !x.tz || cheb(x.sq, c.sq) <= 1 || cheb(x.sq, c.sq) > x.ma + 3) continue;
        let top = { q: -1, r: 0 };
        for (const q of this.around(c.sq)) {
          if (b.occ[q] >= 0) continue;
          const r = this.top(this.walk(x, b, (i) => (i === q ? { v: this.ones, act: { t: 'stop' } } : null), { goal: near(q) }))[T - 1];
          if (r > top.r + 1e-9 || (r > top.r - 1e-9 && b.mk[q] < (top.q >= 0 ? b.mk[top.q] : 99))) top = { q, r };
        }
        if (top.q >= 0 && top.r > 0.3) cands.push({ x, ...top });
      }
      for (const h of cands.sort((p, q) => q.r - p.r).slice(0, 3)) {
        const next = this.knock(this.moved(pl, [{ i: h.x.i, sq: h.q, up: true }], [h.x.i]), blitz, helpers - 1, blocks);
        if (next[T - 1] <= best[T - 1] + 0.002) continue;
        take(this.top(this.walk(h.x, b, (i) => (i === h.q ? { v: next, act: { t: 'stop' } } : null), { goal: near(h.q) })));
      }
    }
    this.loose.set(key, best);
    return best;
  }

  recover(): { v: number; label: string } {
    const c = this.holder >= 0 ? this.pl[this.holder] : null;
    if (!c || c.mine) return { v: 0, label: 'not the other team\'s ball' };
    if (!c.up || c.sq < 0) return { v: 1, label: 'already loose' };
    this.recovering = true;
    // Deeper and deeper turns, each inside a work limit (walks, not time, so every viewer gets the same number). A depth that
    // runs out of work is dropped; the deepest one finished stands, and it is a floor.
    let v = this.zeros, label = 'knock it loose';
    for (const [blocks, helpers, limit] of [[1, 0, Infinity], [2, 0, 12000], [2, 1, 15000], [3, 1, 15000]] as const) {
      const depth = this.depth;
      this.wall = this.walks + limit;
      try { v = this.higher(v, this.knock(this.pl, !this.pos.blitzUsed, helpers, blocks)); label = `knock it loose (${blocks}/${helpers})`; }
      catch (e) { if (!(e instanceof Wall)) throw e; this.depth = depth; break; }
      finally { this.wall = Infinity; }
    }
    return { v: v[this.T - 1], label };
  }

  // ---- the whole turn ----

  best(): { v: number; label: string; plan: Walk | null; capped: boolean } {
    const T = this.T, t = T - 1, free = !this.pos.blitzUsed;
    const base = this.solve(this.pl, free);
    let best = { v: base.v, plan: base.plans[t], label: base.labels[t] };
    const mates = this.pl.filter((p) => p.mine && !p.used && (p.up || p.prone) && p.i !== this.holder);
    const over = () => { if (this.solves < this.max) return false; this.capped = true; return true; };
    if (this.holder >= 0 && !this.pl[this.holder].mine) return { v: 0, label: 'opponent has the ball', plan: null, capped: false };

    // a receiver walks into the end zone first
    const ballX = (this.ball >= 0 ? this.ball : 0) % W, ballY = this.ball >= 0 ? (this.ball / W) | 0 : 7, b0 = makeBoard(this.pl);
    if (best.v[t] < 0.97 && GOAL - ballX <= 30) for (const m of mates) {
      if (GOAL - (m.sq % W) > m.ma + 3 || m.sk.has('No Ball') || m.sk.has('No Hands')) continue;
      const spots = Array.from({ length: H }, (_, y) => at(GOAL, y)).filter((j) => b0.occ[j] < 0 && cheb(j, m.sq) <= m.ma + 3)
        .sort((p, q) => b0.tz[p] - b0.tz[q] || Math.abs(((p / W) | 0) - ballY) - Math.abs(((q / W) | 0) - ballY)).slice(0, 2);
      for (const j of spots) {
        if (over()) break;
        const there = this.moved(this.pl, [{ i: m.i, sq: j, up: true }], [m.i]);
        if (this.quickly(() => this.solve(there, false)).v[t] <= best.v[t]) continue;
        const next = this.solve(there, false);
        if (next.v[t] <= best.v[t]) continue;
        const w = this.walk(m, b0, (i) => (i === j ? { v: next.v, act: { t: 'stop' } } : null), { goal: (x, y) => Math.max(GOAL - x, Math.abs(y - ((j / W) | 0))) });
        const v = this.top(w);
        if (v[t] > best.v[t]) best = { v, plan: w, label: 'receiver to the end zone, then ' + next.labels[t] };
      }
    }
    if (free && best.v[t] < 0.99) best = this.lanes(best, mates, b0, over);
    if (best.v[t] < 0.99) best = this.blocks(best, free, over);
    return { v: best.v[t], label: best.label, plan: best.plan, capped: this.capped };
  }

  // ---- ordinary blocks: no move first, as many players as have somebody beside them ----

  private turns = new Map<string, Vec>();
  /** Worth a look: the block is within 6 squares of the ball, or a chain push in it moves one of ours up to where he can score. */
  private blockers(pl: Pl[], b: Board, free: boolean, left: number): { a: Pl; d: Pl; u: number }[] {
    const t = this.T - 1, at0 = this.holder >= 0 ? pl[this.holder].sq : this.ball, out: { a: Pl; d: Pl; u: number }[] = [];
    if (at0 < 0) return out;
    for (const a of pl) {
      if (!a.mine || a.used || !a.up || !a.tz || a.sq < 0 || a.i === this.holder || a.sk.has('Frenzy') || a.sk.has('Ball and Chain')) continue;
      for (const j of this.around(a.sq)) {
        const d = b.occ[j] >= 0 ? pl[b.occ[j]] : null;
        if (!d || d.mine || !d.up) continue;
        const ours = this.pushes(a.sq, d, b.occ) !== 'stuck' ? [] : this.chains(a.sq, d, pl, b.occ, a.i).map((c) => c.filter((m) => {
          const p = pl[m.i], x = m.sq % W;
          return p.mine && m.sq >= 0 && x > p.sq % W && (m.i === this.holder ? GOAL - x <= p.ma + 2 + left || x === GOAL : !p.used && p.up && GOAL - x <= p.ma + 2 + left);
        })).filter((c) => c.length);
        if (!ours.length && cheb(d.sq, at0) > 6) continue;
        const off = { i: d.i, sq: -1, up: false }, seen = new Set<string>();
        let u = this.solve(this.moved(pl, [off], [a.i]), free).v[t];
        for (const c of ours) { const k = c.map((m) => `${m.i}:${m.sq}`).sort().join(); if (seen.has(k) || seen.size >= 6) continue; seen.add(k); u = Math.max(u, this.solve(this.moved(pl, [...c, off], [a.i]), free).v[t]); }
        const [sa, sd] = this.strength(a, a.sq, d, pl, false), [n, mine] = this.diceFor(a.sk.has('Dauntless') && a.st < d.st ? sa + d.st - a.st : sa, sd);
        const good = (a.sk.has('Block') || a.sk.has('Wrestle') ? 5 : 4) / 6, q = mine ? 1 - (1 - good) ** n : good ** n;
        u *= this.R ? q + (1 - q) * q : q;
        out.push({ a, d, u: left && ours.length ? u + 0.03 : u }); // a first push can be worth nothing until the second
      }
    }
    return out.sort((x, y) => y.u - x.u);
  }
  private hit(a: Pl, d: Pl, pl: Pl[], b: Board, free: boolean, left: number): { v: Vec; w: Walk } {
    const blk = this.block(a, a.sq, d, pl, this.without(b.occ, a.sq), false, (moves) => ({ v: this.turn(this.moved(pl, moves, [a.i]), free, left), moves }));
    const bv = this.blockValue(blk, this.T, a.loner), act = this.activation(a, b, true);
    const w = this.walk(a, b, (i) => (i === a.sq ? { v: bv, act: { t: 'block', target: d.i, from: a.sq, blk, stand: true } } : null), { from: { sq: a.sq, max: 0 } });
    w.activation = act;
    if (act < 1) w.v = this.roll(act, w.v, false, a.loner);
    return { v: this.top(w), w };
  }
  /** The best that can follow, with up to `left` more ordinary blocks. */
  private turn(pl: Pl[], free: boolean, left: number): Vec {
    let v = this.solve(pl, free).v;
    if (!left || v[0] > 0.97) return v;
    const key = `${this.key(pl)}${free ? 1 : 0}${left}${this.exact ? 'e' : 'q'}`, known = this.turns.get(key);
    if (known) return known;
    const b = makeBoard(pl);
    for (const c of this.quickly(() => this.blockers(pl, b, free, left - 1)).slice(0, 2)) if (c.u > v[this.T - 1] + 0.02) v = this.higher(v, this.hit(c.a, c.d, pl, b, free, left - 1).v);
    this.turns.set(key, v);
    return v;
  }
  private blocks(best: { v: Vec; plan: Walk | null; label: string }, free: boolean, over: () => boolean) {
    const t = this.T - 1, b = makeBoard(this.pl);
    // The third block in a row is only looked for while the search is still small. The limits count work, not time, so that
    // every viewer gets the same number.
    const within = (limit: number, f: () => void) => {
      const depth = this.depth, exact = this.exact;
      this.wall = this.walks + limit;
      try { f(); } catch (e) { if (!(e instanceof Wall)) throw e; this.depth = depth; this.exact = exact; } finally { this.wall = Infinity; }
    };
    const stage = (left: number) => {
      const found: { q: number; a: Pl; d: Pl }[] = [];
      let lead = best.v[t];
      within(left > 1 ? 45000 : 30000, () => {
        for (const c of this.quickly(() => this.blockers(this.pl, b, free, left)).slice(0, 8)) {
          if (over() || c.u <= lead + 0.005) break;
          const q = this.quickly(() => this.hit(c.a, c.d, this.pl, b, free, left)).v[t];
          if (q > best.v[t] + 0.001) { found.push({ q, a: c.a, d: c.d }); lead = Math.max(lead, q); }
        }
      });
      for (const c of found.sort((x, y) => y.q - x.q)) {
        if (c.q <= best.v[t] + 0.001) break;
        within(25000, () => {
          const { v, w } = this.hit(c.a, c.d, this.pl, b, free, left);
          if (v[t] > best.v[t]) best = { v, plan: w, label: 'block, then ball' };
        });
      }
    };
    const before = this.walks;
    stage(1);
    if (best.v[t] < 0.95 && this.walks - before < 15000) stage(2);
    return best;
  }

  /** One blitz by a player without the ball, then the best of everything above. Branch and bound on an optimistic value. */
  private lanes(best: { v: Vec; plan: Walk | null; label: string }, mates: Pl[], b0: Board, over: () => boolean) {
    const T = this.T, t = T - 1, pl = this.pl;
    // the best that can follow a successful block on d: he is gone, or a chain push has moved somebody of ours to a better square
    const gone = (d: Pl, used: number[]) => this.quickly(() => {
      let v = this.solve(this.moved(pl, [{ i: d.i, sq: -1, up: false }], used), false).v;
      for (const moves of chained(d)) v = this.higher(v, this.solve(this.moved(pl, [...moves, { i: d.i, sq: -1, up: false }], used), false).v);
      return v;
    });
    const chainMemo = new Map<number, Outcome['moves'][]>();
    const chained = (d: Pl): Outcome['moves'][] => {
      let out = chainMemo.get(d.i);
      if (!out) {
        const seen = new Map<string, Outcome['moves']>();
        for (const from of this.around(d.sq)) {
          if ((b0.occ[from] >= 0 && !pl[b0.occ[from]].mine) || this.pushes(from, d, b0.occ) !== 'stuck') continue;
          for (const c of this.chains(from, d, pl, b0.occ, b0.occ[from])) {
            const ours = c.filter((m) => pl[m.i].mine && m.sq >= 0 && m.sq % W > pl[m.i].sq % W && (!pl[m.i].used || m.i === this.holder));
            if (ours.length) seen.set(ours.map((m) => `${m.i}:${m.sq}`).sort().join(), ours);
          }
        }
        out = [...seen.values()].slice(0, 6);
        chainMemo.set(d.i, out);
      }
      return out;
    };
    const targets = pl.filter((d) => !d.mine && d.up && d.sq >= 0).map((d) => ({ d, u: gone(d, [])[t] })).filter((o) => o.u > best.v[t] + 0.005).sort((a, c) => c.u - a.u);
    interface Cand { a: Pl; d: Pl; from: number; o: number; x: Pl | null; q: number; board: Pl[] }
    const cands: Cand[] = [];
    const optimistic = (a: Pl, d: Pl, from: number, board: Pl[], u: Vec): Vec => {
      const [sa, sd] = this.strength(a, from, d, board), [n, mine] = this.diceFor(a.sk.has('Dauntless') && a.st < d.st ? sa + d.st - a.st : sa, sd);
      const good = (a.sk.has('Block') || a.sk.has('Wrestle') || a.sk.has('Juggernaut') ? 5 : 4) / 6;
      return this.roll(mine ? 1 - (1 - good) ** n : good ** n, u, false, a.loner);
    };
    const near = (sq: number) => { const X = sq % W, Y = (sq / W) | 0; return (x: number, y: number) => Math.max(Math.abs(x - X), Math.abs(y - Y)); };
    const step = (a: Pl, b: Board, from: number, make: (k: number) => Term) => this.walk(a, b, (i, k) => (i === from && k >= 1 ? make(k) : null), { hitting: true, goal: (x, y) => near(from)(x, y) + 1 });
    const gfiOf = (a: Pl) => ({ gfi: a.rooted ? 0 : a.sk.has('Sprint') ? 3 : 2, pg: chance((this.weather === 'Blizzard' ? 3 : 2) + (a.sk.has('Drunkard') ? 1 : 0)) });
    const reachMemo = new Map<string, Vec>();
    for (const { d, u } of targets) {
      if (u <= best.v[t] + 0.005 || over()) continue;
      for (const a of mates) {
        if (a.sk.has('Frenzy') || cheb(a.sq, d.sq) > a.ma + 3) continue;
        if (over()) break;
        const ua = gone(d, [a.i]);
        if (ua[t] <= best.v[t] + 0.005) continue;
        for (const from of this.around(d.sq)) {
          if (b0.occ[from] >= 0 && from !== a.sq) continue;
          const g = gfiOf(a), ov = optimistic(a, d, from, pl, ua);
          const o = this.top(step(a, b0, from, (k) => ({ v: this.rushToHit(g, ov, k, a.loner), act: { t: 'stop' } })))[t];
          if (o > best.v[t] + 0.002) cands.push({ a, d, from, o, x: null, q: -1, board: pl });
          // one team-mate walks in to assist first
          const free = this.top(step(a, b0, from, (k) => ({ v: this.rushToHit(g, ua, k, a.loner), act: { t: 'stop' } })))[t];
          if (free <= best.v[t] + 0.005) continue;
          const [sa, sd] = this.strength(a, from, d, pl);
          if (sa > 2 * sd) continue;
          const helpers: { x: Pl; q: number; r: number }[] = [];
          for (const x of mates) {
            if (x.i === a.i || cheb(x.sq, d.sq) > x.ma + 3) continue;
            let top = { q: -1, r: 0 };
            for (const q of this.around(d.sq)) {
              if (q === from || (b0.occ[q] >= 0 && q !== x.sq) || q === x.sq) continue;
              if (!x.sk.has('Guard') && pl.some((o2) => !o2.mine && o2.tz && o2.i !== d.i && o2.sq >= 0 && cheb(o2.sq, q) === 1)) continue;
              const k = `${x.i}:${q}`;
              let r = reachMemo.get(k);
              if (!r) { r = this.top(this.walk(x, b0, (i) => (i === q ? { v: this.ones, act: { t: 'stop' } } : null), { goal: near(q) })); reachMemo.set(k, r); }
              if (r[0] > top.r) top = { q, r: r[0] };
            }
            if (top.q >= 0 && top.r > 0.5) helpers.push({ x, q: top.q, r: top.r });
          }
          helpers.sort((p, q) => q.r - p.r);
          for (const h of helpers.slice(0, 3)) {
            const board = this.moved(pl, [{ i: h.x.i, sq: h.q, up: true }], [h.x.i]);
            const uh = this.quickly(() => this.solve(this.moved(board, [{ i: d.i, sq: -1, up: false }], [a.i]), false).v);
            const oh = this.top(step(a, makeBoard(board), from, (k) => ({ v: this.rushToHit(g, optimistic(a, d, from, board, uh), k, a.loner), act: { t: 'stop' } })))[t] * Math.min(1, h.r + (this.R ? 0.15 : 0));
            if (oh > best.v[t] + 0.005) cands.push({ a, d, from, o: oh, x: h.x, q: h.q, board });
          }
        }
      }
    }
    cands.sort((p, q) => q.o - p.o);
    // price every lane the quick way, then settle them exactly from the best down: the first that beats the next quick price wins
    const ranked: { q: number; price: () => { v: Vec; w: Walk }; label: string }[] = [];
    let lead = best.v[t];
    for (const c of cands) {
      if (c.o <= lead - 0.02 || c.o <= best.v[t] + 0.002) break;
      if (over()) break;
      const g = gfiOf(c.a), b = makeBoard(c.board), used = c.x ? [c.a.i, c.x.i] : [c.a.i];
      const price = () => {
        const blk = this.block(c.a, c.from, c.d, c.board, this.without(b.occ, c.a.sq), true, (moves) => ({ v: this.solve(this.moved(c.board, moves, used), false).v, moves }));
        const bv = this.blockValue(blk, T, c.a.loner);
        let w = step(c.a, b, c.from, (k) => ({ v: this.rushToHit(g, bv, k, c.a.loner), act: { t: 'block', target: c.d.i, from: c.from, blk } })), v = this.top(w);
        if (c.x) { const next = v; w = this.walk(c.x, b0, (i) => (i === c.q ? { v: next, act: { t: 'stop' } } : null), { goal: near(c.q) }); v = this.top(w); }
        return { v, w };
      };
      const q = this.quickly(price).v[t];
      if (q > best.v[t]) { ranked.push({ q, price, label: `${c.x ? 'assist, ' : ''}blitz, then ball` }); lead = Math.max(lead, q); }
    }
    ranked.sort((p, q) => q.q - p.q);
    for (const c of ranked) {
      if (c.q <= best.v[t] + 0.001) break;
      const { v, w } = c.price();
      if (v[t] > best.v[t]) best = { v, plan: w, label: c.label };
    }
    return best;
  }
}

/** Skills on the pitch the search does not use. They can only make the true chance higher, except where noted in the spec. */
export function unmodeled(pos: EnginePosition): string[] {
  const out = new Set<string>();
  for (const p of pos.players) if (p.x !== null && p.side === pos.acting) for (const s of p.skills) if (UNSUPPORTED_NOTE.includes(s)) out.add(s);
  return [...out];
}

/** The acting team's chance to knock the ball out of the other team's carrier this turn: Recover chance. */
export function recoverChance(pos: EnginePosition, opt: Options = {}) {
  const s = new Solver(pos, opt);
  try {
    const r = s.recover();
    return { chance: r.v as number | null, timedOut: false, label: r.label, solves: s.solves, walks: s.walks };
  } catch (e) {
    if (!(e instanceof OutOfTime)) throw e;
    return { chance: null, timedOut: true, label: 'out of time', solves: s.solves, walks: s.walks };
  }
}

export function scoringChance(pos: EnginePosition, opt: Options = {}) {
  const s = new Solver(pos, opt);
  try {
    const r = s.best();
    return { chance: r.v as number | null, timedOut: false, label: r.label, capped: r.capped, solves: s.solves, walks: s.walks, plan: r.plan, solver: s };
  } catch (e) {
    if (!(e instanceof OutOfTime)) throw e;
    return { chance: null, timedOut: true, label: 'out of time', capped: false, solves: s.solves, walks: s.walks, plan: null, solver: s };
  }
}
