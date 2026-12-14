export const SPECTATOR_PACING_FACTOR = 1.1; // owner 08-23: passive spectating 1.2→1.1

/**
 * `replay` is presentation-only just like `spectator`, but its command cadence is
 * already owned by ReplayAutoPlayer. It therefore uses the unscaled animation
 * bases so recorded deadlines are not taxed a second time.
 */
export type PresentationMode = 'live' | 'spectator' | 'replay';

let presentationMode: PresentationMode = 'live';

export function setPresentationMode(mode: PresentationMode): void {
  presentationMode = mode;
}

/** How many times faster than normal the presentation runs: the replay speed (2 at 2x) while a replay plays by itself,
 *  1 everywhere else. */
let presentationSpeed = 1;

export function setPresentationSpeed(speed: number): void {
  presentationSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1;
}

export function currentPresentationSpeed(): number { return presentationSpeed; }

/** The period of an idle loop (a halo that breathes, a marker that bobs): never sped up by a fast replay. */
export function presentationLoopMs(base: number): number {
  return presentationMode === 'spectator' ? Math.round(base * SPECTATOR_PACING_FACTOR) : base;
}

/** A fail-open cap or margin: scales with the beat it guards, but a fast replay never shrinks it below a few screen
 *  frames, where it would fire before the animation it backs up can report its end. */
export function presentationCapMs(base: number): number {
  return Math.max(presentationMs(base), Math.min(presentationLoopMs(base), MIN_CAP_MS));
}
const MIN_CAP_MS = 250;

/** The 450 ms "viewer-visible" floor: a wall-clock floor at normal speed, sped up with everything else in a fast replay. */
export function presentationFloorMs(base: number): number { return base / presentationSpeed; }

/**
 * Game-presentation beats scale. Input affordances, network/retry policy,
 * polling, cleanup, and fail-open safety stay fixed.
 */
export function presentationMs(base: number, spectatorTrim = 1): number {
  // spectatorTrim is retained for explicitly owner-tuned non-parity beats; live is always the untrimmed base.
  // Owner 09-06: BLOCK-rail parity sites use the default so their only spectator adjustment is the shared factor.
  const ms = presentationMode === 'spectator'
    ? Math.round(base * SPECTATOR_PACING_FACTOR * spectatorTrim)
    : base;
  return presentationSpeed === 1 ? ms : ms / presentationSpeed;
}
