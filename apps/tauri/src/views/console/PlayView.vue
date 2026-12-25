<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { GameListEntry } from '@fumbbl40k/ffb-protocol';
import superFumbblLogoUrl from '../../assets/resources/super-fumbbl-logo.png';
import { FUMBBL_SITE, activeServerTarget, applyServerTarget, settings } from '../../game/settings';
import { refreshFumbblLogin } from '../../game/fumbblLogin';
import { askForFumbblLogin, fumbblLogin, officialLoginReady } from '../../game/fumbblLoginState';
import { lmGameRootClass, lmRootClass } from '../../game/lmTheme';
import { gameClockLabel } from '../../game/gameClock';
import LmResultCard, { type LmCardSide } from '../../components/lm/LmResultCard.vue';
import type { TeamSide } from '../../game/viewSides';
import DisplayCaps from '../../components/DisplayCaps.vue';
import MatchRow from '../../components/MatchRow.vue';
import {
  clearFumbblLobby,
  fumbblJoinByName,
  fumbblJoinLoaded,
  fumbblListGames,
  fumbblLobby,
  fumbblLobbyError,
  fumbblLobbyGameName,
  fumbblLobbyGames,
  fumbblLobbyListRequested,
  fumbblLobbyState,
  fumbblLobbyWaitTarget,
  jnlpEntryError,
  readJnlpFile,
  routeJnlpRequest,
  stageFumbblLoginLobby,
} from '../../game/jnlpRouting';
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { teamLogoUrl } from '../../game/teamLogos';
import { fetchRecentFumbblMatches, recentTeamCapNote, type FumbblRecentMatch, type RecentTeamCap } from '../../game/fumbblRecentMatches';
import { localPlayedTeamIds } from '../../game/recentPlayedTeams';
import { parseActiveGames, phaseLabel, relativeTime, resultLetter, toBrowserMatch, type FumbblActiveGame, type FumbblActiveTeam } from '../../game/fumbblPlayBlade';
import { gameStore } from '../../game/store';
import { sharedReplayFileImporter } from '../../game/replay/replayFileImport';
import PostGamePanel from '../../components/PostGamePanel.vue';
import { loadPostGameSnapshot, postGameSnapshotKeys } from '../../game/postGameCache';
import { postGameKey, type PostGameSnapshot } from '../../game/postGameProjection';
import FumbblServerNotice from '../../components/FumbblServerNotice.vue';
import { checkFumbblServer, fumbblPlayStopped } from '../../game/fumbblServerCheck';
import CreateGameModal from './play/CreateGameModal.vue';
import CoachCard from './play/CoachCard.vue';
import { fetchFumbblCoachProfile, pruneStoredCoachProfiles, type FumbblCoachProfile } from '../../game/fumbblCoachProfile';
import { loadRecentOpponentProfiles, recentOpponentProfiles } from '../../game/recentOpponentProfiles';
import { EXAMPLE_GAME_ID, exampleSnapshot } from '../../game/clientTourExample';
import { forkFeaturesEnabled } from '../../game/forkAccess'; // owner 10-31: runtime fork gate (public: --fork-server)
import { $t, terms, useLiveSet } from '../../i18n';
/** i18n live-switch registrations owned by this component (released on unmount; src/i18n LIVE-SWITCH POLICY). */
const liveSetHere = useLiveSet();
/** Owner 11-03 (lane 3): Settings > Interface style. Modern draws the League Manager panels below; Retro the template as it was. */
const modern = computed(() => settings.uiStyle === 'modern');
const lmClass = computed(() => lmRootClass(settings.uiStyle));

/**
 * Owner 09-25 (HANDOFF-fumbbl-play-blade.md): the FUMBBL Play blade. Header "Play" + Open JNLP; left card
 * "My Active Games" (a loaded JNLP first, then every game the coach is in per /api/match/current, each with
 * Resume); right card "My Recent Games" (public API) with in-client Replay. Super FUMBBL (fork edition) keeps
 * its own button, as before. Crests are ours (teamLogoUrl) — never FUMBBL's CDN.
 */
interface TeamPreview {
  name: string;
  teamId?: string;
  coach?: string;
  race?: string;
  teamValue?: number;
  logoUrl?: string;
  baseIconPath?: string;
}

const fileInput = ref<HTMLInputElement | null>(null);
const inTauri = typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);
const coach = computed(() => settings.coach.trim());
/** Resume/lobby joins need the FUMBBL website login; the lists do not. Without it, Rejoin opens the login window. */
const canResume = computed(() => !!coach.value && officialLoginReady());
/** Another client window may have logged in or out (asks the shell only, no network). */
const followLogin = (): Promise<void> => refreshFumbblLogin();
window.addEventListener('focus', followLogin);
onBeforeUnmount(() => window.removeEventListener('focus', followLogin));
const fetchedTeam = ref<TeamPreview | null>(null);
const fetchedOpponentTeam = ref<TeamPreview | null>(null);
const loadError = ref('');
const failedLogos = ref(new Set<'own' | 'opponent'>());
const createGameOpen = ref(false);
const checkmark = String.fromCodePoint(10003);
const playGlyph = String.fromCodePoint(9654);
let previewLoad = 0;

// ---- My Active Games (live FUMBBL games the coach is in) ----
const activeGames = ref<FumbblActiveGame[]>([]);
const activeError = ref('');
const activeLoading = ref(false);
async function refreshActive(): Promise<void> {
  if (!coach.value) { activeGames.value = []; return; }
  activeLoading.value = true;
  try {
    const res = await (inTauri ? (tauriFetch as typeof fetch) : fetch)(`${FUMBBL_SITE}/api/match/current`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    activeGames.value = parseActiveGames(await res.json(), coach.value);
    activeError.value = '';
  } catch (error) {
    liveSetHere(activeError, 'value', () => $t('play.text.couldNotLoadYour', { p0: error instanceof Error ? error.message : String(error) }));
  } finally { activeLoading.value = false; }
}
/** The lobby's own list may hold a waiting (not yet started) game that /api/match/current does not show. */
const listedGames = computed(() => fumbblLobbyListRequested.value
  ? fumbblLobbyGames.value.filter((e) => !activeGames.value.some((g) => g.id === Number(e.gameId)))
  : []);
const activeCount = computed(() => activeGames.value.length + listedGames.value.length + (fumbblLobby.value && !fumbblLobby.value.ownLogin ? 1 : 0));

// Owner 09-25 (a scheduled game never showed): Refresh ALSO opens the FFB lobby list with the stored credentials —
// /api/match/current only carries games in progress; a scheduled game waiting for its opponent is listed by the
// FFB server's own game list. Its rows render below the live ones with a Join.
function openLobby(): void {
  if (!canResume.value) return;
  if (fumbblPlayStopped()) return; // Refresh still reads the public lists; the notice says why no lobby opens
  const open = fumbblLobby.value;
  // already open for this coach: relist. A closed one, or one for a name changed since, is opened again.
  if (open?.ownLogin && open.coach.toLowerCase() === coach.value.toLowerCase() && fumbblLobbyState.value !== 'closed') { fumbblListGames(); return; }
  if (open && !open.ownLogin) return; // a JNLP lobby is staged — leave it alone
  applyServerTarget('fumbbl');
  stageFumbblLoginLobby(coach.value);
}
async function refreshAll(): Promise<void> {
  if (!canResume.value || fumbblLogin.login) await refreshFumbblLogin(); // another client window may have logged in or out since
  openLobby();
  void refreshCoachProfile(true);
  loadOpponentProfiles(true); // Sol r1: Refresh also re-reads the listed opponents (serial, within the session cap)
  await refreshActive();
}

// ---- Coach card (owner 10-20): FUMBBL Overall record, win %, CR and status title. Three requests, once per coach
// name per session (game/fumbblCoachProfile.ts caches), again only on Refresh; fail-soft, never polled. ----
const coachProfile = ref<FumbblCoachProfile | null>(null);
let coachProfileLoad = 0;
async function refreshCoachProfile(force = false): Promise<void> {
  const name = coach.value;
  const load = ++coachProfileLoad;
  if (!name) { coachProfile.value = null; return; }
  if (coachProfile.value && coachProfile.value.name.toLowerCase() !== name.toLowerCase()) coachProfile.value = null;
  const profile = await fetchFumbblCoachProfile(name, inTauri ? (tauriFetch as typeof fetch) : fetch, { force });
  if (load === coachProfileLoad) coachProfile.value = profile;
}
// Resume: open the coach's own lobby, then spend the join on that game once the socket is ready.
const pendingResume = ref<FumbblActiveGame | null>(null);
function resumeGame(game: FumbblActiveGame): void {
  if (!canResume.value) { askForFumbblLogin(); return; }
  applyServerTarget('fumbbl');
  pendingResume.value = game;
  stageFumbblLoginLobby(coach.value);
}
watch(fumbblLobbyState, (state) => {
  const game = pendingResume.value;
  if (!game) return;
  if (state === 'ready' && fumbblLobby.value?.ownLogin) {
    pendingResume.value = null;
    fumbblJoinLoaded(game.id, toBrowserMatch(game), { rejoin: true });
  } else if (state === 'idle' || state === 'closed') pendingResume.value = null;
});

// ---- My Recent Games ----
const recent = ref<FumbblRecentMatch[]>([]);
const recentError = ref('');
const recentLoading = ref(false);
/** Owner 10-06: a coach with more than RECENT_TEAM_CAP teams sees games from the most recently active ones - said so */
const recentTeamCap = ref<RecentTeamCap | undefined>(undefined);
async function refreshRecent(): Promise<void> {
  if (!coach.value) { recent.value = []; return; }
  recentLoading.value = true;
  try {
    // owner 10-11: this is the local coach's own list - the teams played on this machine lead the team order
    const { matches, teamCap } = await fetchRecentFumbblMatches(coach.value, inTauri ? (tauriFetch as (u: string) => Promise<Response>) : fetch, 30, localPlayedTeamIds(coach.value));
    recent.value = matches;
    recentTeamCap.value = teamCap;
    // owner 11-04: saved coach profiles live as long as their coach is in this list (fumbblCoachProfile.ts); an empty
    // list (a transient load) prunes nothing
    if (matches.length) pruneStoredCoachProfiles([coach.value, ...matches.map((row) => row.opponentCoach)]);
    recentError.value = '';
  } catch (error) {
    liveSetHere(recentError, 'value', () => $t('play.text.couldNotLoadYour2', { p0: error instanceof Error ? error.message : String(error) }));
  } finally { recentLoading.value = false; }
}
function replayMatch(row: FumbblRecentMatch): void {
  sharedReplayFileImporter.invalidate();
  applyServerTarget('fumbbl');
  const target = activeServerTarget();
  detailsRow.value = null;
  void gameStore.connectReplay({ url: target.url, compression: target.compression, coach: coach.value, gameId: row.replayId });
}
// Owner 09-25: DETAILS — the end-of-game pane as the coach saw it, from the 7-day cache (game/postGameCache.ts),
// in a large centred popup with the Dice pane reachable; Replay stays inside as the fallback / companion.
const detailsKeys = ref<Set<string>>(new Set());
const detailsRow = ref<FumbblRecentMatch | null>(null);
const detailsSnapshot = ref<PostGameSnapshot | null>(null);
const detailsLoading = ref(false);
function detailsKeyFor(row: FumbblRecentMatch): string { return postGameKey('fumbbl', row.replayId); }
function hasDetails(row: FumbblRecentMatch): boolean { return detailsKeys.value.has(detailsKeyFor(row)); }
async function refreshDetailsKeys(): Promise<void> { detailsKeys.value = await postGameSnapshotKeys(); }
async function openDetails(row: FumbblRecentMatch): Promise<void> {
  detailsRow.value = row; detailsSnapshot.value = null; detailsLoading.value = true;
  try { detailsSnapshot.value = await loadPostGameSnapshot(detailsKeyFor(row)); } finally { detailsLoading.value = false; }
}
function closeDetails(): void { detailsRow.value = null; detailsSnapshot.value = null; detailsExample.value = false; }

// Owner 10-06 (client walkthrough, game/clientTour.ts): the tour opens the Details popup of the first recent game with a
// stored snapshot, then its Dice tab; with none stored it shows a bundled EXAMPLE game (header "Example game").
const detailsExample = ref(false);
const detailsPanel = ref<{ openDice: () => void } | null>(null);
const EXAMPLE_ROW: FumbblRecentMatch = {
  matchId: 0, replayId: 0, when: '', myTeamId: 0, myTeam: 'Riverside Reavers', myScore: 2,
  opponentTeam: 'Ironjaw Krumpaz', opponentCoach: 'AnotherCoach', opponentScore: 1, myRace: 'Human', opponentRace: 'Orc',
};
async function tourOpenDetails(): Promise<'real' | 'example'> {
  try { await refreshDetailsKeys(); } catch { /* no cache: the example below */ }
  const row = recent.value.find((r) => hasDetails(r));
  if (row) {
    await openDetails(row);
    if (detailsSnapshot.value) return 'real';
  }
  detailsRow.value = EXAMPLE_ROW;
  detailsSnapshot.value = exampleSnapshot();
  detailsLoading.value = false;
  detailsExample.value = true;
  return 'example';
}
function tourOpenDice(): boolean {
  if (!detailsPanel.value) return false;
  detailsPanel.value.openDice();
  return true;
}
defineExpose({ tourOpenDetails, tourOpenDice, tourCloseDetails: closeDetails });
void EXAMPLE_GAME_ID;
function onDetailsKey(event: KeyboardEvent): void { if (event.key === 'Escape') closeDetails(); }

// Owner 09-25: no auto-refresh — the Refresh button re-queries on demand.
onMounted(() => { void checkFumbblServer(); void followLogin(); void refreshActive(); void refreshRecent(); void refreshDetailsKeys(); void refreshCoachProfile(); });
watch(coach, () => { void refreshActive(); void refreshRecent(); void refreshCoachProfile(); });

// ---- Loaded JNLP card ----
const ownTeam = computed<TeamPreview | null>(() => {
  const lobby = fumbblLobby.value;
  if (!lobby) return null;
  return {
    name: fetchedTeam.value?.name || lobby.teamName || lobby.teamId,
    coach: fetchedTeam.value?.coach || lobby.coach || undefined,
    race: fetchedTeam.value?.race,
    teamValue: fetchedTeam.value?.teamValue,
    logoUrl: fetchedTeam.value?.logoUrl,
    baseIconPath: fetchedTeam.value?.baseIconPath,
  };
});

function ownSide(entry: GameListEntry): 'home' | 'away' | null {
  const teamId = fumbblLobby.value?.teamId;
  if (teamId && String(entry.teamHomeId ?? '') === teamId) return 'home';
  if (teamId && String(entry.teamAwayId ?? '') === teamId) return 'away';
  if (teamId) return null;
  const lobbyCoach = fumbblLobby.value?.coach.toLowerCase();
  if (lobbyCoach && entry.teamHomeCoach?.toLowerCase() === lobbyCoach) return 'home';
  if (lobbyCoach && entry.teamAwayCoach?.toLowerCase() === lobbyCoach) return 'away';
  return null;
}
function opponentFor(entry: GameListEntry): TeamPreview {
  const own = ownSide(entry);
  return own === 'away'
    ? { name: entry.teamHomeName || 'Opponent', teamId: entry.teamHomeId || undefined, coach: entry.teamHomeCoach || undefined }
    : { name: entry.teamAwayName || 'Opponent', teamId: entry.teamAwayId || undefined, coach: entry.teamAwayCoach || undefined };
}

const selectedEntry = computed(() => {
  const gameId = fumbblLobby.value?.gameId;
  return gameId ? fumbblLobbyGames.value.find((entry) => Number(entry.gameId) === gameId) : undefined;
});
const opponentTeam = computed<TeamPreview | null>(() => {
  if (!selectedEntry.value) return null;
  const listed = opponentFor(selectedEntry.value);
  const fetched = fetchedOpponentTeam.value;
  if (!fetched) return listed;
  return { ...listed, ...fetched, name: fetched.name || listed.name, teamId: fetched.teamId || listed.teamId, coach: fetched.coach || listed.coach };
});
/** The loaded JNLP's own side in the selected listed game; null = not known (no listing yet). */
const jnlpOwnSide = computed<TeamSide | null>(() => (selectedEntry.value ? ownSide(selectedEntry.value) : null));
const lobbyReady = computed(() => fumbblLobbyState.value === 'ready');
const lobbyStatus = computed(() => {
  switch (fumbblLobbyState.value) {
    case 'connecting': return $t('play.lobbyStatus.openingConnectionToFumbbl');
    case 'versioning': return $t('play.lobbyStatus.checkingFumbblClientCompatibility');
    case 'authenticating': return $t('play.lobbyStatus.authenticatingTheJnlpWith');
    case 'joining': return $t('play.lobbyStatus.requestSentWaitingFor', { p0: fumbblLobbyWaitTarget.value || 'opponent' });
    // SERVER_JOIN acknowledges our lobby entry and consumes the one-time token. It does not mean an opponent
    // exists: only the following SERVER_GAME_STATE proves the match is ready, and that handoff closes this blade.
    case 'joined': return $t('play.lobbyStatus.joinedLobbyWaitingFor', { p0: fumbblLobbyWaitTarget.value || 'opponent' });
    default: return '';
  }
});

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? value as Record<string, unknown> : null;
}
function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
function optionalNumber(value: unknown): number | undefined {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}
function normalizeTeam(raw: Record<string, unknown>): TeamPreview {
  const roster = asRecord(raw.roster);
  const coachRecord = asRecord(raw.coach);
  const rosterName = optionalString(roster?.name) || optionalString(roster?.rosterName);
  return {
    name: optionalString(raw.name) || optionalString(raw.teamName) || '',
    coach: optionalString(raw.coach) || optionalString(coachRecord?.name),
    race: optionalString(raw.race) || rosterName,
    teamValue: optionalNumber(raw.teamValue) ?? optionalNumber(raw.value) ?? optionalNumber(raw.tv),
    logoUrl: optionalString(raw.logoUrl) || optionalString(roster?.logoUrl),
    baseIconPath: optionalString(raw.baseIconPath) || optionalString(roster?.baseIconPath),
  };
}

async function loadPreviewData(): Promise<void> {
  const lobby = fumbblLobby.value;
  const load = ++previewLoad;
  fetchedTeam.value = null;
  fetchedOpponentTeam.value = null;
  failedLogos.value = new Set();
  if (!lobby) return;
  const fetchTeam = (teamId: string | undefined): Promise<TeamPreview | null> => teamId
    ? fetch(`${FUMBBL_SITE}/api/team/get/${encodeURIComponent(teamId)}`)
      .then(async (response) => response.ok ? normalizeTeam(await response.json() as Record<string, unknown>) : null)
      .catch(() => null)
    : Promise.resolve(null);
  const listedOpponent = selectedEntry.value ? opponentFor(selectedEntry.value) : null;
  const [nextTeam, nextOpponent] = await Promise.all([fetchTeam(lobby.teamId), fetchTeam(listedOpponent?.teamId)]);
  if (load !== previewLoad) return;
  fetchedTeam.value = nextTeam;
  fetchedOpponentTeam.value = nextOpponent;
}
watch([fumbblLobby, selectedEntry], () => { void loadPreviewData(); }, { immediate: true });

async function openJnlpFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  loadError.value = '';
  if (!file) return;
  try {
    const request = await readJnlpFile(file);
    const result = routeJnlpRequest(request, { deferFumbblPlayer: true, sourceName: file.name });
    if (result === 'invalid') liveSetHere(loadError, 'value', () => $t('play.text.thisFileDoesNot'));
    else if (result === 'blocked') loadError.value = jnlpEntryError.value; // a required update is pending
  } catch (error) {
    liveSetHere(loadError, 'value', () => $t('play.text.couldNotReadThe', { p0: error instanceof Error ? error.message : String(error) }));
  }
}
function launchNamed(): void { fumbblJoinByName(); }
function launchListed(entry: GameListEntry): void {
  const opponent = opponentFor(entry);
  fumbblJoinLoaded(Number(entry.gameId), {
    id: Number(entry.gameId), half: 0, turn: 0,
    teams: [
      { side: ownSide(entry) ?? 'home', name: ownTeam.value?.name ?? '', coach: ownTeam.value?.coach ?? '', race: ownTeam.value?.race ?? '', score: 0, teamId: fumbblLobby.value?.teamId },
      { side: ownSide(entry) === 'away' ? 'home' : 'away', name: opponent.name, coach: opponent.coach ?? '', race: '', score: 0, teamId: opponent.teamId },
    ],
  }, { rejoin: entryStarted(entry) });
}

// Owner 08-18: an explicit logoUrl resolves as before; a race-only team gets its in-game race crest (teamLogos.ts)
// before falling back to initials.
function logo(team: TeamPreview | null, side: 'own' | 'opponent'): string | null {
  if (!team || failedLogos.value.has(side)) return null;
  return teamLogoUrl(team);
}
function markLogoFailed(side: 'own' | 'opponent'): void {
  const next = new Set(failedLogos.value);
  next.add(side);
  failedLogos.value = next;
}
function crest(team: FumbblActiveTeam): string | null { return teamLogoUrl({ race: team.race, side: team.side }); }
function initials(name: string | undefined): string {
  const words = (name ?? '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '—';
  return words.length === 1 ? words[0]!.slice(0, 2).toUpperCase() : words.slice(0, 2).map((word) => word[0]!.toUpperCase()).join('');
}
function formatTeamValue(value: number | undefined): string | undefined {
  if (!value) return undefined;
  const thousands = value >= 10_000 ? Math.round(value / 1_000) : Math.round(value);
  return $t('play.text.tvP0K', { p0: thousands.toLocaleString() });
}
function myRecent(row: FumbblRecentMatch): 'W' | 'L' | 'D' { return resultLetter(row.myScore, row.opponentScore); }

// Owner 11-04 ("add a little detail to these cards: race name, TV values, and coach rating/badge"): each recent card's
// coach line carries the coach's FUMBBL status badge and CR. Mine is the coach card's profile (no new request). The
// opponents come from game/recentOpponentProfiles.ts: one session-wide queue and 10-opponent budget, saved profiles
// first, nothing fetched when profiles cannot be saved. Modern only - Retro's rows do not show them, so it fetches none.
function loadOpponentProfiles(force = false): void {
  if (!modern.value || !recent.value.length) return;
  const fetcher = (inTauri ? (tauriFetch as typeof fetch) : fetch) as typeof fetch;
  void loadRecentOpponentProfiles(recent.value.map((row) => row.opponentCoach), coach.value, fetcher, { force, eligible: () => modern.value });
}
watch([recent, modern], () => loadOpponentProfiles());
function coachRank(name: string): { coachTitle?: string; coachCr?: number } {
  const key = name.trim().toLowerCase();
  const mine = coachProfile.value && key === coach.value.trim().toLowerCase() ? coachProfile.value : null;
  const profile = mine ?? recentOpponentProfiles.value.get(key);
  return profile ? { coachTitle: profile.title, coachCr: profile.cr } : {};
}

// Owner 10-02: My Active Games rows get the Recent/Spectate row treatment (owner 12-02: the opponent in the left box,
// MY team in the right box), status over turn over score in the centre, and Join/Rejoin in the right action slot. The game id
// stays out of the visible text (tooltip only; owner removed ids from the Spectate page).
function myTeam(game: FumbblActiveGame): FumbblActiveTeam { return game.mine === 'away' ? game.away : game.home; }
function theirTeam(game: FumbblActiveGame): FumbblActiveTeam { return game.mine === 'away' ? game.home : game.away; }
/** Sol 12-02 (owner 12-02: "Right side becomes the default Home position"): a Modern card's props from MY team and the
 *  opponent - each goes to its REAL side (its crest wears that kit) and my team is drawn on the right. `mySide` null =
 *  the real side is unknown: my team is taken as home (the kit it wore before), still on the right. */
function cardPair(mine: LmCardSide | null, theirs: LmCardSide | null, mySide: TeamSide | null, theirPlaceholder?: string) {
  const side: TeamSide = mySide ?? 'home';
  return side === 'home'
    ? { home: mine, away: theirs, rightSide: side, awayPlaceholder: theirPlaceholder }
    : { home: theirs, away: mine, rightSide: side, homePlaceholder: theirPlaceholder };
}

/** One side of a lobby-listed game, enriched only from data already on this page (no extra API calls). */
interface ListedTeam { name: string; coach: string; race?: string; tv?: number; logoUrl?: string; baseIconPath?: string; side: 'home' | 'away' }
interface ListedRow { own: ListedTeam; opponent: ListedTeam | null; started: boolean }

/** Race / TV by FUMBBL team id from the live games (/api/match/current) and my recent games already loaded here. */
const knownTeams = computed(() => {
  const known = new Map<string, { race?: string; tv?: number }>();
  // Astra review: recent games come newest-first - keep the FIRST (newest) TV per team, not the oldest.
  for (const row of recent.value) if (row.myTeamId && !known.has(String(row.myTeamId))) known.set(String(row.myTeamId), { race: row.myRace, tv: row.myTv });
  for (const game of activeGames.value)
    for (const t of [game.home, game.away]) if (t.id) known.set(String(t.id), { race: t.race || undefined, tv: t.tv });
  return known;
});
/** FFB's GameListEntry.started is the game's start date (null / empty while it waits for its opponent). */
function entryStarted(entry: GameListEntry): boolean {
  const started = entry.started;
  return started !== null && started !== undefined && started !== '' && started !== 0;
}
function listedRow(entry: GameListEntry): ListedRow {
  const ownSideName = ownSide(entry) ?? 'home';
  const oppSideName = ownSideName === 'home' ? 'away' : 'home';
  const pick = (side: 'home' | 'away'): { id: string; name: string; coach: string } => side === 'home'
    ? { id: entry.teamHomeId || '', name: entry.teamHomeName || '', coach: entry.teamHomeCoach || '' }
    : { id: entry.teamAwayId || '', name: entry.teamAwayName || '', coach: entry.teamAwayCoach || '' };
  const enrich = (raw: { id: string; name: string; coach: string }, side: 'home' | 'away'): ListedTeam => {
    const known = raw.id ? knownTeams.value.get(raw.id) : undefined;
    const team: ListedTeam = { name: raw.name, coach: raw.coach, race: known?.race, tv: known?.tv, side };
    // the JNLP lobby's own team / selected opponent may carry fetched preview data (race, TV, logo)
    const preview = raw.id && raw.id === fumbblLobby.value?.teamId ? ownTeam.value
      : raw.id && selectedEntry.value && Number(selectedEntry.value.gameId) === Number(entry.gameId) && raw.id === opponentTeam.value?.teamId ? opponentTeam.value
        : null;
    if (preview) {
      team.name ||= preview.name;
      team.coach ||= preview.coach ?? '';
      team.race ||= preview.race;
      team.tv = preview.teamValue ?? team.tv; // the freshly fetched preview wins over an older game's TV
      team.logoUrl = preview.logoUrl;
      team.baseIconPath = preview.baseIconPath;
    }
    return team;
  };
  const own = enrich(pick(ownSideName), ownSideName);
  if (!own.coach && ownSide(entry)) own.coach = fumbblLobby.value?.coach ?? '';
  const oppRaw = pick(oppSideName);
  return {
    own,
    opponent: oppRaw.name || oppRaw.coach ? enrich(oppRaw, oppSideName) : null,
    started: entryStarted(entry),
  };
}
/** The lobby list's rows: the own-login lobby lists only games /api/match/current does not show; a JNLP lobby lists all. */
const lobbyRows = computed(() => (fumbblLobby.value?.ownLogin ? listedGames.value : fumbblLobbyGames.value)
  .map((entry) => ({ entry, row: listedRow(entry) })));
/** Astra review: a crest URL that failed to load falls back to the initials (like the loaded card's logo()). */
const failedCrests = ref(new Set<string>());
function listedCrest(team: ListedTeam | null): string | null {
  const url = team && (team.race || team.logoUrl) ? teamLogoUrl(team) : null;
  return url && !failedCrests.value.has(url) ? url : null;
}
function crestFailed(url: string | null): void {
  if (!url || failedCrests.value.has(url)) return;
  const next = new Set(failedCrests.value); next.add(url); failedCrests.value = next;
}
</script>

<template>
  <!-- Owner 11-03 (lane 3): the Modern Play blade - My active games and My recent games as result cards, then Start a
       game, Coach (the Play coach banner as it is) in the right column. Same data and actions as the Retro template
       (v-else, unchanged). No "What's new" panel: the client has no notes for the version it runs (only an update
       offer carries notes, for the NEXT version). -->
  <main v-if="modern" :class="[lmClass, 'lm-page', 'lm-play']" :aria-label="$t('play.fumbblPlay')" data-testid="lm-play">
    <div class="lm-col">
      <section class="lm-panel lm-share" aria-labelledby="lm-active-h">
        <header class="hm-band">
          <h2 id="lm-active-h">{{ $t('play.listCard.myActiveGames') }}</h2>
          <div class="lm-band-right">
            <span class="hm-cap">{{ $t('lmBlades.play.inProgressCount', { n: activeCount }) }}</span>
            <button v-if="coach" class="sf-btn small" type="button" data-tour="play-refresh" :disabled="activeLoading" @click="refreshAll">{{ activeLoading ? $t('lmBlades.refreshing') : $t('lmBlades.refresh') }}</button>
          </div>
        </header>
        <div class="lm-body lm-scroll">
          <FumbblServerNotice />
          <p v-if="!coach" class="lm-empty">{{ $t('play.listCard.setYourFumbblCoach') }}</p>

          <template v-if="fumbblLobby">
            <div v-if="!fumbblLobby.ownLogin" class="lm-well" data-testid="lm-loaded-jnlp">
              <p class="sf-notice">{{ checkmark }} {{ fumbblLobby.sourceName || $t('play.listCard.jnlpLoaded') }}<template v-if="fumbblLobby.gameId"> {{ $t('play.listCard.gameGameid', { gameId: fumbblLobby.gameId }) }}</template></p>
              <LmResultCard v-bind="cardPair(
                  { name: ownTeam?.name || '', coach: ownTeam?.coach || $t('play.listCard.coachUnavailable'), race: ownTeam?.race, tv: formatTeamValue(ownTeam?.teamValue), logoUrl: ownTeam?.logoUrl, baseIconPath: ownTeam?.baseIconPath },
                  opponentTeam ? { name: opponentTeam.name, coach: opponentTeam.coach || $t('play.listCard.coachUnavailable'), race: opponentTeam.race, tv: formatTeamValue(opponentTeam.teamValue), logoUrl: opponentTeam.logoUrl, baseIconPath: opponentTeam.baseIconPath } : null,
                  jnlpOwnSide, $t('play.listCard.opponentUnavailable'))" score-mode="vs">
                <template #actions>
                  <button v-if="fumbblLobby.gameId" class="sf-btn primary" type="button" :disabled="!lobbyReady" @click="fumbblJoinLoaded(fumbblLobby.gameId)">{{ $t('play.listCard.play') }}</button>
                </template>
              </LmResultCard>
              <form class="sf-field" @submit.prevent="launchNamed">
                <label class="sf-k" for="lm-fumbbl-game-name">{{ $t('play.listCard.gameName') }}</label>
                <div class="lm-row">
                  <input id="lm-fumbbl-game-name" v-model="fumbblLobbyGameName" class="sf-input" type="text" autocomplete="off" :placeholder="$t('play.listCard.bothCoachesEnterThe')" />
                  <button class="sf-btn primary" type="submit" :disabled="!lobbyReady || !fumbblLobbyGameName.trim()">{{ $t('play.listCard.join') }}</button>
                </div>
              </form>
              <div class="lm-row wrap">
                <button class="sf-btn small" type="button" :disabled="!lobbyReady" @click="fumbblListGames">{{ $t('play.listCard.listGames') }}</button>
                <button class="sf-btn small" type="button" @click="clearFumbblLobby">{{ $t('play.listCard.cancel') }}</button>
                <small v-if="lobbyStatus" class="lm-muted" role="status" aria-live="polite">{{ lobbyStatus }}</small>
              </div>
            </div>
            <div v-else class="lm-well">
              <p class="sf-notice">{{ $t('play.listCard.checkmarkFumbblLobbyAs', { checkmark, coach: fumbblLobby.coach }) }}</p>
              <div class="lm-row wrap">
                <button class="sf-btn small" type="button" :disabled="!lobbyReady" @click="fumbblListGames">{{ $t('play.listCard.listGames') }}</button>
                <button class="sf-btn small" type="button" @click="clearFumbblLobby">{{ $t('play.listCard.cancel') }}</button>
                <small v-if="lobbyStatus" class="lm-muted" role="status" aria-live="polite">{{ lobbyStatus }}</small>
                <small v-else-if="fumbblLobbyListRequested && !fumbblLobbyGames.length" class="lm-muted">{{ $t('play.listCard.noWaitingGamesIn') }}</small>
              </div>
            </div>
            <p v-if="fumbblLobbyError" class="sf-error" role="alert">{{ fumbblLobbyError }}</p>
            <template v-if="fumbblLobbyListRequested">
              <p v-if="!fumbblLobby.ownLogin && !fumbblLobbyGames.length" class="lm-empty">{{ $t('play.listCard.youDoNotHave') }}</p>
              <LmResultCard v-for="{ entry, row: lr } in lobbyRows" :key="entry.gameId"
                v-bind="cardPair(
                  { name: lr.own.name, coach: lr.own.coach, race: lr.own.race, tv: formatTeamValue(lr.own.tv), logoUrl: lr.own.logoUrl, baseIconPath: lr.own.baseIconPath },
                  lr.opponent ? { name: lr.opponent.name, coach: lr.opponent.coach, race: lr.opponent.race, tv: formatTeamValue(lr.opponent.tv), logoUrl: lr.opponent.logoUrl, baseIconPath: lr.opponent.baseIconPath } : null,
                  lr.own.side, $t('play.listCard.waitingForOpponent'))"
                :clock="lr.started ? $t('play.listCard.inProgress') : $t('play.listCard.waiting')" score-mode="vs" :title="$t('play.listCard.gameGameid2', { gameId: entry.gameId })">
                <template #actions>
                  <span class="sf-chip" :data-tone="lr.started ? 'soon' : 'muted'">{{ lr.started ? $t('play.listCard.inProgress') : $t('play.listCard.waiting') }}</span>
                  <button class="sf-btn primary" type="button" :disabled="!lobbyReady || ownSide(entry) === null"
                    :aria-label="lr.opponent ? $t(lr.started ? 'play.aria.rejoinAgainst' : 'play.aria.joinAgainst', { gameId: entry.gameId, opponent: lr.opponent.name || lr.opponent.coach }) : $t(lr.started ? 'play.aria.rejoin' : 'play.aria.join', { gameId: entry.gameId })"
                    @click="launchListed(entry)">{{ lr.started ? $t('play.listCard.rejoin') : $t('play.listCard.join') }}</button>
                </template>
              </LmResultCard>
            </template>
          </template>

          <LmResultCard v-for="game in activeGames" :key="game.id" :title="$t('play.listCard.gameId', { id: game.id })"
            v-bind="cardPair(
              { name: myTeam(game).name, coach: myTeam(game).coach, race: myTeam(game).race || undefined, tv: formatTeamValue(myTeam(game).tv), score: myTeam(game).score },
              { name: theirTeam(game).name, coach: theirTeam(game).coach, race: theirTeam(game).race || undefined, tv: formatTeamValue(theirTeam(game).tv), score: theirTeam(game).score },
              game.mine)"
            :clock="gameClockLabel(game)">
            <template #actions>
              <span class="sf-chip" data-tone="soon">{{ $t('play.listCard.inProgress') }}</span>
              <button class="sf-btn primary" type="button" :disabled="pendingResume?.id === game.id"
                :title="canResume ? $t('play.listCard.reconnectToGameId', { id: game.id }) : $t('play.listCard.saveYourFumbblPassword')"
                @click="resumeGame(game)">{{ pendingResume?.id === game.id ? $t('play.listCard.connecting') : $t('play.listCard.rejoin') }}</button>
            </template>
          </LmResultCard>

          <p v-if="activeError" class="sf-error" role="alert">{{ activeError }}</p>
          <p v-if="coach && !activeCount && !activeLoading" class="lm-empty">{{ $t('play.listCard.noActiveGames') }}</p>
          <p v-if="!fumbblLogin.supported" class="lm-muted">{{ $t('login.website.update') }}</p>
          <p v-else-if="coach && !canResume" class="lm-muted">{{ $t('play.listCard.saveYourFumbblPassword2') }}</p>
          <button v-if="fumbblLogin.supported && !canResume" class="sf-btn small" type="button" data-testid="play-fumbbl-login" @click="askForFumbblLogin()">{{ $t('login.website.logIn') }}</button>
        </div>
      </section>

      <section class="lm-panel lm-grow" aria-labelledby="lm-recent-h" data-tour="play-recent">
        <header class="hm-band">
          <h2 id="lm-recent-h">{{ $t('play.listCard.myRecentGames') }}</h2>
          <span class="hm-cap">{{ $t('lmBlades.play.gamesCount', { n: recent.length }) }}</span>
        </header>
        <div class="lm-body lm-scroll">
          <p v-if="coach && recentTeamCap" class="lm-muted">{{ recentTeamCapNote(recentTeamCap) }}</p>
          <p v-if="!coach" class="lm-empty">{{ $t('play.listCard.setYourFumbblCoach') }}</p>
          <p v-else-if="recentError" class="sf-error" role="alert">{{ recentError }}</p>
          <p v-else-if="recentLoading && !recent.length" class="lm-empty">{{ $t('play.listCard.loading') }}</p>
          <p v-else-if="!recent.length" class="lm-empty">{{ $t('play.listCard.noRecentGames') }}</p>
          <template v-else>
          <LmResultCard v-for="row in recent" :key="row.matchId" size="sm" :data-cached="hasDetails(row)"
            v-bind="cardPair(
              { name: row.myTeam, coach, race: row.myRace, tv: formatTeamValue(row.myTv), score: row.myScore, ...coachRank(coach) },
              { name: row.opponentTeam, coach: row.opponentCoach, race: row.opponentRace, tv: formatTeamValue(row.opponentTv), score: row.opponentScore, ...coachRank(row.opponentCoach) },
              row.mySide ?? null)">
            <template #actions>
              <span class="lm-res" :data-result="myRecent(row)" :aria-label="$t('lmBlades.play.result', { r: myRecent(row) })">{{ myRecent(row) }}</span>
              <button class="sf-btn small" type="button" :data-tour="row === recent[0] ? 'play-details' : undefined" :title="hasDetails(row) ? $t('play.listCard.endOfGameDetails', { matchId: row.matchId }) : $t('play.listCard.noStoredDetailsFor', { matchId: row.matchId })" @click="openDetails(row)">{{ $t('play.listCard.details') }}</button>
              <button class="sf-btn small" type="button" :data-tour="row === recent[0] ? 'play-replay' : undefined" :disabled="gameStore.replay.loading" :title="$t('play.listCard.replayMatchMatchid', { matchId: row.matchId })" @click="replayMatch(row)">{{ $t('play.listCard.replay') }}</button>
              <span class="lm-when">{{ relativeTime(row.when) }}</span>
            </template>
          </LmResultCard>
          </template>
        </div>
      </section>
    </div>

    <aside class="lm-col">
      <section class="lm-panel" aria-labelledby="lm-start-h">
        <header class="hm-band"><h2 id="lm-start-h">{{ $t('lmBlades.play.startAGame') }}</h2><span class="hm-cap">{{ $t('spectateBrowser.fumbbl') }}</span></header>
        <div class="lm-body">
          <button class="sf-btn primary big" type="button" @click="fileInput?.click()">{{ $t('play.openJnlp') }}</button>
          <p class="lm-muted">{{ $t('lmBlades.play.openJnlpHelp') }}</p>
          <p v-if="loadError" class="sf-error" role="alert">{{ loadError }}</p>
          <button v-if="forkFeaturesEnabled()" class="sf-btn gold" type="button" data-testid="lm-play-super" @click="createGameOpen = true">
            {{ $t('play.playOnSuperFumbbl') }}<span class="sf-chip" data-tone="soon" style="margin-left: 8px">{{ $t('play.testEnvironmentSplash.testEnvironment') }}</span>
          </button>
        </div>
      </section>

      <section class="lm-panel lm-coach-panel" aria-labelledby="lm-coach-h" data-testid="lm-coach-panel">
        <header class="hm-band"><h2 id="lm-coach-h">{{ $t('lmBlades.play.coach') }}</h2><span class="hm-cap">{{ $t('spectateBrowser.fumbbl') }}</span></header>
        <div class="lm-body">
          <CoachCard v-if="coach" :name="coach" :profile="coachProfile" />
          <p v-else class="lm-empty">{{ $t('play.listCard.setYourFumbblCoach') }}</p>
        </div>
      </section>
    </aside>

    <div v-if="detailsRow" class="details-modal" role="dialog" aria-modal="true" :aria-label="$t('play.detailsModal.detailsMyteamVsOpponentteam', { myTeam: detailsRow.myTeam, opponentTeam: detailsRow.opponentTeam })" tabindex="-1" @click.self="closeDetails" @keydown="onDetailsKey">
      <div class="details-card lm-panel">
        <header class="hm-band">
          <h2>{{ $t('play.listCard.details') }}</h2>
          <span class="hm-cap"><template v-if="detailsExample">{{ $t('play.detailsModal.exampleGame') }} · </template>{{ $t('lmBlades.teamVsTeam', { home: detailsRow.myTeam, away: detailsRow.opponentTeam }) }}<template v-if="!detailsExample"> · {{ $t('play.detailsModal.p0MatchMatchid', { p0: relativeTime(detailsRow.when), matchId: detailsRow.matchId }) }}</template></span>
          <button class="sf-btn small" type="button" :aria-label="$t('play.detailsModal.closeDetails')" @click="closeDetails">&#x2715;</button>
        </header>
        <!-- Owner 11-04: the end-of-game pane here takes the selected IN-GAME style (Settings > In-game style), exactly
             as in a live game: Modern puts the game view's .sf-lm.lm-game root on it, Retro adds nothing. -->
        <div class="details-body" :class="lmGameRootClass(settings)">
          <p v-if="detailsLoading" class="lm-empty">{{ $t('play.detailsModal.loading') }}</p>
          <PostGamePanel v-else-if="detailsSnapshot" ref="detailsPanel" :snapshot="detailsSnapshot" embedded :default-roster-side="detailsSnapshot.game.teamHome.teamId === String(detailsRow.myTeamId) ? 'home' : 'away'" :local-side="detailsSnapshot.seat === 'play' ? (detailsSnapshot.game.teamHome.teamId === String(detailsRow.myTeamId) ? 'home' : 'away') : null" :skill-mode="settings.skillDisplay === 'markings' ? 'markings' : 'icons'" />
          <div v-else class="details-missing">
            <p class="lm-empty">{{ $t('play.detailsModal.noDetailsStoredFor') }}</p>
            <small>{{ $t('play.detailsModal.detailsAreKeptFor') }}</small>
          </div>
        </div>
        <footer class="details-foot">
          <button v-if="!detailsExample" class="sf-btn primary" type="button" :disabled="gameStore.replay.loading" @click="replayMatch(detailsRow)">{{ $t('play.detailsModal.replay') }}</button>
        </footer>
      </div>
    </div>
    <input ref="fileInput" class="file-input" type="file" accept=".jnlp,text/xml,application/xml" @change="openJnlpFile" />
    <CreateGameModal v-if="forkFeaturesEnabled() && createGameOpen" @close="createGameOpen = false" />
  </main>
  <main v-else class="play-view" :aria-label="$t('play.fumbblPlay')">
    <header class="play-head">
      <h1 id="play-title">{{ $t('play.play') }}</h1>
      <CoachCard :name="coach" :profile="coachProfile" />
      <div class="head-actions">
        <!-- Owner 09-25: Super FUMBBL games keep their own button (fork edition), as before. -->
        <button v-if="forkFeaturesEnabled()" class="bevel super-button" type="button" @click="createGameOpen = true">
          <img :src="superFumbblLogoUrl" alt="" />
          <span><DisplayCaps :text="$t('play.playOnSuperFumbbl')" /></span>
          <span class="test-environment-splash">{{ $t('play.testEnvironmentSplash.testEnvironment') }}</span>
        </button>
        <button class="bevel" type="button" @click="fileInput?.click()"><DisplayCaps :text="$t('play.openJnlp')" /></button>
      </div>
    </header>
    <FumbblServerNotice />
    <p v-if="loadError" class="load-error" role="alert">{{ loadError }}</p>

    <div class="play-body">
      <section class="card list-card active-card" aria-labelledby="active-title">
        <div class="card-head">
          <h2 id="active-title">{{ $t('play.listCard.myActiveGames') }} <span class="count">{{ activeCount }}</span></h2>
          <!-- Owner 09-25: Refresh sits top-right of the card, in line with the title. -->
          <button v-if="coach" class="bevel small" type="button" data-tour="play-refresh" :disabled="activeLoading" @click="refreshAll"><DisplayCaps :text="activeLoading ? $t('play.listCard.refreshing') : $t('play.listCard.refresh')" /></button>
        </div>
        <p v-if="!coach" class="empty">{{ $t('play.listCard.setYourFumbblCoach') }}</p>

        <template v-if="fumbblLobby">
          <article v-if="!fumbblLobby.ownLogin" class="loaded-card">
            <p class="loaded-line">
              {{ checkmark }} {{ fumbblLobby.sourceName || $t('play.listCard.jnlpLoaded') }}
              <template v-if="fumbblLobby.gameId"> {{ $t('play.listCard.gameGameid', { gameId: fumbblLobby.gameId }) }}</template>
            </p>
            <div class="match-grid">
              <!-- Owner 12-02 (Sol 12-02): the opponent on the left, my team on the right. -->
              <div class="team-side" data-team-side="opponent">
                <span class="team-coach">{{ opponentTeam?.coach || $t('play.listCard.coachUnavailable') }}</span>
                <span class="team-logo-frame">
                  <img v-if="logo(opponentTeam, 'opponent')" class="race-logo" :src="logo(opponentTeam, 'opponent')!" :alt="$t('play.listCard.p0Logo', { p0: opponentTeam?.name || $t('ui.playView.listCard.opponent') })" @error="markLogoFailed('opponent')" />
                  <span v-else class="logo-fallback" aria-hidden="true">{{ initials(opponentTeam?.name) }}</span>
                </span>
                <strong class="team-name">{{ opponentTeam?.name || $t('play.listCard.opponentUnavailable') }}</strong>
                <small v-if="opponentTeam?.race" class="team-race">{{ terms(opponentTeam.race) }}</small>
                <small v-if="formatTeamValue(opponentTeam?.teamValue)" class="team-tv">{{ formatTeamValue(opponentTeam?.teamValue) }}</small>
              </div>
              <span class="versus">VS</span>
              <div class="team-side" data-team-side="own">
                <span class="team-coach">{{ ownTeam?.coach || $t('play.listCard.coachUnavailable') }}</span>
                <span class="team-logo-frame">
                  <img v-if="logo(ownTeam, 'own')" class="race-logo" :src="logo(ownTeam, 'own')!" :alt="$t('play.listCard.p0Logo', { p0: ownTeam?.name || $t('ui.playView.listCard.team') })" @error="markLogoFailed('own')" />
                  <span v-else class="logo-fallback" aria-hidden="true">{{ initials(ownTeam?.name) }}</span>
                </span>
                <strong class="team-name">{{ ownTeam?.name || '—' }}</strong>
                <small v-if="ownTeam?.race" class="team-race">{{ terms(ownTeam.race) }}</small>
                <small v-if="formatTeamValue(ownTeam?.teamValue)" class="team-tv">{{ formatTeamValue(ownTeam?.teamValue) }}</small>
              </div>
              <button v-if="fumbblLobby.gameId" class="bevel play-button" type="button" :disabled="!lobbyReady" @click="fumbblJoinLoaded(fumbblLobby.gameId)">
                {{ playGlyph }} <DisplayCaps :text="$t('play.listCard.play')" />
              </button>
              <span v-else class="play-slot" aria-hidden="true"></span>
            </div>
            <form class="lobby-controls" @submit.prevent="launchNamed">
              <label for="fumbbl-game-name">{{ $t('play.listCard.gameName') }}</label>
              <div class="join-row">
                <input id="fumbbl-game-name" v-model="fumbblLobbyGameName" type="text" autocomplete="off" :placeholder="$t('play.listCard.bothCoachesEnterThe')" />
                <button class="bevel small" type="submit" :disabled="!lobbyReady || !fumbblLobbyGameName.trim()">{{ playGlyph }} <DisplayCaps :text="$t('play.listCard.join')" /></button>
              </div>
              <div class="lobby-actions">
                <button class="plain" type="button" :disabled="!lobbyReady" @click="fumbblListGames"><DisplayCaps :text="$t('play.listCard.listGames')" /></button>
                <button class="plain" type="button" @click="clearFumbblLobby"><DisplayCaps :text="$t('play.listCard.cancel')" /></button>
                <small v-if="lobbyStatus" role="status" aria-live="polite">{{ lobbyStatus }}</small>
              </div>
            </form>
          </article>
          <article v-else class="lobby-card">
            <p class="loaded-line">{{ $t('play.listCard.checkmarkFumbblLobbyAs', { checkmark, coach: fumbblLobby.coach }) }}</p>
            <div class="lobby-actions">
              <button class="plain" type="button" :disabled="!lobbyReady" @click="fumbblListGames"><DisplayCaps :text="$t('play.listCard.listGames')" /></button>
              <button class="plain" type="button" @click="clearFumbblLobby"><DisplayCaps :text="$t('play.listCard.cancel')" /></button>
              <small v-if="lobbyStatus" role="status" aria-live="polite">{{ lobbyStatus }}</small>
              <small v-else-if="fumbblLobbyListRequested && !fumbblLobbyGames.length" class="lobby-note">{{ $t('play.listCard.noWaitingGamesIn') }}</small>
            </div>
          </article>
          <p v-if="fumbblLobbyError" class="load-error" role="alert">{{ fumbblLobbyError }}</p>
          <div v-if="fumbblLobbyListRequested" class="game-list" aria-live="polite">
            <p v-if="!fumbblLobby.ownLogin && !fumbblLobbyGames.length" class="empty">{{ $t('play.listCard.youDoNotHave') }}</p>
            <!-- Owner 10-02: a lobby-listed game is a full game row - opponent | status | my team + Join/Rejoin (owner
                 12-02: my team on the right)
                 (Rejoin when FFB's list says the game has started). The list carries no race/TV/score: those come
                 only from teams already on this page (live games, recent games, the JNLP preview), else omitted. -->
            <article
              v-for="{ entry, row: lr } in lobbyRows"
              :key="entry.gameId"
              class="game-row lobby-row"
              :data-started="lr.started"
            >
              <div v-if="lr.opponent" class="row-team home">
                <img v-if="listedCrest(lr.opponent)" class="row-logo" :src="listedCrest(lr.opponent)!" alt="" @error="crestFailed(listedCrest(lr.opponent))" />
                <span v-else class="row-logo logo-fallback" aria-hidden="true">{{ initials(lr.opponent!.name || lr.opponent!.coach) }}</span>
                <span class="row-text">
                  <strong class="row-name">{{ lr.opponent!.name || $t('play.listCard.opponent') }}</strong>
                  <small v-if="lr.opponent!.coach" class="row-meta row-coach">{{ lr.opponent!.coach }}</small>
                  <small v-if="lr.opponent!.race" class="row-meta row-race">{{ lr.opponent!.race }}</small>
                  <small v-if="formatTeamValue(lr.opponent!.tv)" class="row-meta row-tv">{{ formatTeamValue(lr.opponent!.tv) }}</small>
                </span>
              </div>
              <div v-else class="row-team home row-team-empty">
                <span class="row-logo logo-fallback" aria-hidden="true">?</span>
                <span class="row-text"><strong class="row-name row-waiting">{{ $t('play.listCard.waitingForOpponent') }}</strong></span>
              </div>
              <div class="row-centre" :title="$t('play.listCard.gameGameid2', { gameId: entry.gameId })">
                <span class="row-status">{{ lr.started ? $t('play.listCard.inProgress') : $t('play.listCard.waiting') }}</span>
                <span class="row-score row-score-vs">vs</span>
              </div>
              <div class="row-right">
                <div class="row-team away">
                  <img v-if="listedCrest(lr.own)" class="row-logo" :src="listedCrest(lr.own)!" alt="" @error="crestFailed(listedCrest(lr.own))" />
                  <span v-else class="row-logo logo-fallback" aria-hidden="true">{{ initials(lr.own.name) }}</span>
                  <span class="row-text">
                    <strong class="row-name">{{ lr.own.name || '—' }}</strong>
                    <small v-if="lr.own.coach" class="row-meta row-coach">{{ lr.own.coach }}</small>
                    <small v-if="lr.own.race" class="row-meta row-race">{{ terms(lr.own.race) }}</small>
                    <small v-if="formatTeamValue(lr.own.tv)" class="row-meta row-tv">{{ formatTeamValue(lr.own.tv) }}</small>
                  </span>
                </div>
                <button
                  class="bevel resume-button join-button"
                  type="button"
                  :disabled="!lobbyReady || ownSide(entry) === null"
                  :title="$t('play.listCard.p0GameGameid', { p0: lr.started ? $t('ui.playView.listCard.rejoin') : $t('ui.playView.listCard.join'), gameId: entry.gameId })"
                  :aria-label="lr.opponent ? $t(lr.started ? 'play.aria.rejoinAgainst' : 'play.aria.joinAgainst', { gameId: entry.gameId, opponent: lr.opponent.name || lr.opponent.coach }) : $t(lr.started ? 'play.aria.rejoin' : 'play.aria.join', { gameId: entry.gameId })"
                  @click="launchListed(entry)"
                ><DisplayCaps :text="lr.started ? $t('play.listCard.rejoin') : $t('play.listCard.join')" /></button>
              </div>
            </article>
          </div>
        </template>

        <!-- Owner 10-02: a live game (/api/match/current) is one the coach is already in, so its action is Rejoin
             (same handler + enable rule as the old Resume). Owner 12-02 ("Right side becomes the default Home
             position"): the opponent on the left, my team on the right; the centre mirrors a live Spectate row:
             status, then the turn, then their score - my score. -->
        <article v-for="game in activeGames" :key="game.id" class="game-row active-row" :data-mine="game.mine">
          <div class="row-team home">
            <img v-if="crest(theirTeam(game))" class="row-logo" :src="crest(theirTeam(game))!" alt="" />
            <span v-else class="row-logo logo-fallback" aria-hidden="true">{{ initials(theirTeam(game).name) }}</span>
            <span class="row-text">
              <strong class="row-name">{{ theirTeam(game).name }}</strong>
              <small class="row-meta row-coach">{{ theirTeam(game).coach }}</small>
              <small v-if="theirTeam(game).race" class="row-meta row-race">{{ terms(theirTeam(game).race) }}</small>
              <small v-if="formatTeamValue(theirTeam(game).tv)" class="row-meta row-tv">{{ formatTeamValue(theirTeam(game).tv) }}</small>
            </span>
          </div>
          <div class="row-centre" :title="$t('play.listCard.gameId', { id: game.id })">
            <span class="row-status">{{ $t('play.listCard.inProgress') }}</span>
            <span class="row-phase">{{ phaseLabel(game) }}</span>
            <span class="row-score"><span class="row-score-n">{{ theirTeam(game).score }}</span><span class="row-score-dash">&ndash;</span><span class="row-score-n">{{ myTeam(game).score }}</span></span>
          </div>
          <div class="row-right">
            <div class="row-team away">
              <img v-if="crest(myTeam(game))" class="row-logo" :src="crest(myTeam(game))!" alt="" />
              <span v-else class="row-logo logo-fallback" aria-hidden="true">{{ initials(myTeam(game).name) }}</span>
              <span class="row-text">
                <strong class="row-name">{{ myTeam(game).name }}</strong>
                <small class="row-meta row-coach">{{ myTeam(game).coach }}</small>
                <small v-if="myTeam(game).race" class="row-meta row-race">{{ terms(myTeam(game).race) }}</small>
                <small v-if="formatTeamValue(myTeam(game).tv)" class="row-meta row-tv">{{ formatTeamValue(myTeam(game).tv) }}</small>
              </span>
            </div>
            <button
              class="bevel resume-button rejoin-button"
              type="button"
              :disabled="pendingResume?.id === game.id"
              :title="canResume ? $t('play.listCard.reconnectToGameId', { id: game.id }) : $t('play.listCard.saveYourFumbblPassword')"
              @click="resumeGame(game)"
            ><DisplayCaps :text="pendingResume?.id === game.id ? $t('play.listCard.connecting') : $t('play.listCard.rejoin')" /></button>
          </div>
        </article>

        <p v-if="activeError" class="load-error" role="alert">{{ activeError }}</p>
        <p v-if="coach && !activeCount && !activeLoading" class="empty">{{ $t('play.listCard.noActiveGames') }}</p>
        <div v-if="!canResume" class="card-foot">
          <small v-if="!fumbblLogin.supported" class="lobby-note">{{ $t('login.website.update') }}</small>
          <small v-else-if="coach" class="lobby-note">{{ $t('play.listCard.saveYourFumbblPassword2') }}</small>
          <button v-if="fumbblLogin.supported" class="bevel" type="button" data-testid="play-fumbbl-login" @click="askForFumbblLogin()">{{ $t('login.website.logIn') }}</button>
        </div>
      </section>

      <!-- Owner 09-25: My Recent Games mirrors the Active Games card — same rows (crest · name · coach · TV | score |
           opponent | action), stacked under it. Races/TV come from the FUMBBL match API (fumbblRecentMatches). -->
      <section class="card list-card recent-card" aria-labelledby="recent-title" data-tour="play-recent">
        <h2 id="recent-title">{{ $t('play.listCard.myRecentGames') }} <span class="count">{{ recent.length }}</span></h2>
        <p v-if="coach && recentTeamCap" class="team-cap-note">{{ recentTeamCapNote(recentTeamCap) }}</p>
        <p v-if="!coach" class="empty">{{ $t('play.listCard.setYourFumbblCoach') }}</p>
        <p v-else-if="recentError" class="load-error" role="alert">{{ recentError }}</p>
        <p v-else-if="recentLoading && !recent.length" class="empty">{{ $t('play.listCard.loading') }}</p>
        <p v-else-if="!recent.length" class="empty">{{ $t('play.listCard.noRecentGames') }}</p>
        <div v-else class="recent-list">
          <!-- Owner 10-06: the row markup lives in components/MatchRow.vue (shared with the Replay pane's search results). -->
          <MatchRow
            v-for="row in recent"
            :key="row.matchId"
            class="recent-row"
            :data-cached="hasDetails(row)"
            :right="{ name: row.myTeam, coach, race: row.myRace, tv: row.myTv, side: row.mySide }"
            :left="{ name: row.opponentTeam, coach: row.opponentCoach, race: row.opponentRace, tv: row.opponentTv, side: row.mySide ? (row.mySide === 'home' ? 'away' : 'home') : undefined }"
            :score="{ left: row.opponentScore, right: row.myScore }"
            :result="myRecent(row)"
          >
            <template #actions>
              <!-- Owner 10-01 (S74): Details and Replay stacked, the same width, centred in the row. -->
              <div class="row-actions">
                <button class="bevel resume-button details-button" type="button" :data-tour="row === recent[0] ? 'play-details' : undefined" :data-cached="hasDetails(row)" :title="hasDetails(row) ? $t('play.listCard.endOfGameDetails', { matchId: row.matchId }) : $t('play.listCard.noStoredDetailsFor', { matchId: row.matchId })" @click="openDetails(row)"><DisplayCaps :text="$t('play.listCard.details')" /></button>
                <button class="bevel resume-button row-replay-button" type="button" :data-tour="row === recent[0] ? 'play-replay' : undefined" :disabled="gameStore.replay.loading" :title="$t('play.listCard.replayMatchMatchid', { matchId: row.matchId })" @click="replayMatch(row)"><DisplayCaps :text="$t('play.listCard.replay')" /></button>
                <!-- Owner 10-01 (S78): when it was played sits under the buttons, not in the result box. -->
                <span class="row-when">{{ relativeTime(row.when) }}</span>
              </div>
            </template>
          </MatchRow>
        </div>
      </section>
    </div>

    <!-- Owner 09-25: DETAILS popup — the cached end-of-game pane (Result / MVP / Statistics / Roster + Dice). -->
    <div v-if="detailsRow" class="details-modal" role="dialog" aria-modal="true" :aria-label="$t('play.detailsModal.detailsMyteamVsOpponentteam', { myTeam: detailsRow.myTeam, opponentTeam: detailsRow.opponentTeam })" tabindex="-1" @click.self="closeDetails" @keydown="onDetailsKey">
      <div class="details-card">
        <header class="details-head">
          <span class="details-title"><template v-if="detailsExample"><span class="details-example">{{ $t('play.detailsModal.exampleGame') }}</span> </template>{{ detailsRow.myTeam }} <span class="vs">vs</span> {{ detailsRow.opponentTeam }}</span>
          <small v-if="!detailsExample" class="details-when">{{ $t('play.detailsModal.p0MatchMatchid', { p0: relativeTime(detailsRow.when), matchId: detailsRow.matchId }) }}</small>
          <button class="details-close" type="button" :aria-label="$t('play.detailsModal.closeDetails')" @click="closeDetails">&#x2715;</button>
        </header>
        <!-- Owner 11-04: the end-of-game pane here takes the selected IN-GAME style (Settings > In-game style), exactly
             as in a live game: Modern puts the game view's .sf-lm.lm-game root on it, Retro adds nothing. -->
        <div class="details-body" :class="lmGameRootClass(settings)">
          <p v-if="detailsLoading" class="empty">{{ $t('play.detailsModal.loading') }}</p>
          <PostGamePanel v-else-if="detailsSnapshot" ref="detailsPanel" :snapshot="detailsSnapshot" embedded :default-roster-side="detailsSnapshot.game.teamHome.teamId === String(detailsRow.myTeamId) ? 'home' : 'away'" :local-side="detailsSnapshot.seat === 'play' ? (detailsSnapshot.game.teamHome.teamId === String(detailsRow.myTeamId) ? 'home' : 'away') : null" :skill-mode="settings.skillDisplay === 'markings' ? 'markings' : 'icons'" />
          <div v-else class="details-missing">
            <p class="empty">{{ $t('play.detailsModal.noDetailsStoredFor') }}</p>
            <small>{{ $t('play.detailsModal.detailsAreKeptFor') }}</small>
          </div>
        </div>
        <footer class="details-foot">
          <!-- Owner 10-01 (S73): no Dice button here - the pane's own Dice tab opens it. -->
          <button v-if="!detailsExample" class="bevel replay-button" type="button" :disabled="gameStore.replay.loading" @click="replayMatch(detailsRow)"><DisplayCaps :text="$t('play.detailsModal.replay')" /></button>
        </footer>
      </div>
    </div>
    <input ref="fileInput" class="file-input" type="file" accept=".jnlp,text/xml,application/xml" @change="openJnlpFile" />
    <CreateGameModal v-if="forkFeaturesEnabled() && createGameOpen" @close="createGameOpen = false" />
  </main>
</template>

<style scoped>
/* Owner 09-25: HANDOFF-fumbbl-play-blade.md layout, in the FUMBBL colour styling the Spectate blade's FUMBBL side
   uses (theme.ts --ui-eggshell / --ui-old-lace / --ui-forest; carmine #790004 stays the action accent). Cards stack:
   My Active Games, then My Recent Games in the same card/row design. Crests are the 128 px masters at 1:1. */
.play-view { --pb-text: var(--ui-forest, #1A401C); --pb-muted: color-mix(in srgb, var(--ui-forest, #1A401C) 62%, transparent); --pb-line: color-mix(in srgb, var(--ui-forest, #1A401C) 28%, transparent); --pb-carmine: #790004;
  box-sizing: border-box; display: flex; flex-direction: column; gap: 14px; flex: 1 1 0; width: 100%; max-width: var(--console-column-width, min(2200px, 94vw)); min-height: 0; overflow-y: auto; margin: 0 auto; padding: 18px 20px; color: var(--pb-text); background: var(--ui-eggshell, #E7DDC7); }
h1, h2, p { margin: 0; }
.play-head { display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
h1 { color: var(--pb-text); font-family: var(--font-display); font-size: 40px; font-weight: 800; letter-spacing: .04em; line-height: 1; text-transform: uppercase; text-shadow: 2px 2px 0 rgba(26, 64, 28, .22); }
.head-actions { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.bevel {
  padding: 12px 26px;
  border: 2px outset #a83236;
  border-radius: 4px;
  color: #fff;
  background: var(--pb-carmine);
  box-shadow: 0 2px 6px rgba(0, 0, 0, .35);
  font-family: var(--font-display);
  font-size: 24px;
  font-weight: 800;
  letter-spacing: .04em;
  line-height: 1;
  text-transform: uppercase;
  text-shadow: 2px 2px 0 #000;
  /* Graduate C lettering (DisplayCaps): the small capitals are finer than Nuffle's, and the 2px shadow closes their
     counters (an S reads as an 8). They take a 1px shadow; the Nuffle lead letter keeps the button's own. */
  --display-caps-rest-shadow: 1px 1px 0 #000;
  cursor: pointer;
}
.bevel:hover:not(:disabled) { filter: brightness(1.25); }
.bevel:disabled { opacity: .45; cursor: default; filter: none; }
.bevel:focus-visible { outline: 2px solid var(--pb-carmine); outline-offset: 2px; }
.bevel.small { font-size: 18px; padding: 9px 16px; }
.super-button { display: inline-flex; align-items: center; gap: 10px; padding-block: 8px; background: #101010; border-color: #444; }
.super-button img { height: 30px; }
.test-environment-splash {
  box-sizing: border-box;
  padding: 3px 6px 2px;
  border: 2px solid #efc957;
  color: #fff5b0;
  background: linear-gradient(#ffffff14 0 48%, transparent 48% 100%), #8f111b;
  box-shadow: 0 2px 0 #2e0205, inset 0 0 0 1px #3b0307;
  font-size: 10px;
  letter-spacing: .08em;
  text-shadow: 1px 1px 0 #3b0307;
  white-space: nowrap;
}
/* Owner 10-02: the lobby's List Games / Cancel speak the game rows' bevelled-panel language (no behaviour change). */
.plain { padding: 8px 14px; color: var(--pb-text); border: 1px solid color-mix(in srgb, var(--pb-text) 30%, transparent); border-radius: 6px; background: var(--ui-old-lace, #F8F5E7);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .9), inset 0 -3px 0 rgba(26, 64, 28, .12), 0 2px 5px rgba(26, 64, 28, .2);
  font-family: var(--font-display); font-size: 15px; font-weight: 800; letter-spacing: .06em; text-transform: uppercase; cursor: pointer; }
.plain:hover:not(:disabled) { border-color: var(--pb-carmine); color: var(--pb-carmine); }
.plain:disabled { opacity: .45; cursor: default; }
.link { padding: 0; color: var(--pb-carmine); border: 0; background: none; font: inherit; text-decoration: underline; cursor: pointer; }
.link:disabled { opacity: .5; cursor: default; }

/* Owner 10-01 (S68): the blade fills the window and never scrolls itself; My Recent Games takes the rest of the
   height and its LIST scrolls. (A window too short for the list's floor falls back to the blade scrolling.) */
.play-body { display: flex; flex-direction: column; flex: 1 0 auto; gap: 14px; min-height: 0; }
.play-body > .card { flex: 0 0 auto; }
/* the card keeps a floor and always encloses its list; a window too short for it scrolls the blade (review r6) */
.play-body > .recent-card { flex: 1 1 0; min-height: 300px; }
.card { box-sizing: border-box; min-width: 0; border: 1px solid var(--pb-text); border-radius: 6px; background: var(--ui-old-lace, #F8F5E7); box-shadow: 0 4px 14px rgba(26, 64, 28, .18); }
.list-card { display: flex; flex-direction: column; gap: 10px; padding: 18px 22px; }
h2 { display: flex; align-items: center; gap: 10px; color: var(--pb-carmine); font-family: var(--font-display); font-size: 24px; font-weight: 800; letter-spacing: .04em; text-transform: uppercase; text-shadow: 2px 2px 0 rgba(26, 64, 28, .18); }
.count { padding: 2px 10px; border-radius: 999px; color: var(--pb-text); background: color-mix(in srgb, var(--ui-forest, #1A401C) 14%, transparent); font-size: 14px; text-shadow: none; }
.team-cap-note { color: var(--pb-muted); font-size: 14px; }
.empty { width: 100%; padding: 22px 0; color: var(--pb-muted); font-family: var(--font-display); font-size: 26px; letter-spacing: .04em; text-align: center; } /* owner 09-25: larger */
.load-error { color: #8f111b; font-size: 14px; }
.card-foot { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; font-size: 14px; }
.card-head { display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
.lobby-note { color: var(--pb-muted); }

/* Loaded-JNLP card */
.loaded-card, .lobby-card { display: grid; gap: 12px; padding: 14px 18px; border: 1px solid var(--pb-carmine); border-radius: 4px; background: var(--ui-eggshell, #E7DDC7); }
/* Owner 10-02: the password-lobby status block sits in the game rows' family - the row's eggshell strip and line. */
.lobby-card { display: flex; align-items: center; gap: 12px 18px; flex-wrap: wrap; padding: 12px 14px; border-color: var(--pb-line); }
.lobby-card .lobby-actions { flex: 1 1 auto; }
.loaded-line { color: #2f8f46; font-size: 14px; }
.match-grid { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) auto; align-items: center; gap: 16px; }
.team-side { display: grid; grid-template-columns: 128px auto auto auto minmax(0, 1fr); column-gap: 12px; row-gap: 2px; align-items: center; min-width: 0; }
.team-logo-frame { grid-column: 1; grid-row: 1 / span 2; display: grid; place-items: center; width: 128px; height: 128px; }
.team-name { grid-column: 2 / -1; grid-row: 1; min-width: 0; color: var(--pb-text); font-size: max(var(--ui-min-primary-text-size, 16px), 24px); font-weight: 500; line-height: 1.15; overflow-wrap: anywhere; }
.team-coach { grid-column: 2; grid-row: 2; }
.team-race { grid-column: 3; grid-row: 2; }
.team-tv { grid-column: 4; grid-row: 2; }
.team-coach, .team-race, .team-tv { color: var(--pb-muted); font-size: 18px; line-height: 1.2; white-space: nowrap; }
.team-race::before, .team-tv::before { content: '\00b7\00a0'; }
[data-team-side="own"] { grid-template-columns: minmax(0, 1fr) auto auto auto 128px; text-align: right; } /* owner 12-02: the right box mirrors */
[data-team-side="own"] .team-logo-frame { grid-column: 5; }
[data-team-side="own"] .team-name { grid-column: 1 / 5; }
[data-team-side="own"] .team-coach { grid-column: 2; }
[data-team-side="own"] .team-race { grid-column: 3; }
[data-team-side="own"] .team-tv { grid-column: 4; }
.race-logo, .logo-fallback { box-sizing: border-box; width: 128px; height: 128px; }
.race-logo { object-fit: contain; image-rendering: pixelated; }
.logo-fallback { display: grid; place-items: center; border: 1px solid var(--pb-line); border-radius: 4px; color: var(--pb-text); background: var(--ui-old-lace, #F8F5E7); font-size: 28px; letter-spacing: .06em; }
.versus { color: var(--pb-carmine); font-family: var(--font-snes); font-size: 27px; font-style: italic; text-shadow: 2px 2px 0 rgba(26, 64, 28, .18); }
.play-slot { width: 0; }
.lobby-controls { display: grid; gap: 7px; }
.lobby-controls label { color: var(--pb-carmine); font-size: 12px; letter-spacing: .08em; text-transform: uppercase; }
.join-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; }
.join-row input {
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--pb-text);
  border-radius: 2px;
  color: var(--pb-text);
  background: var(--ui-old-lace, #F8F5E7);
  font-family: Helvetica, Arial, sans-serif;
  font-size: 14px;
}
.join-row input:focus { outline: 2px solid var(--pb-carmine); outline-offset: 1px; }
.lobby-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.lobby-actions small { margin-left: auto; color: var(--pb-muted); }
/* Owner 10-02: lobby-listed games are full game rows (.game-row.lobby-row), stacked like the live rows below them. */
.game-list { display: grid; gap: 10px; }

/* Game rows (active + recent share the design) */
/* Owner 10-01 (S77): a game row is THREE boxes - my team | result | opponent - each bevelled and lifted off the row
   so it reads as its own panel. The left and right COLUMNS are equal, so the result box (and its icon) sits on the
   row's centre line; the right column holds the opponent box and the action buttons (.row-right). */
/* Owner 10-01 (S85, after S84 was tried and withdrawn): the layout the owner confirmed - the centre panel is the
   smallest of the three and sits on the page's centre line; my-team panel fills the left column, and the right
   column is shared by the opponent panel and the action column (.row-right), so my-team's panel is the wider. */
.game-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(214px, .3fr) minmax(0, 1fr); align-items: stretch; gap: 12px; padding: 12px 14px; border: 1px solid var(--pb-line); border-radius: 4px; background: var(--ui-eggshell, #E7DDC7); }
.row-team, .row-centre { box-sizing: border-box; padding: 10px 14px; border: 1px solid color-mix(in srgb, var(--pb-text) 30%, transparent); border-radius: 6px;
  background: var(--ui-old-lace, #F8F5E7);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .9), inset 0 -3px 0 rgba(26, 64, 28, .12), 0 3px 7px rgba(26, 64, 28, .24); }
.row-team { display: flex; align-items: center; gap: 14px; min-width: 0; }
.row-right { display: flex; align-items: stretch; gap: 12px; min-width: 0; }
.row-right > .row-team { flex: 1 1 0; }
.row-right > .bevel { align-self: center; flex: none; }
.row-team.away { flex-direction: row-reverse; text-align: right; }
.row-logo { flex: 0 0 128px; width: 128px; height: 128px; object-fit: contain; image-rendering: pixelated; }
.row-text { display: grid; gap: 6px; min-width: 0; } /* owner 10-01 (S76/S79): name / coach / race / TV, evenly spaced */
.row-name { color: var(--pb-text); font-size: 24px; font-weight: 500; line-height: 1.15; overflow-wrap: break-word; }
.row-meta { color: var(--pb-muted); font-size: 18px; line-height: 1.2; }
.row-coach { color: var(--pb-text); } /* owner 09-25: coach names in the darker green */
.row-centre { display: grid; justify-items: center; align-content: center; gap: 6px; min-width: 0; }
.row-score { color: var(--pb-carmine); font-family: var(--font-display); font-size: 42px; /* owner 10-01 (S78): larger, the time left this box (was 27px) */ font-weight: 800; line-height: 1; text-shadow: 2px 2px 0 rgba(26, 64, 28, .18); white-space: nowrap;
  display: grid; grid-template-columns: 1fr auto 1fr; column-gap: .35em; align-items: baseline; justify-self: stretch; }
.row-score-n:first-child { text-align: right; }
.row-score-n:last-child { text-align: left; }
.row-phase { color: var(--pb-text); font-size: 14px; letter-spacing: .12em; text-transform: uppercase; white-space: nowrap; }
/* Owner 10-02: active rows - the game's status heads the centre box (Waiting / In progress); a waiting lobby game has no
   score yet, so the centre keeps the Spectate page's truthful "vs" in the score's style. */
.row-status { color: var(--pb-carmine); font-family: var(--font-display); font-size: 16px; font-weight: 800; letter-spacing: .1em; text-transform: uppercase; white-space: nowrap; }
.row-score.row-score-vs { display: block; justify-self: center; }
.row-waiting { color: var(--pb-muted); font-style: italic; }
/* Owner 10-01 (S77): the result label art at its own CSS size (1x/2x/3x sources, never stretched). */
.row-result-art { display: block; flex: none; max-width: 100%; height: auto; image-rendering: auto; } /* S79: the IMAGE's centre sits over the score's dash */
.resume-button, .play-button { font-size: 22px; padding: 10px 22px; white-space: nowrap; }
/* Owner 10-02: JOIN and REJOIN share one width so every active-game row's opponent box lines up. */
.join-button, .rejoin-button { min-width: 7.2em; text-align: center; }
/* Owner 10-01 (S80): the action column fills the row's height - Details at the top, Replay in the middle, and the
   time's bottom edge on the panels' bottom edge. */
.row-actions { display: grid; gap: 8px; align-content: space-between; align-self: stretch; justify-items: stretch; }
.row-when { color: var(--pb-text); font-size: 20px; font-weight: 700; line-height: 1; letter-spacing: .08em; /* owner 10-01 (S81): larger, to balance the buttons (was 14px) */ text-align: center; text-transform: uppercase; white-space: nowrap; } /* grid: both buttons take the wider one's width */
.play-button { font-size: 24px; }

/* Recent games: same card; the list scrolls once it outgrows the viewport share */
.recent-list { display: grid; align-content: start; gap: 10px; flex: 1 1 0; min-height: 0; overflow-y: auto; scrollbar-gutter: stable both-edges; }
/* owner 09-25: every Details is the carmine bevel (the green "no stored details" variant read as a different action); the popup says when nothing is stored */

/* Owner 09-25: Details popup — large, centred; the pane inside keeps its own look (PostGamePanel embedded). */
.details-example { padding: 1px 8px; margin-right: 6px; color: #fff; font-size: 0.8em; letter-spacing: 0.05em; text-transform: uppercase; background: var(--ui-primary, #b0242a); border-radius: 4px; }
.details-modal { position: fixed; inset: 0; z-index: 200; display: flex; align-items: center; justify-content: center; padding: 3vh 3vw; background: #05070cc8; backdrop-filter: blur(2px); }
.details-card { display: flex; flex-direction: column; width: min(1100px, 94vw); max-height: 92vh; border: 1px solid var(--pb-text); border-radius: 8px; background: var(--ui-old-lace, #F8F5E7); color: var(--pb-text); box-shadow: 0 20px 60px #000c; overflow: hidden; }
.details-head { display: flex; align-items: center; gap: 14px; padding: 12px 18px; border-bottom: 1px solid var(--pb-line); }
.details-title { color: var(--pb-text); font-size: 22px; font-weight: 500; min-width: 0; overflow-wrap: break-word; }
.details-title .vs { color: var(--pb-muted); }
.details-when { color: var(--pb-muted); font-size: 14px; white-space: nowrap; }
.details-close { margin-left: auto; width: 34px; height: 34px; border: 1px solid var(--pb-text); border-radius: 6px; color: var(--pb-text); background: var(--ui-eggshell, #E7DDC7); font-size: 16px; cursor: pointer; }
.details-close:hover { border-color: var(--pb-carmine); color: #fff; background: var(--pb-carmine); }
.details-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 14px 18px; }
.details-missing { display: grid; gap: 6px; justify-items: center; padding: 40px 0; color: var(--pb-muted); text-align: center; }
.details-foot { display: flex; justify-content: flex-end; gap: 12px; padding: 12px 18px; border-top: 1px solid var(--pb-line); }

.file-input { display: none; }

/* Windows under ~1500px: smaller crests and names, so the equal team panels keep room for their text. */
@media (max-width: 1500px) {
  .row-logo, .game-row .logo-fallback { flex-basis: 88px; width: 88px; height: 88px; }
  .row-name { font-size: 20px; }
  .resume-button { font-size: 20px; padding: 10px 12px; }
}

/* Owner 10-02 (Astra review): between the 1500 px and the 640 px layouts the right column (opponent box + action
   button) ran out of room around 900 px - the action drops under the opponent box and the crests go to 64 px. */
@media (max-width: 1100px) {
  .game-row { grid-template-columns: minmax(0, 1fr) minmax(150px, .3fr) minmax(0, 1fr); }
  .row-right { flex-direction: column; }
  .row-right > .bevel { align-self: stretch; }
  .row-logo, .game-row .logo-fallback { flex-basis: 64px; width: 64px; height: 64px; }
}
@media (max-width: 640px) {
  .play-view { padding: 12px; }
  h1 { font-size: 32px; }
  .bevel { font-size: 18px; padding: 10px 18px; }
  .match-grid, .game-row { grid-template-columns: 1fr; }
  .row-right { flex-direction: column; }
  .row-right > .bevel { align-self: stretch; }
  .row-logo, .race-logo, .logo-fallback, .team-logo-frame { width: 64px; height: 64px; flex-basis: 64px; }
  .team-side { grid-template-columns: 64px auto auto auto minmax(0, 1fr); }
  [data-team-side="own"] { grid-template-columns: minmax(0, 1fr) auto auto auto 64px; }
  .team-side, [data-team-side="own"] { text-align: left; }
  .row-team.away { flex-direction: row; text-align: left; }
  .versus { justify-self: center; }
}
</style>
