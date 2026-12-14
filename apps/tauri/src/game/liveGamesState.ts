// Owner 12-09 (Live Games tables): what the Spectate blade keeps while the app runs. A module of its own, because a
// component's `<script setup>` variables are new on every visit: each table's ticks, sort and fold and Hide scores
// survive leaving the blade, and the league / tournament names are asked of FUMBBL once. Nothing is stored; a restart
// starts clean.
import { reactive, ref } from 'vue';
import { DEFAULT_SORT, emptyFilters, type LiveFilters, type LivePane, type LiveSort } from './liveGames';
import { FUMBBL_SITE } from './settings';
import { emptyCompetitionNames, missingCompetitionIds, type CompetitionMatchLike, type CompetitionNames } from './spectateCompetition';

const newPaneState = () => ({ filters: ref<LiveFilters>(emptyFilters()), sort: ref<LiveSort>(DEFAULT_SORT), folded: ref(false) });
export const livePaneState: Record<LivePane, ReturnType<typeof newPaneState>> = { competitive: newPaneState(), leagues: newPaneState() };
export const liveHideScores = ref(false);
/** Owner 09-07: group / tournament names by id. '' = FUMBBL answered without a name (the id shows, and is not asked again). */
export const competitionNameCache: CompetitionNames = reactive(emptyCompetitionNames());

let wanted: readonly CompetitionMatchLike[] = [];
let lookup: Promise<void> | null = null;
let generation = 0;
const tried = new Set<string>(); // since the last list
/** Ask FUMBBL's public /api/group/get and /api/tournament/get for the names this list needs: one request at a time, one
 *  lookup for the whole app, each name on screen as it arrives. A list that comes in meanwhile is picked up by the same
 *  run; a failed request is tried again with the next list. */
export function resolveCompetitionNames(matches: readonly CompetitionMatchLike[]): Promise<void> {
  wanted = matches; tried.clear();
  return lookup ??= lookUpNames(generation);
}
async function lookUpNames(mine: number): Promise<void> {
  await null; // `lookup` is set before this can end and clear it (a list that needs no names ends at once)
  while (mine === generation) {
    const missing = missingCompetitionIds(wanted, competitionNameCache);
    const path = [...missing.groups.map((id) => `group/get/${encodeURIComponent(id)}`), ...missing.tournaments.map((id) => `tournament/get/${encodeURIComponent(id)}`)].find((x) => !tried.has(x));
    if (!path) break;
    tried.add(path);
    try {
      const res = await fetch(`${FUMBBL_SITE}/api/${path}`);
      if (!res.ok) continue;
      const body = (await res.json()) as { name?: unknown; type?: unknown } | null;
      if (mine !== generation) return;
      const id = decodeURIComponent(path.slice(path.lastIndexOf('/') + 1));
      const name = typeof body?.name === 'string' ? body.name.trim() : '';
      if (path.startsWith('group')) { competitionNameCache.groups[id] = name; continue; }
      if (body?.type != null) competitionNameCache.formats[id] = String(body.type); // its format: a league season or a tournament
      competitionNameCache.tournaments[id] = name;
    } catch { /* the id shows meanwhile */ }
  }
  if (mine === generation) lookup = null;
}

/** What an app restart does (tests). */
export function resetLiveGamesState(): void {
  for (const pane of Object.values(livePaneState)) { pane.filters.value = emptyFilters(); pane.sort.value = DEFAULT_SORT; pane.folded.value = false; }
  liveHideScores.value = false;
  generation++; lookup = null; wanted = []; tried.clear();
  for (const names of Object.values(competitionNameCache) as Record<string, string>[]) for (const id of Object.keys(names)) delete names[id];
}
