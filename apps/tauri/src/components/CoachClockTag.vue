<script setup lang="ts">
// Owner 11-14: the turn clock is a tag on the ACTIVE coach's corner panel, under the Current Player tag, in the
// RES / OUT tab's plate (CoachCornerCounts.vue). It replaces the floating clock box beside the scoreboard. Like the
// RES / OUT tab it is a CHILD of `.coach-panel`, so the panel's move / resize / active-turn grow carry it.
// The Call time-out button (only the waiting coach can press it) and its "called" note ride in the same tag.
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { $t } from '../i18n';
import { edgeTagDrop } from '../game/touchQuickPlacement';

defineProps<{
  side: 'home' | 'away';
  /** "M:SS", from the server's clock. */
  clock: string | null;
  /** The server enforced a time-out: the tag reads TIME OUT. */
  timeoutEnforced: boolean;
  /** Show the Call time-out button. */
  callOffered: boolean;
  /** The viewer may press it (a seated coach, on the opponent's turn). */
  callEnabled: boolean;
  /** The viewer pressed it and the server has not answered yet. */
  callPending: boolean;
}>();
const emit = defineEmits<{ call: []; layout: [] }>();

// The RES / OUT tab hangs at the bottom of the same panel edge. On a short plate (or with the Call time-out button in
// the tag) this tag would reach it, so the shortfall is measured in the plate's own layout px (offsets: the plate's
// scale does not matter) and handed to the plate as --edge-drop, which moves the tab down by that much.
const root = ref<HTMLElement | null>(null);
let observer: ResizeObserver | null = null;
let children: MutationObserver | null = null;
let plate: HTMLElement | null = null;
let watchedTab: HTMLElement | null = null;
function measure(): void {
  const el = root.value;
  if (!el || !plate) return;
  const tab = plate.querySelector<HTMLElement>(':scope > .coach-corner-counts');
  // Review r29: the tab is removed and re-created when the coach hides / shows it; watch the one that is there now.
  if (tab !== watchedTab) {
    if (watchedTab) observer?.unobserve(watchedTab);
    if (tab) observer?.observe(tab);
    watchedTab = tab;
  }
  const current = parseFloat(plate.style.getPropertyValue('--edge-drop')) || 0;
  const drop = tab ? edgeTagDrop(el.offsetTop + el.offsetHeight, tab.offsetTop - current) : 0;
  if (Math.abs(drop - current) >= 0.5) {
    plate.style.setProperty('--edge-drop', `${drop}px`);
    // Review r29: the tab moved without any HUD panel changing size, so the view is told to refresh what depends on
    // the tab's reach (the pitch's top clearance, the panel's on-screen clamp).
    emit('layout');
  }
}
onMounted(() => {
  plate = root.value?.parentElement ?? null;
  if (root.value && plate) {
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(measure);
      observer.observe(root.value);
      observer.observe(plate);
    }
    if (typeof MutationObserver === 'function') {
      children = new MutationObserver(measure);
      children.observe(plate, { childList: true });
    }
  }
  measure();
});
onBeforeUnmount(() => {
  observer?.disconnect();
  observer = null;
  children?.disconnect();
  children = null;
  watchedTab = null;
  const had = !!plate && (parseFloat(plate.style.getPropertyValue('--edge-drop')) || 0) > 0;
  plate?.style.removeProperty('--edge-drop');
  plate = null;
  if (had) emit('layout');
});
</script>

<template>
  <div ref="root" class="coach-clock" :data-side="side" :data-timeout="timeoutEnforced" data-panel-overhang data-testid="coach-clock" role="timer"
    @pointerdown.stop @contextmenu.stop.prevent>
    <template v-if="timeoutEnforced"><b class="cc-time">{{ $t('hud.timeOut') }}</b></template>
    <template v-else><span class="cc-glyph" aria-hidden="true">⏳</span><b class="cc-time cc-digits">{{ clock }}</b></template>
    <button v-if="callOffered && !timeoutEnforced && !callPending" type="button" class="call-timeout" :disabled="!callEnabled"
      :title="callEnabled ? $t('hud.forceATimeoutOn') : $t('hud.onlyTheWaitingCoach')" @click="emit('call')">{{ $t('hud.callTimeOut') }}</button>
    <span v-else-if="callPending && !timeoutEnforced" class="call-timeout-note">{{ $t('hud.timeOutCalledOpponent') }}</span>
  </div>
</template>

<style scoped>
/* The RES / OUT tab's plate. `top` puts it just under the Current Player tag: that tag starts 6 px down and is two
   lines of --active-label-size text (SpectateView .coach-panel) plus its padding. */
.coach-clock {
  position: absolute;
  top: calc(6px + var(--active-label-size, 14px) * 2.36 + 5.5px + 3px);
  z-index: 0;
  display: flex;
  align-items: center;
  gap: 4px;
  box-sizing: border-box;
  padding: 3px 6px 3px 5px;
  background: linear-gradient(180deg,
    rgb(41 45 51 / var(--hud-coach-opacity, 0.9)),
    rgb(17 19 23 / var(--hud-coach-opacity, 0.9)));
  border: 2px solid #353b44;
  box-shadow: inset 0 1px 0 #626a75, 0 3px 0 #050607, 0 5px 10px #000a;
  font-family: var(--ui-font, var(--font-display));
  line-height: 1;
  white-space: nowrap;
  pointer-events: auto;
  cursor: default;
  user-select: none;
}
.coach-clock[data-side='home'] { left: calc(100% - 2px); border-left-width: 1px; border-radius: 0 4px 4px 0; }
.coach-clock[data-side='away'] { right: calc(100% - 2px); border-right-width: 1px; border-radius: 4px 0 0 4px; flex-direction: row-reverse; }
/* Owner 12-14: the clock reads at about two thirds of the Current Player tag: its digits a touch larger than that tag's
   letters (--active-label-size). */
.cc-glyph { font-size: max(calc((var(--ui-min-text-size, 12px) - 1px) / var(--plate-text-scale, 1)), 11px, calc(var(--active-label-size, 14px) * 0.95)); }
.cc-time {
  font-variant-numeric: tabular-nums;
  font-size: max(calc((var(--ui-min-text-size, 12px) + 1px) / var(--plate-text-scale, 1)), 13px);
  font-weight: 900;
  color: #fff;
  text-shadow: 0 1px 1px #000, 0 0 2px #000;
}
.coach-clock[data-timeout='true'] .cc-time { color: #ff3030; }
/* Owner 12-14: only the digits grow (TIME OUT keeps its size); capped at 22 px drawn so large text never pushes the tag
   under the scoreboard in a narrow window. */
.cc-digits { font-size: max(calc((var(--ui-min-text-size, 12px) + 1px) / var(--plate-text-scale, 1)), 13px, min(calc(var(--active-label-size, 14px) * 1.3), calc(22px / var(--plate-text-scale, 1)))); }
.call-timeout {
  background: #3a1d1d;
  color: #f0b0b0;
  border: 1px solid #8a3a3a;
  border-radius: 3px;
  padding: 0.15rem 0.6rem;
  font-size: max(calc(var(--ui-min-text-size, 12px) / var(--plate-text-scale, 1)), 0.72rem);
  cursor: pointer;
}
.call-timeout:disabled { opacity: 0.5; cursor: not-allowed; }
.call-timeout-note { color: #f0b0b0; font-size: max(calc(var(--ui-min-text-size, 12px) / var(--plate-text-scale, 1)), 0.72rem); }

/* Console Chrome and Minimalist: as the RES / OUT tab. */
:global(.pitch-host.hud-chrome .coach-panel > .coach-clock) {
  position: absolute;
  z-index: 0;
  border: 2px solid #343b44;
  background: linear-gradient(145deg,
    rgb(48 54 62 / var(--hud-coach-opacity, 0.9)) 0 18%,
    rgb(11 14 18 / var(--hud-coach-opacity, 0.9)) 18% 82%,
    rgb(36 42 49 / var(--hud-coach-opacity, 0.9)) 82%);
  box-shadow: inset 0 2px 3px #000, inset 0 -1px 0 #727b8555, 0 2px 0 #030405, 0 5px 10px #000b;
}
:global(.pitch-host.hud-chrome .coach-panel > .coach-clock[data-side='home']) { left: calc(100% - 1px); border-left-width: 1px; border-radius: 0 5px 2px 0; }
:global(.pitch-host.hud-chrome .coach-panel > .coach-clock[data-side='away']) { right: calc(100% - 1px); border-right-width: 1px; border-radius: 5px 0 0 2px; }
:global(.pitch-host.hud-minimalist .coach-clock) { padding: 2px 5px 2px 4px; box-shadow: inset 0 1px 0 #626a75, 0 2px 4px #0009; }
</style>
