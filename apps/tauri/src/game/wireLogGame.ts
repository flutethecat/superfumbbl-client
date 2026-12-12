// Owner 12-10 (spec-statistics-panel-2026-12-10 section 5, "Wire-log backfill"): a played game's wire logs
// (`wire-g<id>-*.jsonl`, store.ts verboseTee) read back through the one statistics fold (statsFold.ts). A game can have
// several files (an app restart starts a new one): they are read oldest first, each in arrival order, and a frame
// already taken is dropped. Only inbound frames are read; the first line's header names the coaches.
import type { GameJson } from '@fumbbl40k/ffb-protocol';
import { GameStatsFold, type GameStatsResult } from './statsFold';

export interface WireLogHeader {
  gameId: number | string;
  /** the played server's identity (target + host, as the history record's serverId); absent in logs written before 12-10 */
  serverId?: string;
  /** who wrote the log (Neon 12-11): a coach seat, a spectator or a replay; absent in logs written before 12-11 */
  seat?: 'player' | 'spectator' | 'replay';
  home: string | null;
  away: string | null;
  homeTeam?: { race?: string | null; teamName?: string | null } | null;
  awayTeam?: { race?: string | null; teamName?: string | null } | null;
  startedAt?: string;
}

export type WireLogEvent = { kind: 'state'; game: GameJson } | { kind: 'frame'; cmd: Record<string, unknown> };
export interface WireLogFile {
  header: WireLogHeader | null;
  /** the inbound `serverGameState` commands and server frames, in the order they arrived */
  events: WireLogEvent[];
  /** lines that could not be read (a write cut short): what they held is unknown, so the game is not complete (Sol r2 #3) */
  damaged: number;
  /** Sol final: the coach's own game commands sent (a spectator can send none) - the proof a log written before the
   *  header's `seat` is a coach seat's */
  coachCommands: number;
}

/** Sol / Neon r5: the commands a client sends that are NOT a game action - all a spectator's client can send (session,
 *  chat, replay control, settings, markers, sketches). Any other outbound command is a coach seat's own: a list of the
 *  coach's commands would miss some (protocol netCommandId.ts holds ~90 and grows). */
const NON_GAME_COMMANDS = new Set(['clientJoin', 'clientJoinReplay', 'clientPing', 'clientTalk', 'clientRequestVersion', 'clientCloseSession',
  'clientPasswordChallenge', 'clientReplay', 'clientReplayStatus', 'clientTransferReplayControl', 'clientUserSettings', 'clientDebugClientState',
  'clientSetMarker', 'clientUpdatePlayerMarkings', 'clientLoadPlayerMarkings', 'clientAddSketch', 'clientClearSketches', 'clientRemoveSketches',
  'clientSetPreventSketching', 'clientSketchAddCoordinate', 'clientSketchSetColor', 'clientSketchSetLabel']);
const isGameCommand = (id: string): boolean => !!id && !NON_GAME_COMMANDS.has(id);
/** Sol final: does a log's text hold a coach seat's own game command? A text scan of the writer's own line shape
 *  (store.ts verboseTee: `{"seq":..,"t":..,"dir":"out","cmd":{"netCommandId":..`), no parse (logs run to megabytes). */
export function wireLogPlayed(text: string): boolean {
  const out = /"dir":"out","cmd":\{"netCommandId":"([A-Za-z]+)"/g;
  for (let m = out.exec(text); m; m = out.exec(text)) if (isGameCommand(m[1]!)) return true;
  return false;
}

/** The header of a wire log: its first line. Null when the first line is not one. */
export function wireLogHeader(firstLine: string): WireLogHeader | null {
  try {
    const header = (JSON.parse(firstLine) as { header?: WireLogHeader }).header;
    return header && (typeof header.gameId === 'number' || typeof header.gameId === 'string') ? header : null;
  } catch { return null; }
}

/** One wire-log file's text. Lines that do not parse (a write cut short by a crash) are counted as damaged and skipped. */
export function parseWireLog(text: string): WireLogFile {
  const out: WireLogFile = { header: null, events: [], damaged: 0, coachCommands: 0 };
  let first = true;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry: { header?: WireLogHeader; dir?: string; cmd?: Record<string, unknown> };
    try { entry = JSON.parse(line); } catch { first = false; out.damaged += 1; continue; }
    if (first && entry.header) { out.header = wireLogHeader(line); first = false; continue; }
    first = false;
    const cmd = entry.cmd;
    if (cmd && entry.dir === 'out' && isGameCommand(String(cmd.netCommandId ?? ''))) out.coachCommands += 1;
    if (!cmd || entry.dir !== 'in') continue;
    if (cmd.netCommandId === 'serverGameState' && cmd.game && typeof cmd.game === 'object') out.events.push({ kind: 'state', game: cmd.game as GameJson });
    else if (typeof cmd.netCommandId === 'string' && cmd.netCommandId !== 'serverGameState') out.events.push({ kind: 'frame', cmd });
  }
  return out;
}

/**
 * The game from its files, through the fold, as the live seat saw it (Sol r1 #3, #6): the files in the order given
 * (oldest first: the backfill sorts them by name, which starts with the time the file was opened), each file's events
 * in the order they arrived. A file's events count from its first game state - a file without one is not a played
 * seat's session (a replay or a spectate of the same game) and is skipped. Every game state re-seeds the model (FFB
 * sends them all with commandNr 0; the fold checks the next frame follows on). A frame number taken before is dropped;
 * when its content differs from the one taken, the files disagree and the result is marked as having gaps.
 */
export function foldWireLogs(gameId: string, files: readonly WireLogFile[]): GameStatsResult | null {
  const fold = new GameStatsFold(gameId);
  const taken = new Map<number, string>();
  for (const file of files) {
    if (file.damaged && file.events.some((e) => e.kind === 'state')) fold.markGaps();
    let started = false;
    for (const event of file.events) {
      if (event.kind === 'state') { started = true; fold.gameState(event.game, 0); continue; }
      if (!started) continue;
      const nr = event.cmd.commandNr;
      // Neon 12-11: FFB sends sketches and markers unsequenced (commandNr 0): never a frame number to compare
      if (typeof nr === 'number' && nr > 0) {
        const text = JSON.stringify(event.cmd);
        const before = taken.get(nr);
        if (before != null) { if (before !== text) fold.markGaps(); continue; }
        taken.set(nr, text);
      }
      fold.command(event.cmd);
    }
  }
  return fold.seeded ? fold.result() : null;
}
