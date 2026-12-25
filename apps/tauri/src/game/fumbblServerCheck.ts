// Coach report 12-24: a Blackbox game could be created first, and only the join said this client needs an update. The
// server-version gate (serverVersionGate.ts) learns the version when a game is joined; this module asks FUMBBL's game
// server for it earlier: once at launch, and again (never more than once in FUMBBL_VERSION_RECHECK_MS) when the coach
// opens the Play or FUMBBL.COM pane or starts a FUMBBL game.
//
// Rules:
//  - Someone else's server: one connection, one clientRequestVersion, then close. No coach, no token, no join, no
//    retry. A failed attempt counts against the window too.
//  - Fails open: an error, a timeout, or an answer that is not a plain released version changes nothing.
//  - Public edition only: a run with fork features (fork / dev edition, --fork-server) never asks.
//  - The join gate (gameSessionFactory.serverVersionJoinGate) stays the final check. An answer older than the window
//    is forgotten: nothing is refused, raised or noticed from it, and the join goes to that gate.
//  - Only NEW games are refused here. A rejoin of a game in progress always goes to the join gate, so a server rollback
//    can never keep a coach out of a live match.
//  - Spectating and replays never come through here.
import { computed, ref } from 'vue';
import { FfbConnection, NetCommandId, type WebSocketFactory } from '@fumbbl40k/ffb-protocol';
import { forkFeaturesEnabled, launchFlagsSettled } from './forkAccess';
import { APPROVED_FFB_SERVER_VERSIONS, lastServerVersion, serverVersionApproved, serverVersionBlock } from './serverVersionGate';
import { FUMBBL_WS_URL, settings } from './settings';

export const FUMBBL_VERSION_RECHECK_MS = 10 * 60_000;
export const FUMBBL_VERSION_PROBE_TIMEOUT_MS = 5_000;

const RELEASED_VERSION = /^\d+\.\d+\.\d+$/;
function releasedVersion(value: unknown): string | null {
  const v = typeof value === 'string' ? value.trim() : '';
  return RELEASED_VERSION.test(v) ? v : null;
}

/** Ask FUMBBL's game server for its version: one attempt, null = unknown. Never throws. */
export function probeFumbblServerVersion(webSocketFactory?: WebSocketFactory): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    let connection: FfbConnection | null = null;
    const finish = (version: string | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { connection?.close(); } catch { /* already gone */ }
      resolve(version);
    };
    const timer = setTimeout(() => finish(null), FUMBBL_VERSION_PROBE_TIMEOUT_MS);
    try {
      const socket = new FfbConnection({ url: FUMBBL_WS_URL, compression: true, ...(webSocketFactory ? { webSocketFactory } : {}) });
      connection = socket;
      socket.on('command', (command) => {
        if (command?.netCommandId === NetCommandId.SERVER_VERSION) finish(releasedVersion((command as { serverVersion?: unknown }).serverVersion));
      });
      socket.on('error', () => finish(null));
      socket.on('close', () => finish(null));
      socket.connect()
        .then(() => { if (!done) socket.send({ netCommandId: NetCommandId.CLIENT_REQUEST_VERSION }); })
        .catch(() => finish(null));
    } catch {
      finish(null);
    }
  });
}

/** The last version FUMBBL's game server gave this run (a probe, or the handshake of a session with it). */
const answer = ref<{ version: string; at: number } | null>(null);
let expiry: ReturnType<typeof setTimeout> | undefined;
/** Bumped by every probe start and every session announcement: a probe overtaken by a newer observation is dropped. */
let observation = 0;
function setAnswer(version: string | null): void {
  clearTimeout(expiry);
  answer.value = version ? { version, at: Date.now() } : null;
  if (version) expiry = setTimeout(() => { answer.value = null; }, FUMBBL_VERSION_RECHECK_MS); // the notice goes with it
}
/** When it was last asked, answered or not. */
let askedAt: number | null = null;
/** The coach closed the stop this launch; after that only their own click brings it back. Set on Close, never when it is
 *  raised: a join gate that clears an unread stop (an allowed spectate, a replay) leaves it to be offered again. */
let stopSeen = false;

const withinWindow = (at: number | null): boolean => {
  const age = at === null ? -1 : Date.now() - at;
  return age >= 0 && age < FUMBBL_VERSION_RECHECK_MS;
};
const enforced = (): boolean => !forkFeaturesEnabled();

/** FUMBBL's announced version when a recent answer says this build may not play on it, else null (the inline notices). */
export const fumbblUnapprovedVersion = computed<string | null>(() => {
  const last = answer.value;
  return enforced() && last && withinWindow(last.at) && !serverVersionApproved(last.version) ? last.version : null;
});
/** The expiry timer stands still while the computer sleeps, so every click and check reads the clock too. */
function forgetExpired(): void { if (answer.value && !withinWindow(answer.value.at)) setAnswer(null); }
/** The same for a click. Not for templates or computeds (it may forget the answer). */
export function fumbblPlayStopped(): boolean {
  forgetExpired();
  return fumbblUnapprovedVersion.value !== null;
}

function raiseStop(coach: string | null): void {
  if (serverVersionBlock.value) return;
  serverVersionBlock.value = {
    serverVersion: fumbblUnapprovedVersion.value ?? '?', expectsClient: '', gameId: null,
    coach: coach?.trim() || null, approved: APPROVED_FFB_SERVER_VERSIONS,
  };
}
let stopHeld: () => boolean = () => false;
/** App.vue: true while a game or replay is on screen or being joined. The stop is then not offered; the next Play visit offers it. */
export function holdFumbblStopWhile(held: () => boolean): void { stopHeld = held; }
function offerStopOnce(): void {
  if (fumbblPlayStopped() && !stopSeen && !stopHeld()) raiseStop(settings.coach);
}

/** The coach closes the server-version stop, whoever raised it (a probe, the launch suspension, the join gate): no probe
 *  raises it again. The Pastries stop is about one game, not the server version. */
export function closeServerVersionStop(): void {
  if (serverVersionBlock.value && !serverVersionBlock.value.reason) stopSeen = true;
  serverVersionBlock.value = null;
}

let testTransport: WebSocketFactory | null = null;
/** @internal Test seam: under the test runner nothing is ever asked unless a test supplies its fake transport. */
export function setFumbblServerCheckTransportForTest(factory: WebSocketFactory | null): void { testTransport = factory; }
/** @internal Test seam: forget everything this run learned. */
export function resetFumbblServerCheckForTest(): void { observation += 1; setAnswer(null); askedAt = null; stopSeen = false; stopHeld = () => false; testTransport = null; }
function transportAvailable(): boolean {
  const mode = (import.meta as { env?: { MODE?: string } }).env?.MODE;
  return mode !== 'test' || testTransport !== null;
}

/** Ask if this run may and the window has passed; raise the stop the first time the answer is an unapproved version. */
export async function checkFumbblServer(): Promise<void> {
  if (!launchFlagsSettled.value || !enforced() || !transportAvailable()) return;
  forgetExpired();
  if (withinWindow(askedAt)) { offerStopOnce(); return; }
  askedAt = Date.now();
  const mine = ++observation;
  const version = await probeFumbblServerVersion(testTransport ?? undefined);
  if (mine !== observation) return;
  setAnswer(version); // unknown forgets the older answer too
  if (!version) return;
  lastServerVersion.value = version;
  offerStopOnce();
}

/** A session with FUMBBL's game server announced its version (the join gate): as good as a probe, so none is needed for
 *  another window. */
export function noteFumbblServerVersion(announced: unknown): void {
  const version = releasedVersion(announced);
  if (!version) return;
  observation += 1;
  askedAt = Date.now();
  setAnswer(version);
}

/** The coach starts a NEW FUMBBL game (create, join; never a rejoin). True = refused, and the stop says why. */
export function refuseFumbblPlay(coach: string | null = settings.coach): boolean {
  if (!fumbblPlayStopped()) { void checkFumbblServer(); return false; }
  raiseStop(coach);
  return true;
}
