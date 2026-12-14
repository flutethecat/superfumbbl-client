<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import DisplayCaps from '../../components/DisplayCaps.vue';
import LiveGamesFilter, { type FilterCategory } from '../../components/LiveGamesFilter.vue';
import { forkFeaturesEnabled } from '../../game/forkAccess'; // owner 10-31: runtime fork gate (public: --fork-server)
import fumbblLogoUrl from '../../assets/resources/fumbbl-logo.png';
import superFumbblLogoUrl from '../../assets/resources/super-fumbbl-logo.png';
import { FUMBBL_SITE, applyServerTarget, settings } from '../../game/settings';
import { lmRootClass } from '../../game/lmTheme';
import { gameClockLabel } from '../../game/gameClock';
import { botGet } from '../../game/forkChallenge';
import { deriveForkGameRows, routeForkSpectate, type ForkGameRow } from '../../game/forkGames';
import {
  DEFAULT_SORT, LIVE_PANES, PANE_CATEGORIES, applyFilters, categoryOptions, competitionKeyOf, competitionLabel, emptyFilters, filterCount,
  liveMatchesFrom, nextSort, paneOf, searchMatches, sortMatches, toggleValue, typeOf,
  type LiveCategory, type LiveMatch, type LivePane, type LiveSort, type LiveSortColumn, type LiveType,
} from '../../game/liveGames';
import { competitionNameCache as competitionNames, liveHideScores as hideScores, livePaneState as paneState, resolveCompetitionNames } from '../../game/liveGamesState';
import { teamLogoUrl } from '../../game/teamLogos';
import { $t, t, terms, useLiveSet } from '../../i18n';
/** i18n live-switch registrations owned by this component (released on unmount; src/i18n LIVE-SWITCH POLICY). */
const liveSetHere = useLiveSet();

/** A /api/match/current row (`tv` rides it as a string of gold pieces, e.g. "1490000"; tournaments carry ids only). */
type BrowserMatch = LiveMatch;

const emit = defineEmits<{
  spectate: [id: number];
}>();
/** Owner 10-06: the client walkthrough is on this blade - show an example row when there is no live game to point at. */
const props = defineProps<{ tourExample?: boolean }>();

const browserMatches = ref<BrowserMatch[]>([]);
/** i18n (Astra r1 #3): the list status is a DISCRIMINATOR; its text is derived at render, so a poll can compare it
 *  in any locale and a language switch re-renders it. */
type BrowserListStatus = { kind: 'none' } | { kind: 'loading' } | { kind: 'empty' } | { kind: 'local' } | { kind: 'error'; detail: string };
const browserListStatus = ref<BrowserListStatus>({ kind: 'none' });
const browserStatus = computed(() => {
  const s = browserListStatus.value;
  switch (s.kind) {
    case 'loading': return t('spectateBrowser.text.loadingLiveGames');
    case 'empty': return t('spectateBrowser.text.noLiveGamesRight');
    case 'local': return t('hud.text.theLocalSuperFumbbl');
    case 'error': return t('spectateBrowser.text.failedToLoadP0', { p0: s.detail });
    default: return '';
  }
});
const search = ref('');
const browserPolling = ref(false);
const forkGames = ref<ForkGameRow[]>([]);
const forkStatus = ref('');
const forkPolling = ref(false);

// Owner ruling (08-18): the Spectate blade owns ITS OWN section selection, decoupled from the
// global settings.activeServerTarget (which the header/Play blade drive independently) — App.vue
// only mounts this component when there's no live game connection (SpectateView takes over once
// gameStore.game is set), so a fresh mount can always default to 'fumbbl' with no risk of yanking
// an active fork spectate session out from under the user.
const spectateSection = ref<'fumbbl' | 'fork'>('fumbbl');

const BROWSER_POLL_MS = 30000;
const BROWSER_POLL_MAX_MS = 300000;
const FORK_POLL_MS = 15000;
let browserPollTimer: ReturnType<typeof setInterval> | null = null;
let browserPollStopTimer: ReturnType<typeof setTimeout> | null = null;
let forkPollTimer: ReturnType<typeof setInterval> | null = null;

/** Owner ruling (08-18): a Spectate click applies the fumbbl target itself, regardless of the
 *  global settings.activeServerTarget — App.vue's openSpectateGame connects with settings.url as-is,
 *  and this view's own section selector no longer keeps that setting in sync (see spectateSection
 *  above), so the action that actually needs the target must set it. This list is FUMBBL-only. */
function spectate(gameId: number): void {
  applyServerTarget('fumbbl');
  emit('spectate', gameId);
}

function spectateFork(gameId: number): void {
  routeForkSpectate(gameId, applyServerTarget, (id) => emit('spectate', id));
}

function forkErrorStatus(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return detail.toLocaleLowerCase() === 'fork server unreachable'
    ? t('spectateBrowser.text.theSuperFumbblGame')
    : detail;
}

async function refreshFork(): Promise<void> {
  liveSetHere(forkStatus, 'value', () => t('spectateBrowser.text.loadingLiveGames'));
  try {
    forkGames.value = deriveForkGameRows(await botGet('games', {}));
    liveSetHere(forkStatus, 'value', () => forkGames.value.length ? '' : t('spectateBrowser.text.noLiveGamesRight'));
  } catch (error) {
    forkGames.value = [];
    forkStatus.value = forkErrorStatus(error);
  }
}

async function pollFork(): Promise<void> {
  try {
    forkGames.value = deriveForkGameRows(await botGet('games', {}));
    liveSetHere(forkStatus, 'value', () => forkGames.value.length ? '' : t('spectateBrowser.text.noLiveGamesRight'));
  } catch {
    /* Transient failure: preserve the current rows and retry on the next poll. */
  }
}

function stopForkPoll(): void {
  if (forkPollTimer) { clearInterval(forkPollTimer); forkPollTimer = null; }
  forkPolling.value = false;
}

function startForkPoll(): void {
  stopForkPoll();
  forkPolling.value = true;
  forkPollTimer = setInterval(() => void pollFork(), FORK_POLL_MS);
}

function refreshForkList(): void {
  void refreshFork();
  startForkPoll();
}

/** Requests are numbered: an answer (or a failure) older than the list on screen is dropped. */
let listRequest = 0, listShown = 0, closed = false;
async function fetchCurrent(): Promise<BrowserMatch[]> {
  const res = await fetch(`${FUMBBL_SITE}/api/match/current`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return liveMatchesFrom(await res.json());
}

async function refreshBrowser(): Promise<void> {
  const mine = ++listRequest;
  browserListStatus.value = { kind: 'loading' };
  try {
    const list = await fetchCurrent();
    if (closed || mine < listShown) return;
    listShown = mine;
    browserMatches.value = list;
    browserListStatus.value = browserMatches.value.length ? { kind: 'none' } : { kind: 'empty' };
    void resolveCompetitionNames(browserMatches.value);
  } catch (error) {
    if (!closed && mine > listShown) browserListStatus.value = { kind: 'error', detail: String(error instanceof Error ? error.message : error) };
  }
}

function stopBrowserPoll(): void {
  if (browserPollTimer) { clearInterval(browserPollTimer); browserPollTimer = null; }
  if (browserPollStopTimer) { clearTimeout(browserPollStopTimer); browserPollStopTimer = null; }
  browserPolling.value = false;
}

function startBrowserPoll(): void {
  stopBrowserPoll();
  browserPolling.value = true;
  browserPollTimer = setInterval(() => void pollBrowser(), BROWSER_POLL_MS);
  browserPollStopTimer = setTimeout(() => stopBrowserPoll(), BROWSER_POLL_MAX_MS);
}

async function pollBrowser(): Promise<void> {
  const mine = ++listRequest;
  try {
    const list = await fetchCurrent();
    if (closed || mine < listShown) return;
    listShown = mine;
    mergeMatches(list);
    void resolveCompetitionNames(browserMatches.value);
    // a poll that works also ends an earlier "Failed to load"
    browserListStatus.value = browserMatches.value.length ? { kind: 'none' } : { kind: 'empty' };
  } catch {
    /* Transient failure: preserve the current rows and retry on the next poll. */
  }
}

function mergeMatches(incoming: BrowserMatch[]): void {
  const rows = browserMatches.value;
  const byId = new Map(rows.map((match) => [match.id, match]));
  const seen = new Set<number>();
  for (const nextMatch of incoming) {
    seen.add(nextMatch.id);
    const existing = byId.get(nextMatch.id);
    if (existing) {
      existing.half = nextMatch.half;
      existing.turn = nextMatch.turn;
      existing.teams = nextMatch.teams;
      existing.division = nextMatch.division;
      existing.scheduler = nextMatch.scheduler;
      existing.tournament = nextMatch.tournament;
    } else {
      rows.push(nextMatch);
    }
  }
  for (let index = rows.length - 1; index >= 0; index--)
    if (!seen.has(rows[index]!.id)) rows.splice(index, 1);
}

function refresh(): void {
  void refreshBrowser();
  startBrowserPoll();
}

function refreshSelected(): void {
  if (spectateSection.value === 'fork') refreshForkList();
  else refresh();
}

// Owner ruling (08-18, supersedes the console-shell-restructure idiom below): the Spectate blade's
// FUMBBL / Super FUMBBL selector now drives ONLY which section renders in this blade — it no longer
// writes the shared settings.activeServerTarget (that would leak into the Play blade, which reads
// the same setting). The target is applied separately, only when an action needs it (see spectate()).
function selectSpectateServer(target: 'fumbbl' | 'fork'): void {
  spectateSection.value = target;
}

// ---- the tables (owner 12-09: one compact row per game; Competitive over Leagues; both looks share this markup) ----
const modern = computed(() => settings.uiStyle === 'modern');
const findGameId = ref('');
const findGameValid = computed(() => /^\d+$/.test(findGameId.value.trim()));
function findGame(): void { if (findGameValid.value) spectate(Number(findGameId.value.trim())); }

interface RowTeam { name: string; coach: string; race?: string; tv?: string; score?: number }
interface TableRow { id: number; tag?: string; competition?: string; teams: [RowTeam, RowTeam]; stage: string; watch?: () => void }
/** `sort` null = plain column heads (Super FUMBBL's list, the walkthrough example). */
interface TablePane {
  id: LivePane | 'fork' | 'example'; title: string; firstColumn?: string; count: string; rows: TableRow[]; empty: string;
  folded: boolean; ticks: number; sort: LiveSort | null;
}

/** "1,490k", from the gold pieces FUMBBL sent. */
function teamValue(raw: string | number | undefined): string | undefined {
  const value = Number(raw);
  return value > 0 && Number.isFinite(value) ? `${Math.round(value / 1_000).toLocaleString()}k` : undefined;
}
const stageLabel = (m: { half: number; turn: number }): string => (m.half ? gameClockLabel(m) : t('replay.half.pregame'));
function typeLabel(type: LiveType, short: boolean): string {
  switch (type) {
    case 'blackbox': return competitionLabel('d:blackbox', competitionNames);
    case 'gamefinder': return competitionLabel('d:gamefinder', competitionNames);
    case 'league': return t('lmBlades.live.league');
    case 'tournament': return t('lmBlades.live.tournament');
    case 'gfLeague': return short ? t('lmBlades.live.gfLeague') : competitionLabel('d:gfLeague', competitionNames);
    case 'other': return t('lmBlades.group.other');
  }
}
function liveRow(match: BrowserMatch, pane: LivePane): TableRow {
  const side = (index: 0 | 1): RowTeam => {
    const team = match.teams[index];
    return { name: team?.name || '', coach: team?.coach || '', race: team?.race || undefined, tv: teamValue(team?.tv), score: team?.score ?? 0 };
  };
  return {
    id: match.id, teams: [side(0), side(1)], stage: stageLabel(match), tag: typeLabel(typeOf(match, competitionNames), true),
    competition: pane === 'leagues' ? competitionLabel(competitionKeyOf(match, competitionNames), competitionNames) : undefined,
    watch: () => spectate(match.id),
  };
}

const byPane = <T>(make: (pane: LivePane) => T): Record<LivePane, T> => ({ competitive: make('competitive'), leagues: make('leagues') });
const paneMatches = computed(() => byPane((pane) => browserMatches.value.filter((m) => paneOf(m) === pane)));
const searched = computed(() => byPane((pane) => searchMatches(paneMatches.value[pane], search.value)));
const shown = computed(() => byPane((pane) => applyFilters(searched.value[pane], paneState[pane].filters.value, competitionNames)));
/** Sorting on a hidden score would give it away: the column goes back to the default order while scores are hidden. */
function sortOf(pane: LivePane): LiveSort {
  const sort = paneState[pane].sort.value;
  return hideScores.value && sort.column === 'score' ? DEFAULT_SORT : sort;
}
const paneTitle = (pane: LivePane): string => (pane === 'competitive' ? t('lmBlades.live.competitive') : t('lmBlades.live.leagues'));

const panes = computed<TablePane[]>(() => {
  if (spectateSection.value === 'fork') {
    // The Super FUMBBL feed sends no race, team value or score: the row shows what it has, and "vs".
    return [{
      id: 'fork', title: t('spectateBrowser.gameList.superFumbblLiveGames'), count: String(forkGames.value.length), empty: forkStatus.value, folded: false, ticks: 0, sort: null,
      rows: forkStatus.value ? [] : forkGames.value.map((g) => ({
        id: g.gameId, teams: [{ name: g.homeTeam, coach: g.homeCoach }, { name: g.awayTeam, coach: g.awayCoach }], stage: stageLabel(g), watch: () => spectateFork(g.gameId),
      })),
    }];
  }
  return LIVE_PANES.map((pane) => {
    const all = paneMatches.value[pane], rows = shown.value[pane], state = paneState[pane];
    return {
      id: pane, title: paneTitle(pane), firstColumn: pane === 'competitive' ? t('tournaments.contentPanel.type') : t('lmBlades.live.leagueTournament'),
      count: rows.length === all.length ? String(all.length) : t('lmBlades.live.countOf', { shown: rows.length, total: all.length }),
      rows: sortMatches(rows, sortOf(pane), all, competitionNames).map((m) => liveRow(m, pane)),
      empty: all.length ? t('spectateBrowser.gameList.noLiveGamesMatch') : browserListStatus.value.kind === 'error' ? '' : (!browserMatches.value.length && browserStatus.value) || t('spectateBrowser.text.noLiveGamesRight'),
      folded: state.folded.value, ticks: filterCount(state.filters.value), sort: sortOf(pane),
    };
  });
});
/** The client walkthrough points at the first row on screen; with none, at a static example row. */
const firstRowPane = computed(() => panes.value.find((p) => !p.folded && p.rows.length)?.id ?? null);
const examplePane = computed<TablePane>(() => ({
  id: 'example', title: t('spectateBrowser.gameList.example'), firstColumn: t('lmBlades.live.leagueTournament'), count: '', empty: '', folded: false, ticks: 0, sort: null,
  rows: [{
    id: 0, tag: t('lmBlades.live.league'), competition: t('spectateBrowser.gameList.exampleLeague'), stage: gameClockLabel({ half: 2, turn: 3 }),
    teams: [
      { name: t('spectateBrowser.gameList.riversideReavers'), coach: t('spectateBrowser.gameList.examplecoach'), race: 'Human', score: 1 },
      { name: t('spectateBrowser.gameList.ironjawKrumpaz'), coach: t('spectateBrowser.gameList.anothercoach'), race: 'Orc', score: 1 },
    ],
  }],
}));
const drawnPanes = computed(() => (props.tourExample && spectateSection.value === 'fumbbl' && !firstRowPane.value ? [examplePane.value, ...panes.value] : panes.value));
const tourPane = computed(() => (drawnPanes.value[0]?.id === 'example' ? 'example' : firstRowPane.value));

const isLivePane = (id: TablePane['id']): id is LivePane => id === 'competitive' || id === 'leagues';
function toggleFold(pane: LivePane): void { paneState[pane].folded.value = !paneState[pane].folded.value; }
function sortBy(id: TablePane['id'], column: LiveSortColumn): void { if (isLivePane(id)) paneState[id].sort.value = nextSort(sortOf(id), column); }
function clearFilters(pane: LivePane): void { paneState[pane].filters.value = emptyFilters(); }
const focusFilterButton = (pane: LivePane | null): void => { void nextTick(() => document.querySelector<HTMLElement>(`[data-filter-button="${pane}"]`)?.focus()); };
function headsOf(pane: TablePane): { id: LiveSortColumn; label: string }[] {
  return [
    ...(pane.firstColumn ? [{ id: 'competition' as const, label: pane.firstColumn }] : []),
    { id: 'home', label: t('lmBlades.replay.home') }, { id: 'score', label: t('lmBlades.score') }, { id: 'away', label: t('lmBlades.replay.away') }, { id: 'stage', label: t('lmBlades.live.stage') },
  ];
}
/** Which way the arrow points. Largest competition first and most touchdowns first run downward. */
function ariaSort(pane: TablePane, column: LiveSortColumn): 'ascending' | 'descending' | undefined {
  if (pane.sort?.column !== column) return undefined;
  const downFirst = column === 'competition' || column === 'score';
  return downFirst !== pane.sort.reverse ? 'descending' : 'ascending';
}

// ---- the Filter window ----
const filterPane = ref<LivePane | null>(null);
function openFilter(pane: LivePane): void { filterPane.value = pane; }
function closeFilter(): void {
  const pane = filterPane.value;
  filterPane.value = null;
  focusFilterButton(pane);
}
function optionLabel(category: LiveCategory, value: string): string {
  switch (category) {
    case 'type': return typeLabel(value as LiveType, false);
    case 'competition': return competitionLabel(value, competitionNames);
    case 'race': return terms(value);
    case 'tv': return value === 'under1000' ? t('lmBlades.live.tvUnder') : value === '1000to1500' ? t('lmBlades.live.tvLow') : value === '1500to2000' ? t('lmBlades.live.tvMid') : t('lmBlades.live.tvOver');
    case 'stage': return value === 'pregame' ? t('replay.half.pregame') : value === 'half1' ? t('lmBlades.live.firstHalf') : value === 'half2' ? t('lmBlades.live.secondHalf') : t('replay.half.overtime');
  }
}
function categoryLabel(category: LiveCategory): string {
  switch (category) {
    case 'type': return t('tournaments.contentPanel.type');
    case 'competition': return t('lmBlades.live.leagueTournament');
    case 'race': return t('coachStats.races.race');
    case 'tv': return t('tournaments.teamSheet.teamValue');
    case 'stage': return t('lmBlades.live.gameStage');
  }
}
const filterCategories = computed<FilterCategory[]>(() => {
  const pane = filterPane.value;
  if (!pane) return [];
  const filters = paneState[pane].filters.value;
  return PANE_CATEGORIES[pane].map((id) => {
    const options = categoryOptions(searched.value[pane], id, filters, competitionNames)
      .map((o) => ({ ...o, label: optionLabel(id, o.value), on: filters[id].includes(o.value) }));
    if (id !== 'tv' && id !== 'stage') options.sort((a, b) => a.label.localeCompare(b.label));
    return { id, label: categoryLabel(id), ticked: filters[id].length, options, search: id === 'race' ? t('lmBlades.live.searchRaces') : id === 'competition' ? t('lmBlades.live.searchLeagues') : undefined };
  });
});
function toggleFilter(category: LiveCategory, value: string): void {
  const pane = filterPane.value;
  if (pane) paneState[pane].filters.value = toggleValue(paneState[pane].filters.value, category, value);
}

// Crests are ours (teamLogoUrl, bundled / local), never FUMBBL's CDN; no race or a failed image: the initials box.
const failedCrests = ref(new Set<string>());
function crest(team: RowTeam, side: number): string | null {
  const url = team.race ? teamLogoUrl({ race: team.race, side: side === 0 ? 'home' : 'away' }) : null;
  return url && !failedCrests.value.has(url) ? url : null;
}
function onCrestError(url: string | null): void { if (url) failedCrests.value = new Set(failedCrests.value).add(url); }
function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '—';
  return words.length === 1 ? words[0]!.slice(0, 2).toUpperCase() : words.slice(0, 2).map((word) => word[0]!.toUpperCase()).join('');
}
const liveCount = computed(() => (spectateSection.value === 'fork' ? forkGames.value.length : browserMatches.value.length));
const polling = computed(() => (spectateSection.value === 'fork' ? forkPolling.value : browserPolling.value));

onMounted(refresh);
watch(spectateSection, (target) => {
  filterPane.value = null;
  if (target === 'fork') refreshForkList();
  else stopForkPoll();
});
onBeforeUnmount(() => {
  closed = true; // an answer still on its way belongs to nobody
  stopBrowserPoll();
  stopForkPoll();
});
</script>

<template>
  <!-- Owner 12-09 / 12-14: Live Games as two stacked tables, Competitive over Leagues, each with its own Filter window.
       Modern and Retro draw the same markup in their own colors and fonts. Home is the left column and Away the right,
       as the column heads say. -->
  <main :class="modern ? [lmRootClass(settings.uiStyle), 'lm-page', 'lm-spectate'] : ['spectate-browser', { 'theme-fumbbl': spectateSection === 'fumbbl' }]"
    :aria-label="$t('spectateBrowser.spectateBrowser')" :data-testid="modern ? 'lm-spectate' : 'retro-spectate'">
    <section class="lg-bar" :class="{ 'lm-panel': modern }" aria-labelledby="lg-title">
      <header class="lg-bar-row" :class="{ 'hm-band': modern }">
        <!-- Owner ruling (08-18): the FUMBBL / Super FUMBBL selector drives spectateSection only (see the script). Retro
             reuses the header's own plate buttons (.server-plate, App.vue global style). -->
        <div v-if="!modern" class="server-toggle" role="group" :aria-label="$t('spectateBrowser.spectateServer')">
          <button type="button" class="server-plate server-plate-fumbbl" :data-active="spectateSection === 'fumbbl'"
            :aria-pressed="spectateSection === 'fumbbl'" :title="$t('spectateBrowser.fumbbl')" @click="selectSpectateServer('fumbbl')">
            <img :src="fumbblLogoUrl" :alt="$t('spectateBrowser.fumbbl')" />
          </button>
          <button v-if="forkFeaturesEnabled()" type="button" class="server-plate server-plate-super" :data-active="spectateSection === 'fork'"
            :aria-pressed="spectateSection === 'fork'" :title="$t('spectateBrowser.superFumbbl')" @click="selectSpectateServer('fork')">
            <img :src="superFumbblLogoUrl" :alt="$t('spectateBrowser.superFumbbl')" />
          </button>
        </div>
        <h2 id="lg-title" class="lg-title"><template v-if="modern">{{ $t('lmBlades.spectate.liveGames') }}</template><DisplayCaps v-else :text="$t('lmBlades.spectate.liveGames')" /></h2>
        <span class="lg-live"><span class="lg-dot" :data-on="polling" aria-hidden="true"></span>{{ $t('lmBlades.spectate.liveCount', { n: liveCount }) }}</span>
        <span class="lg-spacer"></span>
        <div v-if="modern && forkFeaturesEnabled()" class="sf-tabs small" role="group" :aria-label="$t('spectateBrowser.spectateServer')">
          <button class="sf-tab" type="button" :aria-pressed="spectateSection === 'fumbbl'" @click="selectSpectateServer('fumbbl')">{{ $t('spectateBrowser.fumbbl') }}</button>
          <button class="sf-tab" type="button" :aria-pressed="spectateSection === 'fork'" @click="selectSpectateServer('fork')">{{ $t('spectateBrowser.superFumbbl') }}</button>
        </div>
        <template v-if="spectateSection === 'fumbbl'">
          <input v-model="search" class="lg-input lg-search" type="search" autocomplete="off" data-testid="live-search" :aria-label="$t('lmBlades.live.searchTeamCoach')" :placeholder="$t('lmBlades.live.searchTeamCoach')" />
          <label class="lg-check"><input v-model="hideScores" type="checkbox" data-testid="live-hide-scores" /> {{ $t('lmBlades.live.hideScores') }}</label>
          <!-- A FUMBBL game id, so only beside FUMBBL's list -->
          <form class="lg-find" data-testid="live-find" @submit.prevent="findGame">
            <label for="lg-find-id">{{ $t('lmBlades.gameId') }}</label>
            <input id="lg-find-id" v-model="findGameId" class="lg-input" type="text" inputmode="numeric" autocomplete="off" :placeholder="$t('lmBlades.spectate.gameIdExample')" />
            <button :class="modern ? 'sf-btn small' : 'lg-button'" type="submit" :disabled="!findGameValid">{{ $t('lmBlades.spectate.watch') }}</button>
          </form>
        </template>
        <button :class="modern ? 'sf-btn small' : 'lg-button'" type="button" data-testid="live-refresh" :title="$t('spectateBrowser.refreshLiveGames')" @click="refreshSelected">{{ $t('lmBlades.refresh') }}</button>
      </header>
    </section>

    <div class="lg-scroll" :class="{ 'lm-scroll': modern }">
      <p v-if="spectateSection === 'fumbbl' && browserListStatus.kind === 'error'" class="lg-empty" role="status">{{ browserStatus }}</p>
      <section v-for="pane in drawnPanes" :key="pane.id" class="lg-pane" :class="{ 'lm-panel': modern }" :data-pane="pane.id" :aria-labelledby="`lg-h-${pane.id}`"
        :data-testid="pane.id === 'example' ? 'spectate-tour-example' : `live-pane-${pane.id}`">
        <header class="lg-pane-head" :class="{ 'hm-band': modern }">
          <h2 :id="`lg-h-${pane.id}`" class="lg-title">
            <button v-if="isLivePane(pane.id)" class="lg-fold" type="button" :aria-expanded="!pane.folded" @click="toggleFold(pane.id)">
              <span class="lg-chevron" :data-folded="pane.folded" aria-hidden="true"></span>
              <template v-if="modern">{{ pane.title }}</template><DisplayCaps v-else :text="pane.title" />
            </button>
            <template v-else-if="modern">{{ pane.title }}</template><DisplayCaps v-else :text="pane.title" />
          </h2>
          <span v-if="pane.count" class="lg-count" aria-live="polite">{{ pane.count }}</span>
          <span class="lg-spacer"></span>
          <template v-if="isLivePane(pane.id)">
            <button v-if="pane.ticks" class="lg-clear" type="button" :aria-label="$t('lmBlades.live.clearFor', { name: pane.title })" @click="clearFilters(pane.id); focusFilterButton(pane.id)">{{ $t('lmBlades.clear') }}</button>
            <button :class="modern ? ['sf-btn small', { primary: pane.ticks }] : 'lg-button'" type="button" :data-filter-button="pane.id" :data-on="pane.ticks > 0" aria-haspopup="dialog"
              :aria-label="$t('lmBlades.live.filterTitle', { name: pane.title }) + (pane.ticks ? ` (${pane.ticks})` : '')" @click="openFilter(pane.id)">{{ $t('lmBlades.spectate.filter') }}<template v-if="pane.ticks"> · {{ pane.ticks }}</template></button>
          </template>
        </header>
        <template v-if="!pane.folded">
          <p v-if="!pane.rows.length" v-show="pane.empty" class="lg-empty">{{ pane.empty }}</p>
          <table v-else class="lg-table" :data-first="!!pane.firstColumn" :aria-labelledby="`lg-h-${pane.id}`">
            <thead>
              <tr>
                <th v-for="col in headsOf(pane)" :key="col.id" scope="col" :class="`c-${col.id}`" :aria-sort="ariaSort(pane, col.id)">
                  <button v-if="pane.sort" type="button" class="lg-sort" :data-sort="col.id" :disabled="col.id === 'score' && hideScores" @click="sortBy(pane.id, col.id)">{{ col.label }}</button>
                  <template v-else>{{ col.label }}</template>
                </th>
                <th scope="col" class="c-watch"><span class="lg-sr">{{ $t('lmBlades.spectate.spectate') }}</span></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(row, rowIndex) in pane.rows" :key="row.id" class="lg-row">
                <td v-if="pane.firstColumn" class="c-competition" :data-tour="pane.id === tourPane && rowIndex === 0 ? 'spectate-league' : undefined" :title="row.competition">
                  <span class="lg-tag">{{ row.tag }}</span> <span v-if="row.competition" class="lg-competition">{{ row.competition }}</span>
                </td>
                <template v-for="(team, side) in row.teams" :key="side">
                  <td v-if="side === 1" class="c-score">
                    <span v-if="team.score == null" class="lg-score" data-vs="true">{{ $t('lmBlades.vs') }}</span>
                    <span v-else-if="hideScores" class="lg-score" data-hidden="true">? &ndash; ?</span>
                    <span v-else class="lg-score">{{ row.teams[0].score }} &ndash; {{ row.teams[1].score }}</span>
                  </td>
                  <td :class="side === 0 ? 'c-home' : 'c-away'">
                    <div class="lg-team">
                      <img v-if="crest(team, side)" class="lg-crest" :src="crest(team, side)!" alt="" @error="onCrestError(crest(team, side))" />
                      <span v-else class="lg-crest lg-initials" aria-hidden="true">{{ initials(team.name) }}</span>
                      <span class="lg-who">
                        <strong class="lg-name" :title="team.name">{{ team.name || '—' }}</strong>
                        <span class="lg-sub"><span class="lg-coach" :data-tour="pane.id === tourPane && rowIndex === 0 && side === 0 ? 'spectate-coach' : undefined">{{ team.coach || '—' }}</span><template v-if="team.race"> · {{ terms(team.race) }}</template><template v-if="team.tv"> · {{ team.tv }}</template></span>
                      </span>
                    </div>
                  </td>
                </template>
                <td class="c-stage" :data-tour="pane.id === tourPane && rowIndex === 0 ? 'spectate-phase' : undefined">{{ row.stage }}</td>
                <td class="c-watch">
                  <button :class="modern ? 'sf-btn small primary' : 'bevel'" type="button" data-testid="live-spectate" :data-tour="pane.id === tourPane && rowIndex === 0 ? 'spectate-button' : undefined"
                    :disabled="!row.watch" :aria-label="`${$t('lmBlades.spectate.spectate')}: ${row.teams[0].name} / ${row.teams[1].name}`" @click="row.watch?.()">
                    <template v-if="modern">{{ $t('lmBlades.spectate.spectate') }}</template><DisplayCaps v-else :text="$t('lmBlades.spectate.spectate')" />
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </template>
      </section>
    </div>

    <LiveGamesFilter v-if="filterPane" :key="filterPane" :title="$t('lmBlades.live.filterTitle', { name: paneTitle(filterPane) })" :categories="filterCategories"
      :any-ticked="filterCount(paneState[filterPane].filters.value) > 0" :showing="$t('lmBlades.live.showing', { shown: shown[filterPane].length, total: paneMatches[filterPane].length })"
      @toggle="toggleFilter" @clear="clearFilters(filterPane)" @close="closeFilter" />
  </main>
</template>

<style scoped>
/* One set of rules for both looks; each look only sets the --lg-* values. Modern takes panels, bands, buttons and tabs
   from lm-theme.css / lm-blades.css. */
.lm-spectate {
  --lg-text: var(--ui-text); --lg-muted: var(--ui-muted); --lg-line: var(--sf-panel-line); --lg-mark: var(--ui-heading); --lg-stage: var(--sf-gold);
  --lg-head: var(--ui-surface-2); --lg-well: var(--ui-surface-2); --lg-hover: color-mix(in srgb, var(--ui-hover) 50%, transparent);
  --lg-name-font: var(--font-body); --lg-score-font: var(--font-heading);
}
.sf-lm.lm-page.lm-spectate { display: flex; flex-direction: column; gap: 14px; }

/* Retro: the Play blade's parchment, forest and carmine. */
.spectate-browser {
  --lg-text: var(--ui-forest, #1A401C); --lg-muted: color-mix(in srgb, var(--ui-forest, #1A401C) 74%, transparent); --lg-line: color-mix(in srgb, var(--ui-forest, #1A401C) 30%, transparent);
  --lg-mark: #790004; --lg-stage: #790004; --lg-head: var(--ui-old-lace, #F8F5E7); --lg-well: var(--ui-old-lace, #F8F5E7); --lg-hover: var(--ui-old-lace, #F8F5E7);
  --lg-name-font: inherit; --lg-score-font: var(--font-display);
  box-sizing: border-box;
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 12px;
  width: 100%;
  max-width: var(--console-column-width, min(2200px, 94vw)); /* the blades' shared column (owner 10-12) */
  min-height: 0;
  margin: 0 auto;
  padding: clamp(14px, 1.2vw, 24px) clamp(16px, 1.4vw, 28px);
  color: var(--ui-text);
  background: var(--ui-surface);
}
/* Owner ruling (08-18): with the FUMBBL section showing, the blade's own surface wears FUMBBL's cream; Super FUMBBL
   keeps the dark theme around the parchment table. */
.spectate-browser.theme-fumbbl { color: var(--ui-forest); background: var(--ui-eggshell); color-scheme: light; } /* light: an empty tick box reads empty on the cream */
.server-toggle { display: flex; flex: 0 0 auto; gap: 0.45rem; }
.server-toggle .server-plate { width: clamp(120px, 6vw, 160px); height: clamp(46px, 2.4vw, 62px); }
.server-toggle .server-plate-fumbbl img { max-width: clamp(98px, 5vw, 132px); max-height: clamp(22px, 1.1vw, 30px); }
.server-toggle .server-plate-super img { max-width: clamp(102px, 5.2vw, 138px); max-height: clamp(38px, 2vw, 52px); }

/* ---- the top bar */
.lg-bar { flex: none; }
.lg-bar-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 14px; }
.sf-lm .lg-bar-row.hm-band { align-items: center; justify-content: flex-start; border-bottom: 0; }
.spectate-browser .lg-title { margin: 0; font: 800 22px/1.1 var(--font-display); color: var(--lg-mark); white-space: nowrap; }
.spectate-browser:not(.theme-fumbbl) .lg-bar { --lg-text: var(--ui-text); --lg-muted: var(--ui-muted); --lg-line: var(--ui-border); --lg-mark: var(--ui-skill-strength); --lg-well: var(--ui-surface-2); }
.lg-live { display: inline-flex; align-items: center; gap: 8px; color: var(--lg-muted); font-size: 14px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; white-space: nowrap; }
.lg-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--lg-muted); }
.lg-dot[data-on='true'] { background: #e33333; box-shadow: 0 0 0 3px rgb(227 51 51 / .25); }
.lg-spacer { flex: 1 1 0; }
.lg-input { box-sizing: border-box; min-height: 36px; padding: 0 12px; border: 1px solid var(--lg-line); border-radius: 2px; color: var(--lg-text); background: var(--lg-well); font: inherit; font-size: 15px; }
.lg-input::placeholder { color: var(--lg-muted); }
.lg-search { flex: 0 1 280px; min-width: 180px; }
.lg-check { display: inline-flex; align-items: center; gap: 8px; min-height: 36px; color: var(--lg-text); font-size: 15px; white-space: nowrap; cursor: pointer; }
.lg-check input { width: 18px; height: 18px; margin: 0; accent-color: var(--lg-mark); }
.lg-find { display: inline-flex; align-items: center; gap: 8px; color: var(--lg-muted); font-size: 14px; white-space: nowrap; }
.lg-find .lg-input { width: 130px; }
.lg-button { min-height: 36px; padding: 0 14px; border: 2px outset color-mix(in srgb, var(--lg-text) 24%, var(--lg-well)); border-radius: 4px; color: var(--lg-text); background: var(--lg-well); font: inherit; font-size: 15px; font-weight: 700; white-space: nowrap; cursor: pointer; }
.lg-button:hover:not(:disabled) { filter: brightness(1.06); }
.lg-button:disabled { opacity: .5; cursor: default; }
.lg-button[data-on='true'] { border-color: #a83236; color: #fff; background: #790004; }

/* ---- the two tables: the page's one scroller holds both */
.lg-scroll { flex: 1 1 0; min-height: 0; display: flex; flex-direction: column; gap: 14px; overflow-x: hidden; overflow-y: auto; scrollbar-gutter: stable; padding-bottom: 12px; }
.lg-pane { flex: none; color: var(--lg-text); }
.sf-lm .lg-pane.lm-panel { overflow: clip; } /* clip, not hidden: the column heads stay put inside the page's scroller */
.spectate-browser .lg-pane { overflow: clip; border: 1px solid var(--ui-forest, #1A401C); border-radius: 6px; background: var(--ui-eggshell, #E7DDC7); box-shadow: 0 4px 14px rgb(0 0 0 / .18); }
.lg-pane-head { display: flex; align-items: center; gap: 12px; }
.sf-lm .lg-pane-head.hm-band { justify-content: flex-start; padding: 7px 14px; }
.spectate-browser .lg-pane-head { padding: 8px 14px; border-bottom: 1px solid var(--lg-line); }
.lg-fold { display: inline-flex; align-items: center; gap: 10px; padding: 0; border: 0; background: none; color: inherit; font: inherit; letter-spacing: inherit; text-transform: inherit; cursor: pointer; }
.lg-chevron { width: 0; height: 0; border: 5px solid transparent; border-top-color: currentColor; border-bottom-width: 0; }
.lg-chevron[data-folded='true'] { transform: rotate(-90deg); }
.lg-count { color: var(--lg-muted); font-size: 15px; font-weight: 700; font-variant-numeric: tabular-nums; white-space: nowrap; }
.lg-clear { padding: 4px 0; border: 0; background: none; color: var(--lg-text); font: inherit; font-size: 14px; text-decoration: underline; cursor: pointer; }
.lg-empty { margin: 0; padding: 14px 16px; color: var(--lg-muted); font-size: 15px; }

.lg-table { width: 100%; table-layout: fixed; border-collapse: separate; border-spacing: 0; font-size: 15px; }
.lg-table th { position: sticky; top: var(--lg-stick, 0px); z-index: 1; padding: 6px 12px; border-bottom: 1px solid var(--lg-line); background: var(--lg-head); color: var(--lg-muted); font-size: 12px; font-weight: 700; letter-spacing: .08em; text-align: left; text-transform: uppercase; }
.lg-table td { padding: 6px 12px; border-bottom: 1px solid var(--lg-line); vertical-align: middle; }
.lg-table tbody tr:last-child td { border-bottom: 0; }
.lg-table tbody tr:hover td { background: var(--lg-hover); }
.lg-table .c-competition { width: clamp(180px, 20vw, 400px); }
.lg-table .c-score { width: 96px; text-align: center; }
.lg-table .c-away { text-align: right; }
.lg-table .c-stage { width: 104px; }
.lg-table .c-watch { width: 160px; text-align: right; }
.lg-sort { padding: 2px 0; border: 0; background: none; color: inherit; font: inherit; letter-spacing: inherit; text-align: inherit; text-transform: inherit; cursor: pointer; }
.lg-sort:hover:not(:disabled) { color: var(--lg-text); }
.lg-sort:disabled { cursor: default; }
th[aria-sort] .lg-sort { color: var(--lg-text); }
th[aria-sort] .lg-sort::after { content: '\25BE'; margin-left: 6px; color: var(--lg-mark); }
th[aria-sort='ascending'] .lg-sort::after { content: '\25B4'; }
.c-competition { overflow: hidden; }
.lg-tag { display: inline-block; margin-right: 4px; padding: 2px 6px; border: 1px solid var(--lg-line); border-radius: 2px; background: var(--lg-well); color: var(--lg-text); font-size: 11px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; white-space: nowrap; }
.lg-competition { color: var(--lg-text); font-size: 14px; overflow-wrap: anywhere; }
.lg-team { display: flex; align-items: center; gap: 10px; min-width: 0; }
.c-away .lg-team { flex-direction: row-reverse; }
.lg-crest { box-sizing: border-box; flex: none; width: 36px; height: 36px; object-fit: contain; image-rendering: pixelated; }
.lg-initials { display: grid; place-items: center; border: 1px solid var(--lg-line); border-radius: 3px; background: var(--lg-well); font-size: 13px; font-weight: 700; }
.lg-who { display: grid; min-width: 0; }
.lg-name, .lg-sub { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lg-name { font-family: var(--lg-name-font); font-size: 16px; font-weight: 700; line-height: 1.25; }
.lg-sub { color: var(--lg-muted); font-size: 13px; line-height: 1.3; }
.lg-coach { color: var(--lg-text); }
.lg-score { font: 700 21px/1.1 var(--lg-score-font); font-variant-numeric: tabular-nums; white-space: nowrap; }
.spectate-browser .lg-score { color: var(--lg-mark); font-weight: 800; }
.lg-score[data-hidden='true'], .lg-score[data-vs='true'] { color: var(--lg-muted); font-size: 17px; }
.c-stage { color: var(--lg-stage); font-weight: 700; }
.lg-table th.c-stage { color: var(--lg-muted); }
.lg-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
:is(.lg-input, .lg-check input, .lg-button, .lg-fold, .lg-clear, .lg-sort, .bevel):focus-visible { outline: 2px solid var(--ui-focus, #ff3b3b); outline-offset: 2px; }

/* The Play blade's Black/Red action button, at a table row's size. */
.bevel {
  padding: 7px 14px;
  border: 2px outset #a83236;
  border-radius: 4px;
  color: #fff;
  background: var(--pb-carmine, #790004);
  box-shadow: 0 2px 6px rgba(0, 0, 0, .35);
  font-family: var(--font-display);
  font-size: 17px;
  font-weight: 800;
  letter-spacing: .04em;
  line-height: 1;
  text-transform: uppercase;
  text-shadow: 2px 2px 0 #000;
  /* Graduate C lettering (DisplayCaps): the small capitals take a 1px shadow (2px closes their counters). */
  --display-caps-rest-shadow: 1px 1px 0 #000;
  white-space: nowrap;
  cursor: pointer;
}
.bevel:hover:not(:disabled) { filter: brightness(1.25); }
.bevel:disabled { opacity: .45; cursor: default; filter: none; }

/* ---- short or narrow windows: the page itself scrolls, so the tables take their full height */
@media (max-width: 1100px), (max-height: 720px) {
  .sf-lm.lm-page.lm-spectate .lg-scroll { flex: none; max-height: none; overflow: visible; }
  .spectate-browser { overflow-x: hidden; overflow-y: auto; }
  .spectate-browser .lg-scroll { flex: none; overflow: visible; }
  /* the page's own padding is inside its scroller: the heads stick above it, so no row shows over them */
  .sf-lm.lm-page.lm-spectate { --lg-stick: -18px; }
  .spectate-browser { --lg-stick: calc(-1 * clamp(14px, 1.2vw, 24px)); }
}
/* ---- narrow windows and phones: a row becomes two lines (teams and score; then competition, stage and the button), so
   the names keep their room */
@media (max-width: 1280px) {
  .lg-table, .lg-table thead, .lg-table tbody { display: block; }
  .lg-table thead tr { display: flex; flex-wrap: wrap; gap: 2px 14px; padding: 6px 12px; border-bottom: 1px solid var(--lg-line); background: var(--lg-head); }
  .lg-table thead { position: sticky; top: var(--lg-stick, 0px); z-index: 1; }
  .lg-table th { position: static; width: auto !important; padding: 0; border: 0; background: none; }
  .lg-table th.c-watch { display: none; }
  .lg-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(96px, auto) minmax(0, 1fr); align-items: center; gap: 6px 8px; padding: 8px 10px; border-bottom: 1px solid var(--lg-line); }
  .lg-table td { width: auto !important; padding: 0; border: 0; background: none !important; }
  .lg-row:hover { background: var(--lg-hover); }
  .lg-row .c-home { order: 1; } .lg-row .c-score { order: 2; } .lg-row .c-away { order: 3; }
  .lg-row .c-competition { order: 4; } .lg-row .c-stage { order: 5; text-align: center; } .lg-row .c-watch { order: 6; }
  .lg-table[data-first='false'] .c-stage { grid-column: 1 / 3; text-align: left; }
}
@media (max-width: 640px) {
  .sf-lm.lm-page.lm-spectate { --lg-stick: -12px; }
  .spectate-browser { --lg-stick: -12px; padding: 12px; }
  .lg-search { flex: 1 1 200px; }
  .lg-pane-head { flex-wrap: wrap; }
  .lg-name, .lg-sub { white-space: normal; overflow-wrap: anywhere; }
  /* the competition takes its own line, so the stage and the button never squeeze the team names */
  .lg-row .c-competition { grid-column: 1 / -1; }
  .lg-table[data-first] .c-stage { grid-column: 1; text-align: left; }
  .lg-row .c-watch { grid-column: 2 / -1; }
}
/* phones: Home over Away, the score beside them */
@media (max-width: 520px) {
  .lg-row { grid-template-columns: minmax(0, 1fr) auto; }
  .lg-row .c-score { grid-column: 2; grid-row: 1 / 3; }
  .lg-row .c-home, .lg-row .c-away { grid-column: 1; text-align: left; }
  .c-away .lg-team { flex-direction: row; }
  .lg-row .c-watch { grid-column: 2; }
}
</style>
