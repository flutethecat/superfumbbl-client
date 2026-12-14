/** Owner 12-09 / 12-14 (Live Games tables): the model behind the Spectate blade's two stacked tables. Pure functions over
 *  what /api/match/current sent: which table a game belongs to, the values each filter offers with their live counts,
 *  which games the ticked filters leave, and the sort order. Nothing here draws, fetches or stores.
 *
 *  Competitive = FUMBBL's Competitive division (Black Box, Gamefinder). Leagues = everything else: league group games,
 *  tournaments and the League division's own Gamefinder.
 *  Filters: OR inside a category, AND between categories. Race and Team value match when EITHER team does. */
import { t } from '../i18n';
import { hasTournament, type CompetitionMatchLike, type CompetitionNames } from './spectateCompetition';

export interface LiveTeam { side: string; name: string; coach: string; race: string; score: number; tv?: string | number }
export interface LiveMatch extends CompetitionMatchLike { id: number; half: number; turn: number; teams: LiveTeam[] }

/** The list as /api/match/current sent it, made safe to draw: always two sides, numbers where numbers belong, no row
 *  without a game id. Throws when the answer is not a list (the caller keeps what it has and says so). */
export function liveMatchesFrom(payload: unknown): LiveMatch[] {
  if (!Array.isArray(payload)) throw new Error('unexpected answer');
  const text = (v: unknown): string => (v == null ? '' : String(v));
  const ref = (v: unknown): string | undefined => text(v).trim() || undefined;
  return (payload as (Partial<LiveMatch> | null)[]).filter((m): m is Partial<LiveMatch> => Number.isSafeInteger(Number(m?.id)) && Number(m?.id) > 0).map((m) => {
    const sent = (Array.isArray(m.teams) ? m.teams : []) as (Partial<LiveTeam> | null | undefined)[];
    return {
      ...m, id: Number(m.id), half: Math.max(0, Number(m.half) || 0), turn: Math.max(0, Number(m.turn) || 0),
      tournament: m.tournament ? { id: ref(m.tournament.id), group: ref(m.tournament.group) } : null,
      teams: [0, 1].map((i) => ({ ...sent[i], side: text(sent[i]?.side), name: text(sent[i]?.name), coach: text(sent[i]?.coach), race: text(sent[i]?.race), score: Number(sent[i]?.score) || 0 })),
    };
  });
}

export type LivePane = 'competitive' | 'leagues';
export const LIVE_PANES: readonly LivePane[] = ['competitive', 'leagues'];
export type LiveType = 'blackbox' | 'gamefinder' | 'league' | 'tournament' | 'gfLeague' | 'other';
export type LiveCategory = 'type' | 'competition' | 'race' | 'tv' | 'stage';
export type LiveFilters = Record<LiveCategory, string[]>;
export const PANE_CATEGORIES: Record<LivePane, readonly LiveCategory[]> = {
  competitive: ['type', 'race', 'tv', 'stage'],
  leagues: ['type', 'competition', 'race', 'tv', 'stage'],
};
export const emptyFilters = (): LiveFilters => ({ type: [], competition: [], race: [], tv: [], stage: [] });

const lower = (v: unknown): string => String(v ?? '').trim().toLowerCase();

export function paneOf(m: CompetitionMatchLike): LivePane {
  return !hasTournament(m) && lower(m.division) === 'competitive' ? 'competitive' : 'leagues';
}

/** FUMBBL runs a league season and a one-off event through the same "tournament" record; its `type` tells them apart:
 *  2 (round robin) and 3 (open round robin) are league play, the knockout and Swiss kinds are tournaments. */
const LEAGUE_FORMATS = new Set(['2', '3']);
/** A format not known (yet) reads League, the division FUMBBL gave. */
export function typeOf(m: CompetitionMatchLike, names: CompetitionNames): LiveType {
  if (hasTournament(m)) {
    const format = m.tournament?.id != null ? names.formats[String(m.tournament.id)] : undefined;
    return format && !LEAGUE_FORMATS.has(format) ? 'tournament' : 'league';
  }
  const scheduler = lower(m.scheduler).replace(/\s+/g, '');
  if (lower(m.division) === 'competitive') return scheduler === 'blackbox' ? 'blackbox' : scheduler === 'gamefinder' ? 'gamefinder' : 'other';
  if (scheduler === 'gamefinder') return 'gfLeague';
  return lower(m.division) === 'league' ? 'league' : 'other';
}

/** The competition a game counts under: its own league or tournament, else its scheduler ("Black Box"), else Other. */
export function competitionKeyOf(m: CompetitionMatchLike, names: CompetitionNames): string {
  if (hasTournament(m)) return `t:${m.tournament!.group ?? ''}:${m.tournament!.id ?? ''}`;
  const type = typeOf(m, names);
  return `d:${type === 'league' ? 'other' : type}`;
}
/** Its name, from the key alone (a ticked competition whose games have ended still has one). */
export function competitionLabel(key: string, names: CompetitionNames): string {
  if (key.startsWith('t:')) {
    const [, group, id] = key.split(':');
    return [
      group ? names.groups[group] || t('spectateBrowser.text.groupId', { id: group }) : '',
      id ? names.tournaments[id] || t('spectateBrowser.text.tournamentId', { id }) : '',
    ].filter(Boolean).join(' · ');
  }
  if (key === 'd:blackbox') return 'Black Box';
  if (key === 'd:gamefinder') return 'Gamefinder';
  return key === 'd:gfLeague' ? t('lmBlades.group.inLeague', { name: 'Gamefinder' }) : t('lmBlades.group.other');
}

/** Team value bands: each starts at its lower bound (1,000k is "1.0M to 1.5M"). */
export const TV_BANDS = ['under1000', '1000to1500', '1500to2000', 'over2000'] as const;
export function tvBandOf(raw: string | number | undefined): (typeof TV_BANDS)[number] | null {
  const tv = Number(raw);
  if (!(tv > 0) || !Number.isFinite(tv)) return null;
  return tv < 1_000_000 ? 'under1000' : tv < 1_500_000 ? '1000to1500' : tv < 2_000_000 ? '1500to2000' : 'over2000';
}

export const GAME_STAGES = ['pregame', 'half1', 'half2', 'overtime'] as const;
export function stageOf(m: { half?: number | null }): (typeof GAME_STAGES)[number] {
  const half = m.half ?? 0;
  return half <= 0 ? 'pregame' : half === 1 ? 'half1' : half === 2 ? 'half2' : 'overtime';
}

/** The values one game has in a category (a set: two Orc teams are one "Orc"). */
export function valuesOf(m: LiveMatch, category: LiveCategory, names: CompetitionNames): string[] {
  switch (category) {
    case 'type': return [typeOf(m, names)];
    case 'competition': return [competitionKeyOf(m, names)];
    case 'race': return [...new Set(m.teams.map((side) => side.race).filter(Boolean))];
    case 'tv': return [...new Set(m.teams.map((side) => tvBandOf(side.tv)).filter((b): b is (typeof TV_BANDS)[number] => b != null))];
    case 'stage': return [stageOf(m)];
  }
}

const passes = (m: LiveMatch, filters: LiveFilters, names: CompetitionNames, skip?: LiveCategory): boolean =>
  (Object.keys(filters) as LiveCategory[]).every((c) => c === skip || !filters[c].length || valuesOf(m, c, names).some((v) => filters[c].includes(v)));

export function applyFilters(matches: readonly LiveMatch[], filters: LiveFilters, names: CompetitionNames): LiveMatch[] {
  return matches.filter((m) => passes(m, filters, names));
}

/** The one search box over both tables: team or coach name. */
export function searchMatches<M extends { teams: { name: string; coach: string }[] }>(matches: readonly M[], query: string): M[] {
  const q = query.trim().toLocaleLowerCase();
  return q ? matches.filter((m) => m.teams.some((side) => `${side.name}\n${side.coach}`.toLocaleLowerCase().includes(q))) : [...matches];
}

export interface LiveOption { value: string; count: number }
/** What a category offers: every value the table's live games have, plus a ticked value whose games have ended (so it can
 *  be unticked). `count` = the games a tick on it would show, with the other categories' ticks applied. */
export function categoryOptions(matches: readonly LiveMatch[], category: LiveCategory, filters: LiveFilters, names: CompetitionNames): LiveOption[] {
  const counts = new Map<string, number>();
  for (const value of filters[category]) counts.set(value, 0);
  for (const m of matches) {
    const open = passes(m, filters, names, category);
    for (const value of valuesOf(m, category, names)) counts.set(value, (counts.get(value) ?? 0) + (open ? 1 : 0));
  }
  const fixed: readonly string[] | null = category === 'tv' ? TV_BANDS : category === 'stage' ? GAME_STAGES : null;
  const options = [...counts].map(([value, count]) => ({ value, count }));
  return fixed ? options.sort((a, b) => fixed.indexOf(a.value) - fixed.indexOf(b.value)) : options;
}

export const filterCount = (filters: LiveFilters): number => Object.values(filters).reduce((n, list) => n + list.length, 0);
export function toggleValue(filters: LiveFilters, category: LiveCategory, value: string): LiveFilters {
  const list = filters[category];
  return { ...filters, [category]: list.includes(value) ? list.filter((v) => v !== value) : [...list, value] };
}

export type LiveSortColumn = 'competition' | 'home' | 'score' | 'away' | 'stage';
export interface LiveSort { column: LiveSortColumn; reverse: boolean }
/** Owner Q2: largest competition first. */
export const DEFAULT_SORT: LiveSort = { column: 'competition', reverse: false };
export const nextSort = (now: LiveSort, column: LiveSortColumn): LiveSort => ({ column, reverse: now.column === column ? !now.reverse : false });

const progress = (m: LiveMatch): number => (m.half ?? 0) * 100 + (m.turn ?? 0);
/** First click: competition largest first, names A to Z, most touchdowns first, earliest stage first. Ties: competition
 *  name, then the earlier game, then the game id, so a poll never reshuffles equal rows.
 *  `all` is the table's whole list: the size of a competition does not change while a filter or search is on. */
export function sortMatches(rows: readonly LiveMatch[], sort: LiveSort, all: readonly LiveMatch[], names: CompetitionNames): LiveMatch[] {
  const size = new Map<string, number>();
  for (const m of all) { const key = competitionKeyOf(m, names); size.set(key, (size.get(key) ?? 0) + 1); }
  const sizeOf = (m: LiveMatch): number => size.get(competitionKeyOf(m, names)) ?? 0;
  const labelOf = (m: LiveMatch): string => competitionLabel(competitionKeyOf(m, names), names);
  const name = (m: LiveMatch, index: number): string => m.teams[index]?.name ?? '';
  const total = (m: LiveMatch): number => m.teams.reduce((n, side) => n + side.score, 0);
  const primary = (a: LiveMatch, b: LiveMatch): number => {
    switch (sort.column) {
      case 'competition': return sizeOf(b) - sizeOf(a) || labelOf(a).localeCompare(labelOf(b));
      case 'home': return name(a, 0).localeCompare(name(b, 0));
      case 'away': return name(a, 1).localeCompare(name(b, 1));
      case 'score': return total(b) - total(a);
      case 'stage': return progress(a) - progress(b);
    }
  };
  return [...rows].sort((a, b) => (sort.reverse ? -1 : 1) * primary(a, b)
    || labelOf(a).localeCompare(labelOf(b)) || progress(a) - progress(b) || a.id - b.id);
}
