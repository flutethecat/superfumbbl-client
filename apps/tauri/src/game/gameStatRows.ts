// Owner 09-22: ONE statistics table for the end-of-game Statistics tab and the Esc > Game statistics pane — the
// same rows, the same numbers, the same three-column crest layout. Pure over the game JSON + the dice tallies.
import type { GameJson } from '@fumbbl40k/ffb-protocol';
import { assetMods } from './assetMods';
import { diceStats, displayedDiceRows, emptyTally, type DiceCoverage, type DiceRowTotals, type DiceTally } from './diceStats';
import { sppEarnedThisGame } from './logic/sppEarned';
import { selectedLocalFumbblAssetUrl } from './fumbblAssetCache';
import { crestDataUrl, type CrestSide } from './teamCrests';
import { $t } from '../i18n';

export interface PgStatRow { key: string; label: string; home: string; away: string; homeLead: boolean; awayLead: boolean }

/** wire PlayerResult fields (server PlayerResult.java) summed per team */
export const POSTGAME_STATS: { key: string; label: string }[] = [
  { key: 'touchdowns', get label() { return $t('cards.postGame.postgameStats.touchdowns'); } },
  { key: 'casualties', get label() { return $t('cards.postGame.postgameStats.casualties'); } },
  { key: 'completions', get label() { return $t('cards.postGame.postgameStats.completions'); } },
  { key: 'passing', get label() { return $t('cards.postGame.postgameStats.passingYards'); } },
  { key: 'rushing', get label() { return $t('cards.postGame.postgameStats.rushingYards'); } },
  { key: 'interceptions', get label() { return $t('cards.postGame.postgameStats.interceptions'); } },
  { key: 'blocks', get label() { return $t('cards.postGame.postgameStats.blocks'); } },
  { key: 'fouls', get label() { return $t('cards.postGame.postgameStats.fouls'); } },
  { key: 'spp', get label() { return $t('cards.postGame.postgameStats.sppEarned'); } },
];

type Side = 'home' | 'away';
const num = (r: Record<string, unknown>, k: string) => Number(r[k] ?? 0);

function playerResults(game: GameJson, side: Side): Record<string, unknown>[] {
  const tr = side === 'home' ? game.gameResult?.teamResultHome : game.gameResult?.teamResultAway;
  return ((tr?.playerResults ?? []) as unknown) as Record<string, unknown>[];
}

/** Per-team totals keyed by POSTGAME_STATS. */
export function teamStatTotals(game: GameJson, side: Side): Record<string, number> {
  const results = playerResults(game, side);
  // Owner 10-09: the one SPP formula (logic/sppEarned.ts = upstream totalEarnedSpps on the BB2025 SppMechanic), with the
  // team's special rules, so this total equals the sum of the roster rows.
  const specialRules = ((side === 'home' ? game.teamHome : game.teamAway) as { specialRules?: string[] } | undefined)?.specialRules;
  const totals: Record<string, number> = {};
  for (const { key } of POSTGAME_STATS) {
    totals[key] = key === 'spp' ? results.reduce((a, r) => a + sppEarnedThisGame(r, specialRules), 0) : results.reduce((a, r) => a + num(r, key), 0);
  }
  return totals;
}

/** Upstream SendToBoxReason: only the BAN reasons are a send-off (foulBan, secretWeaponBan, officiousRef,
 *  threwToBombs); the rest name why a player reached the KO / casualty box. */
export function teamSentOff(game: GameJson, side: Side): number {
  return playerResults(game, side).filter((r) => /^(foulBan|secretWeaponBan|officiousRef|threwToBombs)$/.test(String(r.sendToBoxReason ?? ''))).length;
}

export function teamDiceTally(game: GameJson, side: Side): DiceTally {
  const teamId = side === 'home' ? game.teamHome?.teamId : game.teamAway?.teamId;
  return (teamId && diceStats.teams[teamId]) || emptyTally();
}

/** Owner 10-10: what the live tallies cover, for a SPECTATED game (null otherwise, or when they are another game's). */
export function gameDiceCoverage(game: GameJson): DiceCoverage | null {
  const coverage = diceStats.coverage;
  return coverage && String(diceStats.gameId ?? '') === String(game.gameId ?? '') ? { ...coverage } : null;
}

/** The Statistics rows: Touchdowns, Casualties, Completions, Passing/Rushing yards, Interceptions, Blocks / Dodges /
 *  Pickups as "attempts / failed", Fouls, Sent off, SPP earned. */
/** Owner 10-10: bumped when this game's live tallies were REPLACED (a pre-join import landing after the end screen
 *  opened): whatever was saved from them is out of date. */
export function gameDiceRevision(game: GameJson): number {
  return String(diceStats.gameId ?? '') === String(game.gameId ?? '') ? diceStats.revision ?? 0 : 0;
}

/** Owner 10-10: the row counters for a pane opened DURING a game. A spectated game reads the totals at the DISPLAYED
 *  position (never the ingress-time tallies, which run ahead of the picture); any other game reads its own tallies. */
export function teamDiceRowTotals(game: GameJson, side: Side): DiceRowTotals {
  if (displayedDiceRows.gameId != null && displayedDiceRows.gameId === String(game.gameId ?? '')) {
    const teamId = side === 'home' ? game.teamHome?.teamId : game.teamAway?.teamId;
    return (teamId && displayedDiceRows.teams[teamId]) || emptyTally();
  }
  return teamDiceTally(game, side);
}

export function gameStatRows(game: GameJson | null | undefined, tallies?: { home: DiceRowTotals; away: DiceRowTotals }): PgStatRow[] {
  if (!game) return [];
  const home = teamStatTotals(game, 'home');
  const away = teamStatTotals(game, 'away');
  // Owner 09-25: a cached end-game snapshot carries its own tallies (the live accumulator belongs to the current game).
  // Owner 10-10: without them this is a pane opened mid-game - both halves of every row are AT THE DISPLAYED POSITION
  // (the model is the one on screen; so are the counters).
  const th = tallies?.home ?? teamDiceRowTotals(game, 'home');
  const ta = tallies?.away ?? teamDiceRowTotals(game, 'away');
  const rows: PgStatRow[] = [];
  const plain = (key: string, label: string) => {
    const h = home[key] ?? 0; const a = away[key] ?? 0;
    rows.push({ key, label, home: String(h), away: String(a), homeLead: h > a, awayLead: a > h });
  };
  const pair = (key: string, label: string, h: number, hf: number, a: number, af: number) =>
    rows.push({ key, label, home: `${h} / ${hf}`, away: `${a} / ${af}`, homeLead: h > a, awayLead: a > h });
  for (const { key, label } of POSTGAME_STATS) {
    if (key === 'blocks') {
      pair('blocks', 'Blocks', home.blocks ?? 0, th.failedBlocks, away.blocks ?? 0, ta.failedBlocks);
      pair('dodges', 'Dodges', th.dodges, th.failedDodges, ta.dodges, ta.failedDodges);
      pair('pickups', 'Pickups', th.pickups, th.failedPickups, ta.pickups, ta.failedPickups); // owner 09-17
      pair('rushes', 'Rushes', th.rushes, th.failedRushes, ta.rushes, ta.failedRushes); // owner 09-22
    } else if (key === 'fouls') {
      plain(key, label);
      const sh = teamSentOff(game, 'home'); const sa = teamSentOff(game, 'away');
      rows.push({ key: 'sentOff', get label() { return $t('cards.postGame.text.sentOff'); }, home: String(sh), away: String(sa), homeLead: sh > sa, awayLead: sa > sh });
    } else plain(key, label);
  }
  // Owner 12-14 (JLeav): the Dedicated Fans each team brought to the game (the server's team value). Left out for a
  // ruleset without them, where the server sends 0 for both.
  const fans = (team: unknown) => Number((team as { dedicatedFans?: number } | undefined)?.dedicatedFans ?? 0) || 0;
  const fh = fans(game.teamHome); const fa = fans(game.teamAway);
  if (fh || fa) {
    rows.push({ key: 'dedicatedFans', get label() { return $t('cards.inducementsPhase.resourceTiles.dedicatedFans'); }, home: String(fh), away: String(fa), homeLead: fh > fa, awayLead: fa > fh });
  }
  return rows;
}

/** Generic shield crest for a team without a FUMBBL logo or a bundled race crest. */
export const GENERIC_TEAM_LOGO =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 60">' +
      '<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0" stop-color="#4a5568"/><stop offset="1" stop-color="#232a36"/></linearGradient></defs>' +
      '<path d="M30 3 L54 11 V31 C54 44 44 53 30 58 C16 53 6 44 6 31 V11 Z" fill="url(#g)" stroke="var(--ui-accent)" stroke-width="2"/>' +
      '<path d="M30 17 l3.7 8.2 8.9 0.8 -6.7 5.9 2 8.8 -7.9 -4.7 -7.9 4.7 2 -8.8 -6.7 -5.9 8.9 -0.8 Z" fill="var(--ui-accent)" opacity="0.92"/>' +
      '</svg>',
  );

/** The team crest: the FUMBBL roster logo when the server names one, else the bundled race crest, else the shield. */
export function teamLogo(team: unknown, side: CrestSide): string {
  void assetMods.logoRevision; // owner 09-05: pack logos hot-swap — re-render when the bindings change
  const t = team as { race?: string; roster?: { logoUrl?: string; baseIconPath?: string } } | undefined;
  const viaServer = selectedLocalFumbblAssetUrl(t?.roster?.logoUrl, t?.roster?.baseIconPath); // = jnlpRouting.fumbblAsset, without its import graph
  if (viaServer) return viaServer;
  return crestDataUrl(t?.race, side) ?? GENERIC_TEAM_LOGO;
}
