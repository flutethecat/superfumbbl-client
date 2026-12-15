import { PITCH_ROWS } from './geometry';

/** Width of the dugouts and of the turn / score trackers, in squares. */
const FIXTURE_COLUMNS = 3;
/** The gap between the touchline and a fixture where nothing but flat stone lies beyond it (owner 07-07, case 357). The
 *  2D stands start 4 squares out, so this leaves the same half square on the other side. */
const DEFAULT_GAP = 0.5;
/** How far from the touchline the '3D stadium' model's raised stone edge stands, in squares (it runs the whole length of
 *  both sidelines: game y -3.70 and 18.72). */
export const STADIUM_3D_RAISED_EDGE = 3.71;

/**
 * The across-pitch positions (low y first) of the three columns a dugout or a tracker fills beside a sideline.
 * `raisedEdge` = the distance from the touchline to a raised edge beyond the fixture, or null where there is none:
 * owner 12-14, the fixture stands midway between the touchline and that edge.
 */
export function sidelineFixtureColumns(highY: boolean, raisedEdge: number | null = null): [number, number, number] {
  const gap = raisedEdge === null ? DEFAULT_GAP : (raisedEdge - FIXTURE_COLUMNS) / 2;
  const first = highY ? PITCH_ROWS + gap : -gap - FIXTURE_COLUMNS;
  return [first, first + 1, first + 2];
}
