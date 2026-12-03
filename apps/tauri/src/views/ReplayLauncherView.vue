<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import fumbblLogoUrl from '../assets/resources/fumbbl-logo.png';
import { gameStore } from '../game/store';
import { activeServerTarget, applyServerTarget, settings } from '../game/settings';
import {
  classifyReplayFileContent,
  sharedReplayFileImporter,
} from '../game/replay/replayFileImport';
import { jnlpEntryError, readJnlpFile, routeJnlpRequest } from '../game/jnlpRouting';
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { recentTeamCapNote } from '../game/fumbblRecentMatches';
import {
  REPLAY_SEARCH_RESOLVERS, REPLAY_SEARCH_TIMEOUT_MS, ReplaySearchTimeout, displayRow, enrichLeagueRows, normalizeQuery, teamColumnHeads, replayIdRow, resolveReplayId, runReplaySearch, searchGroup, withSearchTimeout,
  type AbortableFetch, type FumbblGroup, type ReplayRow, type ReplaySearchResult,
  searchNoticeText,
} from '../game/replaySearch';
import { relativeTime } from '../game/fumbblPlayBlade';
import { CONSOLE_PALETTE, THEME_PRESETS, deriveTheme } from '../game/theme';
import DisplayCaps from '../components/DisplayCaps.vue';
import MatchRow from '../components/MatchRow.vue';
import PostGamePanel from '../components/PostGamePanel.vue';
import { loadPostGameSnapshot, postGameSnapshotKeys, recentPostGameSummaries, type PostGameSummary } from '../game/postGameCache';
import { lmGameRootClass, lmRootClass } from '../game/lmTheme';
import { teamLogoUrl } from '../game/teamLogos';
import { teamTone } from '../game/teamTone';
import { rowsThatFit } from '../game/lmFit';
import { postGameKey, type PostGameSnapshot } from '../game/postGameProjection';
import { $t, useLiveSet } from '../i18n';
/** i18n live-switch registrations owned by this component (released on unmount; src/i18n LIVE-SWITCH POLICY). */
const liveSetHere = useLiveSet();
import { t } from '../i18n';

/**
 * Owner 10-06 (spec-replay-pane-revamp.md): the Replay pane. One search field ("Coach, league or game ID",
 * game/replaySearch.ts), a "Hide scores and outcomes" checkbox, the results as the Play blade's recent-game rows
 * (components/MatchRow.vue) with Details / Replay, then the replay-file import. FUMBBL only - owner 10-06: no fork
 * games or fork-server copy in this pane, in either edition. Nothing connects until the user clicks Replay.
 */

// ---- FUMBBL colour scheme, scoped to this pane (whatever the global theme) ----
// The `fumbbl` preset's two colours through the same deriveTheme the global theme uses, written as --ui-* on the
// pane root; the --pb-* row colours are the Play blade's (PlayView .play-view), whose rows MatchRow draws.
const paneTheme = computed<Record<string, string>>(() => {
  const preset = THEME_PRESETS.fumbbl;
  const forest = CONSOLE_PALETTE['--ui-forest'];
  return {
    ...deriveTheme(preset.primary, preset.secondary),
    '--pb-text': forest,
    '--pb-muted': `color-mix(in srgb, ${forest} 62%, transparent)`,
    '--pb-line': `color-mix(in srgb, ${forest} 28%, transparent)`,
    '--pb-carmine': THEME_PRESETS['brand-red'].primary, // the Play blade's carmine action accent (#790004)
  };
});

// ---- search ----
const inTauri = typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);
// window.fetch is wrapped so it is never invoked with a foreign `this`.
const baseFetch: AbortableFetch = inTauri
  ? (input, init) => (tauriFetch as typeof fetch)(input, init)
  : (input, init) => fetch(input, init);
const query = ref('');
const search = reactive({ loading: false, error: '', result: null as ReplaySearchResult | null });
let searchSeq = 0;
let searchAbort: AbortController | null = null;
async function runSearch(): Promise<void> {
  cancelReplayLookup();
  const text = query.value.trim();
  // the live league-list refresh gets the raw fetch: its own signal + timer, not this search's (Astra P2-2)
  await showSearch((f) => runReplaySearch(text, settings.coach, f, REPLAY_SEARCH_RESOLVERS, { liveFetch: baseFetch }));
}
/** A league from the pick list (several leagues matched the name). */
async function pickGroup(group: FumbblGroup): Promise<void> {
  cancelReplayLookup();
  const text = search.result?.query ?? group.name;
  await showSearch((f) => searchGroup(group, f, text));
}
/** Owner 10-06: one search at a time - a newer search aborts the older one's requests, and every search settles
 *  within REPLAY_SEARCH_TIMEOUT_MS ("Search timed out") so the button always comes back. */
async function showSearch(run: (f: (input: string) => Promise<Response>) => Promise<ReplaySearchResult>): Promise<void> {
  cancelEnrichment();
  searchAbort?.abort();
  const controller = new AbortController();
  searchAbort = controller;
  const seq = ++searchSeq;
  search.loading = true; search.error = '';
  try {
    const deadline = Date.now() + REPLAY_SEARCH_TIMEOUT_MS;
    const result = await withSearchTimeout(run, baseFetch, undefined, controller);
    if (seq !== searchSeq) return;
    search.result = result;
    if (result.kind === 'league') startEnrichment(seq, deadline);
  } catch (error) {
    if (seq !== searchSeq) return;
    search.result = null;
    liveSetHere(search, 'error', () => error instanceof ReplaySearchTimeout ? error.message : t('replayLauncher.text.couldnTSearchP0', { p0: error instanceof Error ? error.message : String(error) }));
  } finally {
    if (seq === searchSeq) { search.loading = false; searchAbort = null; }
  }
}

// Owner 10-06: league (tournament-schedule) rows carry team names only - each is filled in from /api/match/get
// (coach, race + crest, TV) as it lands, 4 at a time, cached per session, under the search's 15 s abort. A newer
// search or leaving the pane stops it; a failed lookup leaves its row as it is (no error shown).
let enrichAbort: AbortController | null = null;
function cancelEnrichment(): void { enrichAbort?.abort(); enrichAbort = null; }
/** Astra 10-06: enrichment shares the search's 15 s window - it gets only what is left of the search's deadline. */
function startEnrichment(seq: number, deadline: number): void {
  const result = search.result;
  const remaining = deadline - Date.now();
  if (!result || remaining <= 0) return;
  const controller = new AbortController();
  enrichAbort = controller;
  const current = (): boolean => seq === searchSeq && search.result === result && !controller.signal.aborted && !unmounted;
  void withSearchTimeout(
    (f) => enrichLeagueRows(result.rows.slice(), f, (index, row) => { if (current()) result.rows[index] = row; }, () => !current()),
    baseFetch, remaining, controller,
  ).catch(() => { /* timed out / aborted: rows keep what they have */ }).finally(() => { if (enrichAbort === controller) enrichAbort = null; });
}
const rows = computed<ReplayRow[]>(() => search.result?.rows ?? []);
const hideScores = computed(() => settings.replaySearchHideScores);
const resultsTitle = computed(() => {
  const r = search.result;
  if (!r) return t('replayLauncher.resultsTitle.results');
  switch (r.kind) {
    case 'own': return t('replayLauncher.resultsTitle.yourRecentGames');
    case 'coach': return t('replayLauncher.resultsTitle.recentGamesForP0', { p0: r.coach ?? r.query });
    case 'match': return t('replayLauncher.resultsTitle.matchQuery', { query: r.query });
    case 'replay': return t('replayLauncher.resultsTitle.gameQuery', { query: r.query });
    case 'league': return t('replayLauncher.resultsTitle.leagueP0', { p0: r.group?.name ?? r.query });
    default: return t('replayLauncher.resultsTitle.results');
  }
});
const needsOwnCoach = computed(() => search.result?.kind === 'own' && !search.result.coach);
const pickGroups = computed<FumbblGroup[]>(() => (search.result?.kind === 'league-pick' ? search.result.groups ?? [] : []));
/** pick-list names shown more than once (compared like the name match: case- and whitespace-insensitive) carry the
 *  group id as secondary text */
function pickKey(group: FumbblGroup): string { return normalizeQuery(group.name).toLowerCase(); }
const duplicatePickNames = computed(() => {
  const counts = new Map<string, number>();
  for (const g of pickGroups.value) counts.set(pickKey(g), (counts.get(pickKey(g)) ?? 0) + 1);
  return new Set([...counts].filter(([, n]) => n > 1).map(([name]) => name));
});
/** a bare number read as a match or a league: one-line links to the other readings (explicit prefixes) */
const altReadings = computed<{ label: string; query: string }[]>(() => {
  const r = search.result;
  if (!r?.bareId) return [];
  const id = r.bareId;
  const alts = [{ get label() { return t('replayLauncher.altReadings.replayId', { id }); }, query: `replay:${id}` }];
  if (r.kind === 'match') alts.push({ get label() { return t('replayLauncher.altReadings.leagueId', { id }); }, query: `league:${id}` });
  return alts;
});
function searchFor(text: string): void {
  query.value = text;
  void runSearch();
}
const emptyMessage = computed(() => {
  const r = search.result;
  if (!r || rows.value.length || r.kind === 'league-pick') return '';
  if (r.kind === 'none') return t('replayLauncher.emptyMessage.noCoachOrLeague', { query: r.query });
  if (r.kind === 'league') return t('replayLauncher.emptyMessage.noPlayedGamesIn', { p0: r.group?.name ?? r.query });
  return t('replayLauncher.emptyMessage.noGamesFoundFor', { p0: r.query || r.coach });
});

function rowWhen(row: ReplayRow): { rel: string; abs: string } {
  if (!row.when) return { rel: '', abs: '' };
  const date = new Date(row.when.replace(' ', 'T'));
  return { rel: relativeTime(row.when), abs: Number.isNaN(date.valueOf()) ? row.when : date.toLocaleString() };
}
const replayLookupError = ref('');
/** the row whose replay id is being looked up (only that row's Replay is busy) */
const lookupRowKey = ref<string | null>(null);
let lookupAbort: AbortController | null = null;
let replayClickSeq = 0;
let unmounted = false;
/** a newer Replay click, a new search or leaving the pane cancels a pending lookup */
function cancelReplayLookup(): void {
  replayClickSeq += 1;
  lookupAbort?.abort();
  lookupAbort = null;
  lookupRowKey.value = null;
}
async function replayRow(row: ReplayRow): Promise<void> {
  replayLookupError.value = '';
  // Astra P1 (10-06): every click takes a token; a lookup that resolves after a newer click, after the pane is left,
  // or after the session changed (another replay / a game opened meanwhile) is dropped - it never connects.
  cancelReplayLookup();
  const token = replayClickSeq;
  let gameId = row.replayId;
  if (!gameId && row.replayLookup) {
    // League rows whose schedule carried no replay id look it up (/api/match/get) on this click only - with the
    // search's 15 s timeout + abort (Astra 10-06), busy on this row alone.
    const before = sessionSnapshot();
    const controller = new AbortController();
    lookupAbort = controller;
    lookupRowKey.value = row.key;
    let timedOut = false;
    try {
      gameId = await withSearchTimeout((f) => resolveReplayId(row, f), baseFetch, undefined, controller);
    } catch (error) {
      timedOut = error instanceof ReplaySearchTimeout;
      gameId = 0;
    } finally {
      if (token === replayClickSeq) { lookupRowKey.value = null; lookupAbort = null; }
    }
    if (unmounted || token !== replayClickSeq || !sessionIsCurrent(before)) return;
    if (timedOut) { liveSetHere(replayLookupError, 'value', () => t('replayLauncher.text.lookingUpTheReplay', { matchId: row.matchId })); return; }
  }
  if (!gameId) { if (row.replayLookup) liveSetHere(replayLookupError, 'value', () => t('replayLauncher.text.fumbblHasNoReplay', { matchId: row.matchId })); return; }
  sharedReplayFileImporter.invalidate();
  applyServerTarget('fumbbl');
  const target = activeServerTarget();
  localError.value = '';
  detailsRow.value = null;
  void gameStore.connectReplay({ url: target.url, compression: target.compression, coach: settings.coach.trim(), gameId });
}

// ---- Details (PlayView's post-game cache popup). Hide-scores hides the button: the end-of-game pane is the result. ----
const detailsKeys = ref<Set<string>>(new Set());
const detailsRow = ref<ReplayRow | null>(null);
const detailsSnapshot = ref<PostGameSnapshot | null>(null);
const detailsLoading = ref(false);
function detailsKeyFor(row: ReplayRow): string { return postGameKey('fumbbl', row.replayId); }
function hasDetails(row: ReplayRow): boolean { return !!row.replayId && detailsKeys.value.has(detailsKeyFor(row)); }
async function refreshDetailsKeys(): Promise<void> { detailsKeys.value = await postGameSnapshotKeys(); }
async function openDetails(row: ReplayRow): Promise<void> {
  detailsRow.value = row; detailsSnapshot.value = null; detailsLoading.value = true;
  try { detailsSnapshot.value = await loadPostGameSnapshot(detailsKeyFor(row)); } finally { detailsLoading.value = false; }
}
function closeDetails(): void { detailsRow.value = null; detailsSnapshot.value = null; }
function onDetailsKey(event: KeyboardEvent): void { if (event.key === 'Escape') closeDetails(); }
/** Sol 12-02 P2: the viewer's side in a Details snapshot comes from the snapshot's own coaches for EVERY entry (never
 *  from a row's left / right order, which a match-id lookup fills home first): the local FUMBBL coach on the home or
 *  the away team; null when neither. */
function viewerSideOf(snapshot: PostGameSnapshot): 'home' | 'away' | null {
  const me = settings.coach.trim().toLowerCase();
  if (!me) return null;
  const coachOf = (team: unknown) => String((team as { coach?: unknown } | undefined)?.coach ?? '').trim().toLowerCase();
  if (coachOf(snapshot.game?.teamHome) === me) return 'home';
  if (coachOf(snapshot.game?.teamAway) === me) return 'away';
  return null;
}
/** A row as the lists draw it: the viewer's team (else the home team) on the right (replaySearch displayRow). */
function shown(row: ReplayRow) { return displayRow(row, settings.coach, hideScores.value); }

// ---- replay file import (unchanged) ----
const localError = ref('');
const fileInput = ref<HTMLInputElement | null>(null);
const fileLoading = ref(false);
const stopFileBusy = sharedReplayFileImporter.subscribeBusy((busy) => { fileLoading.value = busy; });
interface LauncherSessionSnapshot {
  game: typeof gameStore.game.value;
  sessionKey: string;
  loading: boolean;
  source: typeof gameStore.replay.source;
  sessionState: typeof gameStore.state.sessionState;
  replayActive: boolean;
}
function sessionSnapshot(): LauncherSessionSnapshot {
  return {
    game: gameStore.game.value,
    sessionKey: gameStore.replay.sessionKey,
    loading: gameStore.replay.loading,
    source: gameStore.replay.source,
    sessionState: gameStore.state.sessionState,
    replayActive: gameStore.replay.active,
  };
}
function sessionIsCurrent(snapshot: LauncherSessionSnapshot): boolean {
  const current = sessionSnapshot();
  return current.game === snapshot.game
    && current.sessionKey === snapshot.sessionKey
    && current.loading === snapshot.loading
    && current.source === snapshot.source
    && current.sessionState === snapshot.sessionState
    && current.replayActive === snapshot.replayActive;
}
onBeforeUnmount(() => {
  unmounted = true;
  cancelReplayLookup();
  cancelEnrichment();
  searchSeq += 1;
  searchAbort?.abort();
  stopFileBusy();
  sharedReplayFileImporter.invalidate();
});
function openFilePicker(): void {
  localError.value = '';
  fileInput.value?.click();
}
async function commitOpenedFile(text: string, byteLength: number): Promise<void> {
  if (classifyReplayFileContent(text) === 'json') {
    gameStore.loadReplayFile(text, byteLength);
    return;
  }
  const request = await readJnlpFile({ text: async () => text });
  const result = routeJnlpRequest(request, { sourceName: 'Opened replay file' });
  if (result === 'host-rejected') throw new Error(jnlpEntryError.value);
  if (result === 'invalid' || result === 'blocked') throw new Error(jnlpEntryError.value || 'JNLP could not be used.');
}
async function loadFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  const ticket = sharedReplayFileImporter.begin(sessionSnapshot());
  localError.value = '';
  const result = await sharedReplayFileImporter.load({
    ticket,
    file,
    isCurrent: sessionIsCurrent,
    commit: commitOpenedFile,
  });
  if (result.status === 'session-changed') liveSetHere(localError, 'value', () => t('replayLauncher.text.theReplaySessionChanged'));
  else if (result.status === 'failed') localError.value = result.error.message;
}

// ---- Modern style (owner 11-03, spec-client-restyle-and-team-port lane 3): the same search, rows and actions drawn
// as League Manager panels (Match archive, Results table, Open a file, By game ID, Recently watched). ----
const modern = computed(() => settings.uiStyle === 'modern');
const lmClass = computed(() => lmRootClass(settings.uiStyle));
function rowDate(row: ReplayRow): string {
  if (!row.when) return '';
  const date = new Date(row.when.replace(' ', 'T'));
  return Number.isNaN(date.valueOf()) ? row.when : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}
/** Owner 11-03 (Sol r1): result rows carry the same race tints as the cards (game/teamTone.ts). */
function rowTone(row: ReplayRow): Record<string, string> {
  const d = shown(row); // Sol 12-02 P3: each tint end is the team drawn on that side
  return { '--lm-tone-left': teamTone(d.left), '--lm-tone-right': teamTone(d.right) };
}
/** Owner 11-03: the Competition column only when some row has one (a coach search carries none); the team columns take its room. */
const showCompetition = computed(() => rows.value.some((row) => !!row.division));
/** Owner 12-02 (Yularen's call on Sol 12-02 r2 P3): the team column headings name what is under them in EVERY row -
 *  Opponent / You when the viewer coached a team in every row; Away / Home when every row draws the real away team left
 *  and the real home team right; otherwise the neutral Team / Team (never "Home" over a real away team). */
const teamHeadKeys = computed(() => teamColumnHeads(rows.value.map(shown), settings.coach));
function miniCrest(race: string | undefined, side: 'home' | 'away'): string | null { return race ? teamLogoUrl({ race, side }) : null; }
function miniInitials(name: string | undefined): string {
  const words = (name ?? '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  return words.length === 1 ? words[0]!.slice(0, 2).toUpperCase() : words.slice(0, 2).map((w) => w[0]!.toUpperCase()).join('');
}
/** By game ID: the FFB game id opens the replay at once (the same path as Replay on a bare replay-id row). */
const byIdValue = ref('');
const byIdValid = computed(() => /^\d+$/.test(byIdValue.value.trim()) && Number(byIdValue.value.trim()) > 0);
function openById(): void { if (byIdValid.value) void replayRow(replayIdRow(Number(byIdValue.value.trim()))); }
/** Recently watched: the FUMBBL games this client saw to the end in the last 7 days (the Details cache the pane already
 *  reads; game/postGameCache.ts), newest first. */
const watched = ref<PostGameSummary[]>([]);
async function refreshWatched(): Promise<void> { watched.value = await recentPostGameSummaries('fumbbl', WATCHED_CAP); }
/** Owner 11-03: Recently watched never scrolls - it shows as many entries as fit its panel (newest first), at most
 *  WATCHED_CAP; stacked (small windows, the page scrolls) it shows them all. */
const WATCHED_CAP = 8;
const watchedFit = ref(WATCHED_CAP);
const watchedBody = ref<HTMLElement | null>(null);
/** the last measured height of one Recently watched row (px); 0 until a row has rendered */
let watchedRowHeight = 0;
const watchedShown = computed(() => watched.value.slice(0, watchedFit.value));
function fitWatched(): void {
  const body = watchedBody.value;
  if (!body || typeof window === 'undefined') return;
  if (window.matchMedia?.('(max-width: 1100px), (max-height: 720px)').matches) { watchedFit.value = WATCHED_CAP; return; }
  // Sol r3: measure a rendered row when there is one and keep its height, so a box that shrank to no rows can grow
  // back (with none shown there is nothing left to measure)
  const measured = body.querySelector<HTMLElement>('.lm-list-row')?.getBoundingClientRect().height ?? 0;
  if (measured > 0) watchedRowHeight = measured;
  const rowHeight = watchedRowHeight;
  if (!rowHeight) return;
  const style = getComputedStyle(body);
  const room = body.clientHeight - parseFloat(style.paddingTop || '0') - parseFloat(style.paddingBottom || '0');
  // Sol r2: the rows sit in a flex column with a gap; count it, and allow none (never a partly visible row)
  watchedFit.value = rowsThatFit(room, rowHeight, parseFloat(style.rowGap || '0') || 0, WATCHED_CAP);
}
let watchedResize: ResizeObserver | null = null;
watch(watchedBody, (body) => {
  watchedResize?.disconnect(); watchedResize = null;
  if (body && typeof ResizeObserver !== 'undefined') { watchedResize = new ResizeObserver(() => fitWatched()); watchedResize.observe(body); }
});
watch(watched, () => { void nextTick(fitWatched); });
onBeforeUnmount(() => { watchedResize?.disconnect(); });
function watchedRow(w: PostGameSummary): ReplayRow {
  const id = Number(w.gameId);
  return { ...replayIdRow(id), key: `watched-${id}`, left: { name: w.home.name, coach: w.home.coach, race: w.home.race || undefined, side: 'home' }, right: { name: w.away.name, coach: w.away.coach, race: w.away.race || undefined, side: 'away' } };
}
/** The Details popup's sides (Modern and Retro, every entry): the viewer from the snapshot's coaches (Sol 12-02 P2). */
function lmLocalSide(_row: ReplayRow, snapshot: PostGameSnapshot): 'home' | 'away' | null {
  return viewerSideOf(snapshot);
}
function lmRosterSide(_row: ReplayRow, snapshot: PostGameSnapshot): 'home' | 'away' {
  return viewerSideOf(snapshot) ?? 'home';
}
function watchedSeat(w: PostGameSummary): string {
  return w.seat === 'play' ? t('lmBlades.replay.seatPlayed') : w.seat === 'spectate' ? t('lmBlades.replay.seatSpectated') : t('lmBlades.replay.seatReplayed');
}
watch(modern, (on) => { if (on) void refreshWatched(); }, { immediate: true });

onMounted(() => { void refreshDetailsKeys(); }); // owner 10-06: nothing is searched until the user presses Search (an empty query then = their own recent games)
</script>

<template>
  <!-- Owner 11-03 (lane 3): the Modern Replay blade - Match archive (the one search field) over the Results table, then
       Open a file, By game ID and Recently watched in the right column. Same search, rows and actions as the Retro
       template (v-else, unchanged). FUMBBL only, as before. -->
  <main v-if="modern" :class="[lmClass, 'lm-page', 'lm-replay']" :aria-label="$t('replayLauncher.replays')" data-testid="lm-replay">
    <div class="lm-col">
      <section class="lm-panel" aria-labelledby="lm-search-h" data-testid="replay-search">
        <header class="hm-band"><h2 id="lm-search-h">{{ $t('replayLauncher.matchArchive') }}</h2><span class="hm-cap">{{ $t('lmBlades.replay.searchFumbbl') }}</span></header>
        <form class="lm-body" role="search" @submit.prevent="runSearch">
          <label class="sf-k" for="lm-replay-q">{{ $t('replayLauncher.replayPanel.coachLeagueOrGame') }}</label>
          <div class="lm-row">
            <input id="lm-replay-q" v-model="query" class="sf-input" data-tour="replay-search" type="search" autocomplete="off" spellcheck="false" :placeholder="$t('replayLauncher.replayPanel.coachLeagueOrGame')" />
            <button class="sf-btn primary big" type="submit" :aria-busy="search.loading">{{ search.loading ? $t('replayLauncher.replayPanel.searching') : $t('replayLauncher.replayPanel.search') }}</button>
          </div>
          <div class="lm-row wrap">
            <span class="lm-muted">{{ $t('replayLauncher.searchAFumbblCoach') }}</span>
            <span class="lm-spacer"></span>
            <label class="sf-check" data-tour="replay-hide-scores"><input v-model="settings.replaySearchHideScores" type="checkbox" /> {{ $t('replayLauncher.replayPanel.hideScoresAndOutcomes') }}</label>
          </div>
          <div aria-live="polite">
            <p v-if="search.loading" class="lm-muted">{{ $t('replayLauncher.replayPanel.searching') }}</p>
            <p v-else-if="search.error" class="sf-error">{{ search.error }}</p>
            <p v-else-if="needsOwnCoach" class="lm-muted">{{ $t('replayLauncher.replayPanel.setYourFumbblCoach') }}</p>
            <p v-else-if="!search.result" class="lm-muted">{{ $t('replayLauncher.replayPanel.searchACoachLeague') }}</p>
            <p v-else-if="emptyMessage" class="lm-muted">{{ emptyMessage }}</p>
            <p v-if="!search.loading && searchNoticeText(search.result)" class="lm-muted" role="status">{{ searchNoticeText(search.result) }}</p>
            <p v-if="!search.loading && search.result?.teamCap" class="lm-muted">{{ recentTeamCapNote(search.result.teamCap) }}</p>
            <p v-if="!search.loading && altReadings.length" class="lm-muted">
              {{ $t('replayLauncher.replayPanel.lookingFor') }}
              <template v-for="(alt, i) in altReadings" :key="alt.query"><template v-if="i">{{ $t('replayLauncher.replayPanel.or') }}</template><button class="lm-link" type="button" @click="searchFor(alt.query)">{{ alt.label }}</button></template>
              {{ $t('replayLauncher.replayPanel.instead') }}
            </p>
          </div>
        </form>
      </section>

      <section class="lm-panel lm-grow" aria-labelledby="lm-results-h" data-testid="replay-results">
        <header class="hm-band">
          <h2 id="lm-results-h">{{ pickGroups.length ? $t('replayLauncher.replayPanel.leaguesMatchingQuery', { query: search.result?.query }) : resultsTitle }}</h2>
          <span class="hm-cap">{{ pickGroups.length ? pickGroups.length : $t('lmBlades.play.gamesCount', { n: rows.length }) }}</span>
        </header>
        <div v-if="pickGroups.length" class="lm-body lm-scroll" data-testid="replay-league-pick">
          <button v-for="group in pickGroups" :key="group.id" class="sf-btn" type="button" :disabled="search.loading" :title="$t('replayLauncher.replayPanel.leagueId', { id: group.id })" @click="pickGroup(group)">
            {{ group.name }}<small v-if="duplicatePickNames.has(group.name.toLowerCase())">&nbsp;#{{ group.id }}</small>
          </button>
        </div>
        <div v-else-if="rows.length" class="lm-table-wrap" :aria-busy="search.loading">
          <table class="lm-table">
            <thead>
              <tr>
                <th scope="col" class="lm-col-date">{{ $t('lmBlades.replay.date') }}</th>
                <!-- Owner 12-02 ("Right side becomes the default Home position"; Sol 12-02): the viewer's team (else the
                     home team) on the right; the score reads left - right (replaySearch displayRow). -->
                <th scope="col">{{ $t(teamHeadKeys[0]) }}</th>
                <th scope="col" class="lm-num lm-col-score">{{ $t('lmBlades.score') }}</th>
                <th scope="col">{{ $t(teamHeadKeys[1]) }}</th>
                <th v-if="showCompetition" scope="col" class="lm-col-comp">{{ $t('lmBlades.replay.competition') }}</th>
                <th scope="col" class="lm-col-act"><span class="visually-hidden">{{ $t('lmBlades.replay.actions') }}</span></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in rows" :key="row.key" class="lm-tinted-row" :data-kind="search.result?.kind" :style="rowTone(row)">
                <td class="lm-date" :title="rowWhen(row).abs">{{ rowDate(row) }}</td>
                <td><span v-if="shown(row).left" class="lm-team-cell"><img v-if="miniCrest(shown(row).left!.race, shown(row).left!.side ?? 'away')" class="lm-mini" :src="miniCrest(shown(row).left!.race, shown(row).left!.side ?? 'away')!" alt="" /><span v-else class="lm-mini" aria-hidden="true">{{ miniInitials(shown(row).left!.name) }}</span><span class="lm-team-text"><span class="lm-team-name" :title="shown(row).left!.name">{{ shown(row).left!.name }}</span><span v-if="shown(row).left!.coach" class="lm-team-coach">{{ shown(row).left!.coach }}</span></span></span><span v-else class="lm-muted">—</span></td>
                <td class="lm-num">
                  <span v-if="shown(row).score" class="lm-small-score">{{ shown(row).score!.left }}<span class="lm-dash" aria-hidden="true">&ndash;</span>{{ shown(row).score!.right }}</span>
                  <span v-else class="lm-small-score" data-hidden="true">{{ row.score ? '?–?' : $t('lmBlades.vs') }}</span>
                </td>
                <td><span class="lm-team-cell"><img v-if="miniCrest(shown(row).right.race, shown(row).right.side ?? 'home')" class="lm-mini" :src="miniCrest(shown(row).right.race, shown(row).right.side ?? 'home')!" alt="" /><span v-else class="lm-mini" aria-hidden="true">{{ miniInitials(shown(row).right.name) }}</span><span class="lm-team-text"><span class="lm-team-name" :title="shown(row).right.name">{{ shown(row).right.name }}</span><span v-if="shown(row).right.coach" class="lm-team-coach">{{ shown(row).right.coach }}</span></span></span></td>
                <td v-if="showCompetition"><span v-if="row.division" class="sf-chip lm-chip-clip" data-tone="info" :title="row.division">{{ row.division }}</span></td>
                <td class="lm-end">
                  <span class="lm-actions">
                    <button v-if="hasDetails(row) && !hideScores" class="sf-btn small" type="button" :title="$t('replayLauncher.replayPanel.endOfGameDetails', { replayId: row.replayId })" @click="openDetails(row)">{{ $t('replayLauncher.replayPanel.details') }}</button>
                    <button class="sf-btn small primary" type="button" :disabled="gameStore.replay.loading || lookupRowKey === row.key || (!row.replayId && !row.replayLookup)"
                      :title="row.replayId ? $t('replayLauncher.replayPanel.replayGameReplayid', { replayId: row.replayId }) : row.replayLookup ? $t('replayLauncher.replayPanel.replayMatchMatchid', { matchId: row.matchId }) : $t('replayLauncher.replayPanel.fumbblHasNoReplay')" @click="replayRow(row)">{{ $t('lmBlades.spectate.watch') }}</button>
                  </span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="lm-body"><p class="lm-empty">{{ $t('lmBlades.replay.noResultsYet') }}</p></div>
      </section>
    </div>

    <aside class="lm-col">
      <section class="lm-panel" aria-labelledby="lm-file-h">
        <header class="hm-band"><h2 id="lm-file-h">{{ $t('replayLauncher.replayPanel.openAReplayFile') }}</h2><span class="hm-cap">{{ $t('lmBlades.replay.local') }}</span></header>
        <div class="lm-body">
          <button class="sf-btn primary big" type="button" :disabled="fileLoading || gameStore.replay.loading" :aria-busy="fileLoading" @click="openFilePicker">{{ fileLoading ? $t('replayLauncher.replayPanel.reading') : $t('replayLauncher.replayPanel.openFumbblReplay') }}</button>
          <p class="lm-muted">{{ $t('replayLauncher.replayPanel.openAFumbblReplay') }}</p>
        </div>
      </section>

      <section class="lm-panel" aria-labelledby="lm-byid-h">
        <header class="hm-band"><h2 id="lm-byid-h">{{ $t('lmBlades.replay.byGameId') }}</h2></header>
        <form class="lm-body" @submit.prevent="openById">
          <div class="lm-row">
            <label class="visually-hidden" for="lm-replay-id">{{ $t('lmBlades.gameId') }}</label>
            <input id="lm-replay-id" v-model="byIdValue" class="sf-input" type="text" inputmode="numeric" autocomplete="off" :placeholder="$t('lmBlades.gameId')" />
            <button class="sf-btn" type="submit" :disabled="!byIdValid || gameStore.replay.loading">{{ $t('lmBlades.replay.open') }}</button>
          </div>
          <p class="lm-muted">{{ $t('lmBlades.replay.byGameIdHelp') }}</p>
        </form>
      </section>

      <section class="lm-panel lm-grow" aria-labelledby="lm-watched-h" data-testid="lm-recently-watched">
        <header class="hm-band"><h2 id="lm-watched-h">{{ $t('lmBlades.replay.recentlyWatched') }}</h2><span class="hm-cap">{{ watchedShown.length }}</span></header>
        <div ref="watchedBody" class="lm-body lm-fill">
          <p v-if="!watched.length" class="lm-empty">{{ $t('lmBlades.replay.nothingWatched') }}</p>
          <div v-for="w in watchedShown" :key="w.key" class="lm-list-row">
            <div>
              <strong>{{ $t('lmBlades.teamVsTeam', { home: w.home.name || '—', away: w.away.name || '—' }) }}</strong>
              <span class="lm-muted">{{ watchedSeat(w) }} · {{ relativeTime(new Date(w.savedAt).toISOString()) }}</span>
            </div>
            <button v-if="!hideScores" class="sf-btn small" type="button" @click="openDetails(watchedRow(w))">{{ $t('replayLauncher.replayPanel.details') }}</button>
            <button class="sf-btn small primary" type="button" :disabled="gameStore.replay.loading" @click="replayRow(watchedRow(w))">{{ $t('lmBlades.spectate.watch') }}</button>
          </div>
        </div>
      </section>
      <p v-if="gameStore.replay.error || localError || replayLookupError" class="sf-error" role="alert" aria-live="assertive">{{ gameStore.replay.error || localError || replayLookupError }}</p>
    </aside>
    <input ref="fileInput" type="file" hidden tabindex="-1" aria-hidden="true"
      accept="application/json,application/x-java-jnlp-file,text/xml,.json,.ffbreplay,.jnlp" @change="loadFile" />
    <div v-if="detailsRow && !hideScores" class="details-modal" role="dialog" aria-modal="true" :aria-label="$t('replayLauncher.detailsModal.detailsNameVsP1', { name: detailsRow.left.name, p1: detailsRow.right?.name ?? '' })" tabindex="-1" @click.self="closeDetails" @keydown="onDetailsKey">
      <div class="details-card lm-panel">
        <header class="hm-band">
          <h2>{{ $t('replayLauncher.replayPanel.details') }}</h2>
          <span class="hm-cap">{{ $t('lmBlades.teamVsTeam', { home: detailsRow.left.name, away: detailsRow.right?.name ?? '' }) }}</span>
          <button class="sf-btn small" type="button" :aria-label="$t('replayLauncher.detailsModal.closeDetails')" @click="closeDetails">&#x2715;</button>
        </header>
        <!-- Owner 11-04: the end-of-game pane here takes the selected IN-GAME style (Settings > In-game style), exactly
             as in a live game: Modern puts the game view's .sf-lm.lm-game root on it, Retro adds nothing. -->
        <div class="details-body" :class="lmGameRootClass(settings)">
          <p v-if="detailsLoading" class="lm-empty">{{ $t('replayLauncher.detailsModal.loading') }}</p>
          <PostGamePanel v-else-if="detailsSnapshot" :snapshot="detailsSnapshot" embedded :default-roster-side="lmRosterSide(detailsRow, detailsSnapshot)" :local-side="lmLocalSide(detailsRow, detailsSnapshot)" :skill-mode="settings.skillDisplay === 'markings' ? 'markings' : 'icons'" />
          <p v-else class="lm-empty">{{ $t('replayLauncher.detailsModal.noDetailsStoredFor') }}</p>
        </div>
        <footer class="details-foot">
          <button class="sf-btn primary" type="button" :disabled="gameStore.replay.loading" @click="replayRow(detailsRow)">{{ $t('replayLauncher.replayPanel.replay') }}</button>
        </footer>
      </div>
    </div>
  </main>
  <section v-else class="replay-launcher" :style="paneTheme" data-scheme="fumbbl">
    <div class="replay-console">
      <header class="replay-heading">
        <div>
          <span class="replay-kicker">{{ $t('replayLauncher.matchArchive') }}</span>
          <h1>{{ $t('replayLauncher.replays') }}</h1>
          <p>{{ $t('replayLauncher.searchAFumbblCoach') }}</p>
        </div>
      </header>

      <section class="replay-panel search-panel" aria-labelledby="replay-search-title" data-testid="replay-search">
        <h2 id="replay-search-title" class="visually-hidden">{{ $t('replayLauncher.replayPanel.searchReplays') }}</h2>
        <form class="search-row" role="search" @submit.prevent="runSearch">
          <input
            v-model="query"
            class="search-input"
            data-tour="replay-search"
            type="search"
            autocomplete="off"
            spellcheck="false"
            :placeholder="$t('replayLauncher.replayPanel.coachLeagueOrGame')"
            :aria-label="$t('replayLauncher.replayPanel.coachLeagueOrGame')"
          />
          <!-- enabled while a search runs: a new search supersedes (aborts) the running one -->
          <button class="bevel search-button" type="submit" :aria-busy="search.loading"><DisplayCaps :text="search.loading ? $t('replayLauncher.replayPanel.searching') : $t('replayLauncher.replayPanel.search')" /></button>
          <label class="hide-scores" data-tour="replay-hide-scores">
            <input v-model="settings.replaySearchHideScores" type="checkbox" />
            <span>{{ $t('replayLauncher.replayPanel.hideScoresAndOutcomes') }}</span>
          </label>
        </form>
        <div class="search-progress" :class="{ active: search.loading }" aria-hidden="true"><div class="search-progress-bar"></div></div>
        <div class="search-state" aria-live="polite">
          <p v-if="search.loading" class="note state-line"><span class="status-light loading" aria-hidden="true"></span>{{ $t('replayLauncher.replayPanel.searching') }}</p>
          <p v-else-if="search.error" class="error">{{ search.error }}</p>
          <p v-else-if="needsOwnCoach" class="note">{{ $t('replayLauncher.replayPanel.setYourFumbblCoach') }}</p>
          <p v-else-if="!search.result" class="note idle-note">{{ $t('replayLauncher.replayPanel.searchACoachLeague') }}</p>
          <p v-else-if="emptyMessage" class="note">{{ emptyMessage }}</p>
          <p v-if="!search.loading && searchNoticeText(search.result)" class="note search-notice" role="status">{{ searchNoticeText(search.result) }}</p>
          <p v-if="!search.loading && search.result?.teamCap" class="note team-cap-note">{{ recentTeamCapNote(search.result.teamCap) }}</p>
          <p v-if="!search.loading && altReadings.length" class="note alt-readings">
            {{ $t('replayLauncher.replayPanel.lookingFor') }}
            <template v-for="(alt, i) in altReadings" :key="alt.query"><template v-if="i">{{ $t('replayLauncher.replayPanel.or') }}</template><button class="link" type="button" @click="searchFor(alt.query)">{{ alt.label }}</button></template>
            {{ $t('replayLauncher.replayPanel.instead') }}
          </p>
        </div>
      </section>

      <section v-if="pickGroups.length" class="replay-panel results-panel" aria-labelledby="replay-pick-title" data-testid="replay-league-pick">
        <h2 id="replay-pick-title" class="results-title">{{ $t('replayLauncher.replayPanel.leaguesMatchingQuery', { query: search.result?.query }) }} <span class="count">{{ pickGroups.length }}</span></h2>
        <ul class="league-pick">
          <li v-for="group in pickGroups" :key="group.id">
            <button class="plain league-pick-button" type="button" :disabled="search.loading" :title="$t('replayLauncher.replayPanel.leagueId', { id: group.id })" @click="pickGroup(group)">
              {{ group.name }}<small v-if="duplicatePickNames.has(group.name.toLowerCase())" class="pick-id"> #{{ group.id }}</small>
            </button>
          </li>
        </ul>
      </section>

      <section v-if="rows.length" class="replay-panel results-panel" aria-labelledby="replay-results-title" data-testid="replay-results">
        <h2 id="replay-results-title" class="results-title">{{ resultsTitle }} <span class="count">{{ rows.length }}</span></h2>
        <div class="results-list" :class="{ 'results-stale': search.loading }">
          <MatchRow
            v-for="row in rows"
            :key="row.key"
            class="search-row-item"
            :data-kind="search.result?.kind"
            :left="shown(row).left"
            :right="shown(row).right"
            :score="shown(row).score"
            :result="shown(row).result"
          >
            <template #actions>
              <div class="row-actions">
                <button v-if="hasDetails(row) && !hideScores" class="bevel resume-button details-button" type="button"
                  :title="$t('replayLauncher.replayPanel.endOfGameDetails', { replayId: row.replayId })" @click="openDetails(row)"><DisplayCaps :text="$t('replayLauncher.replayPanel.details')" /></button>
                <button class="bevel resume-button row-replay-button" type="button" :disabled="gameStore.replay.loading || lookupRowKey === row.key || (!row.replayId && !row.replayLookup)"
                  :title="row.replayId ? $t('replayLauncher.replayPanel.replayGameReplayid', { replayId: row.replayId }) : row.replayLookup ? $t('replayLauncher.replayPanel.replayMatchMatchid', { matchId: row.matchId }) : $t('replayLauncher.replayPanel.fumbblHasNoReplay')" @click="replayRow(row)"><DisplayCaps :text="$t('replayLauncher.replayPanel.replay')" /></button>
                <span v-if="row.when" class="row-when" :title="rowWhen(row).abs">{{ rowWhen(row).rel }}</span>
                <span v-if="row.division" class="row-division">{{ row.division }}</span>
              </div>
            </template>
          </MatchRow>
        </div>
      </section>

      <section class="replay-panel file-panel" aria-labelledby="file-replay-title">
        <div class="file-well">
          <span class="logo-plate fumbbl-plate"><img :src="fumbblLogoUrl" :alt="$t('replayLauncher.replayPanel.fumbbl')" /></span>
          <div class="file-text">
            <h2 id="file-replay-title">{{ $t('replayLauncher.replayPanel.openAReplayFile') }}</h2>
            <p class="file-copy">{{ $t('replayLauncher.replayPanel.openAFumbblReplay') }}</p>
          </div>
          <button class="file-button fumbbl-open" type="button" :disabled="fileLoading || gameStore.replay.loading"
            :aria-busy="fileLoading" @click="openFilePicker">
            <span aria-hidden="true">▣</span>
            <span><DisplayCaps :text="fileLoading ? $t('replayLauncher.replayPanel.reading') : $t('replayLauncher.replayPanel.openFumbblReplay')" /></span>
          </button>
        </div>
      </section>
      <input ref="fileInput" type="file" hidden tabindex="-1" aria-hidden="true"
        accept="application/json,application/x-java-jnlp-file,text/xml,.json,.ffbreplay,.jnlp" @change="loadFile" />
      <p v-if="gameStore.replay.error || localError || replayLookupError" class="error" role="alert" aria-live="assertive">{{ gameStore.replay.error || localError || replayLookupError }}</p>
    </div>

    <!-- Details popup (PlayView's): the cached end-of-game pane. Never reachable while scores are hidden. -->
    <div v-if="detailsRow && !hideScores" class="details-modal" role="dialog" aria-modal="true" :aria-label="$t('replayLauncher.detailsModal.detailsNameVsP1', { name: detailsRow.left.name, p1: detailsRow.right?.name ?? '' })" tabindex="-1" @click.self="closeDetails" @keydown="onDetailsKey">
      <div class="details-card">
        <header class="details-head">
          <span class="details-title">{{ detailsRow.left.name }} <span class="vs">vs</span> {{ detailsRow.right?.name ?? '' }}</span>
          <small class="details-when">{{ rowWhen(detailsRow).rel }}<template v-if="detailsRow.matchId"> {{ $t('replayLauncher.detailsModal.matchMatchid', { matchId: detailsRow.matchId }) }}</template></small>
          <button class="details-close" type="button" :aria-label="$t('replayLauncher.detailsModal.closeDetails')" @click="closeDetails">&#x2715;</button>
        </header>
        <!-- Owner 11-04: the end-of-game pane here takes the selected IN-GAME style (Settings > In-game style), exactly
             as in a live game: Modern puts the game view's .sf-lm.lm-game root on it, Retro adds nothing. -->
        <div class="details-body" :class="lmGameRootClass(settings)">
          <p v-if="detailsLoading" class="note">{{ $t('replayLauncher.detailsModal.loading') }}</p>
          <PostGamePanel v-else-if="detailsSnapshot" :snapshot="detailsSnapshot" embedded :default-roster-side="lmRosterSide(detailsRow, detailsSnapshot)" :local-side="lmLocalSide(detailsRow, detailsSnapshot)" :skill-mode="settings.skillDisplay === 'markings' ? 'markings' : 'icons'" />
          <div v-else class="details-missing">
            <p class="note">{{ $t('replayLauncher.detailsModal.noDetailsStoredFor') }}</p>
            <small>{{ $t('replayLauncher.detailsModal.detailsAreKeptFor') }}</small>
          </div>
        </div>
        <footer class="details-foot">
          <button class="bevel replay-button" type="button" :disabled="gameStore.replay.loading" @click="replayRow(detailsRow)"><DisplayCaps :text="$t('replayLauncher.detailsModal.replay')" /></button>
        </footer>
      </div>
    </div>
  </section>
</template>

<style scoped>
/* Owner 10-06: the FUMBBL scheme - the --ui-* / --pb-* tokens are set on the root by paneTheme (script). Card and
   row language follows the Play blade (PlayView): old-lace cards on eggshell, forest text, carmine bevel actions. */
.replay-launcher {
  box-sizing: border-box;
  min-height: calc(100vh - 95px);
  display: flex;
  flex: 1;
  justify-content: center;
  width: 100%;
  padding: clamp(18px, 2vw, 34px);
  color: var(--pb-text);
  background: var(--ui-eggshell);
}
.replay-console {
  box-sizing: border-box;
  width: var(--console-column-width, min(2200px, 94vw));
  display: flex;
  flex-direction: column;
  gap: clamp(14px, 1.4vw, 22px);
}
.replay-heading {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 20px;
  padding: 2px 2px 14px;
  border-bottom: 3px solid var(--ui-primary);
}
.replay-kicker {
  display: block;
  color: var(--pb-carmine);
  font-size: max(var(--ui-min-text-size, 12px), 10px);
  font-weight: 700;
  letter-spacing: .18em;
  text-transform: uppercase;
}
h1, h2, p { margin: 0; }
h1 { margin-top: 3px; color: var(--pb-text); font-family: var(--font-display); font-size: 40px; font-weight: 800; letter-spacing: .04em; line-height: 1; text-transform: uppercase; }
.replay-heading p { margin-top: 5px; color: var(--pb-muted); font-size: max(var(--ui-min-text-size, 12px), 13px); line-height: 1.45; }
.replay-panel { box-sizing: border-box; min-width: 0; border: 1px solid var(--pb-text); border-radius: 6px; background: var(--ui-old-lace); box-shadow: 0 4px 14px color-mix(in srgb, var(--pb-text) 18%, transparent); }
.search-panel { display: grid; gap: 10px; padding: 16px 20px; }
.search-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.search-input {
  flex: 1 1 320px;
  min-width: 0;
  padding: 12px 14px;
  border: 1px solid var(--pb-text);
  border-radius: 2px;
  color: var(--pb-text);
  background: var(--ui-old-lace);
  font-size: max(var(--ui-min-primary-text-size, 16px), 18px);
}
.search-input:focus { outline: 2px solid var(--pb-carmine); outline-offset: 1px; }
.hide-scores { display: inline-flex; align-items: center; gap: 8px; color: var(--pb-text); font-size: max(var(--ui-min-text-size, 12px), 15px); white-space: nowrap; cursor: pointer; }
.hide-scores input { width: 18px; height: 18px; accent-color: var(--ui-primary); }
.search-state:empty { display: none; }
.link { padding: 0; color: var(--pb-carmine); border: 0; background: none; font: inherit; text-decoration: underline; cursor: pointer; }
.pick-id { color: var(--pb-muted); font-size: 12px; letter-spacing: 0; }
.league-pick { display: flex; flex-wrap: wrap; gap: 8px; margin: 0; padding: 0; list-style: none; }
.plain { padding: 8px 14px; color: var(--pb-text); border: 1px solid color-mix(in srgb, var(--pb-text) 30%, transparent); border-radius: 6px; background: var(--ui-old-lace);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .9), inset 0 -3px 0 rgba(26, 64, 28, .12), 0 2px 5px rgba(26, 64, 28, .2);
  font-family: var(--font-display); font-size: 15px; font-weight: 800; letter-spacing: .06em; cursor: pointer; }
.plain:hover:not(:disabled) { border-color: var(--pb-carmine); color: var(--pb-carmine); }
.plain:disabled { opacity: .45; cursor: default; }
.results-panel { display: flex; flex-direction: column; gap: 10px; padding: 18px 22px; }
.results-title { display: flex; align-items: center; gap: 10px; color: var(--pb-carmine); font-family: var(--font-display); font-size: 24px; font-weight: 800; letter-spacing: .04em; text-transform: uppercase; }
.count { padding: 2px 10px; border-radius: 999px; color: var(--pb-text); background: color-mix(in srgb, var(--pb-text) 14%, transparent); font-size: 14px; }
.results-list { display: grid; align-content: start; gap: 10px; max-height: min(64vh, 1200px); overflow-y: auto; scrollbar-gutter: stable both-edges; }
.bevel {
  padding: 12px 26px;
  border: 2px outset color-mix(in srgb, var(--pb-carmine) 70%, white);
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
.search-button { font-size: 20px; padding: 11px 22px; }
.resume-button { font-size: 22px; padding: 10px 22px; white-space: nowrap; }
.row-division { color: var(--pb-muted); font-size: 14px; letter-spacing: .06em; text-align: center; text-transform: uppercase; white-space: nowrap; }
button { font: inherit; }
.file-button {
  color: var(--ui-text);
  border: 2px outset color-mix(in srgb, var(--ui-text) 24%, var(--ui-surface-2));
  border-radius: 5px;
  background: linear-gradient(180deg, var(--ui-surface-2), var(--ui-surface));
  cursor: pointer;
}
.file-button:hover:not(:disabled) { border-color: var(--ui-accent); filter: brightness(1.14); }
.file-button:active:not(:disabled) { border-style: inset; transform: translateY(1px); }
.file-button:disabled { opacity: .45; cursor: wait; }
.file-button:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: 2px; box-shadow: 0 0 0 4px var(--ui-focus-halo); }
.error { color: var(--ui-danger); font-size: max(var(--ui-min-text-size, 12px), 13px); line-height: 1.45; }
.note { color: var(--pb-muted); font-size: max(var(--ui-min-text-size, 12px), 14px); line-height: 1.45; }
.state-line { display: flex; align-items: center; gap: 7px; }
.status-light { width: 7px; height: 7px; border-radius: 50%; background: var(--ui-success); box-shadow: 0 0 7px var(--ui-success); }
.status-light.loading { animation: replay-pulse 1.2s ease-in-out infinite; }
/* Owner 10-06: an unmistakable "refreshing" bar under the search field while a search runs; results dim until the new set lands. */
.search-progress { height: 4px; border-radius: 2px; background: color-mix(in srgb, var(--pb-carmine, #790004) 18%, transparent); overflow: hidden; opacity: 0; transition: opacity .15s; }
.search-progress.active { opacity: 1; }
.search-progress-bar { width: 38%; height: 100%; border-radius: 2px; background: var(--pb-carmine, #790004); transform: translateX(-120%); }
.search-progress.active .search-progress-bar { animation: replay-search-sweep 1.1s ease-in-out infinite; }
@keyframes replay-search-sweep { 0% { transform: translateX(-120%); } 100% { transform: translateX(320%); } }
.results-list.results-stale { opacity: .45; filter: saturate(.6); transition: opacity .2s; pointer-events: none; }
@media (prefers-reduced-motion: reduce) { .search-progress.active .search-progress-bar { animation: none; width: 100%; transform: none; opacity: .7; } }
.file-well { display: flex; align-items: center; gap: 18px; flex-wrap: wrap; padding: 14px 20px; }
.file-text { flex: 1 1 260px; display: grid; gap: 4px; }
.file-text h2 { color: var(--pb-text); font-size: max(var(--ui-min-primary-text-size, 16px), 16px); font-weight: 600; letter-spacing: .04em; }
.file-copy { color: var(--pb-muted); font-size: max(var(--ui-min-text-size, 12px), 12px); line-height: 1.5; }
.fumbbl-open { display: flex; align-items: center; justify-content: center; gap: 9px; padding: 10px 14px; color: var(--ui-text-on-primary); border-color: var(--ui-primary); background: var(--ui-primary); font-size: max(var(--ui-min-text-size, 12px), 12px); font-weight: 700; letter-spacing: .045em; }
.fumbbl-open:hover:not(:disabled) { border-color: var(--ui-accent); background: var(--ui-active); }
.logo-plate { display: grid; place-items: center; min-width: 0; padding: 10px; border: 2px outset color-mix(in srgb, var(--ui-forest) 45%, var(--ui-old-lace)); border-radius: 6px; }
.logo-plate img { display: block; max-width: 160px; max-height: 44px; object-fit: contain; }
.fumbbl-plate { background: var(--ui-eggshell); }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
/* Details popup (PlayView's) */
.details-modal { position: fixed; inset: 0; z-index: 200; display: flex; align-items: center; justify-content: center; padding: 3vh 3vw; background: #05070cc8; backdrop-filter: blur(2px); }
.details-card { display: flex; flex-direction: column; width: min(1100px, 94vw); max-height: 92vh; border: 1px solid var(--pb-text); border-radius: 8px; background: var(--ui-old-lace); color: var(--pb-text); box-shadow: 0 20px 60px #000c; overflow: hidden; }
.details-head { display: flex; align-items: center; gap: 14px; padding: 12px 18px; border-bottom: 1px solid var(--pb-line); }
.details-title { color: var(--pb-text); font-size: 22px; font-weight: 500; min-width: 0; overflow-wrap: break-word; }
.details-title .vs { color: var(--pb-muted); }
.details-when { color: var(--pb-muted); font-size: 14px; white-space: nowrap; }
.details-close { margin-left: auto; width: 34px; height: 34px; border: 1px solid var(--pb-text); border-radius: 6px; color: var(--pb-text); background: var(--ui-eggshell); font-size: 16px; cursor: pointer; }
.details-close:hover { border-color: var(--pb-carmine); color: #fff; background: var(--pb-carmine); }
.details-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 14px 18px; }
.details-missing { display: grid; gap: 6px; justify-items: center; padding: 40px 0; color: var(--pb-muted); text-align: center; }
.details-foot { display: flex; justify-content: flex-end; gap: 12px; padding: 12px 18px; border-top: 1px solid var(--pb-line); }
@keyframes replay-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .25; } }
@media (max-width: 1500px) {
  .resume-button { font-size: 20px; padding: 10px 12px; }
}
@media (max-width: 640px) {
  .replay-launcher { padding: 12px; }
  h1 { font-size: 32px; }
  .replay-heading { align-items: flex-start; }
  .replay-heading p { display: none; }
  .bevel { font-size: 18px; padding: 10px 18px; }
}
</style>
