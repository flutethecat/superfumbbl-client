/** The competition a FUMBBL live game belongs to. /api/match/current carries `division` ("League" / "Competitive"),
 *  `scheduler` ("Blackbox"…) and, for a game in a competition, `tournament: { id, group }` (ids only): the names and the
 *  format come from /api/group/get/<group> and /api/tournament/get/<id>, cached by the view (owner 09-07). */
export interface CompetitionMatchLike {
  division?: string | null;
  scheduler?: string | null;
  tournament?: { id?: number | string; group?: number | string } | null;
}

export interface CompetitionNames {
  groups: Record<string, string>;
  tournaments: Record<string, string>;
  /** tournament id -> the `type` /api/tournament/get sent (its format: round robin, knockout…) */
  formats: Record<string, string>;
}
export const emptyCompetitionNames = (): CompetitionNames => ({ groups: {}, tournaments: {}, formats: {} });

export const hasTournament = (m: CompetitionMatchLike): boolean => m.tournament?.id != null || m.tournament?.group != null;

/** The group / tournament ids the list refers to that the cache does not know yet. */
export function missingCompetitionIds(matches: readonly CompetitionMatchLike[], names: CompetitionNames): { groups: string[]; tournaments: string[] } {
  const groups = new Set<string>();
  const tournaments = new Set<string>();
  for (const m of matches) {
    const t = m.tournament;
    if (!t) continue;
    if (t.group != null && !(String(t.group) in names.groups)) groups.add(String(t.group));
    if (t.id != null && !(String(t.id) in names.tournaments)) tournaments.add(String(t.id));
  }
  return { groups: [...groups], tournaments: [...tournaments] };
}
