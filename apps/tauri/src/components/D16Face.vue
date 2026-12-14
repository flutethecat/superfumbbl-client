<script setup lang="ts">
// Owner 12-13: the casualty roll in the log is drawn as a D16, not only a number. The die art is blank and the number is
// real text on its front facet, so copying a log line still copies the roll. Same colours as the log's D6 faces: white,
// or the side's blue / red under Settings' home and away dice.
import { computed, ref, watch } from 'vue';
import type { BlockDieSide } from '@fumbbl40k/ffb-pitch';
import whiteUrl from '@fumbbl40k/ffb-pitch/assets/d16/d16-white-256.png';
import homeUrl from '@fumbbl40k/ffb-pitch/assets/d16/d16-team-home-256.png';
import awayUrl from '@fumbbl40k/ffb-pitch/assets/d16/d16-team-away-256.png';
import { settings } from '../game/settings';

/** `side` = the DISPLAYED side of the team that rolled it, or null for no known owner. */
const props = defineProps<{ value: string; side?: BlockDieSide | null }>();
const set = computed(() => (settings.d6FaceVariant === 'team' && props.side ? props.side : 'white'));
const url = computed(() => ({ white: whiteUrl, home: homeUrl, away: awayUrl })[set.value]);
const failed = ref(false);
watch(url, () => { failed.value = false; });
</script>

<template>
  <span class="d16-face" :class="{ metal: set !== 'white', failed }" role="img" :aria-label="`D16: ${value}`"><img v-if="!failed" :src="url" alt="" aria-hidden="true" @error="failed = true" /><span class="d16-value">{{ value }}</span></span>
</template>

<style scoped>
.d16-face { position: relative; display: inline-block; flex: none; width: var(--d6-size, 1.8em); height: var(--d6-size, 1.8em); vertical-align: middle; }
.d16-face img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
/* the number's center on the art: 50% across, 53.5% down (docs/design/d16-log-2026-12-13/provenance.json) */
.d16-value { position: absolute; left: 50%; top: 53.5%; transform: translate(-50%, -50%); color: #111; font: 700 calc(var(--d6-size, 1.8em) * 0.4)/1 Arial, Helvetica, sans-serif; letter-spacing: -0.03em; white-space: nowrap; text-shadow: none; user-select: text; }
.metal .d16-value { color: #fff; text-shadow: 0 0 1px #000, 0 0 1px #000, 0 1px 1px #000; }
.failed .d16-value { color: inherit; }
/* the log search paints its hits white for the dark log: the white die keeps dark ink */
.d16-face:not(.metal, .failed) .d16-value::highlight(pane-search) { color: #111; }
</style>
