/**
 * Owner 12-02: "Historically, home teams are displayed on the right side of the scoreboard." and "This should be
 * sensitive to the player's position as well. Spectate sees the true value, local player sees their own." Then:
 * "Right side becomes the default Home position."
 *
 * One rule for every team-vs-team surface: the RIGHT side holds the viewer's own team when the viewer is a coach in the
 * game (home or away seat), else the real home team (spectating, replaying, or a list row with no team of the viewer's).
 * The other team goes on the LEFT. Team identity (home blue / away red) stays with the team, never with the screen side.
 */

export type TeamSide = 'home' | 'away';

/** The team shown on the right. `mySide` = the local coach's own team in this game; null / undefined = not a coach in it
 *  (spectator, replay, or a row without the viewer's team), which shows the real home team on the right. */
export function rightSideTeam(mySide: TeamSide | null | undefined): TeamSide {
  return mySide ?? 'home';
}

/** Owner 12-14 (JLeav: "My team's UI is on the right side but my endzone is on the left"; "Yes, match"): the in-game
 *  scoreboard and coach panels. In East-West the two ends of the pitch ARE the left and right of the screen, so each team
 *  goes on the side its own end zone is drawn on: home (x 0) on the left, on the right once the drawn view is flipped.
 *  In North-South the ends are top and bottom and the rule above stands. `view` = what the renderer has drawn
 *  (appliedProjection: the automatic flip XOR the coach's own), never the setting a view change still waits for. */
export function pitchRightSideTeam(view: { orientation: 'ns' | 'ew'; flipped: boolean }, mySide: TeamSide | null | undefined): TeamSide {
  if (view.orientation === 'ew') return view.flipped ? 'home' : 'away';
  return rightSideTeam(mySide);
}

/** Both screen slots for a right-side team. */
export function sideSlots(right: TeamSide): { left: TeamSide; right: TeamSide } {
  return { left: right === 'home' ? 'away' : 'home', right };
}

/** The local coach's own team as a side, from the store's `myTeamIsHome` (true / false / null). Only a SEATED coach has
 *  one: pass `seated` false for spectate and replay, so a stale value never moves the real home team off the right. */
export function mySideFrom(myTeamIsHome: boolean | null | undefined, seated: boolean): TeamSide | null {
  if (!seated || myTeamIsHome == null) return null;
  return myTeamIsHome ? 'home' : 'away';
}

/** Order a home / away pair left-to-right for a right-side team: [left, right]. */
export function leftRightPair<T>(pair: { home: T; away: T }, right: TeamSide): [T, T] {
  return right === 'home' ? [pair.away, pair.home] : [pair.home, pair.away];
}

/** A two-team row outside a game (Sol 12-02): the viewer's own team on the right when the viewer coaches exactly one of
 *  the two (coach names compared case-insensitively), else the real home team. */
export function rightSideForCoaches(homeCoach: string | null | undefined, awayCoach: string | null | undefined, viewerCoach: string | null | undefined): TeamSide {
  const norm = (name: string | null | undefined) => (name ?? '').trim().toLowerCase();
  const me = norm(viewerCoach);
  if (me && norm(awayCoach) === me && norm(homeCoach) !== me) return 'away';
  return 'home';
}
