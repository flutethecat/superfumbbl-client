/** Owner 11-28: "casualty pills need to dodge each other" - e.g. a Both Down where both players' armour breaks puts two
 *  pills on adjacent squares and they collide. Pure layout: each pill's box (horizontal CENTRE x, as .ko-toast is
 *  translateX(-50%); top edge; measured size) in presentation order. The first pill keeps its place; each later pill
 *  takes the smallest vertical shift that clears every pill already placed. Deterministic from the inputs, so re-running
 *  it every animation frame never jitters.
 *
 *  Sol r1/r2 (P2-1, P2-2): a pill only ever moves AWAY from what it labels - `dir: 'down'` for a pill sitting below its
 *  armour dice (moving up would cover the dice), `'up'` for a pill floating above its token (moving down would cover the
 *  player). That is a hard rule: a pill never crosses its own dice or player to stay on screen. Within its direction it
 *  takes the nearest free spot that fits inside `bounds` (the overlay's visible height); only when none fits does it
 *  take the nearest free spot past the edge (cut off beats covering the dice, the player or another pill). */
export interface PillBox { id: string; x: number; top: number; width: number; height: number; dir: 'up' | 'down' }
export interface PillBounds { top: number; bottom: number }

interface Placed { left: number; right: number; top: number; bottom: number }

/** Space kept between two pills that dodge each other (px). */
export const PILL_DODGE_GAP = 4;

function collides(p: Placed, left: number, right: number, top: number, bottom: number, gap: number): boolean {
  return left < p.right + gap && right > p.left - gap && top < p.bottom + gap && bottom > p.top - gap;
}

/** Vertical offset (px, + = down) per pill id; 0 for a pill that already sits clear. */
export function dodgePills(boxes: readonly PillBox[], bounds: PillBounds | null = null, gap: number = PILL_DODGE_GAP): Record<string, number> {
  const placed: Placed[] = [];
  const out: Record<string, number> = {};
  for (const b of boxes) {
    const left = b.x - b.width / 2;
    const right = b.x + b.width / 2;
    const candidates = [0];
    for (const p of placed) {
      if (left < p.right + gap && right > p.left - gap) candidates.push(p.bottom + gap - b.top, p.top - gap - b.height - b.top);
    }
    candidates.sort((a, c) => Math.abs(a) - Math.abs(c));
    const free = (dy: number) => !placed.some((p) => collides(p, left, right, b.top + dy, b.top + dy + b.height, gap));
    const ownWay = (dy: number) => dy === 0 || (b.dir === 'down' ? dy > 0 : dy < 0);
    // A pill already partly outside the bounds may stay where it is (dy 0); a move must not push it further out.
    const inBounds = (dy: number) => !bounds || dy === 0
      || (b.top + dy >= Math.min(bounds.top, b.top) && b.top + dy + b.height <= Math.max(bounds.bottom, b.top + b.height));
    const dy = candidates.find((c) => ownWay(c) && inBounds(c) && free(c))
      ?? candidates.find((c) => ownWay(c) && free(c))
      // Just past the furthest overlapping pill in its own direction is always free.
      ?? (b.dir === 'down'
        ? Math.max(0, ...placed.map((p) => p.bottom + gap - b.top))
        : Math.min(0, ...placed.map((p) => p.top - gap - b.height - b.top)));
    out[b.id] = dy;
    placed.push({ left, right, top: b.top + dy, bottom: b.top + dy + b.height });
  }
  return out;
}
