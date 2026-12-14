<script setup lang="ts">
/**
 * Owner 12-09 / 12-14 (Live Games tables): one table's Filter window. Left pane = the categories (a number on each that
 * has ticks), right pane = the values the live games have, as tick boxes with their counts, and a search box where the
 * list is long. A tick applies at once; Done, Escape, the backdrop or B close it. It holds no filter state: the Spectate
 * blade (SpectateBrowserView.vue) owns the ticks and the counts.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, onUpdated, ref, watch } from 'vue';
import DisplayCaps from './DisplayCaps.vue';
import type { LiveCategory } from '../game/liveGames';
import { PAD_FOCUS_PRIORITY, vPadFocus } from '../game/cardFocus';
import { lmRootClass } from '../game/lmTheme';
import { settings } from '../game/settings';
import { t } from '../i18n';

export interface FilterOption { value: string; label: string; count: number; on: boolean }
export interface FilterCategory { id: LiveCategory; label: string; ticked: number; search?: string; options: FilterOption[] }
const props = defineProps<{ title: string; categories: FilterCategory[]; showing: string; anyTicked: boolean }>();
const emit = defineEmits<{ toggle: [category: LiveCategory, value: string]; clear: []; close: [] }>();

const modern = computed(() => settings.uiStyle === 'modern');
const activeId = ref<LiveCategory>(props.categories[0]!.id);
const active = computed(() => props.categories.find((c) => c.id === activeId.value) ?? props.categories[0]!);
const query = ref('');
watch(activeId, () => { query.value = ''; });
const shownOptions = computed(() => {
  const q = active.value.search ? query.value.trim().toLocaleLowerCase() : '';
  return q ? active.value.options.filter((o) => o.label.toLocaleLowerCase().includes(q)) : active.value.options;
});

const root = ref<HTMLElement | null>(null);
const values = ref<HTMLElement | null>(null);
function close(): void { emit('close'); }
function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229) return; // an input method's own keys
  event.stopPropagation(); // a modal: nothing behind it takes its keys
  if (event.key === 'Escape') { event.preventDefault(); close(); return; }
  if (event.key !== 'Tab' || !root.value) return;
  const stops = Array.from(root.value.querySelectorAll<HTMLElement>('button:not(:disabled), input'));
  if (!stops.length) return;
  const first = stops[0]!, last = stops[stops.length - 1]!;
  const at = document.activeElement as HTMLElement | null;
  const outside = at === root.value || !root.value.contains(at);
  if (event.shiftKey && (at === first || outside)) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && (at === last || outside)) { event.preventDefault(); first.focus(); }
}
function focusCategory(): void { root.value?.querySelector<HTMLElement>('[data-category][aria-pressed="true"]')?.focus(); }
/** Clear all disables itself: the focus goes to the category, not to the page behind. */
function clearAll(): void { emit('clear'); void nextTick(focusCategory); }
/** The focus can still fall out (a live update took the ticked row away): nothing behind the window takes a key. Another
 *  dialog, or the walkthrough's card, opened over it keeps its own. */
function onWindowKeydown(event: KeyboardEvent): void {
  const at = event.target instanceof Element ? event.target : null;
  if (!root.value || root.value.contains(at) || at?.closest('[role="dialog"], [role="alertdialog"], .client-tour-layer')) return;
  if (event.key === 'Tab' || event.key === 'Escape') { onKeydown(event); return; }
  event.preventDefault(); event.stopPropagation();
  focusCategory();
}
onMounted(() => { window.addEventListener('keydown', onWindowKeydown, true); void nextTick(focusCategory); });
onUpdated(() => { if (!document.activeElement || document.activeElement === document.body) focusCategory(); });
onBeforeUnmount(() => window.removeEventListener('keydown', onWindowKeydown, true));
const padOptions = computed(() => ({ cancel: close, exclusive: true, priority: PAD_FOCUS_PRIORITY.confirmation, scroll: () => values.value }));
</script>

<template>
  <Teleport to="body">
    <div class="lgf-overlay" :class="modern ? lmRootClass(settings.uiStyle) : 'lgf-retro'" @click.self="close">
      <section ref="root" v-pad-focus="padOptions" data-no-window-x class="lgf-panel" :class="{ 'lm-panel': modern }" role="dialog" aria-modal="true" tabindex="-1"
        aria-labelledby="live-filter-title" data-testid="live-filter" @keydown="onKeydown">
        <header class="lgf-head" :class="{ 'hm-band': modern }">
          <h2 id="live-filter-title"><template v-if="modern">{{ title }}</template><DisplayCaps v-else :text="title" /></h2>
          <button class="lgf-link" type="button" data-testid="live-filter-clear" :disabled="!anyTicked" @click="clearAll">{{ t('lmBlades.live.clearAll') }}</button>
        </header>
        <div class="lgf-body">
          <nav class="lgf-side" :aria-label="t('lmBlades.live.categories')">
            <button v-for="c in categories" :key="c.id" type="button" class="lgf-cat" :data-category="c.id" :aria-pressed="c.id === active.id" @click="activeId = c.id">
              <span>{{ c.label }}</span><b v-if="c.ticked">{{ c.ticked }}</b>
            </button>
          </nav>
          <div class="lgf-main">
            <input v-if="active.search" v-model="query" class="lgf-search" type="search" autocomplete="off" :placeholder="active.search" :aria-label="active.search" />
            <div ref="values" class="lgf-values" role="group" :aria-label="active.label">
              <label v-for="o in shownOptions" :key="o.value" class="lgf-value" :data-value="o.value">
                <input type="checkbox" :checked="o.on" @change="emit('toggle', active.id, o.value)" />
                <span class="lgf-box" aria-hidden="true"></span><span class="lgf-label">{{ o.label }}</span><span class="lgf-count">{{ o.count }}</span>
              </label>
              <p v-if="!shownOptions.length" class="lgf-none">{{ t('lmBlades.live.nothingHere') }}</p>
            </div>
          </div>
        </div>
        <footer class="lgf-foot">
          <span aria-live="polite" data-testid="live-filter-showing">{{ showing }}</span>
          <button :class="modern ? 'sf-btn small primary' : 'lgf-done'" type="button" data-testid="live-filter-done" @click="close">
            <template v-if="modern">{{ t('hud.setupPanel.done') }}</template><DisplayCaps v-else :text="t('hud.setupPanel.done')" />
          </button>
        </footer>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.lgf-overlay {
  --lgf-line: var(--sf-panel-line); --lgf-text: var(--ui-text); --lgf-muted: var(--ui-muted); --lgf-mark: var(--ui-heading); --lgf-well: var(--ui-surface-2);
  position: fixed; inset: 0; z-index: 210; display: flex; align-items: center; justify-content: center; padding: 3vh 16px; background: #05070cc8;
}
/* Retro: the Spectate blade's own parchment and forest */
.lgf-overlay.lgf-retro {
  color-scheme: light;
  --lgf-line: color-mix(in srgb, var(--ui-forest, #1A401C) 34%, transparent); --lgf-text: var(--ui-forest, #1A401C);
  --lgf-muted: color-mix(in srgb, var(--ui-forest, #1A401C) 72%, transparent); --lgf-mark: #790004; --lgf-well: var(--ui-old-lace, #F8F5E7);
}
.lgf-panel { box-sizing: border-box; display: flex; flex-direction: column; width: min(760px, 100%); height: min(560px, 94vh); color: var(--lgf-text); font-size: 16px; }
.lgf-panel:focus { outline: none; }
.lgf-retro .lgf-panel { border: 2px solid var(--ui-forest, #1A401C); border-radius: 6px; background: var(--ui-eggshell, #E7DDC7); box-shadow: 0 12px 40px rgb(0 0 0 / .6); }
.lgf-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.lgf-retro .lgf-head { padding: 12px 16px; border-bottom: 1px solid var(--lgf-line); }
.lgf-retro .lgf-head h2 { margin: 0; font: 800 24px/1.1 var(--font-display); color: var(--lgf-mark); }
.lgf-link { padding: 4px 0; border: 0; background: none; color: var(--lgf-text); font: inherit; font-size: 14px; text-decoration: underline; cursor: pointer; }
.lgf-link:disabled { color: var(--lgf-muted); text-decoration: none; cursor: default; }
.lgf-body { flex: 1 1 0; min-height: 0; display: flex; }
.lgf-side { flex: 0 0 220px; padding: 6px 0; overflow-y: auto; border-right: 1px solid var(--lgf-line); }
.lgf-cat { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; min-height: 40px; padding: 6px 14px 6px 13px; border: 0; border-left: 3px solid transparent; background: none; color: var(--lgf-muted); font: inherit; text-align: left; cursor: pointer; }
.lgf-cat:hover { color: var(--lgf-text); }
.lgf-cat[aria-pressed='true'] { color: var(--lgf-text); border-left-color: var(--lgf-mark); background: var(--lgf-well); }
.lgf-cat b { color: var(--lgf-mark); font-size: 14px; font-variant-numeric: tabular-nums; }
.lgf-main { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; gap: 8px; padding: 12px 16px 0; }
.lgf-search { flex: none; box-sizing: border-box; width: 100%; min-height: 38px; padding: 0 12px; border: 1px solid var(--lgf-line); border-radius: 2px; color: var(--lgf-text); background: var(--lgf-well); font: inherit; }
.lgf-search::placeholder { color: var(--lgf-muted); }
.lgf-values { flex: 1 1 0; min-height: 0; overflow-x: hidden; overflow-y: auto; }
.lgf-value { position: relative; display: flex; align-items: center; gap: 10px; min-height: 36px; padding: 2px 6px 2px 2px; border-bottom: 1px solid var(--lgf-line); cursor: pointer; }
/* the tick box itself covers its whole row (the controller moves by where a control is); the square is drawn beside it */
.lgf-value input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; appearance: none; background: none; cursor: pointer; }
.lgf-box { box-sizing: border-box; flex: none; display: grid; place-items: center; width: 18px; height: 18px; border: 1px solid var(--lgf-muted); border-radius: 2px; background: var(--lgf-well); }
.lgf-value input:checked + .lgf-box { border-color: #790004; background: #790004; }
.lgf-value input:checked + .lgf-box::after { content: ''; width: 5px; height: 10px; margin-top: -2px; border: solid #fff; border-width: 0 2px 2px 0; transform: rotate(45deg); }
.lgf-label { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.lgf-count { flex: none; color: var(--lgf-muted); font-variant-numeric: tabular-nums; }
.lgf-none { margin: 12px 2px; color: var(--lgf-muted); }
.lgf-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 16px; border-top: 1px solid var(--lgf-line); color: var(--lgf-muted); font-size: 14px; }
.lgf-done { padding: 8px 20px; border: 2px outset #a83236; border-radius: 4px; color: #fff; background: #790004; font: 800 18px/1 var(--font-display); text-transform: uppercase; text-shadow: 2px 2px 0 #000; --display-caps-rest-shadow: 1px 1px 0 #000; cursor: pointer; }
:is(.lgf-link, .lgf-cat, .lgf-search, .lgf-value input, .lgf-done):focus-visible { outline: 2px solid var(--ui-focus, #ff3b3b); outline-offset: -1px; }
@media (max-width: 640px) {
  .lgf-panel { height: 94vh; }
  .lgf-side { flex-basis: 132px; }
  .lgf-cat { padding: 6px 8px; font-size: 14px; }
  .lgf-main { padding: 10px 10px 0; }
}
</style>
