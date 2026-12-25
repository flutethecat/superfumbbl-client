// Owner 10-17: "If FFB-server's version has changed since our last approved version, we should put a hard-stop in the
// client so that users cannot play until a fix is deployed." Background: upstream christerk/ffb PR #325 changed the
// apothecary choice command's shape; a client on the old shape would wedge silently on the new server (the command
// fails to deserialise and is dropped). The server announces its version on every connect (serverVersion), before any
// join leaves, so the gate sits there.
//
// Rules (owner 10-17): playing (a coach seat) is refused on a server version not on the approved list; spectating and
// replays are allowed (read-only); the dev / fork edition is never blocked; the coach is directed to the main FUMBBL
// client. Approving a new server version is a client patch: vet the upstream release, add its version here, ship.
import { ref } from 'vue';
import type { ClientMode, ServerCommandVersion } from '@fumbbl40k/ffb-protocol';

/** FFB server versions this client has been vetted against. A list, so a server rollback stays approved.
 *  3.3.1 = the live fumbbl.com game server on 2026-10-17 (asked directly: connect -> clientRequestVersion), the server
 *  every UAT game of 1.0.221-1.0.235 ran against, and still on 2026-11-09 (asked directly again). (An old capture said
 *  3.2.3; Astra caught that before it shipped.) 3.4.0 = the live fork server since 2026-10-26 (upstream 3.4.0 + PRs 325,
 *  336-342), the server the 3.4.0 protocol work was tested against (owner 11-09: "finish prepping for 3.4.0 protocol").
 *
 *  2026-11-21 (owner: "push a kill switch patch to pause support until we're able to fix these"): 3.4.0 is OFF the
 *  list. FUMBBL's live server moved to the released 3.4.0, which carries changes past the 3.4.0 code this client was
 *  vetted against (the reroll dialogs among them). A coach seat on a 3.4.0 server is refused in the public edition
 *  until the client is re-vetted; spectating and replays stay allowed. Put '3.4.0' back here when that work ships.
 *
 *  Lifted in the release that follows 1.0.332: the client was re-vetted against the released 3.4.0 (upstream
 *  c66198ac4: reworked reroll dialogs, the Ball & Chain reroll preference, Broken Shoulder), so 3.4.0 is approved again.
 *
 *  2026-12-03: 3.5.0 = FUMBBL's live game server from 2026-12-03 (upstream/Live 4c66fcc73). Vetted against upstream's
 *  wire diff from 3.4.0: Squig Rage (PR #369 as merged, plus #379 blitz-target return and #380 change-action icon),
 *  CatchScatterThrowInMode catchMissedBomb (server-internal), the Secure the Ball Sure Hands fix (our workaround stands
 *  down from 3.5.0, SECURE_THE_BALL_SURE_HANDS_FIXED_SERVER_VERSION) and server-only step fixes.
 *
 *  2026-12-10: 3.6.0 = FUMBBL's live game server from 2026-12-10 (asked directly: connect -> clientRequestVersion;
 *  upstream/Live d1e3d62d8). Vetted against upstream's wire diff from 3.5.0 (audit-ffb-3.6.0-vs-client-2026-12-10.md):
 *  the Bullseye rework reuses skillUse dialogs the client already answers; the pass, Steady Footing, Team Captain,
 *  Crushing Blow and Grab/Sidestep changes need nothing. Bretonnian Pastries does not match upstream's merged wire yet:
 *  a 3.6.0 game that enables it refused the coach seat (pastriesSeatRefusal) in 1.0.353 only; the next patch answers
 *  upstream's merged Pastries wire and lifts that stop.
 *
 *  2026-12-25: 3.7.0 = FUMBBL's live game server from 2026-12-24/25 (the serverVersion of a coach's bug report; upstream
 *  ade5f8a5e). Its new BB2025 armour / injury modification dialog (injuryModificationChoice ->
 *  clientInjuryModificationChoice) is answered by this client. */
export const APPROVED_FFB_SERVER_VERSIONS: readonly string[] = ['3.3.1', '3.4.0', '3.5.0', '3.6.0', '3.7.0'];

/** The FFB protocol versions this client speaks (the join identification reports the newest). Separate from the
 *  coach-seat approval list above: suspending a server version must not change what the client says it speaks.
 *  2026-12-03: 3.5.0 added with its approval (clientIdentity: approving a server version moves our protocol forward).
 *  2026-12-25: 3.7.0 added with its approval.
 *  The join's protocolVersion is logged by the server only (ServerCommandHandlerJoin), never checked. */
export const SPOKEN_FFB_PROTOCOL_VERSIONS: readonly string[] = ['3.3.1', '3.4.0', '3.5.0', '3.6.0', '3.7.0'];

export interface ServerVersionBlock {
  /** The server's announced version. */
  serverVersion: string;
  /** The Java client version the server expects (for the message and the bug report). */
  expectsClient: string;
  /** The game the coach was joining, when known. */
  gameId: number | null;
  /** The coach, when known (the "play with the FUMBBL client" link goes to the coach page, where FUMBBL's Play lives). */
  coach: string | null;
  approved: readonly string[];
  /** Why the seat was refused: absent = the server version is not approved; 'pastries' = pastriesSeatRefusal. */
  reason?: 'pastries';
}

/**
 * Owner 2026-11-21: "Ensure a modal is displayed at launch directing users to use the main client until we're able to
 * patch to catch up." The server version whose coach seats are suspended, or null when none is. While set, the public
 * edition raises the server-version stop once at launch (launchSuspensionBlock), before any connection; the join gate
 * above still refuses the seat itself. Set back to null in the patch that re-approves the version.
 */
export const PLAY_SUSPENDED_SERVER_VERSION: string | null = null;

/** The stop to show at launch, or null (fork / dev edition, or nothing suspended). `enforced` = the public edition. */
export function launchSuspensionBlock(
  enforced: boolean,
  suspended: string | null = PLAY_SUSPENDED_SERVER_VERSION,
  approved: readonly string[] = APPROVED_FFB_SERVER_VERSIONS,
): ServerVersionBlock | null {
  if (!enforced || suspended === null || approved.includes(suspended)) return null;
  return { serverVersion: suspended, expectsClient: '', gameId: null, coach: null, approved };
}

/** The launch stop is a modal over the whole shell that owns the keyboard until closed. Mounted-App tests of other
 *  features never close it, so under the test runner it stays off unless a test asks for it. */
let launchSuspensionInTests = false;
/** @internal Test seam: let the launch stop appear in a mounted-App test. */
export function enableLaunchSuspensionForTest(on: boolean): void { launchSuspensionInTests = on; }
export function launchSuspensionActive(): boolean {
  const mode = (import.meta as { env?: { MODE?: string } }).env?.MODE;
  return mode !== 'test' || launchSuspensionInTests;
}

/** The live block (the modal reads it); null = none. */
export const serverVersionBlock = ref<ServerVersionBlock | null>(null);
/** The last server version announced to this client (bug reports carry it). */
export const lastServerVersion = ref<string | null>(null);

/**
 * Bretonnian Pastries: the first FFB server release whose stock game options include the inducement. Upstream merged it
 * in 3.6.0 with GameOptionFactory defaults cost 15000 / max **0** (975982fa7), so an ABSENT Pastries option means "none"
 * on every server and the catalogue row's supportedDefaultMax is 0. `null` keeps that row driven only by an explicit
 * `inducementBretonnianPastriesMax` in the game options (a league that enables Pastries, or our test jar); setting this
 * to '3.6.0' would change nothing while supportedDefaultMax stays 0.
 */
export const PASTRIES_MIN_SERVER_VERSION: string | null = null;

/**
 * FFB 3.4.0 (audit 10-26 entry 5, P1): bb2025/StepWizard + bb2025/WizardLogicModule let Zap target any player of either
 * team and Fireball hit squares holding players in any state. Live FUMBBL (3.3.1) keeps the old rule (opponents only,
 * Fireball needs a standing opponent). `null` = the old rule everywhere (public builds today); the staged 3.4.0 branch
 * sets it to '3.4.0' for dev cuts. The rule also needs the game to be BB2025 (wizardSpell.wizardTargetRuleFor).
 */
export const WIZARD_BB2025_TARGETING_MIN_SERVER_VERSION: string | null = '3.4.0';
let wizardTargetingMinOverride: { min: string | null } | null = null;
/** @internal Test seam: stand in for WIZARD_BB2025_TARGETING_MIN_SERVER_VERSION (undefined = restore the constant). */
export function overrideWizardBb2025TargetingMinForTest(min: string | null | undefined): void {
  wizardTargetingMinOverride = min === undefined ? null : { min };
}

/** Dotted numeric compare ("3.10.0" > "3.9.2"); a non-numeric part compares as 0. NOT semver: a pre-release or build
 *  suffix ("3.4.0-rc1") is not ordered as semver would order it. Revisit against upstream's real version strings before
 *  PASTRIES_MIN_SERVER_VERSION is set. */
export function compareServerVersions(a: string, b: string): number {
  const pa = a.trim().split('.').map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.trim().split('.').map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** The announced server is known to carry Bretonnian Pastries as a stock inducement. */
export function serverSupportsPastries(serverVersion: string | null | undefined, min: string | null = PASTRIES_MIN_SERVER_VERSION): boolean {
  const v = (serverVersion ?? '').trim();
  return min !== null && v !== '' && compareServerVersions(v, min) >= 0;
}

/** A released FFB version: exactly MAJOR.MINOR.PATCH, digits only (Sol r2 P3: '3.4oops.0' or '3.4.0-rc1' compare
 *  equal to 3.4.0 in compareServerVersions, yet prove nothing about the released fixes). */
const RELEASED_VERSION = /^\d+\.\d+\.\d+$/;

/** `serverVersion` is a released version and at least `min`; a null `min` (no release carries the change yet) is never
 *  met, and anything that is not a plain released version leaves the capability OFF. The coach-seat approval list
 *  (serverVersionApproved) keeps its exact-match semantics. */
function serverAtLeast(serverVersion: string | null | undefined, min: string | null): boolean {
  const v = (serverVersion ?? '').trim();
  return min !== null && RELEASED_VERSION.test(v) && RELEASED_VERSION.test(min.trim()) && compareServerVersions(v, min) >= 0;
}

/**
 * Owner 12-03 (MetalBawks g1969950): FFB fixes the Secure the Ball + Sure Hands re-roll hang upstream in 3.5.0. Our
 * client workaround (no Sure Hands option on that card) is for servers before it and stands down from this version on.
 * Deprecate the workaround once no approved server is older.
 */
export const SECURE_THE_BALL_SURE_HANDS_FIXED_SERVER_VERSION = '3.5.0';

/** The announced server still hangs on a Sure Hands answer to a Secure the Ball pick-up re-roll: anything that is not a
 *  released version at least SECURE_THE_BALL_SURE_HANDS_FIXED_SERVER_VERSION (unknown keeps the workaround on: it only
 *  withholds an option the server cannot answer). */
export function serverHangsOnSecureTheBallSureHands(
  serverVersion: string | null | undefined,
  fixedIn: string = SECURE_THE_BALL_SURE_HANDS_FIXED_SERVER_VERSION,
): boolean {
  return !serverAtLeast(serverVersion, fixedIn);
}

/** Sol r2 P2: capability decisions for the live game read the version announced on the GAME connection, never the
 *  shared `lastServerVersion` (a lobby / prepared session consults the gate too and overwrites it). The store registers
 *  the source (its game session); null when there is none. */
let gameConnectionVersionSource: () => string | null = () => null;
export function setGameConnectionVersionSource(source: () => string | null): void {
  gameConnectionVersionSource = source;
}
export function activeGameServerVersion(): string | null {
  return gameConnectionVersionSource();
}

/** Owner 12-03 (Sol r2 on the Secure the Ball workaround): the game connection's announced version, or - while there is
 *  none (a reconnect in progress, history rebuilt during it) - the last one a game connection announced, so a card
 *  recorded on a 3.5.0 game is not rebuilt as if the server were unknown. Every game connection announces its version
 *  before any dialog arrives, so a new game replaces the remembered value before it can matter. */
let lastAnnouncedGameServerVersion: string | null = null;
export function rememberedGameServerVersion(): string | null {
  const live = activeGameServerVersion();
  if (live) lastAnnouncedGameServerVersion = live;
  return live ?? lastAnnouncedGameServerVersion;
}
/** Sol r3: a replay takes over the remembered version with its OWN server's announcement (null for a file: unknown),
 *  so its cards never borrow the version of a game opened before it. */
export function rememberReplayServerVersion(version: string | null | undefined): void {
  lastAnnouncedGameServerVersion = version?.trim() ? version.trim() : null;
}

/**
 * Upstream christerk/ffb PR #325 ("Prevent client-injected Apothecary outcomes"): `clientApothecaryChoice` is read as
 * `{choiceNewInjury: boolean}` only; a command without it fails to deserialise and is dropped. Owner: held until
 * upstream merges. `null` = the wire stays exactly as today (legacy fields only). Set it to the FUMBBL release that
 * carries PR #325; from that server on the flag rides next to the legacy fields (which stay until a later patch).
 */
export const APOTHECARY_CHOICE_FLAG_MIN_SERVER_VERSION: string | null = '3.4.0';

/** The announced server reads `choiceNewInjury` on the apothecary choice (upstream PR #325). */
export function serverSupportsApothecaryChoiceFlag(
  serverVersion: string | null | undefined,
  min: string | null = APOTHECARY_CHOICE_FLAG_MIN_SERVER_VERSION,
): boolean {
  return serverAtLeast(serverVersion, min);
}

/**
 * Upstream christerk/ffb PR #341 (join client identification): `clientJoin` carries `protocolVersion`, `clientName` and
 * `clientVersion`, logged by the server only. `null` = joins stay exactly as today. Set it to the FUMBBL release that
 * carries PR #341.
 */
export const JOIN_CLIENT_IDENTIFICATION_MIN_SERVER_VERSION: string | null = '3.4.0';

/** The announced server logs the join's client identification (upstream PR #341). */
export function serverSupportsJoinClientIdentification(
  serverVersion: string | null | undefined,
  min: string | null = JOIN_CLIENT_IDENTIFICATION_MIN_SERVER_VERSION,
): boolean {
  return serverAtLeast(serverVersion, min);
}

/**
 * Upstream christerk/ffb PR #338 (fix/dwarfen-wisdom-reactivate-players): StepDwarfenWisdom.leave() re-activates the
 * players it locked for the Josef Bugman re-setup. Until a server carries it, High Kick unions local eligibility with
 * the server's ACTIVE set (owner-ruled divergence, 08-17; availableActions.highKickNomineeIds). `null` = no released
 * server carries the fix yet, so the union stays. Flip this to the FUMBBL release version that ships PR #338; from that
 * server on, High Kick reads the server's ACTIVE set alone (server-derived law).
 */
export const DWARFEN_WISDOM_REACTIVATES_MIN_SERVER_VERSION: string | null = '3.4.0';

/** The announced server re-activates the Dwarfen Wisdom-locked players itself (upstream PR #338). */
export function serverRestoresDwarfenWisdomActive(
  serverVersion: string | null | undefined,
  min: string | null = DWARFEN_WISDOM_REACTIVATES_MIN_SERVER_VERSION,
): boolean {
  return serverAtLeast(serverVersion, min);
}

export function serverVersionApproved(serverVersion: string, approved: readonly string[] = APPROVED_FFB_SERVER_VERSIONS): boolean {
  const v = serverVersion.trim();
  return v !== '' && approved.includes(v);
}

/** The refusal message for a join, or null when the join may go out. `enforced` = the public edition. */
export function serverVersionRefusal(
  version: Pick<ServerCommandVersion, 'serverVersion' | 'clientVersion'>,
  mode: ClientMode,
  opts: { enforced: boolean; approved?: readonly string[] },
): string | null {
  if (!opts.enforced) return null;
  if (mode !== 'player') return null; // spectate / replay: read-only, allowed (owner 10-17)
  const approved = opts.approved ?? APPROVED_FFB_SERVER_VERSIONS;
  if (serverVersionApproved(String(version.serverVersion ?? ''), approved)) return null;
  return `FUMBBL's game server is now version ${String(version.serverVersion ?? '?')}; this Super FUMBBL build is approved for ${approved.join(', ')}. Playing is disabled until a compatible update is released. Use the main FUMBBL client to play.`;
}

/**
 * Owner 12-10 (FFB 3.6.0 approval): upstream merged Bretonnian Pastries into the apothecary dialogs with a wire this
 * client does not answer yet (audit-ffb-3.6.0-vs-client-2026-12-10.md item 2: a Pastries-only offer would stall the
 * game). Until that fix ships, a coach seat in a game whose options enable Pastries (inducementBretonnianPastriesMax
 * above 0) is refused on servers from this version, the same way an unapproved server is: spectating and replays stay
 * allowed, and the coach is sent to the main FUMBBL client. Set to null in the patch that ships the Pastries fix.
 */
export const PASTRIES_SEAT_REFUSED_FROM_SERVER_VERSION: string | null = null; // lifted with the Pastries wire fix (owner 12-10)

type OptionsGame = { gameOptions?: { gameOptionArray?: readonly { gameOptionId?: unknown; gameOptionValue?: unknown }[] } | null } | null | undefined;

/** The game's options let a team buy Bretonnian Pastries. */
export function gameEnablesPastries(game: OptionsGame): boolean {
  const option = game?.gameOptions?.gameOptionArray?.find((o) => o.gameOptionId === 'inducementBretonnianPastriesMax');
  return Number.parseInt(String(option?.gameOptionValue ?? '0'), 10) > 0;
}

/** The refusal text for a coach seat in a Pastries game on a server whose Pastries wire is not supported yet, or null. */
export function pastriesSeatRefusal(
  serverVersion: string | null | undefined,
  game: OptionsGame,
  opts: { enforced: boolean; from?: string | null },
): string | null {
  const from = opts.from === undefined ? PASTRIES_SEAT_REFUSED_FROM_SERVER_VERSION : opts.from;
  const v = (serverVersion ?? '').trim();
  if (!opts.enforced || from === null || v === '' || compareServerVersions(v, from) < 0) return null;
  if (!gameEnablesPastries(game)) return null;
  return 'This game allows Bretonnian Pastries, which this Super FUMBBL build cannot play yet. Use the main FUMBBL client to play this game.';
}

/** The FUMBBL page to play with the main client: the coach's own page (its current games carry FUMBBL's Play button).
 *  Astra 10-17: never a match page built from the FFB game id - the website's match ids are another namespace. */
export function fumbblPlayUrl(coach: string | null): string {
  const c = coach?.trim() ?? '';
  return c ? `https://fumbbl.com/~${encodeURIComponent(c)}` : 'https://fumbbl.com';
}

/** The announced server runs the 3.4.0 bb2025 wizard targeting rule (see WIZARD_BB2025_TARGETING_MIN_SERVER_VERSION). */
export function serverHasBb2025WizardTargeting(
  serverVersion: string | null | undefined,
  min: string | null = wizardTargetingMinOverride ? wizardTargetingMinOverride.min : WIZARD_BB2025_TARGETING_MIN_SERVER_VERSION,
): boolean {
  const v = (serverVersion ?? '').trim();
  return min !== null && v !== '' && compareServerVersions(v, min) >= 0;
}
