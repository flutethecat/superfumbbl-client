<script setup lang="ts">
/**
 * Owner 12-10 (spec-statistics-panel-2026-12-10 sections 3-4): the Statistics panel's main view - you and your
 * opponents side by side ("Both" is the only main view). Summary tiles, the "where the luck sits" chain, then the
 * sections: dice luck, game flow, kick-off, by turn number, actions. Every figure comes from game/statsPanel.ts (the
 * games' statsV2 blocks, scored with the Likelihood rows' own maths); this component only lays them out.
 *
 * Verdicts are never colour alone: each carries an icon and its word (spec section 3). Bands (owner 12-10): about
 * average = 1 in 2 or more common; normal = more common than 1 in 5; lucky / unlucky = 1 in 5 to 1 in 100; abnormal =
 * rarer than 1 in 100.
 */
import { computed, ref } from 'vue';
import { t } from '../../../i18n';
import {
  blocksByPitch, byTurn, diceSide, flowSide, luckChain, summaryTiles, TURN_SERIES, verdictOf,
  type ChainKey, type LuckFigure, type StatsView, type TileKey, type TurnCell, type TurnSeries, type Verdict,
} from '../../../game/statsPanel';
import { ACTION_ROLL_GROUPS, type ActionRollRow } from '../../../game/coachStats';
import { oneInOdds } from '../../../game/diceLuck';
import { ACTION_ROLL_GROUP_LABEL, actionRollName } from '../../../game/actionRollNames';
import { KNOCKDOWN_CAUSES, MISSING_CAUSES } from '../../../game/statsV2';

const props = defineProps<{
  view: StatsView;
  /** your action rolls by kind over the range (null = not shown: a single game's are in the team detail) */
  actions: readonly ActionRollRow[] | null;
  /** the two columns' names: "You" / "Opponents" over a range, the team names for one game */
  names: { you: string; them: string };
  modern: boolean;
}>();

const one = (v: number | null | undefined) => (v == null ? t('stats.none') : v.toFixed(1));
const whole = (v: number | null | undefined) => (v == null ? t('stats.none') : String(Math.round(v)));
const pct = (v: number | null | undefined) => (v == null ? t('stats.none') : t('stats.pct', { pct: Math.round(v) }));

// ---- verdicts ----
const VERDICT_ICON: Record<Verdict, string> = {
  none: '–', average: '●', normal: '○', lucky: '▲', unlucky: '▼', abnormalLucky: '▲▲', abnormalUnlucky: '▼▼',
};
const VERDICT_LABEL: Record<Verdict, string> = {
  none: 'stats.verdict.none', average: 'stats.verdict.average', normal: 'stats.verdict.normal', lucky: 'stats.verdict.lucky',
  unlucky: 'stats.verdict.unlucky', abnormalLucky: 'stats.verdict.abnormalLucky', abnormalUnlucky: 'stats.verdict.abnormalUnlucky',
};
const verdictWord = (v: Verdict) => t(VERDICT_LABEL[v]);
function oddsText(f: Pick<LuckFigure, 'odds'>): string {
  return f.odds ? t('stats.oneIn', { n: `${f.odds.n.toLocaleString()}${f.odds.capped ? '+' : ''}` }) : '';
}
/** "12 of 30 (9.6 expected)" */
const gotText = (f: LuckFigure) => (f.n ? t('stats.gotExpected', { got: whole(f.got), n: f.n, expected: one(f.expected) }) : t('stats.none'));

// ---- tiles ----
const tiles = computed(() => summaryTiles(props.view));
const TILE_LABEL: Record<TileKey, string> = {
  casSuffered: 'stats.tile.casSuffered', casDealt: 'stats.tile.casDealt', shortHanded: 'stats.tile.shortHanded', down2: 'stats.tile.down2',
  tosses: 'stats.tile.tosses', receivedFirst: 'stats.tile.receivedFirst', drives: 'stats.tile.drives', blocks: 'stats.tile.blocks',
};
function tileValue(tile: (typeof tiles.value)[number]): string {
  return tile.unit === 'percent' ? pct(tile.value) : whole(tile.value);
}
function tileCompare(tile: (typeof tiles.value)[number]): string {
  if (tile.compare == null) return t('stats.none');
  if (tile.against === 'expected') return t('stats.tile.vsExpected', { expected: one(tile.compare) });
  if (tile.against === 'of') return t('stats.tile.of', { n: whole(tile.compare) });
  if (tile.key === 'blocks') return t('stats.tile.received', { n: whole(tile.compare) });
  return t('stats.tile.vsOpponents', { value: tile.unit === 'percent' ? pct(tile.compare) : whole(tile.compare) });
}

// ---- chain ----
const chain = computed(() => luckChain(props.view));
const CHAIN_LABEL: Record<ChainKey, string> = {
  toss: 'stats.chain.toss', blocks: 'stats.chain.blocks', dodges: 'stats.chain.dodges', armour: 'stats.chain.armour', injuries: 'stats.chain.injuries',
};

// ---- dice luck ----
const dice = computed(() => [diceSide(props.view.sides[0]), diceSide(props.view.sides[1])] as const);
const cols = computed(() => [{ key: 'you', name: props.names.you, d: dice.value[0] }, { key: 'them', name: props.names.them, d: dice.value[1] }]);
const BANDS = ['2', '3', '4', '5'] as const;
const bandLabel = (b: (typeof BANDS)[number]) => (b === '5' ? t('stats.dice.band5') : t('stats.dice.band', { n: b }));
const rawMax = computed(() => Math.max(1, ...dice.value.flatMap((d) => d.injuryRaw)));

// ---- game flow ----
const flow = computed(() => [flowSide(props.view.sides[0]), flowSide(props.view.sides[1])] as const);
const pitchMax = computed(() => Math.max(1, ...flow.value.flatMap((f) => f.pitch)));
const PITCH_LABELS = ['≤4', '5', '6', '7', '8', '9', '10', '11'];
const byPitch = computed(() => blocksByPitch(props.view.turns));
const PITCH_BUCKET_LABEL = { '11': 'stats.flow.on11', '10': 'stats.flow.on10', '9-': 'stats.flow.on9' } as const;
const MISSING_LABEL = { cas: 'stats.flow.missing.cas', ko: 'stats.flow.missing.ko', sentOff: 'stats.flow.missing.sentOff', reserve: 'stats.flow.missing.reserve', none: 'stats.flow.missing.none' } as const;
const KD_LABEL = {
  oppBlock: 'stats.flow.kd.oppBlock', ownBlock: 'stats.flow.kd.ownBlock', dodge: 'stats.flow.kd.dodge', rush: 'stats.flow.kd.rush',
  foul: 'stats.flow.kd.foul', stab: 'stats.flow.kd.stab', other: 'stats.flow.kd.other',
} as const;

// ---- by turn ----
const series = ref<TurnSeries>('pitch');
const SERIES_LABEL: Record<TurnSeries, string> = {
  pitch: 'stats.turn.pitch', blocks: 'stats.turn.blocks', knockdowns: 'stats.turn.knockdowns', injuries: 'stats.turn.injuries', luck: 'stats.turn.luck', turnovers: 'stats.turn.turnovers',
};
const turnRows = computed(() => byTurn(props.view.turns));
const turnValue = (c: TurnCell, s: TurnSeries) => c[s];
const turnText = (c: TurnCell, s: TurnSeries) => {
  const v = c[s];
  if (v == null) return t('stats.none');
  return s === 'turnovers' ? pct(v) : s === 'luck' ? (v > 0 ? `+${v.toFixed(2)}` : v.toFixed(2)) : one(v);
};
const CHART = { w: 760, h: 210, left: 44, right: 12, top: 14, bottom: 34, gap: 26 };
const chart = computed(() => {
  const rows = turnRows.value;
  const values = rows.flatMap((r) => [turnValue(r.you, series.value), turnValue(r.them, series.value)]).filter((v): v is number => v != null);
  let lo = Math.min(0, ...values), hi = Math.max(...values, series.value === 'pitch' ? 11 : 1);
  // Neon 12-11: players on the pitch start the axis at 6 when every turn had more than 6 (lo above was always <= 0)
  if (series.value === 'pitch') lo = values.length && Math.min(...values) > 6 ? 6 : 0;
  if (hi === lo) hi = lo + 1;
  const plotW = CHART.w - CHART.left - CHART.right - CHART.gap;
  const step = plotW / 15;
  const x = (i: number) => CHART.left + i * step + (i >= 8 ? CHART.gap : 0);
  const y = (v: number) => CHART.top + (1 - (v - lo) / (hi - lo)) * (CHART.h - CHART.top - CHART.bottom);
  const path = (pick: (r: (typeof rows)[number]) => number | null) => {
    const parts: string[] = [];
    rows.forEach((r, i) => {
      const v = pick(r);
      if (v == null) return;
      parts.push(`${parts.length && i !== 8 && pick(rows[i - 1]!) != null ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`);
    });
    return parts.join(' ');
  };
  const ticks = [lo, (lo + hi) / 2, hi].map((v) => ({ v, y: y(v), label: series.value === 'turnovers' ? `${Math.round(v)}%` : Number.isInteger(v) ? String(v) : v.toFixed(1) }));
  return {
    you: path((r) => turnValue(r.you, series.value)), them: path((r) => turnValue(r.them, series.value)),
    points: rows.map((r, i) => ({ i, x: x(i), you: turnValue(r.you, series.value), them: turnValue(r.them, series.value), label: String(r.turn), half: r.half })),
    y, ticks, zero: lo < 0 && hi > 0 ? y(0) : null,
  };
});
const hasTurns = computed(() => props.view.turns.length > 0);
/** no game in the range has a statistics block (older games): only the Actions section, which older records carry */
const detail = computed(() => props.view.coverage.recorded > 0);

// ---- actions ----
const actionGroups = computed(() => (props.actions ? ACTION_ROLL_GROUPS.map((group) => ({ group, rows: props.actions!.filter((r) => r.group === group) })).filter((g) => g.rows.length) : []));
/** an action row on the panel's verdict scale (1 in 5 / 1 in 100), like every other figure here */
const actionFigure = (r: ActionRollRow) => (r.like ? { verdict: verdictOf(r.like), odds: oneInOdds(r.like) } : { verdict: 'none' as Verdict, odds: null });
</script>

<template>
  <div class="ss" :class="{ 'ss-modern': modern }" data-testid="stats-sections">
    <!-- summary tiles -->
    <section v-if="detail" class="ss-tiles" :aria-label="t('stats.tiles.title')">
      <div v-for="tile in tiles" :key="tile.key" class="ss-tile" :data-tile="tile.key" :data-verdict="tile.verdict">
        <span class="ss-tile-label">{{ t(TILE_LABEL[tile.key]) }}</span>
        <span class="ss-tile-value">{{ tileValue(tile) }}</span>
        <span class="ss-tile-compare">{{ tileCompare(tile) }}<span v-if="tile.unmeasured" class="ss-sub"> {{ t('coachStats.actionRolls.unmeasured', { n: tile.unmeasured }) }}</span></span>
        <span v-if="tile.verdict !== 'none'" class="ss-verdict" :data-verdict="tile.verdict">
          <span class="ss-icon" aria-hidden="true">{{ VERDICT_ICON[tile.verdict] }}</span>{{ verdictWord(tile.verdict) }}<span v-if="oddsText(tile)" class="ss-odds"> · {{ oddsText(tile) }}</span>
        </span>
      </div>
    </section>

    <!-- where the luck sits -->
    <section v-if="detail" class="ss-section" data-section="chain" aria-labelledby="ss-chain-h">
      <h3 id="ss-chain-h">{{ t('stats.chain.title') }}</h3>
      <ol class="ss-chain">
        <li v-for="link in chain" :key="link.key" class="ss-link" :data-link="link.key" :data-verdict="link.figure.verdict">
          <span class="ss-link-label">{{ t(CHAIN_LABEL[link.key]) }}</span>
          <span class="ss-verdict" :data-verdict="link.figure.verdict"><span class="ss-icon" aria-hidden="true">{{ VERDICT_ICON[link.figure.verdict] }}</span>{{ verdictWord(link.figure.verdict) }}</span>
          <span class="ss-link-figure">{{ link.scored ? t('stats.chain.rolls', { n: link.figure.n }) : gotText(link.figure) }}</span>
          <span v-if="oddsText(link.figure)" class="ss-odds">{{ oddsText(link.figure) }}</span>
        </li>
      </ol>
    </section>

    <div class="ss-grid">
      <!-- dice luck -->
      <section v-if="detail" class="ss-section ss-wide" data-section="dice" aria-labelledby="ss-dice-h">
        <h3 id="ss-dice-h">{{ t('stats.dice.title') }}</h3>
        <table class="ss-table" :class="{ 'sf-table': modern }">
          <thead><tr><th scope="col">{{ t('stats.dice.roll') }}</th><th v-for="c in cols" :key="c.key" scope="col" :data-col="c.key">{{ c.name }}</th></tr></thead>
          <tbody>
            <tr data-row="blockKd"><th scope="row">{{ t('stats.dice.blockKd') }}</th>
              <td v-for="c in cols" :key="c.key"><span class="ss-fig">{{ gotText(c.d.blockKd) }}</span> <span class="ss-verdict" :data-verdict="c.d.blockKd.verdict"><span class="ss-icon" aria-hidden="true">{{ VERDICT_ICON[c.d.blockKd.verdict] }}</span>{{ verdictWord(c.d.blockKd.verdict) }}</span><span v-if="oddsText(c.d.blockKd)" class="ss-odds"> · {{ oddsText(c.d.blockKd) }}</span></td></tr>
            <tr data-row="blockBad"><th scope="row">{{ t('stats.dice.blockBad') }}</th>
              <td v-for="c in cols" :key="c.key"><span class="ss-fig">{{ gotText(c.d.blockBad) }}</span> <span class="ss-verdict" :data-verdict="c.d.blockBad.verdict"><span class="ss-icon" aria-hidden="true">{{ VERDICT_ICON[c.d.blockBad.verdict] }}</span>{{ verdictWord(c.d.blockBad.verdict) }}</span><span v-if="oddsText(c.d.blockBad)" class="ss-odds"> · {{ oddsText(c.d.blockBad) }}</span></td></tr>
            <tr v-for="(b, bi) in BANDS" :key="b" :data-row="'dodge' + b"><th scope="row">{{ t('stats.dice.dodge', { band: bandLabel(b) }) }}</th>
              <td v-for="c in cols" :key="c.key">
                <template v-if="c.d.dodges[bi]!.roll.attempts">
                  <span class="ss-fig">{{ t('stats.dice.rollLine', { n: c.d.dodges[bi]!.roll.attempts, passed: whole(c.d.dodges[bi]!.roll.passed), expected: one(c.d.dodges[bi]!.roll.expectedPassed), failed: whole(c.d.dodges[bi]!.roll.failed), expectedFailed: one(c.d.dodges[bi]!.roll.expectedFailed) }) }}</span>
                  <span v-if="c.d.dodges[bi]!.roll.rerolls" class="ss-sub"> {{ t('stats.dice.rerolls', { n: c.d.dodges[bi]!.roll.rerolls }) }}</span>
                  <span class="ss-verdict" :data-verdict="c.d.dodges[bi]!.roll.figure.verdict"><span class="ss-icon" aria-hidden="true">{{ VERDICT_ICON[c.d.dodges[bi]!.roll.figure.verdict] }}</span>{{ verdictWord(c.d.dodges[bi]!.roll.figure.verdict) }}</span><span v-if="oddsText(c.d.dodges[bi]!.roll.figure)" class="ss-odds"> · {{ oddsText(c.d.dodges[bi]!.roll.figure) }}</span>
                </template>
                <template v-else>{{ t('stats.none') }}</template>
              </td></tr>
            <tr data-row="rush"><th scope="row">{{ t('stats.dice.rush') }}</th>
              <td v-for="c in cols" :key="c.key">
                <template v-if="c.d.rush.attempts">
                  <span class="ss-fig">{{ t('stats.dice.rollLine', { n: c.d.rush.attempts, passed: whole(c.d.rush.passed), expected: one(c.d.rush.expectedPassed), failed: whole(c.d.rush.failed), expectedFailed: one(c.d.rush.expectedFailed) }) }}</span>
                  <span v-if="c.d.rush.rerolls" class="ss-sub"> {{ t('stats.dice.rerolls', { n: c.d.rush.rerolls }) }}</span>
                  <span class="ss-verdict" :data-verdict="c.d.rush.figure.verdict"><span class="ss-icon" aria-hidden="true">{{ VERDICT_ICON[c.d.rush.figure.verdict] }}</span>{{ verdictWord(c.d.rush.figure.verdict) }}</span><span v-if="oddsText(c.d.rush.figure)" class="ss-odds"> · {{ oddsText(c.d.rush.figure) }}</span>
                </template>
                <template v-else>{{ t('stats.none') }}</template>
              </td></tr>
            <tr data-row="armour"><th scope="row">{{ t('stats.dice.armour') }}</th>
              <td v-for="c in cols" :key="c.key"><span class="ss-fig">{{ gotText(c.d.armour) }}</span> <span class="ss-verdict" :data-verdict="c.d.armour.verdict"><span class="ss-icon" aria-hidden="true">{{ VERDICT_ICON[c.d.armour.verdict] }}</span>{{ verdictWord(c.d.armour.verdict) }}</span><span v-if="oddsText(c.d.armour)" class="ss-odds"> · {{ oddsText(c.d.armour) }}</span></td></tr>
            <tr data-row="ko"><th scope="row">{{ t('stats.dice.ko') }}</th>
              <td v-for="c in cols" :key="c.key"><span class="ss-fig">{{ t('stats.dice.suffered', { n: whole(c.d.ko.got), expected: c.d.ko.n ? one(c.d.ko.expected) : t('stats.none') }) }}</span><span v-if="c.d.ko.unmeasured" class="ss-sub">{{ t('coachStats.actionRolls.unmeasured', { n: c.d.ko.unmeasured }) }}</span> <span class="ss-verdict" :data-verdict="c.d.ko.verdict"><span class="ss-icon" aria-hidden="true">{{ VERDICT_ICON[c.d.ko.verdict] }}</span>{{ verdictWord(c.d.ko.verdict) }}</span><span v-if="oddsText(c.d.ko)" class="ss-odds"> · {{ oddsText(c.d.ko) }}</span></td></tr>
            <tr data-row="cas"><th scope="row">{{ t('stats.dice.cas') }}</th>
              <td v-for="c in cols" :key="c.key"><span class="ss-fig">{{ t('stats.dice.suffered', { n: whole(c.d.cas.got), expected: c.d.cas.n ? one(c.d.cas.expected) : t('stats.none') }) }}</span><span v-if="c.d.cas.unmeasured" class="ss-sub">{{ t('coachStats.actionRolls.unmeasured', { n: c.d.cas.unmeasured }) }}</span> <span class="ss-verdict" :data-verdict="c.d.cas.verdict"><span class="ss-icon" aria-hidden="true">{{ VERDICT_ICON[c.d.cas.verdict] }}</span>{{ verdictWord(c.d.cas.verdict) }}</span><span v-if="oddsText(c.d.cas)" class="ss-odds"> · {{ oddsText(c.d.cas) }}</span></td></tr>
          </tbody>
        </table>
        <p class="ss-note">{{ t('stats.dice.note') }}</p>
        <div class="ss-raw">
          <figure v-for="(c, ci) in cols" :key="c.key" class="ss-raw-fig" :data-col="c.key">
            <figcaption>{{ t('stats.dice.raw', { name: c.name }) }}</figcaption>
            <svg viewBox="0 0 330 96" role="img" :aria-label="t('stats.dice.rawAria', { name: c.name })">
              <g v-for="(n, i) in dice[ci]!.injuryRaw" :key="i">
                <rect :x="6 + i * 29" :y="78 - (60 * n) / rawMax" width="22" :height="(60 * n) / rawMax" class="ss-bar" :class="'ss-bar-' + c.key" />
                <text :x="17 + i * 29" y="92" class="ss-axis">{{ i + 2 }}</text>
                <text v-if="n" :x="17 + i * 29" :y="74 - (60 * n) / rawMax" class="ss-count">{{ n }}</text>
              </g>
            </svg>
          </figure>
        </div>
      </section>

      <!-- game flow -->
      <section v-if="detail" class="ss-section" data-section="flow" aria-labelledby="ss-flow-h">
        <h3 id="ss-flow-h">{{ t('stats.flow.title') }}</h3>
        <figure class="ss-pitch">
          <figcaption>{{ t('stats.flow.pitchTitle') }}</figcaption>
          <svg viewBox="0 0 330 120" role="img" :aria-label="t('stats.flow.pitchAria')">
            <g v-for="(label, i) in PITCH_LABELS" :key="label">
              <rect :x="8 + i * 40" :y="96 - (78 * flow[0]!.pitch[i]!) / pitchMax" width="16" :height="(78 * flow[0]!.pitch[i]!) / pitchMax" class="ss-bar ss-bar-you" />
              <rect :x="25 + i * 40" :y="96 - (78 * flow[1]!.pitch[i]!) / pitchMax" width="16" :height="(78 * flow[1]!.pitch[i]!) / pitchMax" class="ss-bar ss-bar-them" />
              <text :x="24 + i * 40" y="112" class="ss-axis">{{ label }}</text>
            </g>
          </svg>
          <p class="ss-legend"><span class="ss-key ss-key-you" aria-hidden="true"></span>{{ names.you }} <span class="ss-key ss-key-them" aria-hidden="true"></span>{{ names.them }}</p>
        </figure>
        <table class="ss-table" :class="{ 'sf-table': modern }">
          <thead><tr><th scope="col"></th><th scope="col">{{ names.you }}</th><th scope="col">{{ names.them }}</th></tr></thead>
          <tbody>
            <tr data-row="average"><th scope="row">{{ t('stats.flow.average') }}</th><td v-for="(f, i) in flow" :key="i">{{ one(f.average) }}</td></tr>
            <tr data-row="short"><th scope="row">{{ t('stats.flow.short') }}</th><td v-for="(f, i) in flow" :key="i">{{ pct(f.shortPct) }}</td></tr>
            <tr data-row="down2"><th scope="row">{{ t('stats.flow.down2') }}</th><td v-for="(f, i) in flow" :key="i">{{ pct(f.down2Pct) }}</td></tr>
            <tr class="ss-group-row"><th scope="colgroup" colspan="3">{{ t('stats.flow.missingTitle') }}</th></tr>
            <tr v-for="m in MISSING_CAUSES.filter((k) => k !== 'none')" :key="m" :data-row="'missing-' + m"><th scope="row">{{ t(MISSING_LABEL[m]) }}</th><td v-for="(f, i) in flow" :key="i">{{ f.missing[m] }}</td></tr>
          </tbody>
        </table>
      </section>

      <section v-if="detail" class="ss-section" data-section="blocks" aria-labelledby="ss-blocks-h">
        <h3 id="ss-blocks-h">{{ t('stats.flow.blocksTitle') }}</h3>
        <table class="ss-table" :class="{ 'sf-table': modern }">
          <thead><tr><th scope="col">{{ t('stats.flow.yourPlayers') }}</th><th scope="col">{{ t('stats.flow.given') }}</th><th scope="col">{{ t('stats.flow.received') }}</th></tr></thead>
          <tbody>
            <tr v-for="b in byPitch" :key="b.bucket" :data-row="'pitch-' + b.bucket"><th scope="row">{{ t(PITCH_BUCKET_LABEL[b.bucket]) }}</th>
              <td>{{ t('stats.flow.perTurn', { value: one(b.given), turns: b.myTurns }) }}</td><td>{{ t('stats.flow.perTurn', { value: one(b.received), turns: b.theirTurns }) }}</td></tr>
            <tr data-row="blocks-total"><th scope="row">{{ t('stats.flow.total') }}</th><td>{{ view.sides[0].blocksGiven }}</td><td>{{ view.sides[0].blocksReceived }}</td></tr>
          </tbody>
        </table>
        <h3 class="ss-sub-h" id="ss-kd-h">{{ t('stats.flow.kdTitle') }}</h3>
        <table class="ss-table" :class="{ 'sf-table': modern }" aria-labelledby="ss-kd-h">
          <thead><tr><th scope="col">{{ t('stats.flow.kdCause') }}</th><th scope="col">{{ names.you }}</th><th scope="col">{{ names.them }}</th></tr></thead>
          <tbody>
            <tr v-for="k in KNOCKDOWN_CAUSES" :key="k" :data-row="'kd-' + k"><th scope="row">{{ t(KD_LABEL[k]) }}</th><td v-for="(f, i) in flow" :key="i">{{ f.knockdowns[k] }}</td></tr>
          </tbody>
        </table>
      </section>

      <!-- kick-off -->
      <section v-if="detail" class="ss-section" data-section="kickoff" aria-labelledby="ss-kick-h">
        <h3 id="ss-kick-h">{{ t('stats.kick.title') }}</h3>
        <dl class="ss-kv">
          <dt>{{ t('stats.kick.won') }}</dt><dd data-kv="won">{{ t('stats.kick.ofGames', { n: view.toss.won, games: view.toss.games }) }}
            <span class="ss-verdict" :data-verdict="view.toss.luck.verdict"><span class="ss-icon" aria-hidden="true">{{ VERDICT_ICON[view.toss.luck.verdict] }}</span>{{ verdictWord(view.toss.luck.verdict) }}</span></dd>
          <dt>{{ t('stats.kick.wonReceive') }}</dt><dd data-kv="wonReceive">{{ t('stats.kick.ofWon', { n: view.toss.wonReceive, won: view.toss.won }) }}</dd>
          <dt>{{ t('stats.kick.receivedFirst') }}</dt><dd data-kv="receivedFirst">{{ t('stats.kick.ofGames', { n: view.toss.receivedFirst, games: view.toss.games }) }}</dd>
          <dt>{{ t('stats.kick.drives') }}</dt><dd data-kv="drives">{{ t('stats.kick.ofKickoffs', { n: view.received[0], kickoffs: view.kickoffs }) }}</dd>
        </dl>
      </section>

      <!-- by turn number -->
      <section v-if="detail" class="ss-section ss-wide" data-section="turns" aria-labelledby="ss-turn-h">
        <h3 id="ss-turn-h">{{ t('stats.turn.title') }}</h3>
        <p v-if="!hasTurns" class="ss-empty">{{ t('stats.turn.empty') }}</p>
        <template v-else>
          <div class="ss-series" role="group" :aria-label="t('stats.turn.series')">
            <button v-for="s in TURN_SERIES" :key="s" type="button" class="ss-series-btn" :class="{ 'sf-btn small': modern }" :aria-pressed="series === s" :data-series="s" @click="series = s">{{ t(SERIES_LABEL[s]) }}</button>
          </div>
          <svg class="ss-turn-chart" :viewBox="`0 0 ${CHART.w} ${CHART.h}`" role="img" :aria-label="t('stats.turn.chartAria', { series: t(SERIES_LABEL[series]) })">
            <g v-for="tick in chart.ticks" :key="tick.v"><line :x1="CHART.left" :x2="CHART.w - CHART.right" :y1="tick.y" :y2="tick.y" class="ss-grid-line" /><text :x="CHART.left - 6" :y="tick.y + 4" class="ss-axis ss-axis-y">{{ tick.label }}</text></g>
            <line v-if="chart.zero != null" :x1="CHART.left" :x2="CHART.w - CHART.right" :y1="chart.zero" :y2="chart.zero" class="ss-zero" />
            <path :d="chart.them" class="ss-line ss-line-them" />
            <path :d="chart.you" class="ss-line ss-line-you" />
            <g v-for="p in chart.points" :key="p.i">
              <circle v-if="p.you != null" :cx="p.x" :cy="chart.y(p.you)" r="3.5" class="ss-dot ss-dot-you" />
              <rect v-if="p.them != null" :x="p.x - 3" :y="chart.y(p.them) - 3" width="6" height="6" class="ss-dot ss-dot-them" />
              <text :x="p.x" :y="CHART.h - 18" class="ss-axis">{{ p.label }}</text>
            </g>
            <text :x="chart.points[3]!.x + 15" :y="CHART.h - 4" class="ss-axis ss-half">{{ t('stats.turn.half', { n: 1 }) }}</text>
            <text :x="chart.points[11]!.x + 15" :y="CHART.h - 4" class="ss-axis ss-half">{{ t('stats.turn.half', { n: 2 }) }}</text>
          </svg>
          <p class="ss-legend"><span class="ss-key ss-key-you ss-key-round" aria-hidden="true"></span>{{ names.you }} <span class="ss-key ss-key-them" aria-hidden="true"></span>{{ names.them }}</p>
          <div class="ss-scroll" tabindex="0" data-pad-focus role="region" :aria-label="t('stats.turn.tableAria')">
            <table class="ss-table ss-turn-table" :class="{ 'sf-table': modern }">
              <thead>
                <tr><th scope="col" rowspan="2">{{ t('stats.turn.turn') }}</th><th v-for="s in TURN_SERIES" :key="s" scope="colgroup" colspan="2" :data-series="s" :aria-current="series === s ? 'true' : undefined">{{ t(SERIES_LABEL[s]) }}</th></tr>
                <tr><template v-for="s in TURN_SERIES" :key="s"><th scope="col" class="ss-you-h">{{ names.you }}</th><th scope="col" class="ss-them-h">{{ names.them }}</th></template></tr>
              </thead>
              <tbody>
                <tr v-for="r in turnRows" :key="`${r.half}-${r.turn}`" :data-turn="`${r.half}-${r.turn}`">
                  <th scope="row">{{ t('stats.turn.halfTurn', { half: r.half, turn: r.turn }) }}</th>
                  <template v-for="s in TURN_SERIES" :key="s"><td :data-series="s">{{ turnText(r.you, s) }}</td><td :data-series="s">{{ turnText(r.them, s) }}</td></template>
                </tr>
              </tbody>
            </table>
          </div>
          <p class="ss-note">{{ t('stats.turn.note') }}</p>
        </template>
      </section>

      <!-- actions -->
      <section v-if="actions" class="ss-section ss-wide" data-section="actions" aria-labelledby="ss-act-h">
        <h3 id="ss-act-h">{{ t('stats.actions.title') }}</h3>
        <p v-if="!actionGroups.length" class="ss-empty">{{ t('coachStats.actionRolls.empty') }}</p>
        <table v-else class="ss-table" :class="{ 'sf-table': modern }">
          <thead><tr><th scope="col">{{ t('coachStats.actionRolls.roll') }}</th><th scope="col">{{ t('coachStats.actionRolls.rolls') }}</th>
            <th scope="col">{{ t('coachStats.actionRolls.passed') }}</th><th scope="col">{{ t('coachStats.actionRolls.luck') }}</th></tr></thead>
          <template v-for="g in actionGroups" :key="g.group">
            <tbody :data-group="g.group">
              <tr class="ss-group-row"><th scope="colgroup" colspan="4">{{ t(ACTION_ROLL_GROUP_LABEL[g.group]) }}</th></tr>
              <tr v-for="r in g.rows" :key="r.kind" :data-kind="r.kind" :data-verdict="actionFigure(r).verdict">
                <th scope="row">{{ actionRollName(r.kind) }}</th>
                <td>{{ r.n }}<span v-if="r.unmeasured" class="ss-sub"> {{ t('coachStats.actionRolls.unmeasured', { n: r.unmeasured }) }}</span></td>
                <td>{{ t('coachStats.actionRolls.passedValue', { passed: r.passed, expected: one(r.expected) }) }}</td>
                <td><span class="ss-verdict" :data-verdict="actionFigure(r).verdict"><span class="ss-icon" aria-hidden="true">{{ VERDICT_ICON[actionFigure(r).verdict] }}</span>{{ verdictWord(actionFigure(r).verdict) }}</span><span v-if="actionFigure(r).odds" class="ss-sub"> · {{ oddsText(actionFigure(r)) }}</span></td>
              </tr>
            </tbody>
          </template>
        </table>
      </section>
    </div>
  </div>
</template>

<style scoped>
/* Neon 12-11: two hues that read apart in every Modern theme (Black/Red's primary and scarlet were both red) */
.ss { --ss-you: var(--sf-seat-home, #4a86fe); --ss-them: var(--sf-seat-away, #fe6666); --ss-line: color-mix(in srgb, currentColor 18%, transparent); }
.ss-tiles { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-bottom: 18px; }
@media (max-width: 1000px) { .ss-tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.ss-tile { display: flex; flex-direction: column; gap: 2px; padding: 10px 14px; border: 1px solid var(--ss-line); border-radius: 6px; background: color-mix(in srgb, currentColor 4%, transparent); }
.ss-tile-label { font-size: .8em; text-transform: uppercase; letter-spacing: .05em; opacity: .8; }
.ss-tile-value { font-size: 1.9em; font-weight: 700; line-height: 1.1; font-variant-numeric: tabular-nums; }
.ss-tile-compare { font-size: .9em; opacity: .85; font-variant-numeric: tabular-nums; }
.ss-verdict { display: inline-flex; align-items: baseline; gap: 4px; font-size: .9em; white-space: nowrap; }
.ss-table td .ss-sub, .ss-table td .ss-verdict, .ss-tile-compare .ss-sub { margin-left: .6em; } /* the parts of a cell never run together */
.ss-section[data-section='blocks'] .ss-table td { white-space: nowrap; } /* "2.2 (73 turns)" stays on one line */
.ss-icon { font-size: .85em; }
.ss-verdict[data-verdict='lucky'], .ss-verdict[data-verdict='abnormalLucky'] { color: var(--ui-success, #2e7d32); }
.ss-verdict[data-verdict='unlucky'], .ss-verdict[data-verdict='abnormalUnlucky'] { color: var(--ui-danger, #b71c1c); }
.ss-verdict[data-verdict^='abnormal'] { font-weight: 700; }
.ss-verdict[data-verdict='none'] { opacity: .6; }
.ss-odds { opacity: .85; font-size: .9em; white-space: nowrap; }

.ss-section { min-width: 0; }
.ss-section h3 { margin: 0 0 8px; font-size: 1.3rem; }
.ss-sub-h { margin-top: 16px !important; }
.ss-chain { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 0; margin: 0 0 18px; padding: 0; list-style: none; counter-reset: link; }
@media (max-width: 1000px) { .ss-chain { grid-template-columns: minmax(0, 1fr); } }
.ss-link { position: relative; display: flex; flex-direction: column; gap: 3px; padding: 10px 14px 10px 18px; border: 1px solid var(--ss-line); border-left-width: 4px; }
.ss-link + .ss-link { margin-left: -1px; }
.ss-link[data-verdict='lucky'], .ss-link[data-verdict='abnormalLucky'] { border-left-color: var(--ui-success, #2e7d32); }
.ss-link[data-verdict='unlucky'], .ss-link[data-verdict='abnormalUnlucky'] { border-left-color: var(--ui-danger, #b71c1c); }
.ss-link-label { font-weight: 700; }
.ss-link-figure { font-size: .9em; font-variant-numeric: tabular-nums; }

.ss-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 22px; }
.ss-wide { grid-column: span 3; }
@media (max-width: 1000px) { .ss-grid { grid-template-columns: minmax(0, 1fr); } .ss-wide { grid-column: auto; } }
.ss-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
.ss-table th, .ss-table td { padding: 5px 8px; text-align: left; vertical-align: middle; }
.ss-table tbody th { font-weight: 600; white-space: nowrap; }
.ss-fig { font-variant-numeric: tabular-nums; }
.ss-sub { opacity: .75; font-size: .9em; }
.ss-group-row th { font-weight: 700; padding-top: 10px; }
.ss-note { margin: 8px 0 0; font-size: .85em; opacity: .75; }
.ss-empty { margin: 0; padding: 10px 0; opacity: .8; }
.ss-kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 14px; margin: 0; }
.ss-kv dd { margin: 0; font-variant-numeric: tabular-nums; }

.ss-raw { display: grid; grid-template-columns: repeat(2, minmax(0, 360px)); gap: 20px; margin-top: 10px; }
.ss-raw-fig, .ss-pitch { margin: 0; }
.ss-raw-fig figcaption, .ss-pitch figcaption { font-size: .85em; opacity: .85; margin-bottom: 2px; }
.ss-raw svg { width: 100%; height: auto; display: block; }
.ss-pitch svg { width: 100%; max-width: 420px; height: auto; display: block; }
.ss-bar-you { fill: var(--ss-you); }
.ss-bar-them { fill: var(--ss-them); }
.ss-axis { font-size: 11px; text-anchor: middle; fill: currentColor; opacity: .8; }
.ss-axis-y { text-anchor: end; }
.ss-half { font-weight: 700; opacity: .9; }
.ss-count { font-size: 10px; text-anchor: middle; fill: currentColor; }
.ss-legend { display: flex; align-items: center; gap: 6px; margin: 4px 0 8px; font-size: .85em; }
.ss-key { display: inline-block; width: 12px; height: 12px; margin-left: 8px; }
.ss-key:first-child { margin-left: 0; }
.ss-key-you { background: var(--ss-you); }
.ss-key-them { background: var(--ss-them); }
.ss-key-round { border-radius: 50%; }

.ss-series { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 8px; }
.ss-series-btn { font: inherit; cursor: pointer; }
.ss-turn-chart { width: 100%; max-width: 1000px; height: auto; display: block; }
.ss-grid-line { stroke: var(--ss-line); stroke-width: 1; }
.ss-zero { stroke: currentColor; stroke-opacity: .5; stroke-dasharray: 4 3; }
.ss-line { fill: none; stroke-width: 2.5; }
.ss-line-you { stroke: var(--ss-you); }
.ss-line-them { stroke: var(--ss-them); stroke-dasharray: 6 3; }
.ss-dot-you { fill: var(--ss-you); }
.ss-dot-them { fill: var(--ss-them); }
.ss-scroll { max-height: calc(34px * 10); overflow: auto; overscroll-behavior: contain; margin-top: 6px; }
.ss-scroll:focus-visible { outline: 2px solid var(--ui-focus, #ff3b3b); outline-offset: 2px; }
.ss-turn-table thead th { position: sticky; top: 0; z-index: 1; background: var(--sf-panel-top, var(--ui-old-lace, #F8F5E7)); }
.ss-turn-table thead tr + tr th { top: 30px; }
.ss-turn-table th[aria-current='true'] { text-decoration: underline; text-underline-offset: 3px; }
/* Owner 12-16: headers sit over their columns. Two classes so these beat the app-wide .sf-lm .sf-table th/td
   { text-align: left } (it used to win for the figures only, leaving them left while their headers sat right). */
.ss-table.ss-turn-table td, .ss-table.ss-turn-table thead th { text-align: right; }
.ss-table.ss-turn-table thead th[scope='colgroup'] { text-align: center; }
.ss-table.ss-turn-table thead tr:first-child th:first-child, .ss-table.ss-turn-table tbody th { text-align: left; } /* the Turn header and the H1 T1 labels */
/* each series' pair (you, them) reads as one block under its header */
.ss-table.ss-turn-table thead th[scope='colgroup'], .ss-table.ss-turn-table .ss-you-h,
.ss-table.ss-turn-table tbody td:nth-of-type(odd) { border-left: 1px solid var(--sf-panel-line, var(--ss-line)); }
.ss-you-h, .ss-them-h { font-size: .8em; }

/* Retro (the parchment card, stage 5): forest ink on old lace, the panel's outlined buttons, ruled tables */
.ss:not(.ss-modern) { --ss-you: var(--ui-forest, #1A401C); --ss-them: var(--ui-scarlet, #8a1c14); --ss-line: color-mix(in srgb, var(--ui-forest, #1A401C) 22%, transparent); }
.ss:not(.ss-modern) h3 { font-family: var(--font-display); }
.ss:not(.ss-modern) .ss-tile, .ss:not(.ss-modern) .ss-link { background: color-mix(in srgb, var(--ui-forest, #1A401C) 5%, transparent); }
.ss:not(.ss-modern) .ss-series-btn {
  min-height: 34px; padding: 0 12px; border: 1px solid var(--ui-forest, #1A401C); border-radius: 4px; color: var(--ui-forest, #1A401C);
  background: color-mix(in srgb, var(--ui-forest, #1A401C) 8%, transparent);
}
.ss:not(.ss-modern) .ss-series-btn[aria-pressed='true'] { color: var(--ui-old-lace, #F8F5E7); background: var(--ui-forest, #1A401C); }
.ss:not(.ss-modern) .ss-series-btn:focus-visible { outline: 2px solid var(--ui-focus, #ff3b3b); outline-offset: 2px; }
.ss:not(.ss-modern) .ss-table th, .ss:not(.ss-modern) .ss-table td { border-bottom: 1px solid var(--ss-line); }
.ss:not(.ss-modern) .ss-table thead th { font-size: .85rem; text-transform: uppercase; letter-spacing: .06em; color: color-mix(in srgb, var(--ui-forest, #1A401C) 72%, transparent); }
.ss:not(.ss-modern) .ss-verdict[data-verdict='lucky'], .ss:not(.ss-modern) .ss-verdict[data-verdict='abnormalLucky'] { color: #1f6b25; }
.ss:not(.ss-modern) .ss-verdict[data-verdict='unlucky'], .ss:not(.ss-modern) .ss-verdict[data-verdict='abnormalUnlucky'] { color: #9b1b12; }
</style>
