import { FfbConnection, type FfbConnectionOptions } from '../transport/connection';
import { NetCommandId } from '../commands/netCommandId';
import { createChallengeResponse, fromHexString, isMd5Hex, respondToChallenge } from '../auth/passwordChallenge';
import type {
  ClientMode,
  NetCommand,
  ServerCommand,
  ServerCommandGameState,
  ServerCommandGameList,
  ServerCommandJoin,
  ServerCommandModelSync,
  ServerCommandPasswordChallenge,
  ServerCommandTalk,
  ServerCommandTeamList,
  ServerCommandStatus,
  ServerCommandVersion,
} from '../commands/types';

export interface GameSessionParams {
  coach: string;
  /** Clear-text password. Prefer `passwordMd5` where the caller already holds the digest —
   *  see below. Ignored when `passwordMd5` is a valid digest. */
  password: string;
  /** hex md5(pw), when the credential reached us already hashed (a `-passwordMd5` fork JNLP,
   *  owner security ruling 08-17). Feeds the SAME upstream computation: the challenge
   *  response is keyed on md5(pw), so a caller holding the digest never needs the clear
   *  text at all. Takes precedence over `password` when well-formed. */
  passwordMd5?: string;
  gameId: number;
  mode: ClientMode;
  gameName?: string;
  teamId?: string;
  teamName?: string;
  /** Play-permission token issued by OUR fork server (spectator-build gate).
   *  Sent on the join when present; upstream FUMBBL ignores unknown JSON fields
   *  and the fork validates it server-side at FM1 (ffb-league). */
  authToken?: string;
  /** FUMBBL one-time join token from a player JNLP's `-auth` arg. When present it
   *  REPLACES the HMAC password challenge: after SERVER_VERSION the join is sent with this
   *  token as the CLIENT_JOIN password and NO clientPasswordChallenge round-trip —
   *  mirroring the upstream client (LoginLogicModule.sendChallenge():
   *  `if (auth) sendJoin(auth) else sendPasswordChallenge()`). Distinct from
   *  `authToken` (the fork gate token, which is an extra field on a normal join). */
  fumbblAuthToken?: string;
}

export type SessionState =
  | 'idle'
  | 'connecting'
  | 'versioning'
  | 'ready'
  | 'authenticating'
  | 'joining'
  | 'joined'
  | 'closed';

/** Native login parity: only the named-game collision leaves the prepared token/socket reusable. */
export function isRecoverableFumbblLobbyStatus(serverStatus: unknown): boolean {
  return String(serverStatus ?? '').toLowerCase().replace(/[^a-z0-9]/g, '') === 'gameinuse';
}

/** Upstream CommonProperty.SETTING_RE_ROLL_BALL_AND_CHAIN (c66198ac4 CommonProperty.java:18): a saved user setting the
 *  server hands the coach at join in serverUserSettings (userSettingNames / userSettingValues). */
export const BALL_AND_CHAIN_RE_ROLL_SETTING_KEY = 'setting.reRollBallAndChain';
/** CommonPropertyValue.SETTING_RE_ROLL_BALL_AND_CHAIN_ALWAYS: ask for the Whirling Dervish / team reroll every time. */
export const BALL_AND_CHAIN_RE_ROLL_ALWAYS = 'reRollBallAndChainAlways';

/**
 * The `ballAndChainReRollSetting` a clientMove carries. Upstream's client always sends its saved setting
 * (MoveLogicModule.sendCommand:282-285 -> ClientCommandMove, JSON key `ballAndChainReRollSetting`), and the BB2025
 * server asks for a Ball & Chain scatter reroll according to it: Never, TeamMate, NoOpponent, Always (any other
 * non-empty value asks too). A MISSING value means "never ask" on the current server (c66198ac4 StepMoveBallAndChain
 * :191, `askForReRoll = StringTool.isProvided(reRollSetting)`) but "ask" on older servers (97d96e790 / 3.3.x:
 * `askForReRoll = true`, same switch). So: the coach's own server-stored value when it supplied one (the same coach
 * gets the same behaviour in both clients), else Always, which is today's behaviour on every server.
 */
export function ballAndChainReRollSetting(userSettings: ReadonlyMap<string, string>): string {
  const stored = userSettings.get(BALL_AND_CHAIN_RE_ROLL_SETTING_KEY);
  return stored && stored.trim() ? stored : BALL_AND_CHAIN_RE_ROLL_ALWAYS;
}

/** The "Ask for Whirling Dervish" values, in upstream's menu order (c66198ac4 GamePlayMenu.populateMenuMetadata:132-137,
 *  CommonPropertyValue.java:10-13). */
export const BALL_AND_CHAIN_RE_ROLL_VALUES = [
  BALL_AND_CHAIN_RE_ROLL_ALWAYS, 'reRollBallAndChainNoOpponent', 'reRollBallAndChainTeamMate', 'reRollBallAndChainNever',
] as const;

/** Upstream CommonProperty.SETTING_DODGE_BLOCK, "Ask for Dodge on Stumble" (c66198ac4 CommonProperty.java:19): stored
 *  remotely only. The server copies the joining coach's stored value into the game state (UtilServerStartGame:73-76,
 *  GameState.setGameplaySettings) and StepBlockDodge:86-88 asks through DodgeBlockChoiceService.askForDodge. */
export const DODGE_BLOCK_SETTING_KEY = 'setting.dodgeBlock';
/** Its values, in upstream's menu order (GamePlayMenu.populateMenuMetadata:139-145, CommonPropertyValue.java:14-17).
 *  A missing value is Sideline & Chainpush on the server (DodgeBlockChoiceService.askForDodge:35). */
export const DODGE_BLOCK_VALUES = ['dodgeBlockAlways', 'dodgeBlockWideZone', 'dodgeBlockSituational', 'dodgeBlockNever'] as const;
export const DODGE_BLOCK_SERVER_DEFAULT = 'dodgeBlockSituational';

/** Upstream CommonProperty.SETTING_OPTIONAL_MIGHTY_BLOW (FFB 3.7.0): stored remotely, copied into the game state at join
 *  (_SERVER_GAMEPLAY_SETTINGS). BB2025 OptionalSkillModifierService: only "ask" offers Mighty Blow as an injury-chain
 *  choice when it changes the result; a missing value applies it automatically. */
export const MIGHTY_BLOW_SETTING_KEY = 'setting.optionalModifier.mightyBlow';
/** Its values, in upstream's menu order (GamePlayMenu: "Always use", "Ask when it changes the result"). */
export const MIGHTY_BLOW_VALUES = ['optionalModifierAlways', 'optionalModifierAsk'] as const;

/** Upstream CommonProperty._SAVED_USER_SETTINGS (c66198ac4 CommonProperty.java:95-115), by key, in that order: the
 *  settings upstream's client puts on clientUserSettings (FantasyFootballClient.saveUserSettings:122-132). */
export const SAVED_USER_SETTING_KEYS: readonly string[] = [
  'setting.sound.mode', 'setting.pitch.orientation', 'setting.sound.volume', 'setting.icons', 'setting.rightClickEndAction',
  'setting.automove', 'setting.blitzTargetPanel', 'setting.gazeTargetPanel', 'setting.pitch.customization',
  'setting.pitch.markings', 'setting.pitch.markings.row', 'setting.pitch.teamLogos', 'setting.pitch.weather',
  'setting.rangegrid', 'setting.lastChangeLogFingerPrint', 'setting.reRollBallAndChain', 'setting.mark.used.players',
  'setting.mark.blitzing.player', 'setting.mark.acting.player.action', 'setting.playerMarkingType',
  'setting.show.autoMarkingDialog', 'setting.swap.team.colors', 'setting.background.chat', 'setting.background.log',
  'setting.background.frame', 'setting.background.frame.color', 'setting.font.color.text', 'setting.font.color.away',
  'setting.font.color.home', 'setting.font.color.spec', 'setting.font.color.dev', 'setting.font.color.admin',
  'setting.font.color.frame', 'setting.font.color.frameShadow', 'setting.font.color.input', 'setting.scaleFactor',
  'setting.localSettings', 'setting.showCratersAndBloodspots', 'setting.sweet.spot', 'setting.localIconCache',
  'setting.localIconCache.path', 'setting.font.color.playerMarkerHome', 'setting.font.color.playerMarkerAway',
  'setting.font.color.fieldMarker', 'setting.log.dir', 'setting.log.mode', 'setting.sketchCursor',
  'setting.font.color.addPlayerMarkerHome', 'setting.font.color.addPlayerMarkerAway', 'setting.tacklezones.playerMode',
  'setting.tacklezones.overlap', 'setting.tacklezones.spectatorMode', 'setting.tacklezones.contour', 'setting.tz.color.home',
  'setting.tz.color.away', 'setting.click.startSketch', 'setting.click.addPoint', 'setting.click.endSketch',
  'setting.background.mention', 'setting.font.color.mention', 'setting.autocomplete', 'setting.sound.spectatorCaptions',
  'setting.dialog.keyDelay', DODGE_BLOCK_SETTING_KEY, MIGHTY_BLOW_SETTING_KEY, 'setting.optionalModifier.claws',
  'setting.optionalModifier.dirtyPlayer', 'setting.optionalModifier.sneakyPair', 'setting.optionalModifier.lethalFlight',
];

/**
 * The clientUserSettings that stores `key = value` for the coach (ClientCommandUserSettings.toJsonValue: netCommandId,
 * settingNames[], settingValues[]). The server REPLACES the coach's stored settings with exactly the sent list
 * (ServerCommandHandlerUserSettings.handleCommand:41-49: delete all, insert each), so every other saved setting the
 * server handed us in serverUserSettings goes out again unchanged; settings it never stored stay unstored, and its
 * server.ini `client.*` entries (also in serverUserSettings, UtilServerStartGame.sendUserSettings:99-104) are not user
 * settings and are never sent. Names follow upstream's _SAVED_USER_SETTINGS order.
 */
export function clientUserSettingsCommand(stored: ReadonlyMap<string, string>, key: string, value: string): NetCommand {
  const settingNames: string[] = [];
  const settingValues: string[] = [];
  for (const name of SAVED_USER_SETTING_KEYS) {
    const v = name === key ? value : stored.get(name);
    if (v === undefined) continue;
    settingNames.push(name);
    settingValues.push(v);
  }
  return { netCommandId: NetCommandId.CLIENT_USER_SETTINGS, settingNames, settingValues } as unknown as NetCommand;
}

/** Upstream christerk/ffb PR #341 (join client identification): `clientJoin` / `clientJoinReplay` carry the FFB protocol
 *  version the client speaks, the client's name and its version (JSON keys `protocolVersion`, `clientName`,
 *  `clientVersion`). The server only logs them; one before the PR reads only the keys it knows, so they are safe on both. */
export interface ClientIdentity {
  protocolVersion: string;
  clientName: string;
  clientVersion: string;
}

/** A fixed identity, or one chosen per announced server version (null = send none to that server). */
export type ClientIdentitySource = ClientIdentity | ((version: ServerCommandVersion | null) => ClientIdentity | null);

/** The join's identification keys, exactly as upstream PR #341 names them (empty when no identity is configured). */
export function clientIdentityFields(identity: ClientIdentity | null | undefined): Partial<ClientIdentity> {
  if (!identity) return {};
  // All three are JsonStringOption on the PR's server: always JSON strings, never a number or null.
  return { protocolVersion: String(identity.protocolVersion), clientName: String(identity.clientName), clientVersion: String(identity.clientVersion) };
}

/** Owner 10-17 (server-version hard stop): consulted once the server has announced its version and before any join
 *  leaves. A string refuses the join with that reason (the session emits `refused` and closes); null lets it through. */
/** `gameName` = a join by game name; `listOnly` = the lobby's open-games list request (no seat is taken). */
export type JoinGate = (version: ServerCommandVersion, join: { mode: ClientMode; gameId: number | null; coach: string | null; gameName?: string | null; listOnly?: boolean }) => string | null;
/** Owner 2026-12-13 (FUMBBL website login): who answers the server's password challenge for this coach instead of the
 *  password. Asked when a join needs it; null = the password does, as before. The answer is the server's one-time token.
 *  An empty challenge (the server knows no such coach) is passed on only for the reason to refuse: nothing is sent.
 *  Give it ONLY to a session with the official FUMBBL game server: any other server could pass a FUMBBL challenge on
 *  and log in with the answer. */
export type ChallengeAnswerer = (coach: string) => ((challenge: string) => Promise<string>) | null;
type GateTarget = { gameId: number | null; gameName?: string | null; listOnly?: boolean };

export interface GameSessionEvents {
  state: (state: SessionState) => void;
  version: (command: ServerCommandVersion) => void;
  /** The join gate refused this server (owner 10-17): no join was sent, the session closes. */
  refused: (info: { reason: string; serverVersion: string }) => void;
  join: (command: ServerCommandJoin) => void;
  gameState: (command: ServerCommandGameState) => void;
  gameList: (command: ServerCommandGameList) => void;
  teamList: (command: ServerCommandTeamList) => void;
  status: (command: ServerCommandStatus) => void;
  modelSync: (command: ServerCommandModelSync) => void;
  talk: (command: ServerCommandTalk) => void;
  command: (command: ServerCommand) => void;
  error: (error: unknown) => void;
  close: (code: number, reason: string) => void;
}

const DEFAULT_PING_INTERVAL_MS = 8_000;

/**
 * Handshake state machine, mirroring the flow in the upstream client
 * (LoginLogicModule.java):
 *
 *   connect → clientRequestVersion → serverVersion → clientPasswordChallenge(coach)
 *     → serverPasswordChallenge(challenge)
 *     → clientJoin(coach, password=HMAC-MD5 response, gameId, mode)
 *     → serverJoin + serverGameState → joined; serverModelSync stream follows.
 *
 * Token mode (FUMBBL player JNLP with a `-auth` token): the challenge is skipped —
 *   connect → clientRequestVersion → serverVersion → clientJoin(coach, password=token, gameId, mode)
 * matching the upstream client's `if (auth) sendJoin(auth) else sendPasswordChallenge()`.
 */
export class GameSession {
  readonly connection: FfbConnection;
  private currentState: SessionState = 'idle';
  private params: GameSessionParams | null = null;
  private oneTimeFumbblToken: string | null = null;
  /** Owner 09-24: a FUMBBL lobby opened with the coach's PASSWORD instead of a JNLP token. The open-games list
   *  needs no credential at all (upstream ServerCommandHandlerJoin lists `findOpenGamesForCoach` before any
   *  auth when no gameId/gameName is given); the eventual JOIN runs the normal HMAC password challenge. */
  private passwordLobby = false;
  private pendingPasswordJoin: { gameId: number; gameName: string | null; teamId: string | null; teamName: string | null } | null = null;
  /** The target of the last prepared-lobby join (no credential), kept so a SERVER_TEAM_LIST answer can be joined again
   *  WITH the chosen team — upstream DialogTeamChoice → LoginLogicModule.sendChallenge(TeamListEntry). */
  private lastPreparedJoin: { gameId: number; gameName: string | null; teamId: string | null; teamName: string | null } | null = null;
  /** true between a SERVER_TEAM_LIST answering that join and the re-join with a team */
  private teamChoicePending = false;
  private versionReady = false;
  private autoJoinAfterVersion = false;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private readonly listeners: { [K in keyof GameSessionEvents]: Set<GameSessionEvents[K]> } = {
    state: new Set(),
    version: new Set(),
    refused: new Set(),
    join: new Set(),
    gameState: new Set(),
    gameList: new Set(),
    teamList: new Set(),
    status: new Set(),
    modelSync: new Set(),
    talk: new Set(),
    command: new Set(),
    error: new Set(),
    close: new Set(),
  };

  private readonly joinGate: JoinGate | null;
  private readonly challengeAnswerer: ChallengeAnswerer | null;
  private lastAuthFailure: string | null = null;
  private readonly clientIdentity: ClientIdentitySource | null;
  private lastVersion: ServerCommandVersion | null = null;
  /** The coach's server-stored user settings (serverUserSettings), name -> value. */
  private readonly userSettings = new Map<string, string>();

  constructor(connectionOptions: FfbConnectionOptions & { joinGate?: JoinGate; clientIdentity?: ClientIdentitySource; challengeAnswerer?: ChallengeAnswerer }) {
    this.joinGate = connectionOptions.joinGate ?? null;
    this.challengeAnswerer = connectionOptions.challengeAnswerer ?? null;
    this.clientIdentity = connectionOptions.clientIdentity ?? null;
    this.connection = new FfbConnection(connectionOptions);
    this.connection.on('command', (command) => this.handleCommand(command as ServerCommand));
    this.connection.on('error', (error) => this.emit('error', error));
    this.connection.on('close', (code, reason) => {
      this.stopPing();
      this.scrubCredentials();
      this.setState('closed');
      this.emit('close', code, reason);
    });
  }

  /** The version THIS connection's server announced (null before it did). Capability decisions for commands sent on
   *  this session read it, never a value another session may have overwritten (Sol r2 P2). */
  get serverVersion(): string | null {
    const v = this.lastVersion?.serverVersion;
    return v == null || String(v) === '' ? null : String(v);
  }

  get state(): SessionState {
    return this.currentState;
  }

  on<K extends keyof GameSessionEvents>(event: K, listener: GameSessionEvents[K]): () => void {
    this.listeners[event].add(listener);
    return () => this.listeners[event].delete(listener);
  }

  async join(params: GameSessionParams): Promise<void> {
    await this.prepare(params, true);
  }

  /**
   * Opens and versions one socket without spending a FUMBBL JNLP token. The lobby may
   * request the coach's server-side game list and then join a selected/named game over
   * this same socket.
   */
  async prepareFumbblLobby(params: GameSessionParams): Promise<void> {
    if (!params.fumbblAuthToken || params.mode !== 'player') {
      throw new Error('A FUMBBL player token is required to prepare the lobby');
    }
    await this.prepare(params, false);
  }

  /** Owner 09-24: the same prepared lobby, entered with the coach's own login (no JNLP). */
  async prepareFumbblLobbyWithLogin(params: GameSessionParams): Promise<void> {
    if (params.mode !== 'player' || !(params.password || isMd5Hex(params.passwordMd5) || this.challengeAnswerer?.(params.coach))) {
      throw new Error('A FUMBBL login is required to open the lobby');
    }
    await this.prepare(params, false);
    this.passwordLobby = true;
  }

  private async prepare(params: GameSessionParams, autoJoinAfterVersion: boolean): Promise<void> {
    this.scrubCredentials();
    const { fumbblAuthToken, ...safeParams } = params;
    this.params = safeParams;
    this.oneTimeFumbblToken = fumbblAuthToken ?? null;
    this.autoJoinAfterVersion = autoJoinAfterVersion;
    this.versionReady = false;
    this.waitingAnswer = null;
    this.lastAuthFailure = null;
    this.setState('connecting');
    try {
      await this.connection.connect();
    } catch (error) {
      this.scrubCredentials();
      this.setState('closed');
      throw error;
    }
    this.setState('versioning');
    this.connection.send({ netCommandId: NetCommandId.CLIENT_REQUEST_VERSION });
  }

  /** Ask upstream for the unfinished games belonging to this coach. */
  requestPreparedGameList(): void {
    this.requirePreparedFumbblLobby();
    // password lobby: the list branch ignores the password; never put the real one on the wire here
    this.sendJoinCommand(this.oneTimeFumbblToken ?? '', {
      gameId: 0,
      gameName: null,
      teamId: null,
      teamName: null,
      joining: false,
    });
  }

  /** Spend the prepared token on one exact server-listed game or an explicit game name. */
  joinPreparedFumbblGame(target: { gameId?: number; gameName?: string; teamId?: string; teamName?: string; coach?: string }): void {
    this.requirePreparedFumbblLobby();
    const gameId = Number(target.gameId ?? 0);
    // FUMBBL game names are case-sensitive. Use trim only to reject an empty name;
    // the wire value must remain exactly what the coach entered.
    const gameName = typeof target.gameName === 'string' && target.gameName.trim()
      ? target.gameName
      : null;
    if (!(Number.isInteger(gameId) && gameId > 0) && !gameName) {
      throw new Error('A positive gameId or non-empty gameName is required');
    }
    const joinTarget = { gameId: gameId > 0 ? gameId : 0, gameName, teamId: target.teamId ?? null, teamName: target.teamName ?? null };
    this.lastPreparedJoin = joinTarget;
    this.teamChoicePending = false;
    this.sendPreparedJoin(target.coach, joinTarget);
  }

  /** True while the server's team list for the last prepared join waits for a team (see joinPreparedFumbblGameWithTeam). */
  get awaitingTeamChoice(): boolean {
    return this.teamChoicePending;
  }

  /**
   * Answer a SERVER_TEAM_LIST: the same join again (same game target, same coach and credential path) WITH the team.
   * Upstream parity: DialogTeamChoice → LoginLogicModule.sendChallenge(TeamListEntry) sets teamHomeId/teamHomeName and
   * runs sendChallenge() again — the `-auth` token is re-sent as the join password, else a fresh password challenge.
   */
  joinPreparedFumbblGameWithTeam(team: { teamId: string; teamName?: string }): void {
    const target = this.lastPreparedJoin;
    if (!this.teamChoicePending || !target || !this.params || !(this.oneTimeFumbblToken || this.passwordLobby) || !this.connection.isOpen) {
      throw new Error('No team choice is pending on this FUMBBL join');
    }
    const teamId = String(team.teamId ?? '').trim();
    if (!teamId) throw new Error('A teamId is required');
    this.teamChoicePending = false;
    const joinTarget = { ...target, teamId, teamName: team.teamName ?? null };
    this.lastPreparedJoin = joinTarget;
    this.sendPreparedJoin(undefined, joinTarget);
  }

  private sendPreparedJoin(coach: string | undefined, joinTarget: { gameId: number; gameName: string | null; teamId: string | null; teamName: string | null }): void {
    // Astra 10-17: the gate speaks before the password challenge too (a refused lobby never waits on a challenge reply)
    const refusal = this.joinRefusal({ gameId: joinTarget.gameId || null, gameName: joinTarget.gameName });
    if (refusal) { this.refuseJoin(refusal); return; }
    if (this.passwordLobby) {
      // S44: the server checks team ownership letter for letter, so a password join may carry the account's exact
      // spelling (both the challenge and the join use params.coach). The list request above already went out as typed.
      if (coach && coach.trim()) this.params = { ...this.params!, coach };
      // the real join authenticates like any password join: challenge → HMAC response → CLIENT_JOIN
      this.pendingPasswordJoin = joinTarget;
      this.setState('authenticating');
      this.connection.send({ netCommandId: NetCommandId.CLIENT_PASSWORD_CHALLENGE, coach: this.params!.coach });
      return;
    }
    const token = this.oneTimeFumbblToken!;
    try {
      this.sendJoinCommand(token, { ...joinTarget, joining: true }, true); // the gate spoke just above (sendPreparedJoin)
    } catch (error) {
      // A failed write cannot make a one-time JNLP credential safe to retry.
      this.oneTimeFumbblToken = null;
      throw error;
    }
  }

  private requirePreparedFumbblLobby(): void {
    if (this.currentState !== 'ready' || !this.versionReady || !this.params || !(this.oneTimeFumbblToken || this.passwordLobby) || !this.connection.isOpen) {
      throw new Error('FUMBBL lobby socket is not ready');
    }
  }

  /** Send CLIENT_JOIN with the given password (HMAC challenge response, or a FUMBBL
   *  one-time -auth token). Shared by both join paths. */
  /** Owner 10-17: the gate's verdict for the params' seat on the announced server; null before the version is known. */
  private joinRefusal(target: GateTarget): string | null {
    if (!this.joinGate || !this.lastVersion || !this.params) return null;
    // Owner 10-26 (Sol r1-r3): consulted afresh before EVERY join / challenge (the gate is synchronous and cheap): the
    // app's client version gate may have learned of a newer build since the last funnel on this socket (a list request,
    // a team choice). A cached allow would let that seat join through.
    const join = { mode: this.params.mode, gameId: target.gameId, coach: this.params.coach || null, ...(target.gameName ? { gameName: target.gameName } : {}), ...(target.listOnly ? { listOnly: true } : {}) };
    return this.joinGate(this.lastVersion, join);
  }
  private lastRefusal: string | null = null;
  /** The gate's refusal that closed this session, if any (the app's close handlers read it instead of guessing). */
  get refusal(): string | null { return this.lastRefusal; }
  /** Why the website login could not answer the challenge, when that closed this session (text for the coach). */
  get authFailure(): string | null { return this.lastAuthFailure; }

  /** The website's answer takes a moment; it counts only while this join still waits for this very challenge. */
  private async answerWithLogin(challenge: string, answerer: (challenge: string) => Promise<string>): Promise<void> {
    const params = this.params;
    const waiting = (this.waitingAnswer = {});
    const current = (): boolean => this.waitingAnswer === waiting && this.params === params && this.currentState === 'authenticating';
    let sending = false;
    try {
      if (!challenge) await answerer(''); // the server knows no such coach: when nobody is logged in, the login says so
      if (!challenge) throw new Error('The server sent an empty password challenge');
      const answer = await answerer(challenge);
      if (!current()) return;
      sending = true;
      this.waitingAnswer = null;
      this.answeredAt = Date.now();
      this.sendChallengeAnswer(answer);
    } catch (error) {
      if (!sending && !current()) return;
      this.waitingAnswer = null;
      if (!sending) this.lastAuthFailure = error instanceof Error ? error.message : String(error);
      this.emit('error', error);
      this.close();
    }
  }
  private waitingAnswer: object | null = null;
  private answeredAt = 0;
  /** When the website login's answer went out (0 = never). */
  get loginAnsweredAt(): number { return this.answeredAt; }
  /** The join waits for the website login's answer, not for the game server. */
  get awaitingLogin(): boolean { return !!this.waitingAnswer && this.currentState === 'authenticating'; }

  private sendChallengeAnswer(answer: string): void {
    const pending = this.pendingPasswordJoin;
    this.pendingPasswordJoin = null;
    this.sendJoinCommand(answer, pending ? { ...pending, joining: true } : undefined);
  }

  private refuseJoin(reason: string): void {
    this.lastRefusal = reason;
    this.emit('refused', { reason, serverVersion: String(this.lastVersion?.serverVersion ?? '') });
    this.close();
  }
  private sendJoinCommand(password: string, override?: {
    gameId: number;
    gameName: string | null;
    teamId: string | null;
    teamName: string | null;
    joining: boolean;
  }, gateConsulted = false): void {
    const params = this.params;
    if (!params) return;
    const refusal = gateConsulted ? null : this.joinRefusal(override
      ? { gameId: override.gameId || null, gameName: override.gameName, listOnly: override.joining === false }
      : { gameId: Number(params.gameId) || null, gameName: params.gameName ?? null });
    if (refusal) { this.refuseJoin(refusal); return; }
    if (override?.joining !== false) this.setState('joining');
    this.connection.send({
      netCommandId: NetCommandId.CLIENT_JOIN,
      clientMode: params.mode,
      coach: params.coach,
      password,
      gameId: override?.gameId ?? params.gameId,
      gameName: override ? override.gameName : params.gameName ?? null,
      teamId: override ? override.teamId : params.teamId ?? null,
      teamName: override ? override.teamName : params.teamName ?? null,
      // fork play-permission token (our fork; FUMBBL ignores unknown fields)
      ...(params.authToken ? { authToken: params.authToken } : {}),
      // upstream PR #341: who is joining (logged by a server with the PR, ignored by one without)
      ...clientIdentityFields(typeof this.clientIdentity === 'function' ? this.clientIdentity(this.lastVersion) : this.clientIdentity),
    } as NetCommand);
  }

  sendTalk(talk: string): void {
    this.connection.send({ netCommandId: NetCommandId.CLIENT_TALK, talk });
  }

  send(command: NetCommand): void {
    const raw = command as unknown as Record<string, unknown>;
    if (raw.netCommandId === NetCommandId.CLIENT_MOVE && !('ballAndChainReRollSetting' in raw)) {
      // Every clientMove carries the Ball & Chain reroll preference, last, as ClientCommandMove.toJsonValue writes it.
      this.connection.send({ ...raw, ballAndChainReRollSetting: ballAndChainReRollSetting(this.userSettings) } as unknown as NetCommand);
      return;
    }
    if (raw.netCommandId === NetCommandId.CLIENT_USER_SETTINGS) this.noteSavedUserSettings(raw);
    this.connection.send(command);
  }

  /** The coach's server-stored user settings as this session knows them (serverUserSettings, then every
   *  clientUserSettings this session sent). */
  get storedUserSettings(): ReadonlyMap<string, string> {
    return this.userSettings;
  }

  /** The server stores exactly what a clientUserSettings carries (ServerCommandHandlerUserSettings), so the saved
   *  settings are now that list; server.ini `client.*` entries are kept. */
  private noteSavedUserSettings(raw: Record<string, unknown>): void {
    const names = Array.isArray(raw.settingNames) ? raw.settingNames : [];
    const values = Array.isArray(raw.settingValues) ? raw.settingValues : [];
    for (const key of SAVED_USER_SETTING_KEYS) this.userSettings.delete(key);
    names.forEach((name, i) => {
      const value = values[i];
      if (typeof name === 'string' && typeof value === 'string') this.userSettings.set(name, value);
    });
  }

  close(): void {
    if (this.currentState === 'closed') {
      this.scrubCredentials();
      return;
    }
    this.stopPing();
    if (this.connection.isOpen) {
      this.connection.send({ netCommandId: NetCommandId.CLIENT_CLOSE_SESSION });
    }
    this.connection.close();
    this.scrubCredentials();
    this.setState('closed');
  }

  private handleCommand(command: ServerCommand): void {
    switch (command.netCommandId) {
      case NetCommandId.SERVER_VERSION: {
        // SERVER_VERSION is a one-shot response to CLIENT_REQUEST_VERSION. A duplicate
        // packet must never regress a prepared/joining/joined session or re-arm auth.
        if (this.currentState !== 'versioning' || this.versionReady) break;
        // The server announces client properties, including the required ping
        // cadence (client.ping.interval); the upstream client pings from the
        // moment it learns it, or the session-timeout will drop us.
        const version = command as ServerCommandVersion;
        this.lastVersion = version;
        const properties = version.clientProperties ?? [];
        const values = version.clientPropertyValues ?? [];
        const pingIndex = properties.indexOf('client.ping.interval');
        const interval = pingIndex >= 0 ? Number(values[pingIndex]) : NaN;
        this.startPing(Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_PING_INTERVAL_MS);
        this.versionReady = true;
        this.emit('version', version);
        if (this.autoJoinAfterVersion) {
          this.autoJoinAfterVersion = false;
          // owner 10-17: the gate speaks here, before a token join OR a password challenge leaves
          const refusal = this.joinRefusal({ gameId: Number(this.params?.gameId) || null, gameName: this.params?.gameName ?? null });
          if (refusal) { this.refuseJoin(refusal); break; }
          if (this.oneTimeFumbblToken) {
            const token = this.oneTimeFumbblToken;
            this.sendJoinCommand(token, undefined, true); // the gate spoke just above
          } else if (this.params) {
            this.setState('authenticating');
            this.connection.send({ netCommandId: NetCommandId.CLIENT_PASSWORD_CHALLENGE, coach: this.params.coach });
          }
        } else {
          this.setState('ready');
        }
        break;
      }
      case NetCommandId.SERVER_PASSWORD_CHALLENGE: {
        const params = this.params;
        if (!params || this.currentState === 'joined') break; // already in: a stray challenge must not answer from a scrubbed password
        const challenge = (command as ServerCommandPasswordChallenge).challenge;
        const answerer = this.challengeAnswerer?.(params.coach);
        if (answerer) {
          if (this.currentState === 'authenticating') void this.answerWithLogin(challenge, answerer);
          break;
        }
        // Both branches run upstream's PasswordChallenge.createResponse; they differ only in
        // where md5(pw) came from. A pre-hashed credential means the clear text never had to
        // exist on this side of the launch at all.
        const response = isMd5Hex(params.passwordMd5)
          ? createChallengeResponse(challenge, fromHexString(params.passwordMd5!.toLowerCase()))
          : respondToChallenge(challenge, params.password);
        this.sendChallengeAnswer(response);
        break;
      }
      case NetCommandId.SERVER_JOIN:
        // Acceptance consumes the JNLP token. A named-game collision arrives as
        // SERVER_STATUS before this point and therefore retains it for correction.
        this.oneTimeFumbblToken = null;
        this.teamChoicePending = false;
        // S44 round 2: nothing after acceptance re-authenticates on this socket (a fork reconnect opens a NEW session from
        // the store's own params), so the clear-text password / md5 leave the session object the moment we are in.
        this.scrubPasswordSecrets();
        this.setState('joined');
        this.emit('join', command as ServerCommandJoin);
        break;
      case NetCommandId.SERVER_GAME_STATE:
        this.emit('gameState', command as ServerCommandGameState);
        break;
      case NetCommandId.SERVER_GAME_LIST:
        this.emit('gameList', command as ServerCommandGameList);
        break;
      case NetCommandId.SERVER_TEAM_LIST:
        // Only an outstanding prepared-lobby join can be answered with a team; anything else is just reported.
        if (this.lastPreparedJoin && (this.currentState === 'joining' || this.currentState === 'authenticating')) {
          this.teamChoicePending = true;
        }
        this.emit('teamList', command as ServerCommandTeamList);
        break;
      case NetCommandId.SERVER_STATUS:
        {
          const status = command as ServerCommandStatus;
          this.emit('status', status);
          if (isRecoverableFumbblLobbyStatus(status.serverStatus) && (this.oneTimeFumbblToken || this.passwordLobby)) {
            this.setState('ready');
          } else {
            this.close();
          }
        }
        break;
      case NetCommandId.SERVER_MODEL_SYNC:
        this.emit('modelSync', command as ServerCommandModelSync);
        break;
      case NetCommandId.SERVER_TALK:
        this.emit('talk', command as ServerCommandTalk);
        break;
      case NetCommandId.SERVER_USER_SETTINGS: {
        // ServerCommandUserSettings.toJsonValue: userSettingNames[] / userSettingValues[] (same at 97d96e790 and c66198ac4).
        const raw = command as unknown as { userSettingNames?: unknown; userSettingValues?: unknown };
        const names = Array.isArray(raw.userSettingNames) ? raw.userSettingNames : [];
        const values = Array.isArray(raw.userSettingValues) ? raw.userSettingValues : [];
        this.userSettings.clear();
        names.forEach((name, i) => {
          const value = values[i];
          if (typeof name === 'string' && typeof value === 'string') this.userSettings.set(name, value);
        });
        break;
      }
      default:
        break;
    }
    this.emit('command', command);
  }

  private startPing(intervalMs: number): void {
    this.stopPing();
    const ping = () => {
      if (this.connection.isOpen) {
        this.connection.send({ netCommandId: NetCommandId.CLIENT_PING, timestamp: Date.now() });
      }
    };
    ping(); // upstream pings immediately (Timer.schedule delay 0)
    this.pingTimer = setInterval(ping, intervalMs);
  }

  private stopPing(): void {
    if (this.pingTimer != null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  /** Drop the password material but keep the rest of the join parameters. */
  private scrubPasswordSecrets(): void {
    if (this.params) this.params = { ...this.params, password: '', passwordMd5: undefined };
  }

  private scrubCredentials(): void {
    this.oneTimeFumbblToken = null;
    this.passwordLobby = false;
    this.pendingPasswordJoin = null;
    this.lastPreparedJoin = null;
    this.teamChoicePending = false;
    this.params = null;
    this.autoJoinAfterVersion = false;
    this.versionReady = false;
  }

  private setState(state: SessionState): void {
    this.currentState = state;
    this.emit('state', state);
  }

  private emit<K extends keyof GameSessionEvents>(event: K, ...args: Parameters<GameSessionEvents[K]>): void {
    for (const listener of this.listeners[event]) {
      (listener as (...a: unknown[]) => void)(...args);
    }
  }
}
