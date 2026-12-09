// Owner 11-13 (tablet run) + spec-touch-mode-2026-11-12.md section 8, "Log and chat pane": in touch mode the Log / Chat
// pane is not a floating window. It is DOCKED in the bottom corner, collapsed by default to its tab strip, expands
// upward from that corner to show four lines of log text, about half the width of a portrait screen - rotating the
// tablet or resizing the window re-fits it. In portrait (or whenever it would reach under the action center) it sits just above the action center.
//
// Pure geometry, no DOM: SpectateView measures the host and the action center and applies the result as CSS.

export interface DockBox { width: number; height: number }
export interface DockRect { left: number; top: number; width: number; height: number }

export interface TouchLogDockInput {
  /** The pitch host the pane is positioned in (CSS px). */
  host: DockBox;
  /** Boxes the pane must not cover, relative to the host: the action center, the replay transport. */
  obstacles: DockRect[];
  /** Bottom bars swapped (the default): the pane leads at the bottom-LEFT; otherwise the bottom-right. */
  swapped: boolean;
  /** The coach asked for the enlarged log (quick menu "Enlarge log"). */
  enlarged: boolean;
  /** Collapsed to the tab strip: only the corner and the lift matter, the strip sizes itself. */
  collapsed: boolean;
  /** The collapsed strip's measured height (CSS px), for the lift above the action center. */
  collapsedHeight?: number;
  /** The collapsed strip's measured width (CSS px). */
  collapsedWidth?: number;
  /** The open pane's height that shows TOUCH_LOG_DOCK_LINES lines of log text (touchLogDockLinesHeight), once measured. */
  linesHeight?: number;
}

export interface TouchLogDock {
  /** Distance from the host's left or right edge (whichever `side` names). */
  side: 'left' | 'right';
  inset: number;
  /** Distance from the host's bottom edge. */
  bottom: number;
  /** Open size; null while collapsed (the strip sizes itself). */
  width: number | null;
  height: number | null;
}

/** Gap to the host's edges and to the action center. */
export const TOUCH_LOG_DOCK_MARGIN = 8;

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), Math.max(low, high));

/** Owner 11-13 (annotated render): the open pane shows FOUR lines of log text and ends about half-way across a
 *  portrait screen. So its height is the tab strip plus four text lines (measured by the view, since it depends on the
 *  log's font and size), and its width is just under half of the pitch area's width, capped so a wide (landscape)
 *  screen does not get a wider pane than a portrait one. It stays within a third of the area's height whatever the
 *  font. "Enlarge log" is the coach's own ask for more: up to three quarters of the width and half of the height. */
export const TOUCH_LOG_DOCK_LINES = 4;
export const TOUCH_LOG_DOCK_WIDTH_SHARE = 0.49;
export const TOUCH_LOG_DOCK_MAX_WIDTH = 400;
/** Used until the view has measured the real strip and text line (first paint, pane never opened). */
export const TOUCH_LOG_DOCK_FALLBACK_LINES_HEIGHT = 148;

/** The open pane's height for `lines` lines of log text: everything that is not the text box (tab strip, borders),
 *  the text box's own vertical padding, and the lines. */
export function touchLogDockLinesHeight(chrome: number, lineHeight: number, textPadding: number, lines = TOUCH_LOG_DOCK_LINES): number {
  return Math.ceil(Math.max(0, chrome) + Math.max(0, textPadding) + lines * Math.max(0, lineHeight));
}

export function touchLogDockSize(host: DockBox, enlarged: boolean, linesHeight?: number): DockBox {
  const room = { width: Math.max(0, host.width - 2 * TOUCH_LOG_DOCK_MARGIN), height: Math.max(0, host.height - 2 * TOUCH_LOG_DOCK_MARGIN) };
  const lines = linesHeight && linesHeight > 0 ? linesHeight : TOUCH_LOG_DOCK_FALLBACK_LINES_HEIGHT;
  const normalWidth = clamp(host.width * TOUCH_LOG_DOCK_WIDTH_SHARE - TOUCH_LOG_DOCK_MARGIN, 220, TOUCH_LOG_DOCK_MAX_WIDTH);
  const normalHeight = Math.min(lines, host.height / 3);
  const width = enlarged ? clamp(host.width * 0.75, normalWidth, 640) : normalWidth;
  const height = enlarged ? clamp(host.height * 0.5, normalHeight, 480) : normalHeight;
  return { width: Math.round(Math.min(width, room.width)), height: Math.round(Math.min(height, room.height)) };
}

export function touchLogDock(input: TouchLogDockInput): TouchLogDock {
  const { host } = input;
  const side = input.swapped ? 'left' : 'right';
  const open = touchLogDockSize(host, input.enlarged, input.linesHeight);
  const width = input.collapsed ? Math.max(0, input.collapsedWidth ?? 0) : open.width;
  const fullHeight = input.collapsed ? Math.max(0, input.collapsedHeight ?? 0) : open.height;
  const left = side === 'left' ? TOUCH_LOG_DOCK_MARGIN : host.width - TOUCH_LOG_DOCK_MARGIN - width;
  const obstacles = input.obstacles.filter((o) => o.width > 0 && o.height > 0
    // only what the pane's column reaches (with the gap between them)...
    && left < o.left + o.width + TOUCH_LOG_DOCK_MARGIN && left + width > o.left - TOUCH_LOG_DOCK_MARGIN);
  // ...and, from the bottom edge up, each one the pane would cover lifts it to sit just above that one. A pane lifted
  // above one obstacle can meet the next, so repeat until it is clear (each pass only ever lifts).
  let bottom = TOUCH_LOG_DOCK_MARGIN;
  for (let pass = 0; pass <= obstacles.length; pass += 1) {
    const top = host.height - bottom - fullHeight;
    const hit = obstacles.filter((o) => top < o.top + o.height + TOUCH_LOG_DOCK_MARGIN && host.height - bottom > o.top - TOUCH_LOG_DOCK_MARGIN);
    if (!hit.length) break;
    bottom = Math.max(bottom, Math.round(host.height - Math.min(...hit.map((o) => o.top)) + TOUCH_LOG_DOCK_MARGIN));
  }
  // Review 11-13: an obstacle too tall to sit above must not push the pane off the screen. The lift stops where the
  // collapsed strip (or, open, a strip's worth of the pane) still fits under the top margin; past that the pane stays
  // visible there and overlaps the obstacle rather than vanish.
  const keep = input.collapsed ? fullHeight : Math.min(fullHeight, Math.max(input.collapsedHeight ?? 0, 88));
  bottom = Math.max(TOUCH_LOG_DOCK_MARGIN, Math.min(bottom, Math.round(host.height - TOUCH_LOG_DOCK_MARGIN - keep)));
  // Lifted, it may no longer fit: give up height, never the top margin.
  const height = Math.max(0, Math.min(fullHeight, Math.round(host.height - bottom - TOUCH_LOG_DOCK_MARGIN)));
  return {
    side,
    inset: TOUCH_LOG_DOCK_MARGIN,
    bottom,
    width: input.collapsed ? null : open.width,
    height: input.collapsed ? null : height,
  };
}

/** The dock as inline CSS for the pane (every edge stated, so no floating-window rule or stored position leaks in). */
export function touchLogDockStyle(dock: TouchLogDock): Record<string, string> {
  return {
    left: dock.side === 'left' ? `${dock.inset}px` : 'auto',
    right: dock.side === 'right' ? `${dock.inset}px` : 'auto',
    top: 'auto',
    bottom: `${dock.bottom}px`,
    width: dock.width === null ? 'auto' : `${dock.width}px`,
    height: dock.height === null ? 'auto' : `${dock.height}px`,
  };
}
