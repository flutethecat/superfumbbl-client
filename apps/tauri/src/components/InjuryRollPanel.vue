<script setup lang="ts">
/** The roll so far beside the injury modification card (FFB 3.7.0). Read-only: no controls, no keys, no focus, and the
 *  pointer passes through it. It follows the card (anchor, dodge, drag) and never moves it. */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import D6Face from './D6Face.vue';
import { $t, terms } from '../i18n';
import { injuryRollPanelSpot, rollPanelDieFace, type InjuryRollLine, type InjuryRollPanel, type PanelRect } from '../game/injuryRollSoFar';

const props = defineProps<{
  panel: InjuryRollPanel;
  card: () => HTMLElement | null;
  /** The injured player's square, relative to the pitch host. */
  square: () => PanelRect | null;
}>();
/** Whether the panel is on screen (it hides when no side of the card has room). */
const emit = defineEmits<{ shown: [shown: boolean] }>();
const root = ref<HTMLElement | null>(null);
const spot = ref<{ left: number; top: number } | null>(null);
/** The die face that reads on the panel as it is painted now (color preset, light / dark scheme, high contrast). */
const dieFace = ref<ReturnType<typeof rollPanelDieFace>>('black');
let raf = 0;
function follow() {
  const el = root.value;
  if (el) dieFace.value = rollPanelDieFace(getComputedStyle(el).backgroundColor);
  const card = props.card();
  const host = el?.offsetParent;
  if (el && card && host) {
    const h = host.getBoundingClientRect();
    const c = card.getBoundingClientRect();
    const next = injuryRollPanelSpot(
      { left: c.left - h.left, top: c.top - h.top, right: c.right - h.left, bottom: c.bottom - h.top },
      { width: el.offsetWidth, height: el.offsetHeight },
      { left: Math.max(0, -h.left), top: Math.max(0, -h.top), right: Math.min(h.width, window.innerWidth - h.left), bottom: Math.min(h.height, window.innerHeight - h.top) },
      props.square(),
    );
    if (!next) spot.value = null; // no room beside the card: hidden, never over its answers
    else if (Math.abs(next.left - (spot.value?.left ?? -1e6)) >= 0.5 || Math.abs(next.top - (spot.value?.top ?? -1e6)) >= 0.5) spot.value = next;
  }
  raf = requestAnimationFrame(follow);
}
watch(() => !!spot.value, (shown) => emit('shown', shown), { flush: 'sync' });
onMounted(follow);
onBeforeUnmount(() => { cancelAnimationFrame(raf); emit('shown', false); });

/** "+1 Mighty Blow"; a foul assist's name brings its own count: "+2 Offensive Assists". */
const modifierText = ({ name, value, counted }: InjuryRollLine['modifiers'][number]): string =>
  value ? `${value > 0 ? '+' : '−'}${counted ? '' : `${Math.abs(value)} `}${terms(name)}` : terms(name);
const OUTCOME = { stunned: 'hud.injuryModification.stunned', knockedOut: 'hud.injuryModification.knockedOut', casualty: 'hud.injuryModification.casualty', reserves: 'hud.playerState.reserves' } as const;
</script>

<template>
  <div ref="root" class="injury-roll-panel" data-testid="injury-roll-panel" role="note"
    :style="spot ? { left: `${spot.left}px`, top: `${spot.top}px` } : { visibility: 'hidden' }">
    <div class="irp-title">{{ $t('hud.injuryModification.currentRoll') }}</div>
    <div v-if="panel.armour" class="irp-line" data-testid="injury-roll-armour">
      <span class="irp-label">{{ $t('hud.actions.text.armourRoll') }}<template v-if="panel.armour.target"> ({{ $t('hud.injuryModification.armourValue', { value: panel.armour.target }) }})</template></span>
      <span class="irp-roll">
        <D6Face v-for="(die, i) in panel.armour.dice" :key="i" class="irp-die" :value="die" :variant="dieFace" />
        <span v-for="(modifier, i) in panel.armour.modifiers" :key="`m${i}`" class="irp-mod">{{ modifierText(modifier) }}</span>
        <span v-if="panel.armour.total !== null" class="irp-total">= {{ panel.armour.total }}</span>
      </span>
      <span class="irp-result" :class="{ bad: panel.armour.broken }">{{ panel.armour.broken ? $t('hud.injuryModification.armourBroken') : $t('hud.injuryModification.armourHolds') }}</span>
    </div>
    <div v-if="panel.injury" class="irp-line" data-testid="injury-roll-injury">
      <span class="irp-label">{{ $t('hud.injuryModification.injuryRoll') }}</span>
      <span class="irp-roll">
        <D6Face v-for="(die, i) in panel.injury.dice" :key="i" class="irp-die" :value="die" :variant="dieFace" />
        <span v-for="(modifier, i) in panel.injury.modifiers" :key="`m${i}`" class="irp-mod">{{ modifierText(modifier) }}</span>
        <span v-if="panel.injury.total !== null" class="irp-total">= {{ panel.injury.total }}</span>
      </span>
      <span v-if="panel.injury.outcome" class="irp-result bad">{{ $t(OUTCOME[panel.injury.outcome]) }}</span>
    </div>
  </div>
</template>

<style scoped>
.injury-roll-panel {
  position: absolute;
  z-index: 47; /* under the decision card (.skill-choice, 48): it can never cover an answer */
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  width: max-content;
  max-width: min(320px, 92%);
  padding: 7px 14px 8px;
  background: var(--ui-surface); /* the scheme's panel paint: styles/lm-game/prompts.css, with .skill-choice */
  border: 1px solid var(--ui-border);
  border-radius: 8px;
  box-shadow: 0 8px 22px #000c;
  color: var(--ui-text);
  font-size: max(var(--ui-min-text-size, 12px), 0.7rem);
  line-height: 1.25;
  text-align: center;
  pointer-events: none;
}
.irp-title { font-family: var(--font-display); color: var(--ui-heading); }
.irp-line { display: flex; flex-direction: column; align-items: center; gap: 3px; }
.irp-line + .irp-line { width: 100%; padding-top: 6px; border-top: 1px solid var(--ui-border); }
.irp-label { color: color-mix(in srgb, var(--ui-muted) 60%, var(--ui-text)); }
.irp-roll { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 3px 6px; }
.irp-die { --d6-size: 26px; }
.irp-total { font-weight: 700; color: var(--ui-heading); }
.irp-result { font-weight: 700; color: color-mix(in srgb, var(--ui-success) 65%, var(--ui-text)); }
.irp-result.bad { color: color-mix(in srgb, var(--ui-danger) 65%, var(--ui-text)); }
</style>
