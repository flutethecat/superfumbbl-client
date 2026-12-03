<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import DisplayCaps from '../../components/DisplayCaps.vue';
import { forkFeaturesEnabled } from '../../game/forkAccess'; // owner 10-31: runtime fork gate (public: --fork-server)
import fumbblLogoUrl from '../../assets/resources/fumbbl-logo.png';
import superFumbblLogoUrl from '../../assets/resources/super-fumbbl-logo.png';
import { FUMBBL_SITE, applyServerTarget, settings } from '../../game/settings';
import { lmRootClass } from '../../game/lmTheme';
import { gameClockLabel } from '../../game/gameClock';
import { lmMergeGroups } from '../../game/spectateCompetition';
import LmResultCard from '../../components/lm/LmResultCard.vue';
import { rightSideForCoaches } from '../../game/viewSides';
import { botGet } from '../../game/forkChallenge';
import { deriveForkGameRows, routeForkSpectate, type ForkGameRow } from '../../game/forkGames';
import { competitionLabel, groupByCompetition, missingCompetitionIds, type CompetitionNames } from '../../game/spectateCompetition';
import { teamLogoUrl } from '../../game/teamLogos';
import { vFitText } from '../../game/fitText'; // owner 11-05: group headings auto-fit their box
import { $t, useLiveSet } from '../../i18n';
/** i18n live-switch registrations owned by this component (released on unmount; src/i18n LIVE-SWITCH POLICY). */
const liveSetHere = useLiveSet();
import { t } from '../../i18n';

interface BrowserMatch {
  id: number;
  half: number;
  turn: number;
  /** Owner 09-07: competition fields off /api/match/current (ids only for tournaments — names resolved below). */
  division?: string | null;
  scheduler?: string | null;
  tournament?: { id?: number | string; group?: number | string } | null;
  /** `tv` rides /api/match/current as a string of gold pieces (e.g. "1490000"). */
  teams: { side: string; name: string; coach: string; race: string; score: number; tv?: string | number }[];
}

// Owner 09-07: group / tournament NAMES, cached for the app's life (module scope survives remounts); the public
// /api/group/get and /api/tournament/get endpoints supply them, best-effort and sequential.
const competitionNameCache: CompetitionNames = { groups: {}, tournaments: {} };
const competitionNames = ref<CompetitionNames>({ groups: { ...competitionNameCache.groups }, tournaments: { ...competitionNameCache.tournaments } });
let competitionLookup: Promise<void> | null = null;
async function resolveCompetitionNames(matches: readonly BrowserMatch[]): Promise<void> {
  if (competitionLookup) return;
  const missing = missingCompetitionIds(matches, competitionNameCache);
  if (!missing.groups.length && !missing.tournaments.length) return;
  competitionLookup = (async () => {
    for (const id of missing.groups) {
      try {
        const res = await fetch(`${FUMBBL_SITE}/api/group/get/${encodeURIComponent(id)}`);
        const body = (await res.json()) as { name?: unknown };
        competitionNameCache.groups[id] = typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : t('spectateBrowser.text.groupId', { id });
      } catch { /* keep the id fallback; retried on a later refresh */ }
    }
    for (const id of missing.tournaments) {
      try {
        const res = await fetch(`${FUMBBL_SITE}/api/tournament/get/${encodeURIComponent(id)}`);
        const body = (await res.json()) as { name?: unknown };
        competitionNameCache.tournaments[id] = typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : t('spectateBrowser.text.tournamentId', { id });
      } catch { /* keep the id fallback */ }
    }
    competitionNames.value = { groups: { ...competitionNameCache.groups }, tournaments: { ...competitionNameCache.tournaments } };
  })().finally(() => { competitionLookup = null; });
  await competitionLookup;
}

/** Modern Filter panel state (view filters only; nothing is stored). */
const lmFilterState = { division: ref(''), hideScores: ref(false), pastKickoff: ref(false) };

const emit = defineEmits<{
  spectate: [id: number];
}>();
/** Owner 10-06: the client walkthrough is on this blade - show an example row when there is no live game to point at. */
defineProps<{ tourExample?: boolean }>();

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
const browserFilter = ref('');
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

const filteredMatches = computed(() => {
  const progress = (match: BrowserMatch) => (match.half ?? 0) * 100 + (match.turn ?? 0);
  const sorted = [...browserMatches.value].sort((a, b) => progress(a) - progress(b));
  const query = browserFilter.value.trim().toLocaleLowerCase();
  if (!query) return sorted;

  return sorted.filter((match) => [
    match.id,
    competitionLabel(match, competitionNames.value), // owner 09-07: the filter also matches the competition
    ...match.teams.flatMap((team) => [team.name, team.coach, team.race]), // owner 09-15: + race
  ].join(' ').toLocaleLowerCase().includes(query));
});
/** Owner 09-07: the filtered list grouped by competition (tournament groups first, then League, then Competitive). */
const groupedMatches = computed(() => groupByCompetition(filteredMatches.value, competitionNames.value));

/** Sol 12-02 P2 (owner 12-02 "Right side becomes the default Home position"): the side a row draws on the RIGHT - the
 *  viewer's own team when the viewer (Settings coach) coaches one of the two, else the real home team. */
function viewerRightSide(homeCoach: string | undefined, awayCoach: string | undefined): 'home' | 'away' {
  return rightSideForCoaches(homeCoach, awayCoach, settings.coach);
}
/** A live match's team index for each box: teams[0] is home, teams[1] away. */
function liveSlots(match: BrowserMatch): { left: 0 | 1; right: 0 | 1 } {
  return viewerRightSide(team(match, 0)?.coach, team(match, 1)?.coach) === 'away' ? { left: 0, right: 1 } : { left: 1, right: 0 };
}
const kitOf = (index: 0 | 1): 'home' | 'away' => (index === 0 ? 'home' : 'away');
/** A fork row's two teams in box order. */
function forkSlots(match: ForkGameRow) {
  const home = { name: match.homeTeam, coach: match.homeCoach };
  const away = { name: match.awayTeam, coach: match.awayCoach };
  return viewerRightSide(match.homeCoach, match.awayCoach) === 'away' ? { left: home, right: away } : { left: away, right: home };
}
function team(match: BrowserMatch, index: number): BrowserMatch['teams'][number] | undefined {
  return match.teams[index];
}

function phase(match: { half: number; turn: number }): string {
  return gameClockLabel(match); // owner 11-03: the shared half / turn label (same text as before: "Pre-kick" / "H1 T3")
}

// Owner 10-01: rows mirror the Play blade's game rows - crest / name / coach / race / TV | phase over score | away.
// Crests are ours (teamLogoUrl, bundled/local) - never FUMBBL's CDN; no race => null => the initials box.
function crest(race: string | undefined, side: 'home' | 'away'): string | null {
  return race ? teamLogoUrl({ race, side }) : null;
}
function initials(name: string | undefined): string {
  const words = (name ?? '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '—';
  return words.length === 1 ? words[0]!.slice(0, 2).toUpperCase() : words.slice(0, 2).map((word) => word[0]!.toUpperCase()).join('');
}
/** Same formatting as PlayView's formatTeamValue; the FUMBBL API sends tv as a numeric string. */
function formatTeamValue(raw: string | number | undefined): string | undefined {
  const value = Number(raw);
  if (!value || !Number.isFinite(value)) return undefined;
  const thousands = value >= 10_000 ? Math.round(value / 1_000) : Math.round(value);
  return t('spectateBrowser.text.tvP0K', { p0: thousands.toLocaleString() });
}

function onFilterEnter(): void {
  const value = browserFilter.value.trim();
  if (/^\d+$/.test(value)) spectate(Number(value));
}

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

async function refreshBrowser(): Promise<void> {
  browserListStatus.value = { kind: 'loading' };
  try {
    const res = await fetch(`${FUMBBL_SITE}/api/match/current`);
    browserMatches.value = (await res.json()) as BrowserMatch[];
    browserListStatus.value = browserMatches.value.length ? { kind: 'none' } : { kind: 'empty' };
    void resolveCompetitionNames(browserMatches.value);
  } catch (error) {
    browserListStatus.value = { kind: 'error', detail: String(error instanceof Error ? error.message : error) };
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
  try {
    const res = await fetch(`${FUMBBL_SITE}/api/match/current`);
    const incoming = (await res.json()) as BrowserMatch[];
    mergeMatches(incoming);
    void resolveCompetitionNames(browserMatches.value);
    if (browserListStatus.value.kind === 'none' || browserListStatus.value.kind === 'empty')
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

// ---- Modern style (owner 11-03, spec-client-restyle-and-team-port lane 3) ----
// The same list, polls and actions as above, drawn as League Manager panels: Live games (result cards), Find a game
// (by id) and Filter (text, division, hide scores, past kick-off). Retro renders the template below.
const modern = computed(() => settings.uiStyle === 'modern');
const lmClass = computed(() => lmRootClass(settings.uiStyle));
const findGameId = ref('');
const findGameValid = computed(() => /^\d+$/.test(findGameId.value.trim()));
function findGame(): void { if (findGameValid.value) spectate(Number(findGameId.value.trim())); }
/** View filters: they change what this list shows, never the data. */
const lmDivision = lmFilterState.division;
const lmHideScores = lmFilterState.hideScores;
const lmPastKickoff = lmFilterState.pastKickoff;
const lmFilteredMatches = computed(() => filteredMatches.value.filter((match) => !lmPastKickoff.value || (match.half ?? 0) > 0));
/** Division tabs: every competition group the live list has right now (the Retro list's own headings). */
/** Owner 11-03: the competition buttons over the live list - one per group the live list has right now, with its live
 *  count, largest first, then by name (tidy names, as the sub-band headings). */
const lmDivisions = computed(() => lmMergeGroups(groupByCompetition(browserMatches.value, competitionNames.value))
  .map((g) => ({ key: g.key, label: g.label, count: g.matches.length }))
  .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)));
/** Single-select: a button shows only its group; the selected one (or All) clears it. */
function pickLmDivision(key: string): void { lmDivision.value = !key || lmDivision.value === key ? '' : key; }
const lmGroups = computed(() => lmMergeGroups(groupByCompetition(lmFilteredMatches.value, competitionNames.value))
  .filter((g) => !lmDivision.value || g.key === lmDivision.value));
const lmShownCount = computed(() => lmGroups.value.reduce((n, g) => n + g.matches.length, 0));
watch(lmDivisions, (list) => { if (lmDivision.value && !list.some((d) => d.key === lmDivision.value)) lmDivision.value = ''; });
function clearLmFilters(): void { browserFilter.value = ''; lmDivision.value = ''; lmPastKickoff.value = false; }
function lmSide(match: BrowserMatch, index: number) {
  const side = team(match, index);
  return { name: side?.name || '', coach: side?.coach || '', race: side?.race || undefined, tv: formatTeamValue(side?.tv), score: side?.score ?? 0 };
}

onMounted(refresh);
watch(spectateSection, (target) => {
  if (target === 'fork') refreshForkList();
  else stopForkPoll();
});
onBeforeUnmount(() => {
  stopBrowserPoll();
  stopForkPoll();
});
</script>

<template>
  <!-- Owner 11-03 (lane 3): the Modern Spectate blade - Live games as result cards, then Find a game and Filter in the
       right column. Same data, polls and actions as the Retro template (v-else, unchanged). -->
  <main v-if="modern" :class="[lmClass, 'lm-page', 'lm-spectate']" :aria-label="$t('spectateBrowser.spectateBrowser')" data-testid="lm-spectate">
    <section class="lm-panel lm-grow" aria-labelledby="lm-live-h">
      <header class="hm-band">
        <h2 id="lm-live-h">{{ $t('lmBlades.spectate.liveGames') }}</h2>
        <div class="lm-band-right">
          <div v-if="forkFeaturesEnabled()" class="sf-tabs small" role="group" :aria-label="$t('spectateBrowser.spectateServer')">
            <button class="sf-tab" type="button" :aria-pressed="spectateSection === 'fumbbl'" @click="selectSpectateServer('fumbbl')">{{ $t('spectateBrowser.fumbbl') }}</button>
            <button class="sf-tab" type="button" :aria-pressed="spectateSection === 'fork'" @click="selectSpectateServer('fork')">{{ $t('spectateBrowser.superFumbbl') }}</button>
          </div>
          <span class="hm-cap lm-live"><span class="lm-dot" :data-on="spectateSection === 'fork' ? forkPolling : browserPolling" aria-hidden="true"></span>{{ $t('lmBlades.spectate.liveCount', { n: spectateSection === 'fork' ? forkGames.length : browserMatches.length }) }}</span>
          <button class="sf-btn small" type="button" :aria-label="$t('spectateBrowser.refreshLiveGames')" :title="$t('spectateBrowser.refreshLiveGames')" @click="refreshSelected">{{ $t('lmBlades.refresh') }}</button>
        </div>
      </header>
      <div v-if="spectateSection === 'fumbbl' && lmDivisions.length" class="lm-group-row" role="group" :aria-label="$t('lmBlades.spectate.division')" data-testid="lm-groups">
        <button class="lm-group-btn" type="button" :aria-pressed="!lmDivision" @click="pickLmDivision('')">{{ $t('lmBlades.all') }} <span class="lm-group-n">{{ browserMatches.length }}</span></button>
        <button v-for="d in lmDivisions" :key="d.key" class="lm-group-btn" type="button" :aria-pressed="lmDivision === d.key" :title="d.label" @click="pickLmDivision(d.key)"><span class="lm-group-name">{{ d.label }}</span> <span class="lm-group-n">{{ d.count }}</span></button>
      </div>
      <div class="lm-body lm-scroll" aria-live="polite">
        <template v-if="spectateSection === 'fork'">
          <p v-if="forkStatus" class="lm-empty">{{ forkStatus }}</p>
          <template v-else>
            <LmResultCard v-for="match in forkGames" :key="match.gameId"
              :home="{ name: match.homeTeam, coach: match.homeCoach }" :away="{ name: match.awayTeam, coach: match.awayCoach }"
              :right-side="viewerRightSide(match.homeCoach, match.awayCoach)"
              :clock="phase(match)" score-mode="vs">
              <template #actions><button class="sf-btn primary" type="button" @click="spectateFork(match.gameId)">{{ $t('lmBlades.spectate.spectate') }}</button></template>
            </LmResultCard>
          </template>
        </template>
        <template v-else>
          <p v-if="browserStatus" class="lm-empty">{{ browserStatus }}</p>
          <p v-else-if="lmShownCount === 0" class="lm-empty">{{ $t('spectateBrowser.gameList.noLiveGamesMatch') }}</p>
          <template v-else>
            <template v-for="(group, groupIndex) in lmGroups" :key="group.key">
              <div class="lm-sub-band">
                <h3 v-fit-text :data-tour="groupIndex === 0 ? 'spectate-league' : undefined" :title="group.label">{{ group.label }}</h3>
                <span class="hm-cap">({{ group.matches.length }})</span>
              </div>
              <LmResultCard v-for="(match, matchIndex) in group.matches" :key="match.id"
                :home="lmSide(match, 0)" :away="lmSide(match, 1)" :right-side="viewerRightSide(team(match, 0)?.coach, team(match, 1)?.coach)" :clock="phase(match)" :score-mode="lmHideScores ? 'hidden' : 'score'"
                :data-tour="groupIndex === 0 && matchIndex === 0 ? 'spectate-phase' : undefined" :coach-tour="groupIndex === 0 && matchIndex === 0 ? 'spectate-coach' : undefined">
                <template #actions><button class="sf-btn primary" type="button" :data-tour="groupIndex === 0 && matchIndex === 0 ? 'spectate-button' : undefined" @click="spectate(match.id)">{{ $t('lmBlades.spectate.spectate') }}</button></template>
              </LmResultCard>
            </template>
          </template>
          <!-- client walkthrough with no live game to point at: the static example card (as the Retro example row) -->
          <template v-if="tourExample && (browserStatus || lmShownCount === 0)">
            <div class="lm-sub-band" data-testid="spectate-tour-example"><h3 v-fit-text data-tour="spectate-league">{{ $t('spectateBrowser.gameList.exampleLeague') }}</h3><span class="hm-cap">{{ $t('spectateBrowser.gameList.example') }}</span></div>
            <LmResultCard data-tour="spectate-phase" coach-tour="spectate-coach" clock="H2 T3"
              :home="{ name: $t('spectateBrowser.gameList.riversideReavers'), coach: $t('spectateBrowser.gameList.examplecoach'), race: $t('spectateBrowser.gameList.human'), score: 1 }"
              :away="{ name: $t('spectateBrowser.gameList.ironjawKrumpaz'), coach: $t('spectateBrowser.gameList.anothercoach'), race: $t('spectateBrowser.gameList.orc'), score: 1 }">
              <template #actions><button class="sf-btn primary" type="button" data-tour="spectate-button" disabled :title="$t('spectateBrowser.gameList.example')">{{ $t('lmBlades.spectate.spectate') }}</button></template>
            </LmResultCard>
          </template>
        </template>
      </div>
    </section>

    <aside class="lm-col">
      <section class="lm-panel" aria-labelledby="lm-find-h">
        <header class="hm-band"><h2 id="lm-find-h">{{ $t('lmBlades.spectate.findAGame') }}</h2><span class="hm-cap">{{ $t('lmBlades.spectate.byId') }}</span></header>
        <form class="lm-body" @submit.prevent="findGame">
          <label class="sf-k" for="lm-find-id">{{ $t('lmBlades.gameId') }}</label>
          <div class="lm-row">
            <input id="lm-find-id" v-model="findGameId" class="sf-input" type="text" inputmode="numeric" autocomplete="off" :placeholder="$t('lmBlades.spectate.gameIdExample')" />
            <button class="sf-btn primary" type="submit" :disabled="!findGameValid">{{ $t('lmBlades.spectate.watch') }}</button>
          </div>
          <p class="lm-muted">{{ $t('lmBlades.spectate.findHelp') }}</p>
        </form>
      </section>

      <section v-if="spectateSection === 'fumbbl'" class="lm-panel lm-grow" aria-labelledby="lm-filter-h">
        <header class="hm-band"><h2 id="lm-filter-h">{{ $t('lmBlades.spectate.filter') }}</h2><button class="sf-btn small" type="button" @click="clearLmFilters">{{ $t('lmBlades.clear') }}</button></header>
        <div class="lm-body">
          <input v-model="browserFilter" class="sf-input" type="search" :aria-label="$t('spectateBrowser.filterLiveGamesBy')" :placeholder="$t('spectateBrowser.filterByTeamCoach')" />
          <label class="sf-check"><input v-model="lmHideScores" type="checkbox" data-testid="lm-hide-scores" /> {{ $t('lmBlades.spectate.hideScores') }}</label>
          <label class="sf-check"><input v-model="lmPastKickoff" type="checkbox" /> {{ $t('lmBlades.spectate.pastKickoff') }}</label>
        </div>
      </section>

    </aside>
  </main>
  <main v-else class="spectate-browser" :class="{ 'theme-fumbbl': spectateSection === 'fumbbl' }" :aria-label="$t('spectateBrowser.spectateBrowser')">
    <header class="browser-toolbar">
      <!-- Owner ruling (08-18): FUMBBL / Super FUMBBL selector, restyled to reuse the header's own
           branded plate buttons (.server-plate / .server-plate-fumbbl / .server-plate-super — App.vue
           global <style>, not scoped, so the classes apply unchanged here). Drives spectateSection
           only — see the script comment above. -->
      <div class="server-toggle" role="group" :aria-label="$t('spectateBrowser.spectateServer')">
        <button type="button" class="server-plate server-plate-fumbbl" :data-active="spectateSection === 'fumbbl'"
          :aria-pressed="spectateSection === 'fumbbl'" :title="$t('spectateBrowser.fumbbl')" @click="selectSpectateServer('fumbbl')">
          <img :src="fumbblLogoUrl" :alt="$t('spectateBrowser.fumbbl')" />
        </button>
        <button v-if="forkFeaturesEnabled()" type="button" class="server-plate server-plate-super" :data-active="spectateSection === 'fork'"
          :aria-pressed="spectateSection === 'fork'" :title="$t('spectateBrowser.superFumbbl')" @click="selectSpectateServer('fork')">
          <img :src="superFumbblLogoUrl" :alt="$t('spectateBrowser.superFumbbl')" />
        </button>
      </div>
      <input
        v-if="spectateSection === 'fumbbl'"
        v-model="browserFilter"
        class="browser-filter"
        type="search"
        :aria-label="$t('spectateBrowser.filterLiveGamesBy')"
        :placeholder="$t('spectateBrowser.filterByTeamCoach')"
        @keyup.enter="onFilterEnter"
      />
      <span class="toolbar-spacer" />
      <span class="live-indicator"
        :class="{ polling: spectateSection === 'fork' ? forkPolling : browserPolling }">{{ $t('spectateBrowser.live') }}</span>
      <button class="refresh-button" type="button"
        :aria-label="$t('spectateBrowser.refreshLiveGames')" :title="$t('spectateBrowser.refreshLiveGames')" @click="refreshSelected">↻</button>
    </header>

    <template v-if="spectateSection === 'fork'">
      <h2 class="group-heading super-heading">{{ $t('spectateBrowser.superFumbbl2') }}</h2>
      <section class="game-list super-list" :aria-label="$t('spectateBrowser.gameList.superFumbblLiveGames')" aria-live="polite">
        <div v-if="forkStatus" class="list-status">{{ forkStatus }}</div>
        <div v-else class="rows">
          <!-- Owner 10-01: the fork's /games feed carries no race, TV or score - crests fall back to initials,
               the race/TV lines are omitted and the centre keeps its truthful "vs". Owner 12-02: the viewer's team (else
               the home team) right (forkSlots). -->
          <article v-for="match in forkGames" :key="match.gameId" class="game-row">
            <div class="row-team home">
              <span class="row-logo logo-fallback" aria-hidden="true">{{ initials(forkSlots(match).left.name) }}</span>
              <span class="row-text">
                <strong class="row-name">{{ forkSlots(match).left.name || '—' }}</strong>
                <small class="row-meta row-coach">{{ forkSlots(match).left.coach || '—' }}</small>
              </span>
            </div>
            <div class="row-centre">
              <span class="row-phase">{{ phase(match) }}</span>
              <span class="row-score row-score-vs">vs</span>
            </div>
            <div class="row-right">
              <div class="row-team away">
                <span class="row-logo logo-fallback" aria-hidden="true">{{ initials(forkSlots(match).right.name) }}</span>
                <span class="row-text">
                  <strong class="row-name">{{ forkSlots(match).right.name || '—' }}</strong>
                  <small class="row-meta row-coach">{{ forkSlots(match).right.coach || '—' }}</small>
                </span>
              </div>
              <button class="bevel spectate-button" type="button" @click="spectateFork(match.gameId)"><DisplayCaps :text="$t('spectateBrowser.gameList.spectate')" /></button>
            </div>
          </article>
        </div>
      </section>
    </template>

    <template v-else>
      <!-- Owner 09-15: the "▶ FUMBBL" heading under the FUMBBL plate is gone — the plate already names the source. -->
      <section class="game-list testbed-list" :aria-label="$t('spectateBrowser.gameList.fumbblLiveGames')" aria-live="polite">
        <div v-if="browserStatus" class="list-status">{{ browserStatus }}</div>
        <div v-else-if="filteredMatches.length === 0" class="list-status">{{ $t('spectateBrowser.gameList.noLiveGamesMatch') }}</div>
        <div v-else class="rows">
          <template v-for="(group, groupIndex) in groupedMatches" :key="group.key">
          <!-- Owner 12-02 ("Right side becomes the default Home position"; Sol 12-02): the viewer's team when the viewer
               coaches one, else the home team (teams[0]), in the right box (liveSlots); the score reads left - right.
               Each crest keeps its team's kit. The row-team home / away classes are the box positions. -->
          <h3 class="competition-heading" :data-tour="groupIndex === 0 ? 'spectate-league' : undefined" :title="group.label">{{ group.label }} <span class="competition-count">{{ group.matches.length }}</span></h3>
          <article v-for="(match, matchIndex) in group.matches" :key="match.id" class="game-row">
            <div class="row-team home">
              <img v-if="crest(team(match, liveSlots(match).left)?.race, kitOf(liveSlots(match).left))" class="row-logo" :src="crest(team(match, liveSlots(match).left)?.race, kitOf(liveSlots(match).left))!" alt="" />
              <span v-else class="row-logo logo-fallback" aria-hidden="true">{{ initials(team(match, liveSlots(match).left)?.name) }}</span>
              <span class="row-text">
                <strong class="row-name">{{ team(match, liveSlots(match).left)?.name || '—' }}</strong>
                <small :data-tour="groupIndex === 0 && matchIndex === 0 ? 'spectate-coach' : undefined" class="row-meta row-coach">{{ team(match, liveSlots(match).left)?.coach || '—' }}</small>
                <small v-if="team(match, liveSlots(match).left)?.race" class="row-meta row-race">{{ team(match, liveSlots(match).left)?.race }}</small>
                <small v-if="formatTeamValue(team(match, liveSlots(match).left)?.tv)" class="row-meta row-tv">{{ formatTeamValue(team(match, liveSlots(match).left)?.tv) }}</small>
              </span>
            </div>
            <div class="row-centre">
              <span :data-tour="groupIndex === 0 && matchIndex === 0 ? 'spectate-phase' : undefined" class="row-phase">{{ phase(match) }}</span>
              <span class="row-score"><span class="row-score-n">{{ team(match, liveSlots(match).left)?.score ?? 0 }}</span><span class="row-score-dash">&ndash;</span><span class="row-score-n">{{ team(match, liveSlots(match).right)?.score ?? 0 }}</span></span>
            </div>
            <div class="row-right">
              <div class="row-team away">
                <img v-if="crest(team(match, liveSlots(match).right)?.race, kitOf(liveSlots(match).right))" class="row-logo" :src="crest(team(match, liveSlots(match).right)?.race, kitOf(liveSlots(match).right))!" alt="" />
                <span v-else class="row-logo logo-fallback" aria-hidden="true">{{ initials(team(match, liveSlots(match).right)?.name) }}</span>
                <span class="row-text">
                  <strong class="row-name">{{ team(match, liveSlots(match).right)?.name || '—' }}</strong>
                  <small class="row-meta row-coach">{{ team(match, liveSlots(match).right)?.coach || '—' }}</small>
                  <small v-if="team(match, liveSlots(match).right)?.race" class="row-meta row-race">{{ team(match, liveSlots(match).right)?.race }}</small>
                  <small v-if="formatTeamValue(team(match, liveSlots(match).right)?.tv)" class="row-meta row-tv">{{ formatTeamValue(team(match, liveSlots(match).right)?.tv) }}</small>
                </span>
              </div>
              <button class="bevel spectate-button" type="button" :data-tour="groupIndex === 0 && matchIndex === 0 ? 'spectate-button' : undefined" @click="spectate(match.id)"><DisplayCaps :text="$t('spectateBrowser.gameList.spectate')" /></button>
            </div>
          </article>
          </template>
        </div>
        <!-- Owner 10-06 (client walkthrough): no live games to point at - a static EXAMPLE row, same classes. Owner 12-02:
             the home team (Riverside Reavers) on the right, as in the live rows. -->
        <div v-if="tourExample && (browserStatus || filteredMatches.length === 0)" class="rows tour-example" data-testid="spectate-tour-example">
          <h3 class="competition-heading" data-tour="spectate-league">{{ $t('spectateBrowser.gameList.exampleLeague') }} <span class="competition-count">{{ $t('spectateBrowser.gameList.example') }}</span></h3>
          <div class="game-row" role="article" :aria-label="$t('spectateBrowser.gameList.exampleLiveGame')">
            <div class="row-team home">
              <span class="row-logo logo-fallback" aria-hidden="true">{{ initials('Ironjaw Krumpaz') }}</span>
              <span class="row-text">
                <strong class="row-name">{{ $t('spectateBrowser.gameList.ironjawKrumpaz') }}</strong>
                <small class="row-meta row-coach" data-tour="spectate-coach">{{ $t('spectateBrowser.gameList.anothercoach') }}</small>
                <small class="row-meta row-race">{{ $t('spectateBrowser.gameList.orc') }}</small>
              </span>
            </div>
            <div class="row-centre">
              <span class="row-phase" data-tour="spectate-phase">H2 T3</span>
              <span class="row-score"><span class="row-score-n">1</span><span class="row-score-dash">&ndash;</span><span class="row-score-n">1</span></span>
            </div>
            <div class="row-right">
              <div class="row-team away">
                <span class="row-logo logo-fallback" aria-hidden="true">{{ initials('Riverside Reavers') }}</span>
                <span class="row-text">
                  <strong class="row-name">{{ $t('spectateBrowser.gameList.riversideReavers') }}</strong>
                  <small class="row-meta row-coach">{{ $t('spectateBrowser.gameList.examplecoach') }}</small>
                  <small class="row-meta row-race">{{ $t('spectateBrowser.gameList.human') }}</small>
                </span>
              </div>
              <button class="bevel spectate-button" type="button" data-tour="spectate-button" disabled :title="$t('spectateBrowser.gameList.example')"><DisplayCaps :text="$t('spectateBrowser.gameList.spectate')" /></button>
            </div>
          </div>
        </div>
      </section>
    </template>
  </main>
</template>

<style scoped>
.spectate-browser {
  box-sizing: border-box;
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 12px;
  width: 100%;
  /* Owner ruling (08-18, viewport reflow): was a hard 1440px cap, same idiom as TeamBuilder's
     08-17 reflow — relaxed to a generous ceiling so the blade keeps growing with the window. */
  max-width: var(--console-column-width, min(2200px, 94vw));
  min-height: 0;
  margin: 0 auto;
  padding: clamp(18px, 1.4vw, 28px) clamp(20px, 1.6vw, 32px);
  color: var(--ui-text);
  background: var(--ui-surface);
}

/* Owner ruling (08-18, addition to ruling 2/3): when the FUMBBL section is showing, the blade's OWN
   surface (background/panels/list rows) themes to the FUMBBL brand — the cream/parchment the header's
   FUMBBL plate already uses. Reuses the EXISTING fixed brand tokens (theme-independent CONSOLE_PALETTE
   entries in apps/tauri/src/game/theme.ts: --ui-eggshell / --ui-old-lace / --ui-forest — the same colors
   the header .server-plate-fumbbl plate is built from) rather than minting new --fumbbl-* hexes, since
   that token set already exists. Scoped (this file is `<style scoped>`) to THIS blade's own elements only
   — the app shell/header and the Super FUMBBL section are untouched (Super FUMBBL keeps the dark theme).
   Instant swap, no transition, per the ruling. */
.spectate-browser.theme-fumbbl {
  color: var(--ui-forest);
  background: var(--ui-eggshell);
}
.theme-fumbbl .browser-filter {
  border-color: var(--ui-forest);
  color: var(--ui-forest);
  background: var(--ui-old-lace);
}
.theme-fumbbl .browser-filter::placeholder { color: color-mix(in srgb, var(--ui-forest) 55%, transparent); }
.theme-fumbbl .refresh-button {
  border-color: var(--ui-forest);
  color: var(--ui-forest);
  background: var(--ui-old-lace);
}
.theme-fumbbl .testbed-heading { color: var(--ui-forest); }
.theme-fumbbl .game-list {
  border-color: var(--ui-forest);
  background: var(--ui-eggshell);
  box-shadow: 0 4px 14px rgba(0, 0, 0, .18);
}
.theme-fumbbl .list-status { color: color-mix(in srgb, var(--ui-forest) 65%, transparent); }

.browser-toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.server-toggle {
  display: flex;
  flex: 0 0 auto;
  gap: 0.45rem;
}

/* Owner ruling (08-18): the FUMBBL / Super FUMBBL selector reuses the header's own .server-plate
   button design verbatim (App.vue global <style>) rather than a bespoke pill — see the template
   comment. No plate CSS is duplicated here.

   Owner ruling (08-18, viewport reflow): the plates themselves scale up in THIS blade only —
   these size/img rules win over the App.vue global .server-plate defaults on specificity
   (two classes vs one) without touching the header's own fixed-size plates. */
.server-toggle .server-plate {
  width: clamp(132px, 7vw, 190px);
  height: clamp(52px, 2.8vw, 76px);
}
.server-toggle .server-plate-fumbbl img { max-width: clamp(108px, 5.8vw, 155px); max-height: clamp(24px, 1.3vw, 35px); }
.server-toggle .server-plate-super img { max-width: clamp(112px, 6vw, 160px); max-height: clamp(42px, 2.3vw, 60px); }

.browser-filter {
  flex: 1;
  max-width: clamp(520px, 42vw, 820px); /* owner 09-15: wide enough for the full placeholder */
  min-width: 320px;
  box-sizing: border-box;
  border: 1px solid var(--ui-border);
  border-radius: 4px;
  padding: clamp(7px, 0.55vw, 11px) clamp(12px, 0.9vw, 18px);
  color: var(--ui-text);
  background: var(--ui-surface-2);
  font: inherit;
  font-size: max(var(--ui-min-primary-text-size, 16px), clamp(13px, 1vw, 17px));
}

.browser-filter::placeholder { color: var(--ui-muted); }
.browser-filter:focus-visible,
.refresh-button:focus-visible,
.spectate-button:focus-visible {
  outline: 2px solid var(--ui-focus-halo);
  box-shadow: 0 0 0 4px var(--ui-focus);
}

.toolbar-spacer { flex: 1; }
.live-indicator {
  color: var(--ui-success);
  font-size: max(var(--ui-min-text-size, 12px), clamp(12px, 0.85vw, 15px));
  letter-spacing: .1em;
}
.live-indicator.polling { animation: live-pulse 2s ease-in-out infinite; }

.refresh-button {
  display: grid;
  place-items: center;
  width: clamp(32px, 2.2vw, 42px);
  height: clamp(30px, 2.1vw, 40px);
  padding: 0;
  border: 2px outset color-mix(in srgb, var(--ui-text) 24%, var(--ui-surface-2));
  border-radius: 4px;
  color: var(--ui-text);
  background: var(--ui-surface-2);
  font: inherit;
  font-size: max(var(--ui-min-primary-text-size, 16px), clamp(17px, 1.2vw, 22px));
  cursor: pointer;
}

.refresh-button:hover { filter: brightness(1.25); }

.group-heading {
  margin: 0;
  font-size: max(var(--ui-min-primary-text-size, 16px), clamp(13px, 0.95vw, 16px));
  font-weight: 500;
  letter-spacing: .16em;
}
.super-heading { color: var(--ui-skill-strength); }
.testbed-heading { color: var(--ui-gold); }
/* Owner 09-07: competition sub-headings inside the FUMBBL list (tournament group · tournament, or division · scheduler). */
.competition-heading {
  margin: 10px 0 2px;
  padding: 4px 10px;
  font-family: var(--font-display);
  font-size: max(var(--ui-min-text-size, 12px), 0.95rem);
  font-weight: 800;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: #1b4a2a; /* owner 09-07: dark green (no gold), on a firmer beige plate */
  border-left: 3px solid #1b4a2a;
  background: rgba(0, 0, 0, 0.14);
}
.competition-count { margin-left: 8px; font-size: 0.8em; opacity: 0.7; }

.game-list {
  min-height: 0;
  overflow: auto;
  scrollbar-gutter: stable both-edges; /* the scroll bar must not push the rows (and the score) off the centre line */
  border: 1px solid var(--ui-border);
  border-radius: 6px;
  background: var(--ui-surface);
  box-shadow: 0 4px 14px rgba(0, 0, 0, .55);
}
/* Owner 08-19: fill the viewport instead of a fixed 560px cap — the blade is already a flex column
   (flex:1 + min-height:0 up the chain from .shell's 100vh), so the list grows to the spare height
   and its own overflow:auto only scrolls once rows exceed the filled space. */
.super-list,
.testbed-list { flex: 1 1 auto; }

.rows { display: grid; align-content: start; gap: 10px; padding: 10px; }
/* Owner 10-01: game rows speak the Play blade's language (PlayView.vue .game-row / .row-* / .bevel, duplicated here -
   no shared extraction). THREE bevelled panels lifted off an eggshell row: home | phase over score | away; the right
   column holds the away panel AND the Spectate button (.row-right) so the outer columns are equal and the centre
   panel sits on the row's centre line. The Play palette applies to the rows in both lists. */
.game-row {
  --pb-text: var(--ui-forest, #1A401C);
  --pb-muted: color-mix(in srgb, var(--ui-forest, #1A401C) 62%, transparent);
  --pb-line: color-mix(in srgb, var(--ui-forest, #1A401C) 28%, transparent);
  --pb-carmine: #790004;
  /* S85: as on the Play blade - the centre panel is the smallest and on the page's centre line; the right column is
     shared by the away panel and the Spectate button (.row-right). */
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(170px, .26fr) minmax(0, 1fr);
  align-items: stretch;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--pb-line);
  border-radius: 4px;
  color: var(--pb-text);
  background: var(--ui-eggshell, #E7DDC7);
}
.row-team, .row-centre {
  box-sizing: border-box;
  padding: 10px 14px;
  border: 1px solid color-mix(in srgb, var(--pb-text) 30%, transparent);
  border-radius: 6px;
  background: var(--ui-old-lace, #F8F5E7);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .9), inset 0 -3px 0 rgba(26, 64, 28, .12), 0 3px 7px rgba(26, 64, 28, .24);
}
.row-team { display: flex; align-items: center; gap: 14px; min-width: 0; }
.row-right { display: flex; align-items: stretch; gap: 12px; min-width: 0; }
.row-right > .row-team { flex: 1 1 0; }
.row-right > .bevel { align-self: center; flex: none; }
.row-team.away { flex-direction: row-reverse; text-align: right; }
.row-logo { box-sizing: border-box; flex: 0 0 128px; width: 128px; height: 128px; object-fit: contain; image-rendering: pixelated; }
.logo-fallback { display: grid; place-items: center; border: 1px solid var(--pb-line); border-radius: 4px; color: var(--pb-text); background: var(--ui-old-lace, #F8F5E7); font-size: 28px; letter-spacing: .06em; }
.row-text { display: grid; gap: 6px; min-width: 0; } /* name / coach / race / TV, evenly spaced */
.row-name { color: var(--pb-text); font-size: 24px; font-weight: 500; line-height: 1.15; overflow-wrap: break-word; }
.row-meta { color: var(--pb-muted); font-size: 18px; line-height: 1.2; overflow-wrap: break-word; }
.row-coach { color: var(--pb-text); } /* coach names in the darker green */
.row-centre { display: grid; justify-items: center; align-content: center; gap: 6px; min-width: 0; }
.row-phase { color: var(--pb-text); font-size: 18px; letter-spacing: .12em; text-transform: uppercase; white-space: nowrap; }
.row-score {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  column-gap: .35em;
  align-items: baseline;
  justify-self: stretch;
  color: var(--pb-carmine);
  font-family: var(--font-display);
  font-size: 42px;
  font-weight: 800;
  line-height: 1;
  text-shadow: 2px 2px 0 rgba(26, 64, 28, .18);
  white-space: nowrap;
}
.row-score-n:first-child { text-align: right; }
.row-score-n:last-child { text-align: left; }
/* Fork rows: no score on the wire - the truthful "vs", centred in the score's style. */
.row-score.row-score-vs { display: block; justify-self: center; }

/* The Play blade's Black/Red action button (PlayView .bevel + .resume-button sizing). */
.bevel {
  padding: 12px 26px;
  border: 2px outset #a83236;
  border-radius: 4px;
  color: #fff;
  background: var(--pb-carmine, #790004);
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
.spectate-button { font-size: 22px; padding: 10px 22px; white-space: nowrap; }

.list-status {
  padding: 20px;
  color: var(--ui-muted);
  font-size: max(var(--ui-min-primary-text-size, 16px), clamp(13px, 0.95vw, 16px));
  text-align: center;
}

@keyframes live-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: .35; }
}

/* Windows under ~1500px: the away panel shares its column with the Spectate button, so shrink the crest, the centre
   panel and the team name rather than wrap names letter by letter. */
@media (max-width: 1500px) {
  .spectate-button { font-size: 20px; padding: 10px 12px; }
  .row-logo { flex-basis: 88px; width: 88px; height: 88px; }
  .row-name { font-size: 20px; }
  .row-score { font-size: 34px; }
}

@media (max-width: 640px) {
  .spectate-browser { padding: 12px; }
  .browser-filter { order: 2; max-width: none; width: 100%; }
  .toolbar-spacer { display: none; }
  .live-indicator { margin-left: auto; }
  .bevel { font-size: 18px; padding: 10px 18px; }
  .game-row { grid-template-columns: 1fr; }
  .row-right { flex-direction: column; }
  .row-right > .bevel { align-self: stretch; }
  .row-logo { width: 64px; height: 64px; flex-basis: 64px; }
  .logo-fallback { font-size: 18px; }
  .row-team.away { flex-direction: row; text-align: left; }
}
</style>
