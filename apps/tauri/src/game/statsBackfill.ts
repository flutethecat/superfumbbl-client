// Owner 12-10 (spec-statistics-panel-2026-12-10, Q8 / Q14 and section 5): the Statistics panel's backfill from the wire
// logs this client already wrote. The first time the panel opens it runs in the background with a progress line; the
// panel's "Rebuild from logs" button runs it again over every game (replacing the blocks it built before).
//
// Which games: only games the history already holds (so only games the coach PLAYED, spec Q4 - the history records
// nothing else), matched by game id AND by the record's coach being the log header's home or away coach. A game's files
// are merged and folded through the one statistics fold (wireLogGame.foldWireLogs -> statsFold), so its numbers are the
// numbers the live game would have recorded.
//
// Retention (owner 12-10, section 10): once a game's summary is saved, its wire log is deleted only when the game is
// outside BOTH the 20 most recent games and the last 14 days (whichever keeps more); never while a bug report is open
// or sending, never the file the game in progress (or the next report) writes or attaches, and never in a dev build.
import { reactive } from 'vue';
import { coachHistory, ensureCoachHistoryLoaded, patchCoachStatsV2, type CoachGameRecord, type CoachStatsV2Patch } from './coachGameHistory';
import { coachNameKey } from './fumbblCoachProfile';
import { foldWireLogs, parseWireLog, wireLogHeader, wireLogPlayed, type WireLogHeader } from './wireLogGame';
import { statsV2Record } from './statsFold';
import { STATS_V2_VERSION } from './statsV2';
import { bugReportGuardWorks, bugReportWriting, lastWireLogFile } from './bugReportHost';

/** One file as the shell lists it (src-tauri/src/wire_logs.rs). */
export interface WireLogListing { fileName: string; bytes: number; modifiedMs: number; header: string }

export interface StatsBackfillDeps {
  list(): Promise<WireLogListing[]>;
  read(fileName: string): Promise<string>;
  remove(fileName: string): Promise<void>;
  history(): readonly CoachGameRecord[];
  /** Neon 12-11: resolves once the history store has loaded (read before history(), or a cold start finds nothing) */
  ready?(): Promise<void>;
  patch(patches: readonly CoachStatsV2Patch[], replace: boolean): Promise<number | null>;
  /** files that must never be deleted now: the game in progress's log, the one the next report attaches */
  protectedFiles(): readonly string[];
  /** a bug report is open or sending */
  reportOpen(): boolean;
  /** the windows can tell each other about an open report (bugReportHost.bugReportGuardWorks) */
  reportGuardWorks(): boolean;
  now(): number;
  /** retention on (off in dev builds) */
  retention: boolean;
}

export const RETENTION_KEEP_GAMES = 20;
export const RETENTION_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
/** Games patched per locked history write. */
const PATCH_BATCH = 10;

export type StatsBackfillPhase = 'idle' | 'listing' | 'folding' | 'done' | 'failed' | 'unsupported';
export const statsBackfill = reactive({
  phase: 'idle' as StatsBackfillPhase,
  /** games to fold / folded so far / blocks added / games whose logs could not be followed / log files deleted */
  total: 0, index: 0, added: 0, failed: 0, deleted: 0,
});

const teamKey = (s: unknown) => String(s ?? '').trim().toLowerCase();

interface LogGame { gameId: string; serverId: string | null; header: WireLogHeader; files: WireLogListing[]; newestMs: number }

/** The wire logs grouped by game (from each file's header line): the server identity and the game id, Sol r2 #1 (a log
 *  written before the header carried the server is grouped by game id alone). Files without a readable header are left
 *  out. */
export function groupWireLogs(files: readonly WireLogListing[]): LogGame[] {
  const byGame = new Map<string, LogGame>();
  for (const file of files) {
    const header = wireLogHeader(file.header);
    if (!header) continue;
    // Neon 12-11: only a coach seat's logs are a played game's (a spectate or a replay of it is never read or deleted)
    if (header.seat != null && header.seat !== 'player') continue;
    const gameId = String(header.gameId);
    const serverId = typeof header.serverId === 'string' && header.serverId ? header.serverId : null;
    // Sol r3 #1: a log without the server is grouped with the logs of the SAME game only: same id, coaches and teams
    // (one server's game 7 never shares a group, or a deletion, with another server's game 7)
    const at = serverId != null ? `s|${serverId}|${gameId}`
      : `l|${gameId}|${[header.home, header.away, header.homeTeam?.teamName, header.awayTeam?.teamName].map((x) => teamKey(x)).join('|')}`;
    const game = byGame.get(at) ?? { gameId, serverId, header, files: [], newestMs: 0 };
    game.files.push(file);
    game.newestMs = Math.max(game.newestMs, file.modifiedMs);
    byGame.set(at, game);
  }
  // a game's files oldest first (the name carries its start time): the merge prefers the earlier file's frames
  for (const game of byGame.values()) game.files.sort((a, b) => a.fileName.localeCompare(b.fileName));
  return [...byGame.values()];
}

/**
 * The history record a log belongs to: the same game id, its coach the log's home or away coach, and the same server
 * (Sol r2 #1). A log written before its header named the server matches only when exactly one record fits AND the
 * header's team names are that record's: a game id reused on another server never borrows a record.
 */
function recordFor(history: readonly CoachGameRecord[], game: LogGame): { record: CoachGameRecord; side: 'home' | 'away' } | null {
  const home = coachNameKey(String(game.header.home ?? '')), away = coachNameKey(String(game.header.away ?? ''));
  const fits: { record: CoachGameRecord; side: 'home' | 'away' }[] = [];
  for (const record of history) {
    if (record.gameId !== game.gameId) continue;
    if (game.serverId != null && record.serverId !== game.serverId) continue;
    const coach = coachNameKey(record.coach);
    if (coach && coach === home && coach !== away) fits.push({ record, side: 'home' });
    else if (coach && coach === away && coach !== home) fits.push({ record, side: 'away' });
  }
  if (fits.length !== 1) return null;
  const fit = fits[0]!;
  if (game.serverId == null) {
    const mine = fit.side === 'home' ? game.header.homeTeam : game.header.awayTeam;
    const theirs = fit.side === 'home' ? game.header.awayTeam : game.header.homeTeam;
    if (!mine?.teamName || !theirs?.teamName) return null;
    if (teamKey(mine.teamName) !== teamKey(fit.record.myTeam.name) || teamKey(theirs.teamName) !== teamKey(fit.record.opponent.name)) return null;
  }
  return fit;
}

let running: Promise<void> | null = null;
let ranThisSession = false;
/** Sol r12: a "Rebuild from logs" put off by an open report stays a rebuild when it runs */
let owedRebuild = false;

/** Panel open (Q14): the first time in a session, when some held game has no statsV2 yet. */
export function ensureStatsBackfill(deps: StatsBackfillDeps): Promise<void> {
  if (running) return running;
  if (ranThisSession) return Promise.resolve();
  ranThisSession = true;
  return runStatsBackfill(deps, owedRebuild);
}

/** "Rebuild from logs": every held game that still has its logs, replacing the blocks built before. */
export function rebuildStatsFromLogs(deps: StatsBackfillDeps): Promise<void> {
  return running ?? runStatsBackfill(deps, true);
}

function runStatsBackfill(deps: StatsBackfillDeps, rebuild: boolean): Promise<void> {
  Object.assign(statsBackfill, { phase: 'listing', total: 0, index: 0, added: 0, failed: 0, deleted: 0 });
  running = (async () => {
    // Neon / Sol r6: nothing is listed or read while a bug report is open; the run is owed, not spent (the next panel
    // open in the session runs it)
    const defer = () => { ranThisSession = false; owedRebuild ||= rebuild; statsBackfill.phase = 'done'; };
    if (deps.reportOpen()) { defer(); return; }
    failedReads.clear();
    if (rebuild) owedRebuild = false;
    let listing: WireLogListing[];
    try { listing = await deps.list(); } catch { statsBackfill.phase = 'unsupported'; return; }
    const games = groupWireLogs(listing);
    if (deps.ready) await deps.ready();
    const history = deps.history();
    // Sol final: the groups of ONE record (a game whose logs span the header's server-id change) are folded together,
    // their files oldest first, as one game - never two partial blocks of which only the first is kept
    const todo = ownGames(games, history).filter((x) => rebuild || x.held.record.statsV2?.v !== STATS_V2_VERSION);
    Object.assign(statsBackfill, { phase: 'folding', total: todo.length });
    let batch: CoachStatsV2Patch[] = [];
    const flush = async () => {
      if (!batch.length) return true;
      const written = await deps.patch(batch, rebuild);
      batch = [];
      if (written == null) return false;
      statsBackfill.added += written;
      return true;
    };
    for (const { game, held } of todo) {
      // Sol r10: no log is read while a bug report is open (the report attaches them): the rest waits for the next run
      if (deps.reportOpen()) { if (!await flush()) statsBackfill.phase = 'unsupported'; else defer(); return; }
      statsBackfill.index += 1;
      try {
        const texts = await Promise.all(game.files.map((f) => deps.read(f.fileName).catch((error: unknown) => { failedReads.add(f.fileName); throw error; })));
        game.files.forEach((f, i) => notePlayed(f, texts[i]!)); // the retention proof, while the text is here
        const folded = foldWireLogs(game.gameId, texts.map(parseWireLog));
        const block = folded && !folded.broken && String(folded.model.gameId) === game.gameId ? statsV2Record(folded, held.side, 'wire') : null;
        if (!block) { statsBackfill.failed += 1; continue; }
        // Sol r2 #5: a rebuild never trades a complete block for a partial one (the store re-checks under its lock)
        if (rebuild && held.record.statsV2?.complete && !block.complete) continue;
        batch.push({ serverId: held.record.serverId, gameId: held.record.gameId, coach: held.record.coach, statsV2: block });
      } catch { statsBackfill.failed += 1; continue; }
      if (batch.length >= PATCH_BATCH && !await flush()) { statsBackfill.phase = 'unsupported'; return; }
      // yield to the page between games: a game's fold is a few hundred ms
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    if (!await flush()) { statsBackfill.phase = 'unsupported'; return; }
    // Neon r7 / Sol r13: retention cut short by a report is owed too (the folding is done: only the pass is owed)
    const kept = deps.retention ? await applyRetention(deps, games, listing) : { deleted: 0, cut: false };
    statsBackfill.deleted = kept.deleted;
    statsBackfill.phase = 'done';
    ranThisSession = !kept.cut; // a finished run (a rebuild too) is the session's; a cut one runs at the next open
  })().catch((error) => { console.warn('[statsBackfill] failed', error); statsBackfill.phase = 'failed'; }).finally(() => { running = null; });
  return running;
}

type Held = { record: CoachGameRecord; side: 'home' | 'away' };
/** The coach's own games: the log groups that resolve to one history record merged (Sol final: a game whose logs span
 *  the header's server-id change is one game), its files oldest first. */
function ownGames(games: readonly LogGame[], history: readonly CoachGameRecord[]): { game: LogGame; held: Held }[] {
  const byRecord = new Map<CoachGameRecord, { game: LogGame; held: Held }>();
  for (const game of games) {
    const held = recordFor(history, game);
    if (!held) continue;
    const at = byRecord.get(held.record);
    if (!at) { byRecord.set(held.record, { game: { ...game, files: [...game.files] }, held }); continue; }
    at.game.files = [...at.game.files, ...game.files].sort((a, b) => a.fileName.localeCompare(b.fileName));
    at.game.newestMs = Math.max(at.game.newestMs, game.newestMs);
  }
  return [...byRecord.values()];
}

// ---- Sol final: which logs a coach seat wrote. A log written since 12-11 says so in its header (`seat`); an older one
// is a coach seat's only when it holds the coach's own game commands (wireLogGame.wireLogPlayed) - a spectate of one's
// own game never is. The answer for an old log is remembered (by name and size: an old log no longer grows), so its text
// is scanned once, by the backfill's own read or by retention's.
const PLAYED_KEY = 'sf.statsWireLogPlayed.v2';
let playedCache: Record<string, boolean> | null = null;
/** Sol r11: the logs whose read failed this run - unknown, so their whole game is kept (whatever their header says) */
const failedReads = new Set<string>();
const playedKey = (f: WireLogListing) => `${f.fileName}|${f.bytes}`;
function played(): Record<string, boolean> {
  if (playedCache) return playedCache;
  // Neon r5: anything but a plain object of booleans is ignored (the scans are simply made again)
  let parsed: unknown = null;
  try { parsed = JSON.parse(globalThis.localStorage?.getItem(PLAYED_KEY) ?? '{}'); } catch { /* none */ }
  // Sol r11: one bad value and none of it is trusted
  const ok = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.values(parsed).every((v) => typeof v === 'boolean');
  playedCache = ok ? { ...(parsed as Record<string, boolean>) } : {};
  return playedCache;
}
function savePlayed(): void { try { globalThis.localStorage?.setItem(PLAYED_KEY, JSON.stringify(played())); } catch { /* kept for this session */ } }
function notePlayed(f: WireLogListing, text: string): void {
  if (wireLogHeader(f.header)?.seat != null) return;
  played()[playedKey(f)] = wireLogPlayed(text);
}
/** A file the header proves (or a remembered scan proved) a coach seat's; undefined = an old log not scanned yet. */
function knownPlayed(f: WireLogListing): boolean | undefined {
  if (failedReads.has(f.fileName)) return undefined;
  const seat = wireLogHeader(f.header)?.seat;
  if (seat != null) return seat === 'player';
  return played()[playedKey(f)];
}

/** For tests: a log's own header decides; an old log without `seat` counts as played. */
const headerPlayed = (f: WireLogListing): boolean => { const seat = wireLogHeader(f.header)?.seat; return seat == null || seat === 'player'; };

/**
 * The files the retention rule deletes now. Of the coach's OWN games (their record's log groups merged), counting only
 * the files a coach seat wrote (`isPlayed`): the 20 most recent games by their newest played log are kept, and any game
 * whose newest played log is within 14 days; a game is deleted only with a COMPLETE statsV2 block and none of its files
 * protected, and then only its played files (a spectate of it stays). A file whose answer is unknown (`undefined`: its
 * read failed) keeps its whole game (Sol / Neon r5) but takes no slot in the ranking (Sol / Neon r6: an unreadable
 * spectate must not push out a played game).
 */
export function retentionVictims(games: readonly LogGame[], history: readonly CoachGameRecord[], now: number, protectedFiles: readonly string[],
  isPlayedOrUnknown: (f: WireLogListing) => boolean | undefined = headerPlayed): string[] {
  const isPlayed = (f: WireLogListing) => isPlayedOrUnknown(f) === true;
  const isProtected = (f: WireLogListing) => protectedFiles.some((p) => p === f.fileName || p.endsWith(`/${f.fileName}`) || p.endsWith(`\\${f.fileName}`));
  const own = ownGames(games, history)
    .map(({ game, held }) => {
      const playedFiles = game.files.filter(isPlayed);
      return { game, held, playedFiles, newest: Math.max(0, ...playedFiles.map((f) => f.modifiedMs)) };
    })
    .filter((g) => g.playedFiles.length) // Neon / Sol: no played log, not an own game here - never ranked, never deleted
    .sort((a, b) => b.newest - a.newest);
  const out: string[] = [];
  own.forEach((g, rank) => {
    if (rank < RETENTION_KEEP_GAMES || now - g.newest < RETENTION_KEEP_MS) return;
    if (!g.held.record.statsV2?.complete) return;
    if (g.game.files.some(isProtected)) return;
    if (g.game.files.some((f) => isPlayedOrUnknown(f) === undefined)) return;
    out.push(...g.playedFiles.map((f) => f.fileName));
  });
  return out;
}

const fileGameId = (fileName: string): string | undefined => /^wire-g(\d+)-/.exec(fileName)?.[1];

async function applyRetention(deps: StatsBackfillDeps, games: readonly LogGame[], listing: readonly WireLogListing[]): Promise<{ deleted: number; cut: boolean }> {
  let deleted = 0;
  // Sol r3 #3: no deletion when the windows cannot tell each other about an open report; none (and no reads for it)
  // while one is open (Neon r4)
  if (!deps.reportGuardWorks()) return { deleted: 0, cut: false };
  if (deps.reportOpen()) return { deleted: 0, cut: true };
  const history = deps.history();
  // the old logs of own games not scanned yet: scanned now, once (remembered)
  for (const { game } of ownGames(games, history)) {
    for (const f of game.files) {
      if (knownPlayed(f) !== undefined || failedReads.has(f.fileName)) continue;
      if (deps.reportOpen()) { savePlayed(); return { deleted: 0, cut: true }; }
      try { notePlayed(f, await deps.read(f.fileName)); } catch { failedReads.add(f.fileName); /* unknown: its game is kept */ }
    }
  }
  savePlayed();
  // Neon r6: a log the listing could not read the header of (locked, still being written) may be any game's newest:
  // every game with that id is kept
  const unheadered = new Set(listing.filter((f) => !wireLogHeader(f.header)).map((f) => fileGameId(f.fileName)).filter((id) => id != null));
  for (const file of retentionVictims(games, history, deps.now(), deps.protectedFiles(), knownPlayed)) {
    if (unheadered.has(fileGameId(file) ?? '')) continue;
    if (deps.reportOpen()) return { deleted, cut: true }; // a report opened meanwhile: stop deleting
    try { await deps.remove(file); deleted += 1; } catch { /* left for the next run */ }
  }
  return { deleted, cut: false };
}

/** @internal tests: forget the remembered scans. */
export function resetWireLogPlayedForTests(): void { playedCache = null; try { globalThis.localStorage?.removeItem(PLAYED_KEY); } catch { /* none */ } }

/** The app's own deps: the shell commands, the history store, the bug-report guard. */
export function shellStatsBackfillDeps(currentWireLogFile: () => string): StatsBackfillDeps {
  const invoke = async <T>(cmd: string, args?: Record<string, unknown>) => (await import('@tauri-apps/api/core')).invoke<T>(cmd, args);
  return {
    list: () => invoke<WireLogListing[]>('list_wire_logs'),
    read: (fileName) => invoke<string>('read_wire_log', { fileName }),
    remove: (fileName) => invoke<void>('delete_wire_log', { fileName }),
    history: () => coachHistory.games,
    ready: async () => { await ensureCoachHistoryLoaded(); },
    patch: async (patches, replace) => { await ensureCoachHistoryLoaded(); return patchCoachStatsV2(patches, replace); },
    protectedFiles: () => [currentWireLogFile(), lastWireLogFile()].filter(Boolean),
    reportOpen: () => bugReportWriting(),
    reportGuardWorks: () => bugReportGuardWorks(),
    now: () => Date.now(),
    retention: !import.meta.env.DEV,
  };
}

/** Test seam. */
export function resetStatsBackfillForTests(): void {
  running = null; ranThisSession = false; owedRebuild = false; resetWireLogPlayedForTests();
  Object.assign(statsBackfill, { phase: 'idle', total: 0, index: 0, added: 0, failed: 0, deleted: 0 });
}
