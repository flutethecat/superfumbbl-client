<script setup lang="ts">
/**
 * Modern result card (owner 11-03, spec-client-restyle-and-team-port lane 3): one game as a wide card in the League
 * Manager's ResultCard language - each side's tone (game/teamTone.ts) as a diagonal tint, crest, team names in the
 * client's display face (owner 11-03), a boxed score
 * - with the caller's buttons in the last column (`actions` slot). Used by the Modern Play and Spectate blades.
 * Crests are the client's own (game/teamLogos.ts teamLogoUrl, as the Retro rows draw them); a team without a crest
 * gets its initials. Styles: styles/lm-blades.css (.lm-card*), under the blade's .sf-lm root.
 *
 * Owner 12-02 ("Right side becomes the default Home position"; game/viewSides.ts): `home` / `away` are the REAL home and
 * away teams (each crest wears its own kit); `rightSide` names the team drawn on the RIGHT (the viewer's team when the
 * viewer is in the game, else home). Names, crests, tints, the score and the placeholder all follow the slots.
 */
import { computed, ref } from 'vue';
import { teamLogoUrl } from '../../game/teamLogos';
import { teamTone } from '../../game/teamTone';
import { $t, terms } from '../../i18n';
import { coachTitleBadgeUrl } from '../../game/fumbblCoachProfile';
import { settings } from '../../game/settings';
import { sideSlots, type TeamSide } from '../../game/viewSides';

export interface LmCardSide {
  name: string;
  coach?: string;
  race?: string;
  /** a ready "TV 1,120k" line (the caller's own formatting) */
  tv?: string;
  score?: number | null;
  logoUrl?: string;
  baseIconPath?: string;
  /** Owner 11-04: the coach's FUMBBL status title ("Star") - drawn as its rank badge (our art) beside the coach */
  coachTitle?: string;
  /** Owner 11-04: the coach's FUMBBL Overall CR, as FUMBBL sent it */
  coachCr?: number;
}

const props = defineProps<{
  /** the real home team; null = not known yet (the placeholder shows) */
  home: LmCardSide | null;
  /** the real away team; null = not known yet (the placeholder shows) */
  away: LmCardSide | null;
  /** owner 12-02: the team drawn on the right (default home) */
  rightSide?: TeamSide;
  /** the phase line over the score ("H1 · T2", "In progress") */
  clock?: string;
  /** 'score' (default) shows the numbers; 'hidden' a masked ?-?; 'vs' when no score exists yet */
  scoreMode?: 'score' | 'hidden' | 'vs';
  size?: 'sm';
  /** the away side's text when there is no away team yet */
  awayPlaceholder?: string;
  /** the home side's text when there is no home team yet */
  homePlaceholder?: string;
  /** the client walkthrough's anchor on the HOME coach line (game/clientTour.ts 'spectate-coach') */
  coachTour?: string;
}>();

const failed = ref(new Set<string>());
function crest(side: LmCardSide | null, kit: 'home' | 'away'): string | null {
  if (!side || !(side.race || side.logoUrl)) return null;
  const url = teamLogoUrl({ race: side.race, logoUrl: side.logoUrl, baseIconPath: side.baseIconPath, side: kit });
  return url && !failed.value.has(url) ? url : null;
}
function onCrestError(url: string | null): void {
  if (!url || failed.value.has(url)) return;
  const next = new Set(failed.value); next.add(url); failed.value = next;
}
function initials(name: string | undefined): string {
  const words = (name ?? '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  return words.length === 1 ? words[0]!.slice(0, 2).toUpperCase() : words.slice(0, 2).map((w) => w[0]!.toUpperCase()).join('');
}
/** The rank badge art for a coach title; a badge whose image failed is dropped (the CR text stays). */
function badge(side: LmCardSide | null): string | null {
  const url = side?.coachTitle ? coachTitleBadgeUrl(side.coachTitle, settings.coachBadgeStyle) : undefined;
  return url && !failed.value.has(url) ? url : null;
}
const homeCrest = computed(() => crest(props.home, 'home'));
const awayCrest = computed(() => crest(props.away, 'away'));
const mode = computed(() => props.scoreMode ?? 'score');
/** Each side's tint comes from teamTone() only (owner 11-03: no invented team colours). */
const slots = computed(() => sideSlots(props.rightSide ?? 'home'));
const team = (key: TeamSide) => (key === 'home' ? props.home : props.away);
/** Each tint end is the team drawn on that side (left end = the left team). */
const toneStyle = computed(() => ({ '--lm-tone-left': teamTone(team(slots.value.left)), '--lm-tone-right': teamTone(team(slots.value.right)) }));
const sides = computed(() => [slots.value.left, slots.value.right].map((key, i) => ({
  key,
  slot: i === 0 ? 'slot-left' as const : 'slot-right' as const,
  side: team(key),
  url: key === 'home' ? homeCrest.value : awayCrest.value,
  placeholder: key === 'home' ? props.homePlaceholder : props.awayPlaceholder,
})));
const leftScore = computed(() => team(slots.value.left)?.score ?? 0);
const rightScore = computed(() => team(slots.value.right)?.score ?? 0);
</script>

<template>
  <article class="lm-card" :data-size="size" :style="toneStyle">
    <div class="lm-card-grid">
      <template v-for="(s, i) in sides" :key="s.key">
        <div v-if="i === 1" class="lm-centre">
          <span v-if="clock" class="lm-clock">{{ clock }}</span>
          <span v-if="mode === 'score'" class="lm-scorebox"><span>{{ leftScore }}</span><span class="lm-dash" aria-hidden="true">&ndash;</span><span>{{ rightScore }}</span></span>
          <span v-else-if="mode === 'hidden'" class="lm-scorebox" data-hidden="true"><span>?</span><span class="lm-dash" aria-hidden="true">&ndash;</span><span>?</span></span>
          <span v-else class="lm-scorebox" data-vs="true">{{ $t('lmBlades.vs') }}</span>
        </div>
        <div class="lm-card-team" :class="s.slot" :data-side="s.key">
          <img v-if="s.url" class="lm-crest" :src="s.url" alt="" @error="onCrestError(s.url)" />
          <span v-else class="lm-crest lm-initials" aria-hidden="true">{{ initials(s.side?.name || s.side?.coach) }}</span>
          <span class="lm-who">
            <span class="lm-name">{{ s.side?.name || s.placeholder || '—' }}</span>
            <span v-if="s.side?.coach" class="lm-coach-line">
              <img v-if="badge(s.side)" class="lm-coach-badge" :data-retro="settings.coachBadgeStyle === 'retro'" :src="badge(s.side)!" :alt="s.side.coachTitle" :title="s.side.coachTitle" @error="onCrestError(badge(s.side))" />
              <span class="lm-coach" :data-tour="s.key === 'home' ? coachTour : undefined">{{ s.side.coach }}</span>
              <span v-if="s.side.coachCr !== undefined" class="lm-cr">{{ $t('lmBlades.card.crP0', { p0: s.side.coachCr }) }}</span>
            </span>
            <span v-if="s.side?.race || s.side?.tv" class="lm-meta">{{ [s.side?.race ? terms(s.side.race) : '', s.side?.tv ?? ''].filter(Boolean).join(' · ') }}</span>
          </span>
        </div>
      </template>
      <div class="lm-card-actions"><slot name="actions" /></div>
    </div>
  </article>
</template>
