<script setup lang="ts">
/** First-launch setup wizard (owner 10-06). Runs once per SETUP_WIZARD_VERSION after the contributions screen and
 *  replaces the old account-setup splash; re-runnable from Settings → General. A gate like the legal notice: no
 *  dismiss, Esc does nothing. Every choice step is prefilled from the current settings and writes ONLY when an option
 *  is selected (immediately, so Back/Next never loses a choice). The step model lives in game/setupWizard.ts. */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { D6_FACE_VALUES, PitchRenderer, blockFacesReady, bundledSkillBadgeUrl, type BlockDieSide, type BlockDieSurface } from '@fumbbl40k/ffb-pitch';
import D6Face from './D6Face.vue';
import SetupLogStylePreview from './SetupLogStylePreview.vue';
import { settings, settingsProvenance } from '../game/settings';
import { lmRootClass } from '../game/lmTheme';
import { setLowPerformanceMode } from '../game/lowPerformanceMode';
import { importFumbblMarkings } from '../game/fumbblMarkingsImport';
import { invalidateMarkingsImports } from '../game/markingRules';
import { openExternal } from '../game/openExternal';
import { importAssetPackForApply, packCapabilityLabels, publishAssetAssignments, useWholeAssetPack } from '../game/assetPackActions';
import { abandonAssetAssignmentIntent, assetMods, beginAssetAssignmentIntent, type InstalledAssetPack } from '../game/assetMods';
import {
  PACK_SWITCH_TIMEOUT_MS,
  FONT_SAMPLE,
  applySetupOption,
  detectSystemLocale,
  initialSetupLocale,
  prefillSetupOption,
  systemLanguageTags,
  setupOptionAssignmentToClear,
  setupOptionTitle,
  visibleSetupSteps,
  type SetupOption,
  type SetupStep,
} from '../game/setupWizard';
import { $t, availableLocales, terms, useLiveSet, liveValue } from '../i18n';
/** i18n live-switch registrations owned by this component (released on unmount; src/i18n LIVE-SWITCH POLICY). */
const liveSetHere = useLiveSet();
import { t } from '../i18n';
import FumbblLoginPanel from './FumbblLoginPanel.vue';

/** Owner 12-14: the wizard wears the interface style (Modern by default), like Settings and the login window. */
const modern = computed(() => settings.uiStyle === 'modern');
function btn(kind: '' | 'primary' | 'small' = ''): string { return modern.value ? `sf-btn ${kind}`.trim() : ''; }

const props = defineProps<{
  /** Present only when the host has a Home pane (another branch); absent = that step is skipped entirely. */
  homeLogin?: { open: () => void };
  /** Re-run from Settings: drawn over the live shell with a see-through backdrop instead of as a launch gate. */
  overlay?: boolean;
}>();
const emit = defineEmits<{ finish: [] }>();

// A missing image (e.g. stadium-off.png before it is supplied) must not break the build: glob, then render nothing.
const onboardingImages = import.meta.glob<string>('../assets/onboarding/*.png', { eager: true, query: '?url', import: 'default' });
const imageByKey = new Map(Object.entries(onboardingImages).map(([path, url]) => [path.replace(/^.*\/([^/]+)\.png$/, '$1'), url]));
function imageUrl(key: string): string | undefined { return imageByKey.get(key); }

// Owner 10-06: a fuller spread of the illustrated set (two rows of six), centred in the card.
const SKILL_EXAMPLES = ['Block', 'Guard', 'Dodge', 'Horns', 'Tackle', 'Frenzy', 'Wrestle', 'Leap', 'Catch', 'Claw', 'Dauntless', 'Fend'] as const;
/** The Illustrated card previews the ILLUSTRATED family explicitly — never the active pack or the flat set. */
function illustratedIconUrl(skill: string): string | undefined { return bundledSkillBadgeUrl(skill, 'illustrated'); }
const TWITCH_URL = 'https://twitch.tv/flutethecat';

// Owner 10-06: the Block die surface cards preview the five faces of the CURRENTLY chosen family (the Block dice step
// just before) on each surface — the same composed art the dice draw (PitchRenderer.prepareBlockFaces, cached).
// Astra P3: a card shows a placeholder until ITS pair is composed (never the plate-less original standing in for it),
// and an explicit "preview unavailable" state when composition fails (no canvas). A newer family pick supersedes an
// older compose: only the latest generation may settle the cards.
type SurfacePreviewState = 'pending' | 'ready' | 'failed';
// Owner 10-15: 'home' / 'away' are the Home / Away card's two rows (the blue and red brushed-metal sets).
const PREVIEW_SURFACES = ['black', 'white', 'home', 'away'] as const;
const surfacePreview = ref<Record<BlockDieSurface, SurfacePreviewState>>({ black: 'pending', white: 'pending', home: 'pending', away: 'pending' });
let surfacePreviewGeneration = 0;
/** The rows a card shows: one per surface, the Home / Away card two (home blue above away red). */
function previewSurfaces(card: 'black' | 'white' | 'team'): BlockDieSurface[] {
  return card === 'team' ? ['home', 'away'] : [card];
}
/** The D6 rows a card shows: the Home / Away variant is a blue row and a red row, the others one plain row. */
function d6Sides(variant: string): Array<BlockDieSide | null> {
  return variant === 'team' ? ['home', 'away'] : [null];
}
function surfaceFaceUrls(surface: BlockDieSurface): string[] {
  return PitchRenderer.bundledBlockFaceUrls(settings.blockDiceFamily, surface);
}

// Owner 10-23 (Language panel, the first one): the system language, mapped onto our locales. On a brand-new install
// (nothing stored before this launch, no explicit pick yet) it is applied at once (settings.language, the same field the
// Settings dropdown binds; main.ts switches the locale live), so the wizard opens in it; anything else is left alone
// and simply preselected (Astra r1: a relaunch after quitting mid-wizard keeps the stored language).
const detectedLocale = detectSystemLocale(systemLanguageTags());
{
  const initial = initialSetupLocale(settings, detectedLocale, settingsProvenance.freshInstall);
  if (initial) settings.language = initial;
}
function localeName(id: string): string {
  return availableLocales.find((l) => l.id === id)?.name ?? id;
}
/** The Language panel's system-language line: detected / closest available (Traditional -> Simplified Chinese) /
 *  not available. It describes the SYSTEM only; the selected card shows the current choice. */
const detectedLine = computed(() => {
  const d = detectedLocale;
  if (d.fallback) return t('setupWizard.language.fallback', { tag: d.tag, language: localeName(d.locale) });
  if (!d.matched && d.tag) return t('setupWizard.language.unsupported', { tag: d.tag });
  return t('setupWizard.language.detected', { language: localeName(d.locale) });
});

const steps = computed<SetupStep[]>(() => visibleSetupSteps({ hasHomeLogin: !!props.homeLogin }));
const index = ref(0);
const step = computed(() => steps.value[index.value]!);
const isLast = computed(() => index.value === steps.value.length - 1);
watch(() => [step.value.id, settings.blockDiceFamily] as const, ([id, family]) => {
  if (id !== 'blockDiceSurface') return;
  const generation = ++surfacePreviewGeneration;
  for (const surface of PREVIEW_SURFACES) {
    if (blockFacesReady(family, surface)) { surfacePreview.value[surface] = 'ready'; continue; }
    surfacePreview.value[surface] = 'pending';
    void PitchRenderer.prepareBlockFaces(family, surface).then((ok) => {
      if (generation !== surfacePreviewGeneration) return; // a newer family pick owns the cards
      surfacePreview.value[surface] = ok ? 'ready' : 'failed';
    });
  }
}, { immediate: true });

// The selected card is derived ONLY from the live settings: Back after e.g. "Use it now" on a mod pack shows the truth,
// and when an installed pack supplies the slot no built-in card is shown as selected.
function selectedFor(s: SetupStep): string | null {
  return prefillSetupOption(s.id, settings);
}

// Picks are serialised: while a pack activation (or a pack import) is in flight, cards, Next, Skip and Finish are
// disabled so a second pick cannot snapshot stale assignments. Back is never blocked.
const pickBusy = ref(false);
const packBusy = ref(false); // step 9: an import or "Use it now" in flight
// Any pack operation — ours (a pick, "Use it now") or a pending activation/import anywhere — locks the picks, so an
// overlapping pick can never act on assignments that are about to change.
const picksLocked = computed(() => pickBusy.value || packBusy.value || assetMods.busy || !!assetMods.pendingAssignments);

/** Race an activation against PACK_SWITCH_TIMEOUT_MS. On timeout the activation is abandoned (superseded + the pending
 *  marker cleared, so Settings > Assets never hangs) and 'timeout' is returned. */
async function withPackTimeout(run: (intent: number) => Promise<boolean>): Promise<boolean | 'timeout'> {
  const intent = beginAssetAssignmentIntent();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), PACK_SWITCH_TIMEOUT_MS); });
  try {
    const result = await Promise.race([run(intent), timedOut]);
    if (result === 'timeout') abandonAssetAssignmentIntent();
    return result;
  } finally {
    clearTimeout(timer);
  }
}
const choiceError = ref('');
const retryPick = ref<{ s: SetupStep; option: SetupOption } | null>(null);
async function choose(s: SetupStep, option: SetupOption): Promise<void> {
  if (picksLocked.value) return;
  choiceError.value = '';
  retryPick.value = null;
  const slot = setupOptionAssignmentToClear(s.id, option.id, settings);
  if (slot) {
    // Mirrors AssetPackSettings.changeAssignment's built-in path: activate FIRST, then write the family.
    pickBusy.value = true;
    try {
      // The requested assignments are snapshotted here, at publish time (the lock rules out a concurrent change).
      const result = await withPackTimeout((intent) => publishAssetAssignments({ ...settings.assetPackAssignments, [slot]: '' }, intent));
      if (result === 'timeout') {
        // The stuck activation is abandoned; family + selection unchanged.
        liveSetHere(choiceError, 'value', () => t('setupWizard.packSwitchTimeout'));
        retryPick.value = { s, option };
        return;
      }
      if (!result) {
        liveSetHere(choiceError, 'value', () => liveValue<string>(assetMods, 'error') || t('ui.firstLaunchSetup.text.theInstalledPackCould'));
        return; // family + selection unchanged
      }
    } finally {
      pickBusy.value = false;
    }
  }
  applySetupOption(s.id, option.id, settings);
}
function retry(): void {
  const pending = retryPick.value;
  if (pending) void choose(pending.s, pending.option);
}

// Radio-group keyboard model: one tab stop per group, arrows move AND select (WAI-ARIA radio pattern).
const optionRefs = ref<HTMLElement[]>([]);
function tabIndexFor(s: SetupStep, option: SetupOption, i: number): number {
  const current = selectedFor(s);
  if (current) return current === option.id ? 0 : -1;
  return i === 0 ? 0 : -1;
}
function onOptionKeydown(event: KeyboardEvent, s: SetupStep, i: number): void {
  // Tab / Shift+Tab bubble on to the shell's focus trap (which stops them there).
  if (event.key === 'Tab') return;
  // The live game's window keydown handler (SpectateView) must never see these keys (confirm-move on Space/Enter).
  event.stopPropagation();
  const options = s.options ?? [];
  let next = -1;
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (i + 1) % options.length;
  else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (i - 1 + options.length) % options.length;
  else if (event.key === ' ' || event.key === 'Enter') { event.preventDefault(); void choose(s, options[i]!); return; }
  if (next < 0) return;
  event.preventDefault();
  void choose(s, options[next]!);
  void nextTick(() => optionRefs.value[next]?.focus());
}

// Step 4: "Import my markings from FUMBBL" — the SAME routine as Settings → Skills. Never automatic.
// The coach field follows settings.coach (as entered by then) until the user types an override.
const markingsCoachOverride = ref<string | null>(null);
const markingsCoach = computed<string>({
  get: () => markingsCoachOverride.value ?? settings.coach,
  set: (value) => { markingsCoachOverride.value = value; },
});
const markingsStatus = ref('');
const markingsBusy = ref(false);
async function importMarkings(): Promise<void> {
  if (markingsBusy.value) return;
  markingsBusy.value = true;
  try {
    markingsStatus.value = await importFumbblMarkings(markingsCoach.value, (status) => { markingsStatus.value = status; });
  } finally {
    markingsBusy.value = false;
  }
}
// Astra 10-09 (F5): the wizard's import carries the same generation token as Settings. Leaving the step, picking
// another skill display, finishing / skipping, or closing the wizard drops a reply that is still on its way.
watch(index, () => invalidateMarkingsImports());
watch(() => settings.skillDisplay, () => invalidateMarkingsImports());
onBeforeUnmount(() => invalidateMarkingsImports());

// Owner 10-06: the Super FUMBBL (fork) account entry is NOT part of the wizard; Settings → General keeps it.


// Step 9: "Import Mod Pack" — the same native importer Settings → Art uses, result inline (packBusy is above).
const packStatus = ref('');
const packError = ref('');
// Owner 10-06: every pack imported during this run stays listed (it used to be replaced by the next import).
interface ImportedPackEntry { pack: InstalledAssetPack; status: string; applied: boolean }
const importedPacks = ref<ImportedPackEntry[]>([]);
const importedPack = computed<InstalledAssetPack | null>(() => importedPacks.value.find((e) => !e.applied)?.pack ?? null);
async function importModPack(): Promise<void> {
  if (packBusy.value) return;
  packBusy.value = true;
  packError.value = '';
  packStatus.value = '';
  try {
    const result = await importAssetPackForApply();
    if (result.pack) importedPacks.value = [...importedPacks.value.filter((e) => e.pack.installId !== result.pack!.installId), { pack: result.pack, status: result.status, applied: false }];
    else packStatus.value = result.status;
    packError.value = result.error;
  } finally {
    packBusy.value = false;
  }
}
async function applyImportedPack(target?: InstalledAssetPack): Promise<void> {
  const pack = target ?? importedPack.value;
  if (!pack || packBusy.value) return;
  packBusy.value = true;
  try {
    const result = await withPackTimeout((intent) => useWholeAssetPack(pack, intent));
    if (result === true) importedPacks.value = importedPacks.value.map((e) => (e.pack.installId === pack.installId ? { ...e, applied: true, status: t('setup.assetPacks.packApplied', { name: pack.name, version: pack.version }) } : e));
    else liveSetHere(packError, 'value', () => result === 'timeout' ? t('setupWizard.packSwitchTimeout') : (liveValue<string>(assetMods, 'error') || t('ui.firstLaunchSetup.text.thePackCouldNot')));
  } finally {
    packBusy.value = false;
  }
}

const cardBody = ref<HTMLElement | null>(null);
watch(index, () => {
  optionRefs.value = [];
  void nextTick(() => { cardBody.value?.scrollTo?.({ top: 0 }); focusInitial(); });
});
// Focus: move into the wizard on mount (the selected card, else Next) and trap Tab inside it (aria-modal). Every key
// stops here so no window-level gameplay handler acts while the wizard is up; App restores focus on Finish.
const shellEl = ref<HTMLElement | null>(null);
function focusables(): HTMLElement[] {
  const root = shellEl.value;
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex="0"]'));
}
function focusInitial(): void {
  const root = shellEl.value;
  if (!root) return;
  const target = root.querySelector<HTMLElement>('[role="radio"][tabindex="0"]') ?? root.querySelector<HTMLElement>('.fumbbl-login-btn') ?? root.querySelector<HTMLElement>('.setup-next');
  target?.focus();
}
function onShellKeydown(event: KeyboardEvent): void {
  event.stopPropagation();
  if (event.key !== 'Tab') return;
  const list = focusables();
  if (!list.length) { event.preventDefault(); return; }
  const first = list[0]!;
  const last = list[list.length - 1]!;
  const active = document.activeElement;
  const inside = !!active && !!shellEl.value?.contains(active);
  if (event.shiftKey && (active === first || !inside)) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && (active === last || !inside)) { event.preventDefault(); first.focus(); }
}
onMounted(() => { void nextTick(focusInitial); });

function back(): void { if (index.value > 0) index.value -= 1; }
function next(): void { if (!isLast.value) index.value += 1; }
function finish(): void {
  invalidateMarkingsImports(); // Astra 10-09: a markings import still out must not land after the wizard is done
  emit('finish');
}
</script>

<template>
  <div ref="shellEl" class="setup-shell" :class="[lmRootClass(settings.uiStyle), { 'setup-shell--overlay': overlay }]" role="dialog" aria-modal="true"
    aria-labelledby="first-launch-setup-title" data-testid="first-launch-setup" @keydown="onShellKeydown">
    <div class="setup-card">
      <header class="setup-head">
        <p class="setup-progress" aria-live="polite">{{ $t('setupWizard.stepP0OfSteps', { p0: index + 1, steps: steps.length }) }}</p>
        <ol class="setup-rail" aria-hidden="true">
          <li v-for="(s, i) in steps" :key="s.id" :data-state="i < index ? 'done' : i === index ? 'current' : 'todo'"></li>
        </ol>
        <h1 id="first-launch-setup-title">{{ step.title }}</h1>
        <p class="setup-lede">{{ step.lede }}</p>
      </header>

      <div ref="cardBody" class="setup-body">
        <!-- Choice steps: large selectable cards with radio semantics. -->
        <template v-if="step.kind === 'choice'">
          <p v-if="step.id === 'language'" class="setup-hint setup-detected" data-testid="setup-detected-language">
            {{ detectedLine }}
          </p>
          <div class="setup-options" :class="{ 'setup-options--rows': step.id === 'blockDice' || step.id === 'blockDiceSurface' || step.id === 'diceColour', 'setup-options--languages': step.id === 'language' }" role="radiogroup"
            :aria-labelledby="'first-launch-setup-title'">
            <div v-for="(option, i) in step.options" :key="option.id"
              :ref="(el) => { if (el) optionRefs[i] = el as HTMLElement; }"
              class="setup-option" :class="{ 'setup-option--row': step.id === 'blockDice' || step.id === 'blockDiceSurface' || step.id === 'diceColour' }"
              role="radio" :aria-checked="selectedFor(step) === option.id" :aria-disabled="picksLocked" :tabindex="tabIndexFor(step, option, i)"
              :data-option="option.id" :lang="option.lang" @click="choose(step, option)" @keydown="onOptionKeydown($event, step, i)">
              <span class="setup-radio" aria-hidden="true"></span>
              <div class="setup-option-main">
                <div v-if="step.id === 'skills' && option.id === 'icons'" class="setup-images setup-skill-icons">
                  <figure v-for="skill in SKILL_EXAMPLES" :key="skill">
                    <img v-if="illustratedIconUrl(skill)" :src="illustratedIconUrl(skill)" :alt="terms(skill)" />
                    <figcaption>{{ terms(skill) }}</figcaption>
                  </figure>
                  <!-- Owner 10-06: how the icons read on the pitch, over the players' heads -->
                  <img v-if="imageUrl('icons-illustrated')" class="setup-skill-icons-pitch" :src="imageUrl('icons-illustrated')" :alt="$t('setupWizard.playersWithSkillIcons')" />
                </div>
                <SetupLogStylePreview v-else-if="option.logStylePreview" :log-style="option.logStylePreview" />
                <div v-else-if="option.fontStack" class="setup-font-sample" :style="{ fontFamily: option.fontStack }">
                  <span class="setup-font-title">{{ FONT_SAMPLE.title }}</span>
                  <span>{{ FONT_SAMPLE.sentence }}</span>
                  <span class="setup-font-digits">{{ FONT_SAMPLE.digits }}</span>
                </div>
                <div v-else-if="option.d6Variant" class="setup-preview-rows">
                  <div v-for="side in d6Sides(option.d6Variant)" :key="side ?? 'plain'" class="setup-images setup-d6" :data-side="side ?? undefined">
                    <D6Face v-for="value in D6_FACE_VALUES" :key="value" :value="value" :variant="option.d6Variant" :side="side" />
                  </div>
                </div>
                <div v-else-if="option.blockSurface" class="setup-preview-rows">
                  <div v-for="surface in previewSurfaces(option.blockSurface)" :key="surface" class="setup-images setup-dice" :data-surface="surface"
                    :data-preview="surfacePreview[surface]">
                    <template v-if="surfacePreview[surface] === 'ready'">
                      <img v-for="(url, f) in surfaceFaceUrls(surface)" :key="f" :src="url" alt="" />
                    </template>
                    <template v-else-if="surfacePreview[surface] === 'pending'">
                      <span v-for="f in 5" :key="f" class="setup-die-skeleton" :class="'setup-die-skeleton--' + surface" aria-hidden="true"></span>
                    </template>
                    <span v-else class="setup-preview-failed">{{ $t('setupWizard.previewUnavailableYourDice') }}</span>
                  </div>
                </div>
                <div v-else-if="option.images.length" class="setup-images" :class="{ 'setup-dice': step.id === 'blockDice' }">
                  <template v-for="key in option.images" :key="key">
                    <img v-if="imageUrl(key)" :src="imageUrl(key)" alt="" />
                  </template>
                </div>
                <strong class="setup-option-title">{{ setupOptionTitle(step.id, option, settings) }}</strong>
                <span v-if="option.description" class="setup-option-desc">{{ option.description }}</span>
              </div>
            </div>
          </div>
          <!-- FUMBBL Controls (owner 11-03): with FUMBBL Controls chosen, the keyboard shortcuts opt-in (unchecked). -->
          <label v-if="step.id === 'controls' && settings.controlLayer === 'fumbbl'" class="setup-hint setup-controls-shortcuts" data-testid="setup-fumbbl-shortcuts">
            <input v-model="settings.fumbblShortcuts" type="checkbox" :disabled="picksLocked" />
            {{ $t('setupWizard.controls.shortcuts') }}
          </label>
          <p v-if="choiceError" class="setup-error" role="alert">
            {{ choiceError }}
            <button v-if="retryPick" type="button" class="setup-secondary setup-retry" :class="btn('small')" @click="retry">{{ $t('setupWizard.tryAgain') }}</button>
          </p>
          <div v-if="step.id === 'skills' && selectedFor(step) === 'markings'" class="setup-markings-import">
            <label class="setup-field">{{ $t('setupWizard.coach') }}
              <input v-model="markingsCoach" type="text" spellcheck="false" :placeholder="$t('setupWizard.fumbblCoach')" :disabled="markingsBusy" />
            </label>
            <button type="button" class="setup-secondary" :class="btn()" :disabled="markingsBusy" @click="importMarkings">{{ $t('setupWizard.importMyMarkingsFrom') }}</button>
            <p v-if="markingsStatus" class="setup-hint" aria-live="polite">{{ markingsStatus }}</p>
          </div>
        </template>

        <!-- Step 7: FUMBBL login (bound exactly as Settings → General / the old setup splash). -->
        <template v-else-if="step.kind === 'login'">
          <section class="setup-panel">
            <FumbblLoginPanel :modern="modern" />
          </section>
        </template>

        <!-- Step 8: only when the host provides a Home pane. -->
        <template v-else-if="step.kind === 'homeLogin'">
          <div class="setup-actions-row">
            <button type="button" class="setup-secondary" :class="btn()" @click="homeLogin?.open()">{{ $t('setupWizard.setupActionsRow.openFumbblCom') }}</button>
          </div>
        </template>

        <!-- Step 9: mod packs. -->
        <template v-else-if="step.kind === 'modPacks'">
          <div class="setup-actions-row">
            <button type="button" class="setup-secondary" :class="btn()" :disabled="packBusy || assetMods.busy" @click="importModPack">{{ $t('setupWizard.setupActionsRow.importModPack') }}</button>
          </div>
          <ul v-if="importedPacks.length" class="setup-pack-list" aria-live="polite">
            <li v-for="entry in importedPacks" :key="entry.pack.installId" class="setup-pack-row">
              <span class="setup-hint">{{ entry.status }}</span>
              <button v-if="!entry.applied && packCapabilityLabels(entry.pack).length" type="button" class="setup-secondary" :class="btn()" :disabled="packBusy" @click="applyImportedPack(entry.pack)">
                {{ $t('setupWizard.setupPackList.useItNowP0', { p0: packCapabilityLabels(entry.pack).join(', ') }) }}
              </button>
            </li>
          </ul>
          <p v-if="packStatus" class="setup-hint" aria-live="polite">{{ packStatus }}</p>
          <p v-if="packError" class="setup-error" role="alert">{{ packError }}</p>
        </template>

        <!-- Step 10: fine tuning. -->
        <template v-else-if="step.kind === 'fineTuning'">
          <section class="setup-panel setup-fine">
            <label class="setup-field">{{ $t('setupWizard.setupPanel.colourblindMode') }}
              <select v-model="settings.colorblindMode">
                <option value="off">{{ $t('setupWizard.setupPanel.off') }}</option>
                <option value="deuteranopia">{{ $t('setupWizard.setupPanel.deuteranopiaRedGreenMost') }}</option>
                <option value="protanopia">{{ $t('setupWizard.setupPanel.protanopiaRedGreen') }}</option>
                <option value="tritanopia">{{ $t('setupWizard.setupPanel.tritanopiaBlueYellow') }}</option>
              </select>
            </label>
            <label class="setup-field">{{ $t('setupWizard.setupPanel.uiTextSize') }}
              <span class="setup-range">
                <input v-model.number="settings.uiTextSize" type="range" min="12" max="20" step="1" />
                <span>{{ settings.uiTextSize }}px</span>
              </span>
            </label>
            <p class="setup-text-preview" :style="{ fontSize: `${settings.uiTextSize}px` }">{{ $t('setupWizard.setupPanel.subHeadersAndAnnotations') }}</p>
            <!-- Owner 11-12: the same Low performance mode switch as Settings > Video (default off). -->
            <label class="setup-check">
              <input :checked="settings.lowPerformanceMode" type="checkbox" data-testid="setup-low-performance-mode"
                @change="setLowPerformanceMode(settings, ($event.target as HTMLInputElement).checked)" />
              <span>{{ $t('settings.display.video.lowPerformanceMode') }}</span>
            </label>
            <p class="setup-hint">{{ $t('setupWizard.setupPanel.lowPerformanceModeHint') }}</p>
            <label class="setup-check">
              <input v-model="settings.discordPresence" type="checkbox" />
              <span>{{ $t('setupWizard.setupPanel.discordRichPresenceShow') }}</span>
            </label>
          </section>
        </template>
      </div>

      <footer class="setup-footer">
        <button type="button" class="setup-back" :class="btn()" :disabled="index === 0" @click="back">{{ $t('setupWizard.setupFooter.back') }}</button>
        <!-- owner 2026-07-14: build credit + Twitch link (moved off the menu bar onto the old setup splash; since 10-06
             it lives on the wizard's last step). -->
        <span v-if="isLast" class="setup-build-credit">
          {{ $t('setupWizard.setupFooter.clientBuiltByFlutethecat') }}
          <a class="setup-twitch-link" :href="TWITCH_URL" title="twitch.tv/flutethecat" @click.prevent="openExternal(TWITCH_URL)">twitch.tv/flutethecat</a>
        </span>
        <span class="setup-footer-spacer"></span>
        <button v-if="step.kind === 'login' || step.kind === 'modPacks' || step.kind === 'homeLogin'" type="button"
          class="setup-skip" :class="btn()" :disabled="picksLocked" @click="isLast ? finish() : next()">{{ step.kind === 'login' ? $t('setupWizard.setupFooter.skipForNow') : $t('setupWizard.setupFooter.skip') }}</button>
        <button v-if="!isLast" type="button" class="setup-next" :class="btn('primary')" :disabled="picksLocked" @click="next">{{ $t('setupWizard.setupFooter.next') }}</button>
        <button v-else type="button" class="setup-next setup-finish" :class="btn('primary')" :disabled="picksLocked" @click="finish">{{ $t('setupWizard.setupFooter.finish') }}</button>
      </footer>
    </div>
    <!-- Owner 11-12: always in the window's bottom-right corner; ends setup at once, keeping the choices made so far
         (and the defaults for the rest), exactly as Finish does. -->
    <button type="button" class="setup-skip-corner" :class="btn()" data-testid="setup-skip-corner" :disabled="picksLocked" @click="finish">{{ $t('setupWizard.setupFooter.skipSetup') }}</button>
  </div>
</template>

<style scoped>
.setup-shell {
  position: fixed;
  inset: 0;
  z-index: 12500;
  display: flex;
  align-items: center;
  justify-content: center;
  /* The bottom strip is kept free for the corner Skip button, so it never covers the card's own buttons. */
  padding: 16px 16px 76px;
  background: var(--ui-secondary, #000);
}
.setup-skip-corner {
  position: absolute;
  right: max(16px, env(safe-area-inset-right));
  bottom: max(16px, env(safe-area-inset-bottom));
}
.setup-skip-corner:not(.sf-btn) {
  min-height: 44px;
  padding: 10px 20px;
  color: var(--ui-text);
  font: inherit;
  background: var(--ui-surface);
  border: 1px solid var(--ui-border);
  border-radius: 6px;
  cursor: pointer;
}
.setup-skip-corner:not(.sf-btn):hover:not(:disabled), .setup-skip-corner:not(.sf-btn):focus-visible { border-color: var(--ui-heading); }
.setup-skip-corner:not(.sf-btn):disabled { cursor: default; opacity: 0.45; }
.setup-shell--overlay { z-index: 9000; background: color-mix(in srgb, var(--ui-secondary, #000) 55%, transparent); }
.setup-card {
  display: flex;
  flex-direction: column;
  width: min(1180px, 100%);
  max-height: calc(100vh - 92px);
  padding: 20px 24px;
  color: var(--ui-text);
  background: var(--ui-surface);
  border: 1px solid var(--ui-border);
  border-radius: 8px;
}
.setup-head h1 {
  margin: 4px 0 4px;
  color: var(--ui-heading);
  font-size: max(var(--ui-min-primary-text-size, 16px), 1.5rem);
  letter-spacing: 0.06em;
}
.setup-progress { margin: 0; color: var(--ui-muted); font-size: max(var(--ui-min-text-size, 12px), 0.85rem); letter-spacing: 0.05em; text-transform: uppercase; }
.setup-rail { display: flex; gap: 4px; margin: 6px 0 10px; padding: 0; list-style: none; }
.setup-rail li { flex: 1; height: 4px; border-radius: 2px; background: color-mix(in srgb, var(--ui-border) 60%, transparent); }
.setup-rail li[data-state='done'] { background: color-mix(in srgb, var(--ui-primary) 55%, transparent); }
.setup-rail li[data-state='current'] { background: var(--ui-primary); }
.setup-lede { margin: 0 0 12px; color: var(--ui-muted); font-size: max(var(--ui-min-primary-text-size, 16px), 1rem); }
.setup-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding-right: 6px; }
.setup-options { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 14px; }
.setup-options--rows { grid-template-columns: 1fr; }
/* Owner 10-23: the Language panel - sixteen compact cards, each name in its own language. */
.setup-options--languages { grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 10px; }
.setup-options--languages .setup-option { align-items: center; padding: 10px 12px; }
.setup-options--languages .setup-radio { margin-top: 0; }
.setup-detected { margin: 0 0 10px; }
.setup-option {
  position: relative;
  display: flex;
  gap: 12px;
  padding: 14px;
  background: color-mix(in srgb, var(--ui-surface) 80%, var(--ui-secondary, #000));
  border: 2px solid var(--ui-border);
  border-radius: 8px;
  cursor: pointer;
}
.setup-option:hover { border-color: color-mix(in srgb, var(--ui-primary) 60%, var(--ui-border)); }
.setup-option:focus-visible { outline: 2px solid var(--ui-primary); outline-offset: 2px; }
.setup-option[aria-checked='true'] { border-color: var(--ui-primary); background: color-mix(in srgb, var(--ui-primary) 12%, var(--ui-surface)); }
.setup-option--row { align-items: center; }
.setup-radio {
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  margin-top: 2px;
  border: 2px solid var(--ui-border);
  border-radius: 50%;
}
.setup-option--row .setup-radio { margin-top: 0; }
.setup-option[aria-checked='true'] .setup-radio { border-color: var(--ui-primary); background: radial-gradient(circle, var(--ui-primary) 0 45%, transparent 50%); }
.setup-option-main { display: flex; flex: 1; min-width: 0; flex-direction: column; gap: 6px; }
.setup-option-title { font-size: max(var(--ui-min-primary-text-size, 16px), 1.05rem); }
.setup-option-desc { color: var(--ui-muted); font-size: max(var(--ui-min-text-size, 12px), 0.9rem); line-height: 1.4; }
.setup-images { display: flex; justify-content: center; gap: 8px; }
/* Owner 10-06: screenshot cards share one image-box height so titles and descriptions line up across the row. */
.setup-images:not(.setup-dice):not(.setup-d6):not(.setup-skill-icons) { height: min(40vh, 420px); align-items: center; }
.setup-images:not(.setup-dice):not(.setup-d6):not(.setup-skill-icons) img { max-height: 100%; }
.setup-images img { display: block; max-width: 100%; max-height: min(40vh, 420px); object-fit: contain; border-radius: 4px; }
.setup-dice { justify-content: flex-start; }
.setup-dice img { width: 72px; height: 72px; image-rendering: auto; }
.setup-die-skeleton { width: 60px; height: 60px; margin: 6px; border-radius: 9px; opacity: 0.55; animation: setup-die-pulse 1.1s ease-in-out infinite alternate; }
.setup-die-skeleton--black { background: #141414; box-shadow: inset 0 0 0 2px #5a5e61; }
.setup-die-skeleton--white { background: #f3efe6; box-shadow: inset 0 0 0 2px #26221e; }
.setup-die-skeleton--home { background: #1860c5; box-shadow: inset 0 0 0 2px #14181a; }
.setup-die-skeleton--away { background: #9a0f12; box-shadow: inset 0 0 0 2px #14181a; }
.setup-preview-rows { display: flex; flex-direction: column; gap: 4px; }
@keyframes setup-die-pulse { from { opacity: 0.35; } to { opacity: 0.7; } }
@media (prefers-reduced-motion: reduce) { .setup-die-skeleton { animation: none; } }
.setup-preview-failed { color: var(--ui-muted); font-size: max(var(--ui-min-text-size, 12px), 0.9rem); }
.setup-font-sample {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px;
  color: var(--ui-text);
  font-size: max(var(--ui-min-primary-text-size, 16px), 1rem);
  line-height: 1.35;
  background: var(--ui-secondary, #000);
  border: 1px solid var(--ui-border);
  border-radius: 6px;
}
.setup-font-title { color: var(--ui-heading); font-size: max(var(--ui-min-primary-text-size, 16px), 1.5rem); letter-spacing: 0.04em; }
.setup-font-digits { letter-spacing: 0.08em; }
.setup-d6 { justify-content: flex-start; --d6-size: 56px; }
/* Owner 10-06: a grid so the pitch shot takes exactly the height left under the two icon rows (same box as the markings card). */
.setup-skill-icons { display: grid; grid-template-columns: repeat(6, 66px); grid-template-rows: auto auto minmax(0, 1fr); justify-content: center; align-content: start; gap: 8px 10px; max-width: 460px; margin: 0 auto; height: min(40vh, 420px); }
/* Owner 10-06 ("same visual weight"): the markings card's screenshot fills the same box as the icon grid + pitch shot. */
.setup-option[data-option='markings'] .setup-images img { height: 100%; width: 100%; max-width: 480px; object-fit: cover; }
.setup-skill-icons figure { display: flex; flex-direction: column; align-items: center; margin: 0; gap: 3px; width: 66px; }
.setup-skill-icons-pitch { grid-column: 1 / -1; grid-row: 3; width: 100%; height: 100%; min-height: 0; max-height: none !important; object-fit: cover; margin: 0; border-radius: 4px; }
.setup-skill-icons figure img { width: 52px; height: 52px; }
.setup-skill-icons figcaption { color: var(--ui-muted); font-size: max(var(--ui-min-text-size, 12px), 0.72rem); white-space: nowrap; }
.setup-markings-import { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px; margin-top: 12px; }
.setup-markings-import .setup-hint { flex-basis: 100%; }
.setup-panel { display: flex; flex-direction: column; gap: 10px; max-width: 560px; margin-bottom: 16px; }
.setup-panel h2 { margin: 6px 0 0; color: var(--ui-eggshell, var(--ui-text)); font-size: max(var(--ui-min-primary-text-size, 16px), 1.15rem); letter-spacing: 0.05em; }
.setup-field { display: flex; flex-direction: column; gap: 4px; font-size: max(var(--ui-min-text-size, 12px), 0.9rem); }
.setup-field input[type='text'], .setup-field input[type='password'], .setup-field select {
  padding: 7px 9px;
  color: var(--ui-text);
  font-size: max(var(--ui-min-primary-text-size, 16px), 1rem);
  background: var(--ui-secondary, #000);
  border: 1px solid var(--ui-border);
  border-radius: 5px;
}
.setup-range { display: flex; align-items: center; gap: 10px; }
.setup-range input { flex: 1; }
.setup-text-preview { margin: 0; color: var(--ui-muted); }
.setup-check { display: flex; align-items: center; gap: 8px; }
.setup-super-login { display: flex; flex-direction: column; gap: 10px; }
.setup-actions-row { display: flex; flex-wrap: wrap; gap: 10px; }
.setup-pack-list { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.setup-pack-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.setup-hint { margin: 0; color: var(--ui-text-dim, var(--ui-muted)); font-size: max(var(--ui-min-text-size, 12px), 0.85rem); }
.setup-error { margin: 8px 0 0; color: var(--ui-danger, #e06c6c); font-size: max(var(--ui-min-text-size, 12px), 0.85rem); }
.setup-footer { display: flex; align-items: center; gap: 10px; padding-top: 14px; }
.setup-footer-spacer { flex: 1; }
.setup-build-credit { display: inline-flex; align-items: center; gap: 6px; color: var(--ui-muted); font-size: max(var(--ui-min-text-size, 12px), 0.75rem); }
.setup-twitch-link { color: #9146ff; }
.setup-twitch-link:hover { color: #b48cff; }
.setup-option[aria-disabled='true'] { cursor: progress; opacity: 0.7; }
.setup-next:not(.sf-btn):disabled { cursor: progress; opacity: 0.6; }
.setup-back:not(.sf-btn), .setup-skip:not(.sf-btn), .setup-secondary:not(.sf-btn) {
  padding: 8px 16px;
  color: var(--ui-text);
  font-size: max(var(--ui-min-primary-text-size, 16px), 1rem);
  background: transparent;
  border: 1px solid var(--ui-border);
  border-radius: 6px;
  cursor: pointer;
}
.setup-retry { margin-left: 8px; }
.setup-retry:not(.sf-btn) { padding: 4px 10px; }
:is(.setup-back, .setup-skip, .setup-secondary):not(.sf-btn):disabled { cursor: default; opacity: 0.45; }
.setup-next:not(.sf-btn) {
  padding: 9px 22px;
  color: var(--ui-text-on-primary);
  font-size: max(var(--ui-min-primary-text-size, 16px), 1rem);
  letter-spacing: 0.05em;
  background: var(--ui-primary);
  border: 1px solid var(--ui-border);
  border-radius: 6px;
  cursor: pointer;
}
.setup-next:not(.sf-btn):hover { background: var(--ui-active); }

/* Modern interface style (owner 12-14): the League Manager panel, band title and square fields. */
.sf-lm .setup-card { padding: 0 0 16px; background: linear-gradient(var(--sf-panel-top), var(--sf-panel-bottom)), var(--ui-surface); border: 2px solid var(--sf-panel-line); border-radius: 2px; box-shadow: 0 4px 0 var(--sf-panel-drop), inset 0 1px 0 var(--sf-panel-hi); }
.sf-lm .setup-head { padding: 12px 20px 0; border-left: 4px solid var(--ui-heading); margin-bottom: 12px; }
.sf-lm .setup-body { padding: 4px 20px 8px 24px; }
.sf-lm .setup-footer { margin: 0 24px; border-top: 2px solid var(--sf-panel-line); }
.sf-lm .setup-head h1 { font-family: var(--sf-band-title-font); font-weight: normal; line-height: 1.15; text-transform: uppercase; }
.sf-lm .setup-progress { font-family: var(--sf-band-font); letter-spacing: 0.08em; }
.sf-lm .setup-rail li { border-radius: 0; background: var(--sf-panel-line); }
.sf-lm .setup-rail li[data-state='done'] { background: color-mix(in srgb, var(--ui-primary) 70%, var(--sf-panel-line)); }
.sf-lm .setup-rail li[data-state='current'] { background: var(--ui-heading); }
.sf-lm .setup-option { background: var(--ui-surface-2); border-color: var(--sf-panel-line); border-radius: 2px; box-shadow: var(--sf-bevel); }
.sf-lm .setup-option:hover { border-color: var(--ui-heading); }
.sf-lm .setup-option:focus-visible { outline-color: var(--ui-focus); }
.sf-lm .setup-option[aria-checked='true'] { border-color: var(--ui-heading); background: color-mix(in srgb, var(--ui-primary) 24%, var(--ui-surface-2)); }
.sf-lm .setup-radio { border-color: var(--ui-muted); }
.sf-lm .setup-option[aria-checked='true'] .setup-radio { border-color: var(--ui-heading); background: radial-gradient(circle, var(--ui-heading) 0 45%, transparent 50%); }
.sf-lm .setup-option-title { font-family: var(--sf-band-font); }
.sf-lm .setup-option-desc, .sf-lm .setup-hint { color: color-mix(in srgb, var(--ui-text) 78%, var(--ui-muted)); }
.sf-lm .setup-field input[type='text'], .sf-lm .setup-field input[type='password'], .sf-lm .setup-field select { min-height: 40px; font-family: var(--font-body); background: var(--ui-surface-2); border: 2px solid var(--sf-panel-line); border-radius: 2px; }
.sf-lm .setup-field :is(input, select):focus-visible { outline: 2px solid var(--ui-focus); outline-offset: 2px; }
.sf-lm .setup-check input, .sf-lm .setup-controls-shortcuts input { width: 18px; height: 18px; accent-color: var(--ui-primary); }
</style>
