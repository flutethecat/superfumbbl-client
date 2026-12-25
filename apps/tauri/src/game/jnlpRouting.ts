import { createGameSession } from './gameSessionFactory';
import { forkFeaturesEnabled } from './forkAccess';
import { fumbblUnapprovedVersion, refuseFumbblPlay } from './fumbblServerCheck';
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  GameSession,
  isRecoverableFumbblLobbyStatus,
  type GameListEntry,
  type SessionState,
} from '@fumbbl40k/ffb-protocol';
import { gameStore, playerJoinSupported } from './store';
import { ui } from './ui';
import {
  activeServerTarget,
  applyServerTarget,
  forkServerUrl,
  FUMBBL_SITE,
  resolveJoinCreds,
} from './settings';
import {
  parseClassifiedJnlp,
  resolveClassifiedJnlpChoice,
  type ClassifiedJnlpJoinRequest,
  type JnlpJoinRequest,
} from './jnlpCompat';
import { selectedLocalFumbblAssetUrl } from './fumbblAssetCache';
import {
  correctStoredCoachName,
  correctStoredCoachNameWithNotice,
  coachCorrectedNotice,
  differsOnlyInCase,
  equalsIgnoringAsciiCase,
  listEntryCoaches,
  resolveExactCoachName,
  storedFumbblCoach,
  type CoachLookup,
} from './officialCoachName';
import {
  clearOfficialRejoinTarget,
  officialRejoinProblem,
  peekOfficialRejoinTarget,
  setOfficialRejoinTarget,
  usableOfficialRejoinTarget,
  type OfficialJoinTarget,
} from './officialRejoinTarget';
import { fumbblLogin, fumbblLoginFor, officialLoginReady } from './fumbblLoginState';
import { isNotYourTeamStatus, rejoinFlow, trackOfficialJoin, type RejoinLaunch } from './rejoinFlow';
import { pickTeam, type TeamChoiceEntry } from './teamChoice';
import { t, liveSet, lt, type LocalText } from '../i18n';

export interface BrowserTeam {
  side: string;
  name: string;
  coach: string;
  race: string;
  score: number;
  teamId?: string | number;
  teamValue?: number;
  tv?: number;
  logoUrl?: string;
  baseIconPath?: string;
}

export interface BrowserMatch {
  id: number;
  half: number;
  turn: number;
  teams: BrowserTeam[];
}

export interface FumbblLobby {
  coach: string;
  teamId: string;
  teamName: string;
  gameId?: number;
  sourceName?: string;
  /** Opened with the website login (no JNLP) — the list needs no credential, the join answers the server's challenge
   *  with the login; the coach picks the game AND its own team from the server's list. */
  ownLogin?: boolean;
}

export const fumbblLobby = ref<FumbblLobby | null>(null);
export const fumbblLobbyGameName = ref('');
export const fumbblLobbyGames = ref<GameListEntry[]>([]);
export const fumbblLobbyState = ref<SessionState>('idle');
export const fumbblLobbyError = ref('');
export const fumbblLobbyListRequested = ref(false);
/** Human-readable target retained only for the Play blade while the prepared socket waits.
 *  It contains no credential and is cleared with the lobby. */
export const fumbblLobbyWaitTarget = ref('');

/** Covers only opening/version negotiation. Matchmaking may legitimately wait much longer and
 *  is deliberately excluded once the session leaves `connecting`/`versioning`. */
export const FUMBBL_LOBBY_CONNECT_TIMEOUT_MS = 15_000;

let preparedFumbblSession: GameSession | null = null;
let preparedFumbblGeneration = 0;
let preparedFumbblHandedOff = false;
let preparedFumbblConnectTimer: ReturnType<typeof setTimeout> | null = null;
let preparedFumbblActiveParams: {
  url: string;
  compression: boolean;
  coach: string;
  teamId?: string;
  teamName?: string;
  gameId?: number;
  gameName?: string;
  opponentTeamId?: string;
  opponentCoach?: string;
  officialFumbbl: true;
} | null = null;

/** S44 round 2: the one kept rejoin target lives in officialRejoinTarget.ts (account-bound, cleared on the events listed there). */
export type { OfficialJoinTarget };
let preparedFumbblServer: { url: string; compression: boolean } | null = null;
/** the tracked attempt (rejoinFlow window) the lobby handlers report into; valid only while it is still the live window */
let activeOfficialLaunch: RejoinLaunch | null = null;
let officialStatusOff: (() => void) | null = null;
let officialTeamListOff: (() => void) | null = null;
/** test seam: the public coach lookup used as the second source of the exact spelling */
let coachLookupOverride: CoachLookup | undefined;
export function setOfficialCoachLookup(lookup: CoachLookup | undefined): void { coachLookupOverride = lookup; }

function currentOfficialLaunch(): RejoinLaunch | null {
  return activeOfficialLaunch && rejoinFlow.launch === activeOfficialLaunch ? activeOfficialLaunch : null;
}
/** Astra 10-17 r6: an official join is PENDING from the moment its window opens (rejoin, password join incl. the coach
 *  lookup, JNLP) until it hands the socket to the store, fails (launchError / refusal) or is cancelled. The update prompt
 *  stays withheld meanwhile, whatever the lobby socket's own state says. */
export function officialJoinPending(): boolean {
  const launch = currentOfficialLaunch();
  // Astra r7: once the socket is handed to the store, the store's session state / waitingForMatch guard it, and a close
  // before the snapshot sets the store's joinError (never launchError), so the window must not count as pending then.
  return !!launch && !launch.launchError && !launch.refusal && !preparedFumbblHandedOff;
}

/** A failure before the game arrived that the server did not announce as a refusal: show it in the window too. */
function surfaceOfficialFailure(message: string): void {
  const launch = currentOfficialLaunch();
  if (launch && !launch.launchError && !launch.refusal) launch.launchError = message;
}

/** The rejoin target for the "Connection closed" prompt: only with the login of the account it was made for. */
export function officialRejoinTarget(): OfficialJoinTarget | null {
  return usableOfficialRejoinTarget();
}

/** Plain words for why a kept target cannot be used now (null when it can, or when none is kept). */
export function officialRejoinBlocker(): string | null {
  return officialRejoinProblem();
}

export function forgetOfficialRejoinTarget(): void {
  clearOfficialRejoinTarget();
}

function clearPreparedFumbblConnectTimer(): void {
  if (preparedFumbblConnectTimer !== null) {
    clearTimeout(preparedFumbblConnectTimer);
    preparedFumbblConnectTimer = null;
  }
}

function closePreparedFumbblSession(): void {
  clearPreparedFumbblConnectTimer();
  preparedFumbblGeneration += 1;
  const prepared = preparedFumbblSession;
  preparedFumbblSession = null;
  preparedFumbblHandedOff = false;
  preparedFumbblActiveParams = null;
  if (prepared && prepared.state !== 'closed') prepared.close();
}

function releaseAcceptedFumbblLobby(prepared: GameSession, generation: number): void {
  if (prepared !== preparedFumbblSession || generation !== preparedFumbblGeneration) return;
  preparedFumbblSession = null;
  preparedFumbblHandedOff = false;
  preparedFumbblActiveParams = null;
  preparedFumbblGeneration += 1;
  fumbblLobby.value = null;
  fumbblLobbyGameName.value = '';
  fumbblLobbyGames.value = [];
  fumbblLobbyListRequested.value = false;
  fumbblLobbyWaitTarget.value = '';
  fumbblLobbyState.value = 'idle';
  fumbblLobbyError.value = '';
}

export function stageFumbblPlayerLobby(lobby: FumbblLobby, auth: string): void {
  stageFumbblLobby(lobby, (prepared) => prepared.prepareFumbblLobby({
    coach: lobby.coach,
    password: '',
    gameId: 0,
    mode: 'player',
    teamId: lobby.teamId || undefined,
    teamName: lobby.teamName || undefined,
    fumbblAuthToken: auth,
  }));
}

/** Owner 09-24: "My FUMBBL games" — open the lobby for the logged-in coach and list the coach's open games straight
 *  away. No JNLP; the join is answered by the website login. */
export function stageFumbblLoginLobby(
  coach: string,
  /** S44: a rejoin names its own server and skips the list request (the game id is already known) */
  options: { server?: { url: string; compression: boolean }; list?: boolean } = {},
): void {
  const lobby: FumbblLobby = { coach, teamId: '', teamName: '', sourceName: t('jnlp.lobby.myFumbblGames'), ownLogin: true };
  stageFumbblLobby(lobby, (prepared) => prepared.prepareFumbblLobbyWithLogin({ coach, password: '', gameId: 0, mode: 'player' }), options.server);
  const prepared = preparedFumbblSession;
  const generation = preparedFumbblGeneration;
  if (!prepared || options.list === false) return;
  const off = prepared.on('state', (state) => {
    if (state !== 'ready') return;
    off();
    if (prepared === preparedFumbblSession && generation === preparedFumbblGeneration) fumbblListGames();
  });
}

function stageFumbblLobby(
  lobby: FumbblLobby,
  prepareLobby: (prepared: GameSession) => Promise<void>,
  server?: { url: string; compression: boolean },
): void {
  closePreparedFumbblSession();
  activeOfficialLaunch = null;
  const generation = preparedFumbblGeneration;
  const target = server ?? activeServerTarget();
  preparedFumbblServer = { url: target.url, compression: target.compression };
  const prepared = createGameSession({ url: target.url, compression: target.compression }); // owner 10-16 entropy + owner 10-17 server-version gate
  preparedFumbblSession = prepared;
  preparedFumbblHandedOff = false;
  preparedFumbblActiveParams = null;
  fumbblLobby.value = lobby;
  fumbblLobbyGameName.value = '';
  fumbblLobbyGames.value = [];
  fumbblLobbyError.value = '';
  fumbblLobbyListRequested.value = false;
  fumbblLobbyWaitTarget.value = '';
  fumbblLobbyState.value = 'connecting';

  preparedFumbblConnectTimer = setTimeout(() => {
    if (generation !== preparedFumbblGeneration || prepared !== preparedFumbblSession) return;
    if (prepared.state !== 'connecting' && prepared.state !== 'versioning') return;
    liveSet(fumbblLobbyError, 'value', () => lobby.ownLogin ? t('jnlp.text.fumbblDidNotFinish') : t('jnlp.text.fumbblDidNotFinish2'));
    surfaceOfficialFailure(fumbblLobbyError.value);
    fumbblLobbyState.value = 'closed';
    closePreparedFumbblSession();
  }, FUMBBL_LOBBY_CONNECT_TIMEOUT_MS);

  prepared.on('state', (state) => {
    if (generation === preparedFumbblGeneration && prepared === preparedFumbblSession) {
      fumbblLobbyState.value = state;
      if (state !== 'connecting' && state !== 'versioning') clearPreparedFumbblConnectTimer();
    }
  });
  prepared.on('gameList', (command) => {
    if (generation !== preparedFumbblGeneration || prepared !== preparedFumbblSession) return;
    fumbblLobbyGames.value = [...(command.gameList?.gameListEntries ?? [])]
      .filter((entry) => Number.isInteger(Number(entry.gameId)) && Number(entry.gameId) > 0)
      .sort((left, right) => Number(right.gameId) - Number(left.gameId));
    fumbblLobbyListRequested.value = true;
    fumbblLobbyError.value = '';
  });
  prepared.on('status', (command) => {
    if (generation !== preparedFumbblGeneration || prepared !== preparedFumbblSession) return;
    const message = command.message?.trim()
      || command.serverStatus?.trim()
      || t('jnlp.message.fumbblRejectedTheLobby');
    fumbblLobbyError.value = message;
    if (isRecoverableFumbblLobbyStatus(command.serverStatus)) return;
    fumbblLobbyState.value = 'closed';
    closePreparedFumbblSession();
  });
  prepared.on('error', (error) => {
    if (generation !== preparedFumbblGeneration || prepared !== preparedFumbblSession) return;
    fumbblLobbyError.value = error instanceof Error ? error.message : String(error);
    if (!preparedFumbblHandedOff) surfaceOfficialFailure(fumbblLobbyError.value);
  });
  prepared.on('close', (code, reason) => {
    if (generation !== preparedFumbblGeneration || prepared !== preparedFumbblSession) return;
    preparedFumbblSession = null;
    // Owner 10-17: the server-version gate refused the seat; the App modal explains it (no second, generic failure)
    if (prepared.refusal) { fumbblLobbyError.value = prepared.refusal; fumbblLobbyState.value = 'closed'; return; }
    if (!fumbblLobbyError.value) {
      liveSet(fumbblLobbyError, 'value', () => t('jnlp.text.lobbyConnectionClosed', { code, reason: reason ? `: ${reason}` : '', advice: lobby.ownLogin ? t('jnlp.text.openMyFumbblGames') : t('jnlp.text.reloadTheJnlpTo') }));
      if (!preparedFumbblHandedOff) surfaceOfficialFailure(fumbblLobbyError.value);
    }
  });

  void prepareLobby(prepared).catch((error) => {
    if (generation !== preparedFumbblGeneration || prepared !== preparedFumbblSession) return;
    fumbblLobbyError.value = error instanceof Error ? error.message : String(error);
    surfaceOfficialFailure(fumbblLobbyError.value);
  });
}

function logJnlp(text: string | LocalText): void {
  gameStore.appendSystemNotice(text);
}

type FumbblJoinTarget = {
  gameId?: number;
  gameName?: string;
  opponentTeamId?: string;
  opponentCoach?: string;
  opponentLabel?: string;
  /** S44: the lobby's coach name is already the account's exact spelling (a rejoin or a corrected retry): no lookup */
  coachIsExact?: boolean;
};

function isForkHost(url: string): boolean {
  try { return new URL(url).host === new URL(forkServerUrl()).host; } catch { return false; }
}

function officialGameLabel(target: FumbblJoinTarget): string | undefined {
  return target.gameId ? undefined : target.gameName ? `“${target.gameName}”` : 'the game';
}

/** The tracked attempt for one official join: reuse the one a rejoin/retry already opened, else open it now. */
function beginOfficialLaunch(lobby: FumbblLobby, target: FumbblJoinTarget, url: string): RejoinLaunch {
  const opponent = target.opponentLabel || target.opponentCoach;
  const existing = currentOfficialLaunch();
  if (existing) {
    existing.gameId = target.gameId ?? 0;
    existing.gameLabel = officialGameLabel(target);
    existing.coach = lobby.coach;
    existing.opponent = opponent;
    return existing;
  }
  // a new official join from the Play page: no earlier game's target may survive into it
  clearOfficialRejoinTarget();
  const launch = trackOfficialJoin({
    action: 'join', gameId: target.gameId ?? 0, gameLabel: officialGameLabel(target),
    coach: lobby.coach, url, opponent, launchError: null, tryAgain: officialTryAgain,
  });
  activeOfficialLaunch = launch;
  return launch;
}

/** "Try again" of a failed official window: one click, a join by id of the kept target. */
function officialTryAgain(): (() => void) | null {
  const kept = usableOfficialRejoinTarget();
  if (!kept) return null;
  return () => { const now = usableOfficialRejoinTarget(); if (now) startOfficialLoginJoin(now, { action: 'rejoin' }); };
}

/** Keep THE rejoin target once the server accepted the join (and again with the served game id). Only for the stored
 *  account, and only while it is logged in: no other login could rejoin it. Holds no token and no password. */
function recordOfficialJoin(params: NonNullable<typeof preparedFumbblActiveParams>, viaJnlp: boolean, servedGameId?: number): void {
  if (!officialLoginReady() || !equalsIgnoringAsciiCase(storedFumbblCoach(), params.coach)) {
    clearOfficialRejoinTarget();
    return;
  }
  const gameId = servedGameId && servedGameId > 0 ? servedGameId : params.gameId;
  if (!(gameId && gameId > 0) && !params.gameName) { clearOfficialRejoinTarget(); return; }
  setOfficialRejoinTarget({
    url: params.url, compression: params.compression, coach: params.coach,
    gameId: gameId && gameId > 0 ? gameId : undefined, gameName: params.gameName,
    teamId: params.teamId, teamName: params.teamName,
    opponentTeamId: params.opponentTeamId, opponentCoach: params.opponentCoach,
    viaJnlp,
  });
}

/**
 * S44 point 8 (owner 09-29): a `Not Your Team` refusal means the server's letter-for-letter ownership check failed
 * although the name was admitted ignoring case. Look for the account's exact spelling among what the server itself
 * sent for THIS game (its list entry, any game state already received), else the public coach lookup. Only a
 * case-only difference corrects anything: the stored name is updated, the window says so, and ONE "Try again"
 * click repeats the join. Never retries by itself.
 */
async function correctNotYourTeam(launch: RejoinLaunch, sent: string, serverNames: () => string[], target: OfficialJoinTarget): Promise<void> {
  // The handler works on the STORED name only. A refusal of some other name (a JNLP of another account) changes nothing.
  const stored = storedFumbblCoach();
  if (!equalsIgnoringAsciiCase(stored, sent)) return;
  const exact = await resolveExactCoachName(stored, serverNames(), coachLookupOverride, 'server-game');
  if (currentOfficialLaunch() !== launch || !differsOnlyInCase(stored, exact.name)) return;
  if (!correctStoredCoachName(exact.name)) return; // the text below appears only when the stored name really changed
  const retryable = officialLoginReady();
  launch.correction = {
    text: coachCorrectedNotice(stored, exact.name),
    retry: retryable ? () => { startOfficialLoginJoin({ ...target, coach: exact.name }, { action: 'join' }); } : null,
  };
  if (!retryable) launch.jnlpNeeded = true;
}

/** Report every server refusal of this attempt into its window (recoverable ones too), and run point 8 on Not Your Team. */
function watchOfficialRefusal(
  prepared: GameSession,
  launch: RejoinLaunch,
  target: OfficialJoinTarget,
  entryNames: string[],
): void {
  officialStatusOff?.();
  const gameNames: string[] = [];
  // the furthest step the socket demonstrably reached (a close leaves no evidence of its own)
  launch.reachedStep = Math.max(launch.reachedStep ?? 0, 1);
  const offState = prepared.on('state', (state) => {
    const step = state === 'joined' ? 2 : state === 'versioning' || state === 'ready' || state === 'authenticating' || state === 'joining' ? 1 : 0;
    if (step > (launch.reachedStep ?? 0)) launch.reachedStep = step;
  });
  const offGame = prepared.on('gameState', (command) => {
    const game = command.game as { teamHome?: { coach?: string }; teamAway?: { coach?: string } } | undefined;
    for (const name of [game?.teamHome?.coach, game?.teamAway?.coach]) if (name) gameNames.push(name);
  });
  const offStatus = prepared.on('status', (command) => {
    if (currentOfficialLaunch() !== launch) return;
    const status = String(command.serverStatus ?? '');
    launch.refusal = { status, message: command.message?.trim() || status.trim() || t('jnlp.offStatus.fumbblRejectedTheJoin') };
    if (isNotYourTeamStatus(status) && !isForkHost(target.url)) {
      void correctNotYourTeam(launch, target.coach, () => [...entryNames, ...gameNames], target);
    }
  });
  officialStatusOff = () => { offGame(); offStatus(); offState(); };
}

/**
 * P1 10-06: upstream answers a PLAYER join without a teamId into an unscheduled, unstarted game with `serverTeamList`
 * and waits for the same join again WITH a teamId (ServerCommandHandlerJoinApproved.sendTeamList; the official client
 * asks in DialogTeamChoice). Pick only when it is unambiguous (the lobby's teamId, else its team name, else the only
 * team); otherwise the join window shows the list and the coach chooses. Never a guess.
 */
function watchOfficialTeamList(prepared: GameSession, launch: RejoinLaunch, lobby: FumbblLobby, retryTarget: OfficialJoinTarget): void {
  officialTeamListOff?.();
  const joinWith = (entry: TeamChoiceEntry): void => {
    // only the server's own name goes anywhere a name is compared or sent; the "Team <id>" label is display-only
    const teamName = entry.teamName.trim() ? entry.teamName : undefined;
    lobby.teamId = entry.teamId;
    lobby.teamName = teamName ?? '';
    if (preparedFumbblActiveParams) {
      preparedFumbblActiveParams.teamId = entry.teamId;
      preparedFumbblActiveParams.teamName = teamName;
    }
    // a later corrected-name "Try again" of this attempt keeps the chosen team
    retryTarget.teamId = entry.teamId;
    retryTarget.teamName = teamName;
    if (gameStore.state.waitingForMatch) gameStore.state.waitingForMatch.teamName = teamName;
    try {
      prepared.joinPreparedFumbblGameWithTeam({ teamId: entry.teamId, teamName });
    } catch (error) {
      fumbblLobbyError.value = error instanceof Error ? error.message : String(error);
      surfaceOfficialFailure(fumbblLobbyError.value);
    }
  };
  officialTeamListOff = prepared.on('teamList', (command) => {
    if (currentOfficialLaunch() !== launch || !prepared.awaitingTeamChoice) return;
    const pick = pickTeam(command.teamList?.teamListEntries, { teamId: lobby.teamId, teamName: lobby.teamName });
    if (pick.kind === 'empty') {
      logJnlp('FUMBBL asked for a team, but lists none for this coach.');
      launch.refusal = { status: 'teamList', message: t('jnlp.text.fumbblAskedWhichTeam') };
      prepared.close();
      return;
    }
    if (pick.kind === 'auto') {
      logJnlp(`FUMBBL asked for a team: joining with ${pick.entry.label} (${pick.reason === 'single' ? 'your only team' : `matched by ${pick.reason === 'teamId' ? 'team id' : 'team name'}`}).`);
      joinWith(pick.entry);
      return;
    }
    logJnlp(`FUMBBL asked for a team: ${pick.entries.length} teams listed, waiting for your choice.`);
    const entries = pick.entries;
    launch.teamChoice = {
      entries,
      choose: (teamId: string) => {
        const entry = entries.find((row) => row.teamId === teamId);
        if (!entry || currentOfficialLaunch() !== launch || !launch.teamChoice) return;
        launch.teamChoice = null;
        joinWith(entry);
      },
    };
  });
}

function connectFumbblPlayer(
  lobby: FumbblLobby,
  target: FumbblJoinTarget,
): void {
  const prepared = preparedFumbblSession;
  if (!prepared || prepared.state !== 'ready') {
    if (!fumbblLobbyError.value) liveSet(fumbblLobbyError, 'value', () => t('jnlp.text.theFumbblLobbyIs'));
    return;
  }
  const fumbbl = preparedFumbblServer ?? activeServerTarget();
  ui.browserOpen = false;
  const generation = preparedFumbblGeneration;
  const launch = beginOfficialLaunch(lobby, target, fumbbl.url);
  // S44: a password join puts the account's exact spelling on the wire (source order: the server's own list entry
  // for this game, the public coach lookup, the name as typed). A JNLP join keeps the JNLP's own name and wire.
  const entry = target.gameId ? fumbblLobbyGames.value.find((e) => Number(e.gameId) === target.gameId) : undefined;
  // the website login's coach name IS the account's exact spelling: nothing to look up
  const login = lobby.ownLogin ? fumbblLoginFor(lobby.coach) : null;
  if (login) { lobby.coach = login.coachName; launch.coach = login.coachName; }
  if (!lobby.ownLogin || login || target.coachIsExact) {
    proceedFumbblPlayer(prepared, generation, lobby, target, fumbbl, launch, listEntryCoaches(entry));
    return;
  }
  void resolveExactCoachName(lobby.coach, listEntryCoaches(entry), coachLookupOverride).then((exact) => {
    if (prepared !== preparedFumbblSession || generation !== preparedFumbblGeneration) return;
    if (currentOfficialLaunch() !== launch) { closePreparedFumbblSession(); return; } // cancelled while looking up
    if (exact.source !== 'typed') {
      const notice = correctStoredCoachNameWithNotice(exact.name);
      if (notice) launch.notice = notice;
    }
    lobby.coach = exact.name;
    launch.coach = exact.name;
    proceedFumbblPlayer(prepared, generation, lobby, target, fumbbl, launch, listEntryCoaches(entry));
  });
}

function proceedFumbblPlayer(
  prepared: GameSession,
  generation: number,
  lobby: FumbblLobby,
  target: FumbblJoinTarget,
  fumbbl: { url: string; compression: boolean },
  launch: RejoinLaunch,
  entryNames: string[],
): void {
  const activeParams = preparedFumbblActiveParams ?? {
    url: fumbbl.url,
    compression: fumbbl.compression,
    coach: lobby.coach,
    teamId: lobby.teamId || undefined,
    teamName: lobby.teamName || undefined,
    officialFumbbl: true as const,
  };
  activeParams.coach = lobby.coach;
  activeParams.gameId = target.gameId;
  activeParams.gameName = target.gameName;
  activeParams.opponentTeamId = target.opponentTeamId;
  activeParams.opponentCoach = target.opponentCoach;
  preparedFumbblActiveParams = activeParams;
  fumbblLobbyWaitTarget.value = target.gameName
    ? `opponent in ${target.gameName}`
    : target.opponentLabel || target.opponentCoach || 'scheduled opponent';
  fumbblLobbyError.value = '';
  gameStore.state.joinError = null;
  gameStore.state.waitingForMatch = {
    gameName: target.gameName,
    teamName: lobby.teamName || undefined,
    coach: lobby.coach,
    opponentCoach: target.opponentCoach,
    // owner 10-06 VS banner: the ids this join knows (the store sets the same shape once connectAsPlayer runs)
    ...(target.gameId && target.gameId > 0 ? { gameId: target.gameId } : {}),
    ...(lobby.teamId ? { teamId: lobby.teamId } : {}),
    ...(target.opponentTeamId ? { opponentTeamId: target.opponentTeamId } : {}),
    official: true,
  };
  const retryTarget: OfficialJoinTarget = {
    url: activeParams.url, compression: activeParams.compression, coach: lobby.coach,
    gameId: target.gameId, gameName: target.gameName,
    teamId: lobby.teamId || undefined, teamName: lobby.teamName || undefined,
    opponentTeamId: target.opponentTeamId, opponentCoach: target.opponentCoach,
    viaJnlp: !lobby.ownLogin,
  };
  // The website can fail to answer before the server ever accepted us (no network for a moment): then a first join gets a
  // Try again too. Nothing is kept as a rejoin target for it: the server's own refusals keep today's rule.
  if (lobby.ownLogin) {
    launch.tryAgain = () => officialTryAgain() ?? (prepared.authFailure && officialLoginReady() && equalsIgnoringAsciiCase(storedFumbblCoach(), retryTarget.coach)
      ? () => { startOfficialLoginJoin(retryTarget, { action: 'join' }); }
      : null);
  }
  watchOfficialRefusal(prepared, launch, retryTarget, entryNames);
  watchOfficialTeamList(prepared, launch, lobby, retryTarget);

  const joinNow = () => prepared.joinPreparedFumbblGame({
    gameId: target.gameId,
    gameName: target.gameName,
    teamId: lobby.teamId || undefined,
    teamName: lobby.teamName || undefined,
    ...(lobby.ownLogin ? { coach: lobby.coach } : {}),
  });

  if (preparedFumbblHandedOff) {
    try {
      joinNow();
    } catch (error) {
      fumbblLobbyError.value = error instanceof Error ? error.message : String(error);
      surfaceOfficialFailure(fumbblLobbyError.value);
    }
    return;
  }

  // Owner 10-08: a JNLP join by game id (Gamefinder / a scheduled match) carries no team and never listed the
  // lobby, so the waiting board's VS banner had nothing but the coach name. The server's own open-games list is
  // the one source naming both teams of a game that has not started: ask for it once, on this socket, before the
  // join (the list branch spends no token - the same request "List Games" makes). Never blocks or fails the join.
  if (!lobby.ownLogin && target.gameId && !fumbblLobbyGames.value.some((e) => Number(e.gameId) === target.gameId)) {
    try { prepared.requestPreparedGameList(); } catch { /* the banner keeps what the join knew */ }
    // Astra 10-17 r2: that list request is the first join funnel the server-version gate sees; a refusal closed the
    // socket, so no hand-off (the store would only report a dead socket over the modal's own explanation)
    if (prepared.refusal) { fumbblLobbyError.value = prepared.refusal; fumbblLobbyState.value = 'closed'; return; }
  }

  preparedFumbblHandedOff = true;
  void gameStore.connectAsPlayer(activeParams, {
    session: prepared,
    launch: joinNow,
    // the server accepted the join (before any game state): from here a drop can be rejoined
    onJoinAccepted: () => {
      if (preparedFumbblActiveParams) recordOfficialJoin(preparedFumbblActiveParams, !lobby.ownLogin);
    },
    onAccepted: (servedGameId) => {
      const params = preparedFumbblActiveParams;
      releaseAcceptedFumbblLobby(prepared, generation);
      officialStatusOff?.();
      officialStatusOff = null;
      officialTeamListOff?.();
      officialTeamListOff = null;
      if (params) recordOfficialJoin(params, !lobby.ownLogin, servedGameId);
      // the correction is told once, in the join window; nothing about it goes to the game log
    },
  });
}

/**
 * S44: join (or rejoin) an official game by id/name with the website login: own lobby, then the join. Every call is one click;
 * nothing schedules it. Returns false (with the reason in the window) when it cannot start.
 */
export function startOfficialLoginJoin(target: OfficialJoinTarget, options: { action?: 'join' | 'rejoin'; opponent?: string } = {}): boolean {
  const canLogIn = officialLoginReady();
  const opponent = options.opponent ?? target.opponentCoach;
  const sameAccount = equalsIgnoringAsciiCase(storedFumbblCoach(), target.coach);
  const launch = trackOfficialJoin({
    action: options.action ?? 'rejoin', gameId: target.gameId ?? 0, gameLabel: officialGameLabel(target),
    coach: target.coach, url: target.url, opponent, launchError: null, jnlpNeeded: !canLogIn || !sameAccount,
    tryAgain: officialTryAgain,
  });
  if (!canLogIn || !sameAccount) {
    // never answer for another account's game
    liveSet(launch, 'launchError', () => !canLogIn
      ? fumbblLogin.supported ? t('login.website.ended') : t('login.website.update')
      : t('jnlp.text.theSavedFumbblAccount'));
    clearOfficialRejoinTarget();
    return false;
  }
  if (!(target.gameId && target.gameId > 0) && !target.gameName) {
    liveSet(launch, 'launchError', () => t('jnlp.text.thisGameCannotBe'));
    return false;
  }
  setOfficialRejoinTarget(target); // the one target, held for this attempt so its failure window can offer Try again
  stageFumbblLoginLobby(target.coach, { server: { url: target.url, compression: target.compression }, list: false });
  const lobby = fumbblLobby.value;
  if (!lobby) return false;
  activeOfficialLaunch = launch;
  lobby.teamId = target.teamId ?? '';
  lobby.teamName = target.teamName ?? '';
  connectFumbblPlayerWhenReady(lobby, {
    gameId: target.gameId, gameName: target.gameName,
    opponentTeamId: target.opponentTeamId, opponentCoach: target.opponentCoach, opponentLabel: opponent,
    coachIsExact: true,
  });
  return true;
}

/** The "Connection closed" prompt's Reconnect for an official game: one click, one attempt, for the account it was made for. */
export function rejoinOfficialGame(): boolean {
  const kept = peekOfficialRejoinTarget();
  if (!kept) return false;
  const problem = officialRejoinProblem();
  gameStore.disconnect(); // clears the drop prompt (and the kept target; the attempt below holds it again)
  gameStore.clearFrozenGame(); // and the frozen board, so the join window is what the coach sees
  if (problem) {
    const launch = trackOfficialJoin({
      action: 'rejoin', gameId: kept.gameId ?? 0, gameLabel: officialGameLabel(kept), coach: kept.coach, url: kept.url,
      launchError: problem, jnlpNeeded: true,
    });
    activeOfficialLaunch = launch;
    return false;
  }
  return startOfficialLoginJoin(kept, { action: 'rejoin' });
}

function connectFumbblPlayerWhenReady(
  lobby: FumbblLobby,
  target: FumbblJoinTarget,
): void {
  const prepared = preparedFumbblSession;
  const generation = preparedFumbblGeneration;
  if (!prepared) return;
  if (prepared.state === 'ready') {
    connectFumbblPlayer(lobby, target);
    return;
  }
  const off = prepared.on('state', (state) => {
    if (state !== 'ready') return;
    off();
    if (prepared === preparedFumbblSession && generation === preparedFumbblGeneration) {
      connectFumbblPlayer(lobby, target);
    }
  });
}

export function fumbblListGames(): void {
  try {
    if (!preparedFumbblSession) {
      if (!fumbblLobbyError.value) liveSet(fumbblLobbyError, 'value', () => t('jnlp.text.loadTheJnlpAgain'));
      return;
    }
    fumbblLobbyError.value = '';
    preparedFumbblSession.requestPreparedGameList();
  } catch (error) {
    fumbblLobbyError.value = error instanceof Error ? error.message : String(error);
  }
}

/** Existing FUMBBL lobby path: both coaches submit the same game name. */
export function fumbblJoinByName(): void {
  const lobby = fumbblLobby.value;
  const gameName = fumbblLobbyGameName.value;
  if (!lobby || !gameName.trim()) return;
  if (refuseFumbblPlay(lobby.coach)) return;
  connectFumbblPlayer(lobby, { gameName });
}

/** The Play blade spends the loaded token through the same implementation as both lobby paths. */
export function fumbblJoinLoaded(
  gameId?: number,
  match?: BrowserMatch,
  /** the game is already in progress: only the join gate may refuse it */
  options: { rejoin?: boolean } = {},
): void {
  const lobby = fumbblLobby.value;
  if (!lobby || (gameId !== undefined && (!Number.isInteger(gameId) || gameId <= 0))) return;
  if (!options.rejoin && refuseFumbblPlay(lobby.coach)) return;
  const ownTeam = match?.teams.find((team) => lobby.teamId && String(team.teamId ?? '') === lobby.teamId)
    ?? match?.teams.find((team) => team.coach?.toLowerCase() === lobby.coach.toLowerCase());
  // Owner 09-24: an own-login lobby has no team until the coach picks a listed game — take it from the entry.
  if (lobby.ownLogin && !lobby.teamId && ownTeam?.teamId != null) {
    lobby.teamId = String(ownTeam.teamId);
    lobby.teamName = ownTeam.name || '';
  }
  const opponent = match?.teams.find((team) => team !== ownTeam);
  connectFumbblPlayer(lobby, {
    gameId,
    opponentTeamId: opponent?.teamId == null ? undefined : String(opponent.teamId),
    opponentCoach: opponent?.coach || undefined,
    opponentLabel: opponent?.name || opponent?.coach || undefined,
  });
}

export function clearFumbblLobby(): void {
  closePreparedFumbblSession();
  fumbblLobby.value = null;
  fumbblLobbyGameName.value = '';
  fumbblLobbyGames.value = [];
  fumbblLobbyError.value = '';
  fumbblLobbyListRequested.value = false;
  fumbblLobbyWaitTarget.value = '';
  fumbblLobbyState.value = 'idle';
}

/** A lobby opened with the stored login belongs to that login. When the coach logs in or out on the website, close it
 *  (Refresh opens a new one) instead of listing and joining as the previous coach. A join under way is left alone. */
watch(() => fumbblLogin.login?.coachId ?? null, () => {
  if (fumbblLobby.value?.ownLogin && (!preparedFumbblHandedOff || fumbblLobbyState.value === 'closed')) clearFumbblLobby();
}, { flush: 'sync' });
/** A join that failed because the login had ended closes its lobby only after that change. */
watch(fumbblLobbyState, (state) => {
  const lobby = fumbblLobby.value;
  if (state === 'closed' && lobby?.ownLogin && !(officialLoginReady() && equalsIgnoringAsciiCase(storedFumbblCoach(), lobby.coach))) clearFumbblLobby();
});

export type JnlpRouteResult =
  | 'blocked' // refused before any connection: a required update is pending (owner 10-17), or FUMBBL's server version is not approved
  | 'fork-player'
  | 'fumbbl-player'
  | 'fumbbl-staged'
  | 'spectate'
  | 'replay'
  | 'ambiguous'
  | 'host-rejected'
  | 'invalid';

export interface JnlpRouteOptions {
  /** The official-server Play blade previews a valid player request before spending its token. */
  deferFumbblPlayer?: boolean;
  sourceName?: string;
}

export const ambiguousJnlpEntry = ref<{
  request: ClassifiedJnlpJoinRequest;
  options: JnlpRouteOptions;
} | null>(null);
export const jnlpEntryError = ref('');

function classifiedRequest(request: JnlpJoinRequest): ClassifiedJnlpJoinRequest | null {
  return 'entryClassification' in request ? request as ClassifiedJnlpJoinRequest : null;
}

/**
 * The one JNLP decision tree used by native intake, manual file intake, and SpectateView.
 * Official player requests always stage on the Play blade. The public REST match feed is
 * spectator presentation only; FUMBBL's socket-side game list is the player authority.
 */
/** Astra 10-17 r3: the launch gate the shell installs (App.vue: a required update is pending). Inside the shared router so
 *  every entry that routes a JNLP (native intake, the startup drain, the Play blade's file picker, a replay-blade import)
 *  is refused the same way, however long its file read took. */
let jnlpLaunchGate: (() => boolean) | null = null;
export function setJnlpLaunchGate(gate: (() => boolean) | null): void { jnlpLaunchGate = gate; }
export function routeJnlpRequest(
  request: JnlpJoinRequest,
  options: JnlpRouteOptions = {},
): JnlpRouteResult {
  if (jnlpLaunchGate?.()) {
    liveSet(jnlpEntryError, 'value', () => t('jnlp.text.updateRequiredInstallThe'));
    logJnlp(lt('jnlp.text.updateRequiredInstallThe')); // the log keeps English (Astra r2)
    return 'blocked';
  }
  const classified = classifiedRequest(request);
  if (classified?.validation === 'host-policy') {
    liveSet(jnlpEntryError, 'value', () => t('jnlp.text.jnlpRejectedByHost'));
    logJnlp(lt('jnlp.text.jnlpRejectedByHost')); // the log keeps English (Astra r2)
    return 'host-rejected';
  }
  if (classified?.entryClassification.kind === 'ambiguous') {
    ambiguousJnlpEntry.value = { request: classified, options };
    jnlpEntryError.value = '';
    return 'ambiguous';
  }
  if (classified?.validation === 'invalid') {
    liveSet(jnlpEntryError, 'value', () => t('jnlp.text.jnlpCouldNotBe'));
    logJnlp(lt('jnlp.text.jnlpCouldNotBe')); // the log keeps English (Astra r2)
    return 'invalid';
  }
  if (classified && (
    (classified.entryClassification.kind === 'replay') !== (request.mode === 'replay')
  )) {
    liveSet(jnlpEntryError, 'value', () => t('jnlp.text.jnlpEntryClassificationDid'));
    logJnlp(lt('jnlp.text.jnlpEntryClassificationDid')); // the log keeps English (Astra r2)
    return 'invalid';
  }
  jnlpEntryError.value = '';

  // Owner 10-31 / ruling 11-01: a Super FUMBBL (fork) file needs the fork features (public: launch with --fork-server).
  // Without them, refuse rather than fall back to FUMBBL with a fork game id.
  if (request.fork && !forkFeaturesEnabled()) {
    liveSet(jnlpEntryError, 'value', () => t('jnlp.text.forkFileNeedsForkServer'));
    logJnlp(lt('jnlp.text.forkFileNeedsForkServer'));
    return 'invalid';
  }

  if (request.mode === 'replay' && request.gameId) {
    ui.settingsOpen = false;
    ui.browserOpen = false;
    // owner ruling 2026-08-17: official fumbbl.com replay+live permitted.
    applyServerTarget(request.fork ? 'fork' : 'fumbbl');
    const target = activeServerTarget();
    const credentials = resolveJoinCreds();
    void gameStore.connectReplay({
      // The XML-declared host/port are intentionally ignored. Only an app-owned target may be dialled.
      url: target.url,
      compression: target.compression,
      coach: request.coach ?? credentials.coach,
      auth: request.auth ?? undefined,
      gameId: request.gameId,
    });
    return 'replay';
  }

  if (request.fork && request.mode === 'player' && request.teamId && (request.gameName || request.gameId)) {
    ui.settingsOpen = false;
    ui.browserOpen = false;
    applyServerTarget('fork');
    void gameStore.connectAsPlayer({
      url: forkServerUrl(),
      compression: activeServerTarget().compression,
      coach: request.coach ?? '',
      // Prefer the pre-hashed credential (owner ruling 08-17): a `-passwordMd5` JNLP means the
      // coach's clear-text password was never written to the downloaded file. Both feed the same
      // upstream challenge computation, which is keyed on md5(pw) either way.
      password: request.password ?? '',
      passwordMd5: request.passwordMd5 ?? undefined,
      gameName: request.gameName ?? undefined,
      teamId: request.teamId,
      gameId: request.gameId ?? undefined,
    });
    return 'fork-player';
  }

  if (!request.fork && request.mode === 'player' && request.auth && (request.teamId || request.gameId)) {
    ui.settingsOpen = false;
    ui.browserOpen = false;
    if (!playerJoinSupported()) {
      liveSet(jnlpEntryError, 'value', () => t('jnlp.text.thisBuildIsSpectator'));
      logJnlp(lt('jnlp.text.thisBuildIsSpectator')); // the log keeps English (Astra r2)
      return 'invalid';
    }
    // The file's one-time token is not spent, so the coach can still open it with the main FUMBBL client.
    if (refuseFumbblPlay(request.coach ?? null)) {
      const serverVersion = fumbblUnapprovedVersion.value ?? '?';
      liveSet(jnlpEntryError, 'value', () => t('play.fumbblServerNotice', { serverVersion }));
      logJnlp(lt('play.fumbblServerNotice', { serverVersion })); // the log keeps English
      return 'blocked';
    }
    // P1 10-06: say which join fields the file carried (values only for the non-secret ids; never the token)
    logJnlp(`jnlp: FUMBBL player request: gameId ${request.gameId ?? 'none'}, teamId ${request.teamId || 'none'}, teamName ${request.teamName ? 'present' : 'none'}, coach ${request.coach ? 'present' : 'none'}, auth token present`);
    // owner ruling 2026-08-17: official fumbbl.com replay+live permitted.
    applyServerTarget('fumbbl');
    const lobby: FumbblLobby = {
      coach: request.coach ?? '',
      teamId: request.teamId ?? '',
      teamName: request.teamName ?? '',
      gameId: request.gameId ?? undefined,
      sourceName: options.sourceName,
    };

    stageFumbblPlayerLobby(lobby, request.auth);

    if (request.gameId) {
      connectFumbblPlayerWhenReady(lobby, { gameId: request.gameId });
      return 'fumbbl-player';
    }

    ui.browserOpen = false;
    logJnlp(`FUMBBL player request loaded for ${lobby.coach || lobby.teamName || lobby.teamId}.`);
    return 'fumbbl-staged';
  }

  if (!request.gameId) {
    ui.settingsOpen = false;
    logJnlp('jnlp: no gameId / fork join found in file');
    return 'invalid';
  }

  if (request.mode === 'player') {
    logJnlp(
      `jnlp: PLAYER join for game ${request.gameId} (coach ${request.coach}) \u2014 no -auth token in file; spectating instead`,
    );
  }
  ui.browserOpen = false;
  // owner ruling 2026-08-17: official fumbbl.com replay+live permitted.
  applyServerTarget(request.fork ? 'fork' : 'fumbbl');
  const target = activeServerTarget();
  void gameStore.connect({
    url: target.url,
    compression: target.compression,
    ...resolveJoinCreds(),
    gameId: request.gameId,
  });
  return 'spectate';
}

export function resolveAmbiguousJnlpEntry(choice: 'replay' | 'live'): JnlpRouteResult {
  const pending = ambiguousJnlpEntry.value;
  if (!pending) return 'invalid';
  ambiguousJnlpEntry.value = null;
  try {
    return routeJnlpRequest(resolveClassifiedJnlpChoice(pending.request, choice), pending.options);
  } catch {
    liveSet(jnlpEntryError, 'value', () => t('jnlp.text.theJnlpCannotBe', { choice }));
    logJnlp(lt('jnlp.text.theJnlpCannotBe', { choice })); // the log keeps English (Astra r2)
    return 'invalid';
  }
}

export function cancelAmbiguousJnlpEntry(): void {
  ambiguousJnlpEntry.value = null;
}

export async function readJnlpFile(file: Pick<File, 'text'>): Promise<ClassifiedJnlpJoinRequest> {
  return parseClassifiedJnlp(await file.text());
}

type NativeJnlpDrainItem = { Ok: string } | { Err: string };
type NativeJnlpHandler = (request: JnlpJoinRequest) => void;
/** A native launch ended without ever reaching the handler: the shell could not read or queue the file, the text did
 *  not parse, or the queue could not be drained. Whoever is waiting on that launch must stop waiting. */
type NativeJnlpFailureHandler = () => void;

const nativeHandlers: Array<{ token: symbol; handler: NativeJnlpHandler; onFailure?: NativeJnlpFailureHandler }> = [];
let nativeSetupPromise: Promise<void> | null = null;
let nativeDrainRunning = false;
let nativeDrainRequested = false;

function currentNativeHandler(): NativeJnlpHandler | undefined {
  return nativeHandlers[nativeHandlers.length - 1]?.handler;
}

function reportNativeJnlpFailure(): void {
  try {
    nativeHandlers[nativeHandlers.length - 1]?.onFailure?.();
  } catch {
    /* a consumer's own bookkeeping never stops the intake */
  }
}

async function drainNativeJnlps(): Promise<void> {
  nativeDrainRequested = true;
  if (nativeDrainRunning || !currentNativeHandler()) return;
  nativeDrainRunning = true;
  try {
    while (nativeDrainRequested && currentNativeHandler()) {
      nativeDrainRequested = false;
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const items = await invoke<NativeJnlpDrainItem[]>('drain_launch_jnlps');
        for (const item of items) {
          if ('Err' in item) {
            logJnlp(`jnlp: ${item.Err}`);
            reportNativeJnlpFailure();
            continue;
          }
          let request: ClassifiedJnlpJoinRequest;
          try {
            request = parseClassifiedJnlp(item.Ok);
          } catch {
            // Astra 10-08 (P2): one unreadable file is that launch's end, not the batch's - the items behind it have
            // already left the shell's queue and would otherwise be lost with it.
            logJnlp('jnlp: the launch file could not be read');
            reportNativeJnlpFailure();
            continue;
          }
          currentNativeHandler()?.(request);
        }
      } catch {
        logJnlp('jnlp: native launch intake could not be drained');
        reportNativeJnlpFailure();
      }
    }
  } finally {
    nativeDrainRunning = false;
  }
}

async function setupNativeJnlpIntake(): Promise<void> {
  try {
    const { listen } = await import('@tauri-apps/api/event');
    await listen('jnlp-launch-available', () => {
      if (currentNativeHandler()) void drainNativeJnlps();
    });
    await listen('jnlp-launch-failed', () => {
      logJnlp('a second launch could not be read');
      reportNativeJnlpFailure();
    });
    await drainNativeJnlps();
  } catch {
    logJnlp('jnlp: native launch intake is unavailable');
  }
}

/**
 * App.vue owns this composable once for its entire lifetime. Keeping the Tauri listeners
 * module-global makes drain_launch_jnlps a single queue consumer even as shell views swap.
 */
export function useNativeJnlpIntake(handler: NativeJnlpHandler, onFailure?: NativeJnlpFailureHandler): void {
  const token = Symbol('native-jnlp-handler');
  onMounted(() => {
    nativeHandlers.push({ token, handler, onFailure });
    const inTauri = typeof window !== 'undefined'
      && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);
    if (!inTauri) return;
    nativeSetupPromise ??= setupNativeJnlpIntake();
    void nativeSetupPromise.then(() => drainNativeJnlps());
  });
  onBeforeUnmount(() => {
    const index = nativeHandlers.findIndex((entry) => entry.token === token);
    if (index >= 0) nativeHandlers.splice(index, 1);
  });
}

/** Upstream asset URLs are intentionally disabled. An explicitly selected
 * local pack may satisfy the same immutable wire reference without networking. */
export function fumbblAsset(rel?: string, base?: string): string | null {
  return selectedLocalFumbblAssetUrl(rel, base);
}
