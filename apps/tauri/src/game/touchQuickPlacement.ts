// Owner 11-14: where the touch quick menu's list goes. The menu button sits on the quick bar; the list opens above it
// (above the match-controls row when that row hangs over the bar), or below the button when there is no room above
// (a quick bar the coach moved to the top of the screen). It is always kept whole inside the pitch host.
// Pure geometry: every box is in pitch-host CSS px.

export interface QuickBox { width: number; height: number }
export interface QuickRect { left: number; top: number; width: number; height: number }

export const TOUCH_QUICK_GAP = 8;

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), Math.max(low, high));

/** `clearTop`: the top of what the list must stay above when it opens upward (the button, or the row over the bar). */
export function touchQuickPlacement(host: QuickBox, button: QuickRect, list: QuickBox, clearTop: number = button.top): Record<string, string> {
  const gap = TOUCH_QUICK_GAP;
  const anchorTop = clamp(Math.min(clearTop, button.top), 0, host.height); // a button outside the host still gets a list inside it
  const below = clamp(button.top + button.height + gap, gap, host.height);
  // Room on each side of the button (and of the row over the bar), keeping the gap to the host's edges.
  const roomAbove = Math.max(0, anchorTop - 2 * gap);
  const roomBelow = Math.max(0, host.height - gap - below);
  // Above when it fits; else below when it fits; else whichever side has more room, and the list scrolls inside it.
  const above = list.height <= roomAbove || (list.height > roomBelow && roomAbove >= roomBelow);
  const room = above ? roomAbove : roomBelow;
  const height = Math.min(list.height, room);
  const top = above ? anchorTop - gap - height : below;
  // On the screen's right half the list's right edge lines up with the button's; on the left half, the left edges.
  const onLeft = button.left + button.width / 2 < host.width / 2;
  const wantedLeft = onLeft ? button.left : button.left + button.width - list.width;
  const left = clamp(wantedLeft, gap, host.width - gap - list.width);
  return { left: `${Math.round(left)}px`, top: `${Math.round(top)}px`, right: 'auto', bottom: 'auto', maxHeight: `${Math.floor(room)}px` };
}

/** Gap kept between the turn-clock tag and the RES / OUT tab under it on a coach panel's edge. */
export const EDGE_TAG_GAP = 3;
/** How far the RES / OUT tab must move down so the clock tag above it (ending at `clockBottom`) clears it; both in
 *  the plate's layout px, `tabTop` being the tab's top at its resting place. 0 when there is room. */
export function edgeTagDrop(clockBottom: number, tabTop: number): number {
  return Math.max(0, Math.ceil(clockBottom + EDGE_TAG_GAP - tabTop));
}
