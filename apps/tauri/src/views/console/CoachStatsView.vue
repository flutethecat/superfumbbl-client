<script setup lang="ts">
/**
 * Owner 12-16: the main screen's Statistics tab (after Replay, both editions, Modern and Retro). The signed-in coach's
 * Coach Statistics (the panel "More stats" opens on the Play screen's coach card) as the page itself, from the LOCAL
 * game history only (game/coachGameHistory.ts): zero requests on open. The same games as the card: only the signed-in
 * coach's (case-insensitive), FUMBBL games only without fork features.
 */
import { computed, onMounted } from 'vue';
import CoachStatsPanel from './play/CoachStatsPanel.vue';
import { coachHistory, ensureCoachHistoryLoaded } from '../../game/coachGameHistory';
import { filterByCoach, filterByServer } from '../../game/coachStats';
import { forkFeaturesEnabled } from '../../game/forkAccess';
import { settings } from '../../game/settings';
import { lmRootClass } from '../../game/lmTheme';
import { gameStore } from '../../game/store';
import { t } from '../../i18n';

/** App.vue: a shell window (Settings, Game Menu, a report...) is over the page; the panel's controller scope stands down. */
defineProps<{ padBlocked?: boolean }>();
onMounted(() => { void ensureCoachHistoryLoaded(); });
const lmClass = computed(() => lmRootClass(settings.uiStyle));
const coach = computed(() => settings.coach.trim());
const games = computed(() => {
  const own = filterByCoach(coachHistory.games, coach.value);
  return forkFeaturesEnabled() ? own : filterByServer(own, 'fumbbl');
});
/** Owner 12-10 (Q14): the shell's wire logs feed the Statistics backfill (the log being written now is never touched). */
const inShell = typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);
const backfill = computed(() => (inShell && coach.value ? () => gameStore.state.wireLogFile : null));
</script>

<template>
  <div class="coach-stats-view" :class="lmClass" data-testid="coach-stats-view">
    <!-- keyed on the coach (Neon r1): a coach change in Settings starts a fresh panel, no filters / pane carried over -->
    <CoachStatsPanel v-if="coach" :key="coach.toLowerCase()" inline :pad-blocked="padBlocked" :games="games" :name="coach" initial-range="last10" :backfill="backfill" />
    <p v-else class="csv-signed-out" data-testid="coach-stats-view-signed-out">{{ t('play.listCard.setYourFumbblCoach') }}</p>
  </div>
</template>

<style scoped>
.coach-stats-view { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; height: 100%; }
/* Modern: the same page ground as Play / Spectate / Replay (Light and Dark) */
.coach-stats-view.sf-lm { background: var(--ui-secondary); }
.csv-signed-out { margin: 48px auto; font-size: 1.1rem; opacity: .8; }
</style>
