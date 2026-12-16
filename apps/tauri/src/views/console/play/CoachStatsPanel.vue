<script setup lang="ts">
/**
 * Owner 11-03 (spec-coach-card-stats-2026-11-03.md): the coach card's EXPANDED stats panel - win rate by race,
 * matchups, TDs and casualties per game, dice luck by category over 10 / 25 / all games with armour breaks vs expected,
 * a FUMBBL / Super FUMBBL / all filter and a footer. Everything from the LOCAL game history (game/coachGameHistory.ts)
 * through game/coachStats.ts: server-derived numbers only, and no request except the footer's sync button (below).
 *
 * A modal dialog: focus moves to it on open and is trapped in it (Tab / Shift+Tab), Escape and the close button close
 * it, the controller drives it through v-pad-focus (B = close). Modern / Retro: under Settings > Interface style Modern
 * the overlay carries `.sf-lm` (teleported dialogs opt in on their own root) and wears the League Manager panel
 * (lm-panel, hm-band, sf-btn, sf-table; lm-blades.css); Retro keeps the Play blade's parchment card (scoped below).
 * Static numbers, no counting animation; the entrance fade is off under reduced motion.
 *
 * Owner 11-04: "Win rate by race", "Matchups" (every opponent race met, no top-5 cap) and "Opponent coaches" each
 * scroll inside a box about six rows tall, their column headers sticky. Each box is a focus stop (Tab, the D-pad): the
 * mouse wheel scrolls the box under it, the arrow / Page / Home / End keys the focused box, and the right stick and
 * LB / RB the box that holds the controller focus while it can still move that way (then the panel body, as before, so
 * the sections below stay reachable).
 *
 * Owner 11-04: the Dice luck table's Action row has a "Details" control: a pop-out (CoachStatsPopout.vue) splitting MY
 * action rolls by roll kind (Dodge, Rush, Jump, Leap, Pick-up ... grouped Movement / Ball handling / Negative traits /
 * Other, most rolls first) over the last 10 / 25 / all games, from each record's optional `actionKinds` (the end
 * screen's own action bucket, split). The end-of-game Dice view is untouched.
 *
 * Owner 11-04: "Extra stats" (by the footer; named apart from the card's own "More stats" link) opens a second pop-out,
 * the home for further stats in sections. First section: win rate against the opponent's Coach Rating, in the CR bands
 * of coachStats.CR_BANDS, from each record's optional `opponentCr` (the game-load rank bar's own lookup).
 *
 * Owner 11-04 ("We can also grow this pane", then "a bit larger"): the panel is min(1600px, 96vw) wide and up to 92vh
 * tall, its body scrolling inside; the type is ~+20% over the first version (1.2rem body, headers to match) and the
 * table rows grow with it (36 px). Tables sit three to a row (Win rate by race | Matchups | Opponent coaches), then
 * Per game beside the Dice luck table; one column under 1000 px. At 1280 x 720 the panel is 1229 x 662: nothing clips.
 *
 * Owner 11-12: the footer's "Sync FUMBBL games" button (game/coachStatsSync.ts) adds the logged-in coach's last 30
 * FUMBBL games to the history, on a press only, once a day per coach, with "Syncing 7 of 30" progress and a Cancel.
 * Shown only on Official FUMBBL and only when this panel shows the logged-in coach. It is the panel's only request.
 *
 * Owner 12-10 (spec-statistics-panel-2026-12-10, Q1-Q15): this is now the ONE Statistics panel ("Coach statistics").
 * The end-of-game Dice button opens it on This game; the coach card opens it on Last 10. A range selector (This game /
 * Last 10 / Last 25 / All) and filters (your team, your race, opponent race) head three panes: Statistics (you and your
 * opponents side by side: tiles, the luck chain, dice luck, game flow, kick-off, by turn, actions - StatsSections.vue),
 * Team detail (one team at a time: the end-of-game dice view for This game, the dice luck windows over the history)
 * and Coach record (races, matchups, opponent coaches, per game). The Action rolls pop-out is now the Actions section.
 * The first open in a session backfills statistics from the wire logs this client wrote, with a progress line, and the
 * footer's "Rebuild from logs" runs it again (game/statsBackfill.ts).
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type Directive } from 'vue';
import StatsSections from './StatsSections.vue';
import {
  filterChoices, gamesInRange, HISTORY_RANGES, NO_FILTERS, statsView, type StatsFilters, type StatsRange,
} from '../../../game/statsPanel';
import type { StatsV2Record } from '../../../game/statsFold';
import { ensureStatsBackfill, rebuildStatsFromLogs, shellStatsBackfillDeps, statsBackfill } from '../../../game/statsBackfill';
import { settings } from '../../../game/settings';
import { lmRootClass } from '../../../game/lmTheme';
import { motionReduced } from '../../../game/accessibilityModes';
import {
  PAD_FOCUS_PRIORITY, padFocusControllerMode, padFocusedControl, registerPadFocusScope, removeWindowX, syncWindowX, unregisterPadFocusScope,
  updatePadFocusScope,
} from '../../../game/cardFocus';
import { COACH_LUCK_KEYS, type CoachGameRecord, type CoachLuckKey, type CoachStatKey } from '../../../game/coachGameHistory';
import { COACH_SYNC_GAMES, cancelCoachStatsSync, coachSyncState, coachSyncVisible, readCoachSyncAvailability } from '../../../game/coachStatsSync';
import { coachSyncStorage, syncFumbblCoachGames } from '../../../game/coachStatsSyncRuntime';
import {
  actionBreakdown, crBands, koRecoveries, diceWindows, filterByServer, historySince, matchups, opponentCoaches, perGameStats, raceRecords, recordText, signedLuck,
  type CoachServerFilter, type LuckSummary,
} from '../../../game/coachStats';
import { t } from '../../../i18n';
import CoachStatsPopout from './CoachStatsPopout.vue';
import { forkFeaturesEnabled } from '../../../game/forkAccess';

/** One game's statistics for the This game range: the block read from the coach's side ("you" first) and the names of
 *  the two columns (the team names). A spectator reads the home team as "you". */
export interface ThisGameStats { record: StatsV2Record | null; you: string; them: string }

const props = withDefaults(defineProps<{
  games: readonly CoachGameRecord[];
  name: string;
  /** the game just played or watched (from the end-of-game panel), or null (the coach card) */
  thisGame?: ThisGameStats | null;
  initialRange?: StatsRange;
  /** the history ranges and the Coach record pane (false for a spectator's end-of-game view) */
  history?: boolean;
  /** the log folder this client writes (the shell); off in the web build and in tests */
  backfill?: (() => string) | null;
  /** opened from the game view: follows the in-game interface style (Settings > Interface style, in game) */
  inGame?: boolean;
  /** Owner 12-16: the main screen's Statistics tab shows the panel as the page itself: not a dialog, no close button,
   *  no backdrop, no focus trap (the ribbon and the rest of the shell stay reachable). */
  inline?: boolean;
  /** Inline only: a shell window (Settings, Game Menu, a report, the login window...) is over the page, so the controller
   *  is not this page's (Neon r1: its scope stood down nowhere else and the pad acted behind the window). */
  padBlocked?: boolean;
}>(), { thisGame: null, initialRange: 'last10', history: true, backfill: null, inGame: false, inline: false, padBlocked: false });
const emit = defineEmits<{ close: []; teamDetail: [side: 'you' | 'them'] }>();

const styleNow = computed(() => (props.inGame ? settings.uiGameStyle : settings.uiStyle));
const modern = computed(() => styleNow.value === 'modern');
const lmClass = computed(() => lmRootClass(styleNow.value));
const reduced = computed(() => motionReduced());
const filter = ref<CoachServerFilter>('all');
const FILTERS: CoachServerFilter[] = ['all', 'fumbbl', 'super'];
const FILTER_LABEL: Record<CoachServerFilter, string> = { all: 'coachStats.filter.all', fumbbl: 'coachStats.filter.fumbbl', super: 'coachStats.filter.super' };
// Owner 11-04: the server filter (and its Super FUMBBL label) shows only with fork features; the card already hands a
// public run its FUMBBL games only.
const showServerFilter = computed(() => forkFeaturesEnabled());
/** Owner 12-10: without fork features the panel itself keeps FUMBBL games only, whatever its caller passed - every
 *  figure, count, empty state and the footer read this list, never `props.games` */
const ownGames = computed(() => (showServerFilter.value ? props.games : filterByServer(props.games, 'fumbbl')));
const serverShown = computed(() => (showServerFilter.value ? filterByServer(ownGames.value, filter.value) : ownGames.value));

// ---- owner 12-10: range, filters, panes ----
const RANGES = computed<StatsRange[]>(() => [...(props.thisGame ? ['game' as const] : []), ...(props.history ? HISTORY_RANGES : [])]);
const range = ref<StatsRange>(RANGES.value.includes(props.initialRange) ? props.initialRange : RANGES.value[0] ?? 'last10');
const RANGE_LABEL: Record<StatsRange, string> = { game: 'stats.range.game', last10: 'stats.range.last10', last25: 'stats.range.last25', all: 'stats.range.all' };
const isGame = computed(() => range.value === 'game');
const filters = ref<StatsFilters>({ ...NO_FILTERS });
const choices = computed(() => filterChoices(serverShown.value));
const filtersActive = computed(() => !!(filters.value.team || filters.value.race || filters.value.oppRace));
function clearFilters(): void { filters.value = { ...NO_FILTERS }; }
// Neon 12-11: a choice the server filter no longer offers is dropped (a blank select still filtering everything out)
watch(choices, (c) => {
  const f = filters.value;
  if (f.team && !c.teams.includes(f.team)) f.team = '';
  if (f.race && !c.races.includes(f.race)) f.race = '';
  if (f.oppRace && !c.oppRaces.includes(f.oppRace)) f.oppRace = '';
});
/** the history games the Coach record pane and the dice windows read: the server filter, then the three filters */
const shown = computed(() => gamesInRange(serverShown.value, 'all', filters.value));
/** the range's games (newest first) */
const rangeGames = computed(() => (isGame.value ? [] : gamesInRange(serverShown.value, range.value as Exclude<StatsRange, 'game'>, filters.value)));
const view = computed(() => statsView(isGame.value ? [props.thisGame?.record ?? null] : rangeGames.value.map((g) => g.statsV2 ?? null)));
const columns = computed(() => (isGame.value && props.thisGame ? { you: props.thisGame.you, them: props.thisGame.them } : { you: t('stats.col.you'), them: t('stats.col.them') }));
const rangeActions = computed(() => (isGame.value ? null : actionBreakdown(rangeGames.value, null)));
const coverageText = computed(() => {
  const c = view.value.coverage;
  if (isGame.value) return c.recorded ? (c.partial ? t('stats.coverage.gamePartial') : '') : t('stats.coverage.gameNone');
  const parts = [t('stats.coverage.games', { n: c.games })];
  if (c.games && c.recorded < c.games) parts.push(t('stats.coverage.missing', { n: c.games - c.recorded }));
  if (c.partial) parts.push(t('stats.coverage.partial', { n: c.partial }));
  return parts.join(' · ');
});
type Pane = 'stats' | 'detail' | 'record';
const PANES = computed<Pane[]>(() => (props.history ? ['stats', 'detail', 'record'] : ['stats', 'detail']));
const PANE_LABEL: Record<Pane, string> = { stats: 'stats.pane.stats', detail: 'stats.pane.detail', record: 'stats.pane.record' };
const pane = ref<Pane>('stats');
/** The pane tabs: arrow keys move along them (the WAI tabs pattern), Home / End the ends. */
function onTabKeydown(event: KeyboardEvent): void {
  const list = PANES.value, at = list.indexOf(pane.value);
  const next = event.key === 'ArrowRight' ? (at + 1) % list.length : event.key === 'ArrowLeft' ? (at - 1 + list.length) % list.length
    : event.key === 'Home' ? 0 : event.key === 'End' ? list.length - 1 : -1;
  if (next < 0) return;
  event.preventDefault();
  pane.value = list[next]!;
  void nextTick(() => root.value?.querySelector<HTMLElement>(`[data-pane-tab="${pane.value}"]`)?.focus());
}

// ---- owner 12-10 (Q14): the wire-log backfill, once a session, and "Rebuild from logs" ----
const backfillDeps = computed(() => (props.backfill && props.history ? shellStatsBackfillDeps(props.backfill) : null));
onMounted(() => { if (backfillDeps.value) void ensureStatsBackfill(backfillDeps.value); });
const backfillBusy = computed(() => statsBackfill.phase === 'listing' || statsBackfill.phase === 'folding');
const backfillText = computed(() => {
  const b = statsBackfill;
  if (!backfillDeps.value) return '';
  if (b.phase === 'listing') return t('stats.backfill.listing');
  if (b.phase === 'folding') return t('stats.backfill.progress', { i: b.index, n: b.total });
  if (b.phase === 'unsupported') return t('stats.backfill.unsupported');
  if (b.phase === 'failed') return t('stats.backfill.failed');
  if (b.phase === 'done' && (b.added || b.failed)) return b.failed ? t('stats.backfill.doneSkipped', { n: b.added, failed: b.failed }) : t('stats.backfill.done', { n: b.added });
  return '';
});
function rebuild(): void { if (backfillDeps.value && !backfillBusy.value) void rebuildStatsFromLogs(backfillDeps.value); }
/** Sol r4: the Coach record reads the selected range (This game shows the whole filtered history: one game is no record) */
const recordGames = computed(() => (isGame.value ? shown.value : rangeGames.value));
const races = computed(() => raceRecords(recordGames.value));
const vs = computed(() => matchups(recordGames.value));
const coaches = computed(() => opponentCoaches(recordGames.value));
const avg = computed(() => perGameStats(recordGames.value));
/** Owner 11-04: the end screen's own Statistics labels, plus Dodges. */
const STAT_LABEL: Record<CoachStatKey, string> = {
  touchdowns: 'cards.postGame.postgameStats.touchdowns', casualties: 'cards.postGame.postgameStats.casualties',
  blocks: 'cards.postGame.postgameStats.blocks', fouls: 'cards.postGame.postgameStats.fouls',
  dodges: 'coachStats.perGame.dodges', spp: 'cards.postGame.postgameStats.sppEarned',
};
const windows = computed(() => diceWindows(shown.value));

const DETAIL_WINDOWS: (number | null)[] = [10, 25, null];
const actionVerdict = (v: 'lucky' | 'even' | 'unlucky' | null) => (v === 'lucky' ? t('pg.luck.lucky') : v === 'unlucky' ? t('pg.luck.unlucky') : t('coachStats.luck.even'));

// ---- owner 11-04: the Extra stats pop-out (win rate vs coach rating, and later sections) ----
const extraOpen = ref(false);
const extraBtn = ref<HTMLButtonElement | null>(null);
const cr = computed(() => crBands(shown.value));
const BAND_LABEL: Record<string, string> = {
  under1400: 'coachStats.cr.band.under1400', 1400: 'coachStats.cr.band.1400', 1500: 'coachStats.cr.band.1500',
  1600: 'coachStats.cr.band.1600', 1700: 'coachStats.cr.band.1700',
};
/** Owner 11-04: KO recoveries (mine and the opponents') over the last 10 / 25 / all games. */
const koWindow = ref<number | null>(null);
const ko = computed(() => koRecoveries(shown.value, koWindow.value));
const koRows = computed(() => [
  { side: 'for', label: 'coachStats.ko.mine', row: ko.value.for },
  { side: 'against', label: 'coachStats.ko.theirs', row: ko.value.against },
].filter((r) => r.row));
function openExtra(): void { extraOpen.value = true; }
function closeExtra(): void {
  extraOpen.value = false;
  void nextTick(() => extraBtn.value?.focus());
}
const since = computed(() => historySince(ownGames.value));
const sinceText = computed(() => (since.value == null ? '' : new Date(since.value).toLocaleDateString()));
/** Owner 11-12: how many of the shown games the sync added (the footer says so; they were not played in this client). */
const syncedCount = computed(() => ownGames.value.filter((g) => g.synced).length);

// ---- owner 11-12: Sync FUMBBL games ----
const syncVisible = computed(() => coachSyncVisible({ serverTarget: settings.activeServerTarget, loggedInCoach: settings.coach, shownCoach: props.name }));
const now = ref(Date.now());
const nowTimer = setInterval(() => { now.value = Date.now(); }, 30_000);
/** another window writing the cooldown or the lease re-reads it here at once */
const onStorage = () => { now.value = Date.now(); };
if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
onBeforeUnmount(() => { clearInterval(nowTimer); if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage); });
/** available / cooling (until) / busy (another window syncs) / unavailable (the cooldown cannot be saved) */
const availability = computed(() => { void coachSyncState.running; return readCoachSyncAvailability(coachSyncStorage(), settings.coach, now.value); });
const cooldownUntil = computed(() => (availability.value.state === 'cooling' ? availability.value.until : null));
const cooldownText = computed(() => (cooldownUntil.value == null ? '' : new Date(cooldownUntil.value).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })));
/** this coach's sync is the one running (another coach's run never shows here) */
const syncRunning = computed(() => coachSyncState.running && coachSyncState.coach.toLowerCase() === settings.coach.trim().toLowerCase());
const syncBlocked = computed(() => availability.value.state !== 'available' || coachSyncState.running);
const syncButtonText = computed(() => {
  const a = availability.value;
  if (a.state === 'cooling') return t('coachStats.sync.cooldown', { time: cooldownText.value });
  if (a.state === 'busy') return t('coachStats.sync.busy');
  return t('coachStats.sync.button');
});
const syncProgressText = computed(() => {
  const p = coachSyncState.progress;
  return !p || p.phase === 'listing' ? t('coachStats.sync.listing') : t('coachStats.sync.progress', { i: p.index, n: p.total });
});
const syncResultText = computed(() => {
  if (availability.value.state === 'unavailable') return t('coachStats.sync.unavailable');
  const r = coachSyncState.last;
  if (!r || coachSyncState.coach.toLowerCase() !== settings.coach.trim().toLowerCase()) return '';
  const notes: string[] = [];
  if (r.status === 'failed') notes.push(t('coachStats.sync.failed'));
  else if (r.status === 'cancelled') notes.push(t('coachStats.sync.cancelled', { n: r.imported }));
  else if (r.status === 'busy') notes.push(t('coachStats.sync.busy'));
  else if (r.status === 'unavailable') notes.push(t('coachStats.sync.unavailable'));
  else if (r.status === 'stopped') notes.push(t('coachStats.sync.stopped'));
  else if (r.status === 'done') notes.push(r.failed ? t('coachStats.sync.doneSkipped', { n: r.imported, failed: r.failed }) : t('coachStats.sync.done', { n: r.imported }));
  if (r.status !== 'failed' && !r.listComplete) notes.push(t('coachStats.sync.incomplete'));
  if (r.notAdded) notes.push(t('coachStats.sync.notAdded', { n: r.notAdded }));
  if (r.teamCap) notes.push(t('coachStats.sync.teamCap', { shown: r.teamCap.shown, total: r.teamCap.total }));
  return notes.join(' ');
});
const syncBtn = ref<HTMLButtonElement | null>(null);
const cancelBtn = ref<HTMLButtonElement | null>(null);
/** Review P2: the pressed button leaves the DOM when the sync starts, so focus moves to Cancel; when the run ends it
 *  returns to the sync button, or (cooling down, so disabled) another enabled control in the dialog.
 *  Review 2 (#5): only when the control that leaves the DOM HELD the focus (read before the update, flush 'pre'), and
 *  never while a pop-out (Details / Extra stats) is open: focus is not pulled out from under a modal. */
watch(syncRunning, (running) => {
  const leaving = running ? syncBtn.value : cancelBtn.value;
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const held = !!leaving && (active === leaving || (running && (!active || active === document.body)));
  if (!held) return;
  void nextTick(() => {
    if (extraOpen.value) return;
    if (running) { cancelBtn.value?.focus(); return; }
    const target = syncBtn.value && !syncBtn.value.disabled ? syncBtn.value : extraBtn.value ?? closeBtn.value ?? root.value;
    target?.focus();
  });
}, { flush: 'pre' });
async function syncNow(): Promise<void> {
  if (!syncVisible.value || syncBlocked.value) return;
  try { await syncFumbblCoachGames(settings.coach.trim()); } finally { now.value = Date.now(); }
}
function cancelSync(): void { cancelCoachStatsSync(); }
const one = (v: number) => v.toFixed(1);
const ROW_LABEL: Record<CoachLuckKey, string> = { all: 'coachStats.dice.all', block: 'coachStats.dice.block', armour: 'coachStats.dice.armour', action: 'coachStats.dice.action' };
const verdictText = (s: LuckSummary) => (s.verdict === 'lucky' ? t('pg.luck.lucky') : s.verdict === 'unlucky' ? t('pg.luck.unlucky') : t('coachStats.luck.even'));
const windowLabel = (size: number | null) => (size == null ? t('coachStats.dice.allGames') : t('coachStats.dice.lastN', { n: size }));

const root = ref<HTMLElement | null>(null);
const closeBtn = ref<HTMLButtonElement | null>(null);
function close(): void { if (!props.inline) emit('close'); }
function onKeydown(event: KeyboardEvent): void {
  if (props.inline) return; // a page, not a modal: the shell's own keys (blade switching, Settings) keep working
  event.stopPropagation(); // Sol r4: a modal - the game view behind (chat focus on Enter, camera on arrows) never takes its keys
  if (event.key === 'Escape') { event.preventDefault(); close(); return; }
  if (event.key !== 'Tab' || !root.value) return;
  // Sol r4: real Tab stops only - an unselected tab (tabindex -1) is reached with the arrow keys, not Tab
  const stops = Array.from(root.value.querySelectorAll<HTMLElement>('button:not(:disabled):not([tabindex="-1"]), select:not(:disabled), [tabindex="0"]'));
  if (!stops.length) return;
  const first = stops[0]!, last = stops[stops.length - 1]!;
  const at = document.activeElement as HTMLElement | null;
  // Neon r2: the dialog itself holds focus after a click on its plain content: Tab goes in, never out
  if (event.shiftKey && (at === first || at === root.value || !root.value.contains(at))) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && (at === last || at === root.value || !root.value.contains(at))) { event.preventDefault(); first.focus(); }
}
onMounted(() => { if (!props.inline) void nextTick(() => closeBtn.value?.focus()); });
/** Controller (Sol r3): the body scrolls with the right stick (cardFocus `scroll`) and a page at a time with LB / RB, so
 *  every section is reachable however many races the history holds; the D-pad keeps moving between the controls. */
const body = ref<HTMLElement | null>(null);
/** Owner 11-04: the table box that holds the controller focus (or the DOM focus) while it can still scroll `dir`, else
 *  the body (the browser's own scroll chaining). A pure DOM read - it never refreshes the pad layer, so the router's
 *  scroll step cannot re-enter it. */
function canScroll(el: HTMLElement, dir: 'Up' | 'Down'): boolean {
  return dir === 'Up' ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1;
}
function scrollTarget(dir: 'Up' | 'Down'): HTMLElement | null {
  const panel = root.value;
  for (const at of [padFocusedControl(), typeof document !== 'undefined' ? document.activeElement : null]) {
    // Neon 12-11: the Statistics pane's own scroll boxes (By turn number) too
    const box = at instanceof HTMLElement ? at.closest<HTMLElement>('.cs-scroll, .ss-scroll') : null;
    if (box && panel?.contains(box)) return canScroll(box, dir) ? box : body.value;
  }
  return body.value;
}
function page(dir: 1 | -1): void {
  const el = scrollTarget(dir > 0 ? 'Down' : 'Up');
  if (el) el.scrollTop += dir * Math.max(120, Math.round(el.clientHeight * 0.9));
}
/** The keyboard on a focused table box: arrows a row, Page a box, Home / End the ends (the browser's own keyboard
 *  scrolling, made explicit so every platform behaves the same). */
const ROW_STEP_PX = 36; // one table row
function onBoxKeydown(event: KeyboardEvent): void {
  const el = event.currentTarget as HTMLElement | null;
  if (!el || event.altKey || event.ctrlKey || event.metaKey) return;
  const pageStep = Math.max(ROW_STEP_PX, el.clientHeight - ROW_STEP_PX);
  const delta: Record<string, number> = { ArrowDown: ROW_STEP_PX, ArrowUp: -ROW_STEP_PX, PageDown: pageStep, PageUp: -pageStep };
  if (event.key in delta) el.scrollTop += delta[event.key]!;
  else if (event.key === 'Home') el.scrollTop = 0;
  else if (event.key === 'End') el.scrollTop = el.scrollHeight;
  else return;
  event.preventDefault();
}
/** Inline (the Statistics tab) leaves LB / RB to the shell's blade switching (Neon r1: taking them kept a controller on
 *  the tab for good); the right stick still scrolls. */
const padOptions = computed(() => (props.inline
  ? { priority: PAD_FOCUS_PRIORITY.card, scroll: scrollTarget }
  : { cancel: close, priority: PAD_FOCUS_PRIORITY.confirmation, scroll: scrollTarget, keys: { LB: () => page(-1), RB: () => page(1) } }));
const padHint = computed(() => padFocusControllerMode());
/** Inline: the pad scope exists only while the controller is the active input and no shell window is over the page.
 *  Any mounted scope keeps PadOverlay's rAF loop running every frame (see CoachCard), and a page lives as long as the
 *  tab is open. The dialog keeps its scope for its whole life, as before. */
const padScopeOn = computed(() => !props.inline || (padHint.value && !props.padBlocked));
const vPanelPad: Directive<HTMLElement, { on: boolean; options: typeof padOptions.value }> = {
  mounted(el, b) { if (b.value.on) { registerPadFocusScope(el, b.value.options); syncWindowX(el, b.value.options); } },
  updated(el, b) {
    if (b.value.on) { updatePadFocusScope(el, b.value.options); syncWindowX(el, b.value.options); } // registers when missing
    else { unregisterPadFocusScope(el); removeWindowX(el); }
  },
  beforeUnmount(el) { unregisterPadFocusScope(el); removeWindowX(el); },
};
</script>

<template>
  <Teleport to="body" :disabled="inline">
    <div class="cs-overlay" :class="[lmClass, { 'cs-inline': inline }]" :data-motion="reduced || inline ? 'reduced' : 'full'" data-testid="coach-stats-overlay" @click.self="close">
      <section ref="root" v-panel-pad="{ on: padScopeOn, options: padOptions }" data-no-window-x class="cs-panel" tabindex="-1" :class="{ 'lm-panel': modern }" :role="inline ? 'region' : 'dialog'" :aria-modal="inline ? undefined : 'true'"
        aria-labelledby="coach-stats-title" data-testid="coach-stats-panel" :data-range="range" :data-pane="pane" @keydown="onKeydown">
        <header class="cs-head" :class="{ 'hm-band': modern }">
          <h2 id="coach-stats-title">{{ t('coachStats.panel.title') }}</h2>
          <span class="cs-name">{{ name }}</span>
          <button v-if="!inline" ref="closeBtn" type="button" class="cs-close" :class="{ 'sf-btn small': modern }" data-pad-cancel :aria-label="t('coachStats.panel.close')" @click="close">&#x2715;</button>
        </header>

        <!-- owner 12-10: range, filters, panes -->
        <div class="cs-bar">
          <div v-if="RANGES.length > 1" class="cs-filter cs-range" role="group" :aria-label="t('stats.range.label')">
            <button v-for="r in RANGES" :key="r" type="button" class="cs-filter-btn" :class="{ 'sf-btn small': modern }" :aria-pressed="range === r" :data-range="r"
              @click="range = r">{{ t(RANGE_LABEL[r]) }}</button>
          </div>
          <div v-if="showServerFilter && !isGame" class="cs-filter" role="group" :aria-label="t('coachStats.filter.label')">
            <span class="cs-k">{{ t('coachStats.filter.label') }}</span>
            <button v-for="f in FILTERS" :key="f" type="button" class="cs-filter-btn" :class="{ 'sf-btn small': modern }" :aria-pressed="filter === f" :data-filter="f"
              @click="filter = f">{{ t(FILTER_LABEL[f]) }}</button>
          </div>
          <div v-if="!isGame && ownGames.length" class="cs-selects" data-testid="coach-stats-filters">
            <label class="cs-select"><span class="cs-k">{{ t('stats.filter.team') }}</span>
              <select v-model="filters.team" data-select="team"><option value="">{{ t('stats.filter.any') }}</option><option v-for="v in choices.teams" :key="v" :value="v">{{ v }}</option></select></label>
            <label class="cs-select"><span class="cs-k">{{ t('stats.filter.race') }}</span>
              <select v-model="filters.race" data-select="race"><option value="">{{ t('stats.filter.any') }}</option><option v-for="v in choices.races" :key="v" :value="v">{{ v }}</option></select></label>
            <label class="cs-select"><span class="cs-k">{{ t('stats.filter.oppRace') }}</span>
              <select v-model="filters.oppRace" data-select="oppRace"><option value="">{{ t('stats.filter.any') }}</option><option v-for="v in choices.oppRaces" :key="v" :value="v">{{ v }}</option></select></label>
            <button v-if="filtersActive" type="button" class="cs-filter-btn" :class="{ 'sf-btn small': modern }" data-testid="coach-stats-clear-filters" @click="clearFilters">{{ t('stats.filter.clear') }}</button>
          </div>
          <p v-if="coverageText && (isGame || ownGames.length)" class="cs-coverage" role="note" data-testid="coach-stats-coverage">{{ coverageText }}</p>
        </div>
        <div class="cs-tabs" role="tablist" :aria-label="t('stats.pane.label')">
          <button v-for="p in PANES" :key="p" type="button" role="tab" class="cs-tab" :data-pane-tab="p" :aria-selected="pane === p" :tabindex="pane === p ? 0 : -1"
            :aria-controls="'cs-pane-' + p" :id="'cs-tab-' + p" @click="pane = p" @keydown="onTabKeydown">{{ t(PANE_LABEL[p]) }}</button>
        </div>

        <div ref="body" class="cs-body" data-testid="coach-stats-body" role="tabpanel" :id="'cs-pane-' + pane" :aria-labelledby="'cs-tab-' + pane">
          <!-- Statistics: you and your opponents side by side -->
          <template v-if="pane === 'stats'">
            <p v-if="!isGame && !ownGames.length" class="cs-empty" data-testid="coach-stats-empty">{{ t('coachStats.empty') }}</p>
            <p v-else-if="!isGame && !rangeGames.length" class="cs-empty" data-testid="coach-stats-empty">{{ filtersActive ? t('stats.filter.none') : t('coachStats.noGamesOnServer') }}</p>
            <template v-else>
              <!-- Neon 12-11: on This game the coverage line above already says so -->
              <p v-if="!view.coverage.recorded && !isGame" class="cs-empty" data-testid="coach-stats-no-detail">{{ t('stats.coverage.none') }}</p>
              <StatsSections v-if="view.coverage.recorded || rangeActions" :view="view" :actions="rangeActions" :names="columns" :modern="modern" />
            </template>
          </template>

          <!-- Team detail: one team at a time -->
          <template v-else-if="pane === 'detail'">
            <div v-if="isGame && thisGame" class="cs-detail-game" data-testid="coach-stats-team-detail">
              <p class="cs-note">{{ t('stats.detail.gameNote') }}</p>
              <div class="cs-filter">
                <button type="button" class="cs-filter-btn" :class="{ 'sf-btn small': modern }" data-detail="you" @click="emit('teamDetail', 'you')">{{ t('stats.detail.open', { team: thisGame.you }) }}</button>
                <button type="button" class="cs-filter-btn" :class="{ 'sf-btn small': modern }" data-detail="them" @click="emit('teamDetail', 'them')">{{ t('stats.detail.open', { team: thisGame.them }) }}</button>
              </div>
            </div>
            <p v-else-if="!ownGames.length" class="cs-empty" data-testid="coach-stats-empty">{{ t('coachStats.empty') }}</p>
            <p v-else-if="!shown.length" class="cs-empty" data-testid="coach-stats-empty">{{ filtersActive ? t('stats.filter.none') : t('coachStats.noGamesOnServer') }}</p>
            <section v-else class="cs-section" data-section="dice" aria-labelledby="cs-dice-h">
              <h3 id="cs-dice-h">{{ t('coachStats.dice.title') }}</h3>
              <table class="cs-table" :class="{ 'sf-table': modern }">
                <thead><tr><th scope="col">{{ t('coachStats.dice.category') }}</th><th v-for="w in windows" :key="String(w.size)" scope="col">{{ windowLabel(w.size) }}</th></tr></thead>
                <tbody>
                  <tr v-for="key in COACH_LUCK_KEYS" :key="key" :data-row="key">
                    <th scope="row">{{ t(ROW_LABEL[key]) }}</th>
                    <td v-for="w in windows" :key="String(w.size)" :data-verdict="w.rows[key].verdict ?? 'none'">
                      <template v-if="w.rows[key].mean != null">{{ t('coachStats.dice.cell', { value: signedLuck(w.rows[key].mean!), verdict: verdictText(w.rows[key]) }) }}</template>
                      <template v-else>{{ t('coachStats.dice.none') }}</template>
                    </td>
                  </tr>
                  <tr data-row="armourBreaks">
                    <th scope="row">{{ t('coachStats.dice.armourBreaks') }}</th>
                    <td v-for="w in windows" :key="String(w.size)">
                      <template v-if="w.armour">{{ t('coachStats.dice.breaksValue', { actual: w.armour.actual, rolls: w.armour.rolls, expected: one(w.armour.expected) }) }}</template>
                      <template v-else>{{ t('coachStats.dice.none') }}</template>
                    </td>
                  </tr>
                </tbody>
              </table>
              <p class="cs-note">{{ t('stats.detail.windowsNote') }}</p>
            </section>
          </template>

          <!-- Coach record -->
          <template v-else>
            <p v-if="!ownGames.length" class="cs-empty" data-testid="coach-stats-empty">{{ t('coachStats.empty') }}</p>
            <p v-else-if="!shown.length" class="cs-empty" data-testid="coach-stats-empty">{{ filtersActive ? t('stats.filter.none') : t('coachStats.noGamesOnServer') }}</p>
            <!-- Sol r5: one game is no record, so under This game the record covers the history; it says so, with its size -->
            <p v-if="isGame && shown.length" class="cs-coverage" data-testid="coach-record-sample">{{ t('stats.record.history', { n: recordGames.length }) }}</p>
            <div v-if="shown.length" class="cs-grid">
              <section class="cs-section" data-section="races" aria-labelledby="cs-races-h">
                <h3 id="cs-races-h">{{ t('coachStats.races.title') }}</h3>
                <div class="cs-scroll" tabindex="0" data-pad-focus role="region" aria-labelledby="cs-races-h" data-scroll="races" @keydown="onBoxKeydown">
                <table class="cs-table" :class="{ 'sf-table': modern }">
                  <thead><tr><th scope="col">{{ t('coachStats.races.race') }}</th><th scope="col">{{ t('coachStats.races.games') }}</th><th scope="col">{{ t('coachStats.races.record') }}</th><th scope="col">{{ t('coachStats.races.winPct') }}</th></tr></thead>
                  <tbody>
                    <tr v-for="r in races" :key="r.race"><th scope="row">{{ r.race }}</th><td>{{ r.games }}</td><td>{{ recordText(r) }}</td><td>{{ t('coachStats.winPct', { pct: r.winPct }) }}</td></tr>
                  </tbody>
                </table>
                </div>
              </section>

              <section class="cs-section" data-section="matchups" aria-labelledby="cs-vs-h">
                <h3 id="cs-vs-h">{{ t('coachStats.matchups.title') }}</h3>
                <div class="cs-scroll" tabindex="0" data-pad-focus role="region" aria-labelledby="cs-vs-h" data-scroll="matchups" @keydown="onBoxKeydown">
                <table class="cs-table" :class="{ 'sf-table': modern }">
                  <thead><tr><th scope="col">{{ t('coachStats.matchups.opponent') }}</th><th scope="col">{{ t('coachStats.races.games') }}</th><th scope="col">{{ t('coachStats.races.record') }}</th><th scope="col">{{ t('coachStats.races.winPct') }}</th></tr></thead>
                  <tbody>
                    <tr v-for="r in vs" :key="r.race" :data-best="r.best" :data-worst="r.worst">
                      <th scope="row">{{ r.race }}<span v-if="r.best" class="cs-flag" data-flag="best">{{ t('coachStats.matchups.best') }}</span><span v-if="r.worst" class="cs-flag" data-flag="worst">{{ t('coachStats.matchups.worst') }}</span></th>
                      <td>{{ r.games }}</td><td>{{ recordText(r) }}</td><td>{{ t('coachStats.winPct', { pct: r.winPct }) }}</td>
                    </tr>
                  </tbody>
                </table>
                </div>
              </section>

              <section v-if="coaches.length" class="cs-section" data-section="coaches" aria-labelledby="cs-coaches-h">
                <h3 id="cs-coaches-h">{{ t('coachStats.coaches.title') }}</h3>
                <div class="cs-scroll" tabindex="0" data-pad-focus role="region" aria-labelledby="cs-coaches-h" data-scroll="coaches" @keydown="onBoxKeydown">
                <table class="cs-table" :class="{ 'sf-table': modern }">
                  <thead><tr><th scope="col">{{ t('coachStats.coaches.coach') }}</th><th scope="col">{{ t('coachStats.coaches.cr') }}</th><th scope="col">{{ t('coachStats.races.games') }}</th><th scope="col">{{ t('coachStats.races.record') }}</th><th scope="col">{{ t('coachStats.races.winPct') }}</th></tr></thead>
                  <tbody>
                    <tr v-for="c in coaches" :key="c.coach.toLowerCase()"><th scope="row">{{ c.coach }}</th><td data-cell="cr">{{ c.cr != null ? c.cr : t('coachStats.dice.none') }}</td><td>{{ c.games }}</td><td>{{ recordText(c) }}</td><td>{{ t('coachStats.winPct', { pct: c.winPct }) }}</td></tr>
                  </tbody>
                </table>
                </div>
              </section>

              <section v-if="avg.length" class="cs-section" data-section="per-game" aria-labelledby="cs-pg-h">
                <h3 id="cs-pg-h">{{ t('coachStats.perGame.title') }}</h3>
                <dl class="cs-kv">
                  <template v-for="s in avg" :key="s.key"><dt>{{ t(STAT_LABEL[s.key]) }}</dt><dd :data-stat="s.key">{{ t('coachStats.perGame.forAgainst', { for: one(s.for), against: one(s.against) }) }}</dd></template>
                </dl>
              </section>
            </div>
          </template>
        </div>

        <p v-if="padHint" class="cs-pad-hint" data-testid="coach-stats-pad-hint">{{ inline ? t('coachStats.panel.padScrollHintStick') : t('coachStats.panel.padScrollHint') }}</p>
        <footer class="cs-foot">
          <span v-if="ownGames.length" data-testid="coach-stats-footer">{{ syncedCount
            ? t('coachStats.footerSynced', { n: ownGames.length, date: sinceText, m: syncedCount })
            : t('coachStats.footer', { n: ownGames.length, date: sinceText }) }}</span>
          <span v-if="backfillDeps" class="cs-sync" data-testid="coach-stats-backfill">
            <span class="cs-sync-status" role="status" aria-live="polite" data-testid="coach-stats-backfill-status">{{ backfillText }}</span>
            <button type="button" class="cs-sync-btn" :class="{ 'sf-btn small': modern }" data-testid="coach-stats-rebuild" :disabled="backfillBusy"
              :title="t('stats.backfill.help')" @click="rebuild">{{ t('stats.backfill.rebuild') }}</button>
          </span>
          <span v-if="syncVisible" class="cs-sync" data-testid="coach-stats-sync">
            <!-- one live region that stays mounted, so progress and the result are announced (politely) as they change -->
            <span class="cs-sync-status" role="status" aria-live="polite" data-testid="coach-stats-sync-status"><span v-if="syncRunning"
              class="cs-sync-progress" data-testid="coach-stats-sync-progress">{{ syncProgressText }}</span><span v-else-if="syncResultText"
              class="cs-sync-result" data-testid="coach-stats-sync-result">{{ syncResultText }}</span></span>
            <button v-if="syncRunning" ref="cancelBtn" type="button" class="cs-sync-btn" :class="{ 'sf-btn small': modern }" data-testid="coach-stats-sync-cancel" @click="cancelSync">{{ t('coachStats.sync.cancel') }}</button>
            <button v-else ref="syncBtn" type="button" class="cs-sync-btn" :class="{ 'sf-btn small': modern }" data-testid="coach-stats-sync-button"
              :disabled="syncBlocked" :title="t('coachStats.sync.help', { n: COACH_SYNC_GAMES })" @click="syncNow">{{ syncButtonText }}</button>
          </span>
          <button v-if="ownGames.length && history" ref="extraBtn" type="button" class="cs-extra" :class="{ 'sf-btn small': modern }" data-testid="coach-stats-extra"
            aria-haspopup="dialog" :aria-expanded="extraOpen" @click="openExtra">{{ t('coachStats.extra.open') }}</button>
        </footer>
      </section>
    </div>
  </Teleport>
  <CoachStatsPopout v-if="extraOpen" :in-game="inGame" :title="t('coachStats.extra.title')" :close-label="t('coachStats.extra.close')"
    testid="coach-stats-extra-stats" @close="closeExtra">
    <section class="cs-section" data-section="cr" aria-labelledby="cs-cr-h">
      <h3 id="cs-cr-h">{{ t('coachStats.cr.title') }}</h3>
      <div class="cs-scroll" tabindex="0" data-pad-focus role="region" aria-labelledby="cs-cr-h" data-scroll="cr" @keydown="onBoxKeydown">
        <table class="cs-table" :class="{ 'sf-table': modern }">
          <thead><tr><th scope="col">{{ t('coachStats.cr.band') }}</th><th scope="col">{{ t('coachStats.races.games') }}</th><th scope="col">{{ t('coachStats.races.record') }}</th><th scope="col">{{ t('coachStats.races.winPct') }}</th></tr></thead>
          <tbody>
            <tr v-for="b in cr.rows" :key="b.key" :data-band="b.key"><th scope="row">{{ t(BAND_LABEL[b.key] ?? b.key) }}</th><td>{{ b.games }}</td><td>{{ recordText(b) }}</td>
              <td>{{ b.winPct == null ? t('coachStats.cr.noPct') : t('coachStats.winPct', { pct: b.winPct }) }}</td></tr>
          </tbody>
        </table>
      </div>
      <p v-if="cr.unrated" class="cs-note" data-testid="coach-stats-cr-unrated">{{ t('coachStats.cr.unrated', { n: cr.unrated }) }}</p>
    </section>
    <section class="cs-section cs-extra-section" data-section="ko" aria-labelledby="cs-ko-h">
      <h3 id="cs-ko-h">{{ t('coachStats.ko.title') }}</h3>
      <div class="cs-filter" role="group" :aria-label="t('coachStats.actionRolls.window')">
        <span class="cs-k">{{ t('coachStats.actionRolls.window') }}</span>
        <button v-for="w in DETAIL_WINDOWS" :key="String(w)" type="button" class="cs-filter-btn" :class="{ 'sf-btn small': modern }"
          :aria-pressed="koWindow === w" :data-ko-window="w ?? 'all'" @click="koWindow = w">{{ windowLabel(w) }}</button>
      </div>
      <p v-if="!koRows.length" class="cs-empty" data-testid="coach-stats-ko-empty">{{ t('coachStats.ko.empty') }}</p>
      <div v-else class="cs-scroll" tabindex="0" data-pad-focus role="region" aria-labelledby="cs-ko-h" data-scroll="ko" @keydown="onBoxKeydown">
        <table class="cs-table" :class="{ 'sf-table': modern }">
          <thead><tr><th scope="col">{{ t('coachStats.ko.side') }}</th><th scope="col">{{ t('coachStats.actionRolls.rolls') }}</th>
            <th scope="col">{{ t('coachStats.ko.recovered') }}</th><th scope="col">{{ t('coachStats.actionRolls.luck') }}</th></tr></thead>
          <tbody>
            <tr v-for="r in koRows" :key="r.side" :data-ko-side="r.side" :data-verdict="r.row!.verdict ?? 'none'">
              <th scope="row">{{ t(r.label) }}</th>
              <td>{{ r.row!.n }}<span v-if="r.row!.unmeasured" class="cs-unmeasured"> {{ t('coachStats.actionRolls.unmeasured', { n: r.row!.unmeasured }) }}</span></td>
              <td>{{ t('coachStats.actionRolls.passedValue', { passed: r.row!.passed, expected: one(r.row!.expected) }) }}</td>
              <td><template v-if="r.row!.verdict">{{ t('coachStats.dice.cell', { value: signedLuck(r.row!.zShown), verdict: actionVerdict(r.row!.verdict) }) }}</template>
                <template v-else>{{ t('coachStats.dice.none') }}</template></td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </CoachStatsPopout>
</template>

<style scoped>
.cs-panel:focus { outline: none; } /* Neon 12-11: focusable only so a click on its plain content keeps the keys in it */
.cs-overlay { position: fixed; inset: 0; z-index: 210; display: flex; align-items: center; justify-content: center; padding: 3vh 16px; background: #05070cc8; }
.cs-overlay[data-motion='full'] .cs-panel { animation: cs-in 160ms ease-out; }
@keyframes cs-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { .cs-overlay .cs-panel { animation: none !important; } }
:global(html.sf-reduce-motion) .cs-panel { animation: none !important; }

.cs-panel { box-sizing: border-box; display: flex; flex-direction: column; width: min(1600px, 96vw); max-height: 92vh; overflow: hidden; font-size: 1.2rem; }
/* Owner 12-16: the Statistics tab - the panel fills the main view under the ribbon (the body scrolls, as in the dialog) */
.cs-overlay.cs-inline { position: relative; inset: auto; z-index: auto; flex: 1 1 auto; height: 100%; min-height: 0; box-sizing: border-box; align-items: stretch; padding: 18px 24px 24px; background: none; }
/* Owner 12-16 (after 1.0.366): the page uses the whole window width, like the other main-screen blades (no 1600 px cap) */
.cs-overlay.cs-inline .cs-panel { width: 100%; max-height: none; height: 100%; margin: 0; box-shadow: none; }
.cs-head { display: flex; align-items: center; gap: 12px; flex: none; }
.cs-head h2 { margin: 0; }
.cs-name { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.cs-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 14px 20px 20px; }
.cs-filter { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 14px; }
.cs-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 20px; }
.cs-wide { grid-column: span 2; }
@media (max-width: 1000px) { .cs-grid { grid-template-columns: minmax(0, 1fr); } .cs-wide { grid-column: auto; } }
.cs-section h3 { margin: 0 0 8px; font-size: 1.3rem; }
.cs-overlay.sf-lm .cs-table { font-size: 1.05rem; }
.cs-overlay.sf-lm .cs-table thead th { font-size: .75rem; }
.cs-overlay.sf-lm .cs-panel > .hm-band h2 { font-size: 1.65rem; }
.cs-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
.cs-table th, .cs-table td { padding: 5px 8px; text-align: left; vertical-align: middle; }
/* Owner 11-04: the three list tables scroll inside a box of about six rows, the column headers sticky. The box's height
   is a whole number of fixed-height rows (the header + 6), in both styles. */
.cs-scroll { --cs-row: 36px; max-height: calc(var(--cs-row) * 7); overflow-y: auto; overscroll-behavior: contain; border-radius: 4px; }
.cs-scroll .cs-table tr { height: var(--cs-row); }
.cs-scroll .cs-table thead th { position: sticky; top: 0; z-index: 1; background: var(--ui-old-lace, #F8F5E7); }
.cs-scroll-tall { max-height: calc(var(--cs-row) * 13); }
.cs-group-row th { font-weight: 700; }
/* Owner 11-05: the Action row's "More" control is a size down from the panel's other buttons and never wraps under its label. */
.cs-details { margin-left: 10px; font: inherit; font-size: .85em; cursor: pointer; vertical-align: middle; }
.cs-table tr[data-row='action'] th { white-space: nowrap; }
.cs-overlay.sf-lm .cs-details.sf-btn.small { min-height: 28px; padding: 0 8px; font-size: 10px; }
.cs-unmeasured { opacity: .75; font-size: .9em; white-space: nowrap; }
.cs-scroll:focus-visible { outline: 2px solid var(--ui-focus, #ff3b3b); outline-offset: 2px; }
.cs-flag { margin-left: 8px; padding: 0 7px; border-radius: 999px; font-size: .75em; white-space: nowrap; }
.cs-flag[data-flag='best'] { color: #fff; background: var(--ui-success, #2e7d32); }
.cs-flag[data-flag='worst'] { color: #fff; background: var(--ui-danger, #b71c1c); }
.cs-kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 14px; margin: 0; }
.cs-kv dd { margin: 0; font-variant-numeric: tabular-nums; }
.cs-empty { margin: 0; padding: 14px 0; }
.cs-foot { flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; padding: 12px 20px; font-size: 1.05rem; }
.cs-extra { margin-left: auto; font: inherit; cursor: pointer; }
/* Owner 11-12: the sync control sits by "Extra stats" (both pushed right together). */
.cs-sync { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; margin-left: auto; }
.cs-sync + .cs-extra { margin-left: 0; }
.cs-sync-btn { font: inherit; cursor: pointer; }
.cs-sync-btn:disabled { cursor: default; opacity: .7; }
.cs-sync-progress, .cs-sync-result { font-variant-numeric: tabular-nums; }
.cs-note { margin: 8px 0 0; font-size: .9em; opacity: .8; }
.cs-extra-section { margin-top: 22px; }
.cs-pad-hint { flex: none; margin: 0; padding: 4px 20px 0; font-size: .9rem; opacity: .8; }
/* Owner 12-10: the range / filter bar and the pane tabs, above the scrolling body */
.cs-bar { flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 10px 22px; padding: 12px 20px 0; }
.cs-bar .cs-filter { margin-bottom: 0; }
.cs-selects { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; }
.cs-select { display: inline-flex; align-items: center; gap: 6px; }
.cs-select select { font: inherit; font-size: .95em; min-height: 32px; max-width: 16em; padding: 0 6px; border-radius: 4px; }
.cs-coverage { flex: 1 0 100%; margin: 0; font-size: .9em; opacity: .8; }
.cs-tabs { flex: none; display: flex; gap: 4px; padding: 12px 20px 0; border-bottom: 1px solid color-mix(in srgb, currentColor 22%, transparent); }
.cs-tab { font: inherit; padding: 8px 16px; border: 0; border-bottom: 3px solid transparent; margin-bottom: -1px; background: none; color: inherit; cursor: pointer; opacity: .78; }
.cs-tab[aria-selected='true'] { opacity: 1; font-weight: 700; border-bottom-color: var(--ui-primary, #1e5aa8); }
.cs-tab:focus-visible { outline: 2px solid var(--ui-focus, #ff3b3b); outline-offset: -2px; }
.cs-detail-game .cs-note { margin: 0 0 12px; }

/* Retro (the Play blade's parchment card): the overlay without .sf-lm */
.cs-overlay:not(.sf-lm) .cs-panel {
  border: 1px solid var(--ui-forest, #1A401C); border-radius: 8px; color: var(--ui-forest, #1A401C); background: var(--ui-old-lace, #F8F5E7);
  box-shadow: 0 20px 60px #000c;
}
.cs-overlay.cs-inline:not(.sf-lm) .cs-panel { box-shadow: none; } /* Neon r2: the page, not a dialog, in Retro too */
.cs-overlay:not(.sf-lm) .cs-head { padding: 14px 22px; border-bottom: 1px solid color-mix(in srgb, var(--ui-forest, #1A401C) 30%, transparent); }
.cs-overlay:not(.sf-lm) .cs-head h2 { font-family: var(--font-display); font-size: 1.8rem; }
.cs-overlay:not(.sf-lm) .cs-close, .cs-overlay:not(.sf-lm) .cs-filter-btn, .cs-overlay:not(.sf-lm) .cs-details, .cs-overlay:not(.sf-lm) .cs-extra, .cs-overlay:not(.sf-lm) .cs-sync-btn {
  min-height: 38px; padding: 0 14px; border: 1px solid var(--ui-forest, #1A401C); border-radius: 4px; color: var(--ui-forest, #1A401C);
  background: color-mix(in srgb, var(--ui-forest, #1A401C) 8%, transparent); font: inherit; cursor: pointer;
}
.cs-overlay:not(.sf-lm) .cs-details { min-height: 30px; padding: 0 10px; }
.cs-overlay:not(.sf-lm) .cs-filter-btn[aria-pressed='true'] { color: var(--ui-old-lace, #F8F5E7); background: var(--ui-forest, #1A401C); }
.cs-overlay:not(.sf-lm) :is(.cs-close, .cs-filter-btn, .cs-details, .cs-extra, .cs-sync-btn):focus-visible { outline: 2px solid var(--ui-focus, #ff3b3b); outline-offset: 2px; }
.cs-overlay:not(.sf-lm) .cs-table th, .cs-overlay:not(.sf-lm) .cs-table td { border-bottom: 1px solid color-mix(in srgb, var(--ui-forest, #1A401C) 18%, transparent); }
.cs-overlay:not(.sf-lm) .cs-table thead th { font-size: .9rem; text-transform: uppercase; letter-spacing: .06em; color: color-mix(in srgb, var(--ui-forest, #1A401C) 72%, transparent); }
.cs-overlay:not(.sf-lm) .cs-foot, .cs-overlay:not(.sf-lm) .cs-empty, .cs-overlay:not(.sf-lm) .cs-k { color: color-mix(in srgb, var(--ui-forest, #1A401C) 72%, transparent); }
.cs-overlay:not(.sf-lm) .cs-foot { border-top: 1px solid color-mix(in srgb, var(--ui-forest, #1A401C) 30%, transparent); }
.cs-overlay:not(.sf-lm) .cs-tab[aria-selected='true'] { border-bottom-color: var(--ui-forest, #1A401C); }
.cs-overlay:not(.sf-lm) .cs-select select { border: 1px solid var(--ui-forest, #1A401C); color: var(--ui-forest, #1A401C); background: var(--ui-old-lace, #F8F5E7); }
.cs-overlay:not(.sf-lm) .cs-coverage { color: color-mix(in srgb, var(--ui-forest, #1A401C) 72%, transparent); opacity: 1; }
</style>
