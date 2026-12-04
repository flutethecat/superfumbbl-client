// Squig Rage (FFB 3.5.0) view decisions, kept pure so they are tested without mounting SpectateView.
// Every input is server-sent model state; nothing here sends a command.
import type { GameJson } from '@fumbbl40k/ffb-protocol';
import { rosterHasSquigRage, squigAwaitingDeclaration } from './logic/availableActions';
import { HUD_TOP_BAND_FRACTION, type HudTopBox } from './hudTopClearance';

function actingIdOf(game: GameJson): string {
  return String((game.actingPlayer as { playerId?: string | null } | undefined)?.playerId ?? '');
}

/** Q2 (upstream bb2025 ClientStateSelect.showMenuAfterSquigRage): the awaiting occurrence the menu auto-open keys on.
 *  '' = none (not playing, not my turn, not my Squig, or no awaiting declaration); 'dialog:<id>' = awaiting but a server
 *  dialog is up (the menu waits); '<id>' = open the Squig's menu once. */
export function squigAwaitingMenuKey(input: {
  playMode: boolean;
  game: GameJson | null | undefined;
  isPlaying: boolean;
  myTurn: boolean;
  iControl: (playerId: string) => boolean;
}): string {
  const g = input.game;
  if (!input.playMode || !g || !input.isPlaying || !input.myTurn || !squigAwaitingDeclaration(g)) return '';
  const actingId = actingIdOf(g);
  if (!actingId || !input.iControl(actingId)) return '';
  return g.dialogParameter ? `dialog:${actingId}` : actingId;
}

/** Once per awaiting occurrence: the occurrence resets when the key goes empty (the awaiting state ended, e.g. a
 *  declaration), so a later return to action selection (Change action, the 3.5.0 blitz-target self-click, a teammate
 *  knocked down) opens it again, as upstream's menuShownForPlayerId. */
export function squigAwaitingMenuShouldOpen(key: string, shownFor: string | null): { open: boolean; shownFor: string | null } {
  if (!key) return { open: false, shownFor: null };
  if (key.startsWith('dialog:') || key === shownFor) return { open: false, shownFor };
  return { open: true, shownFor: key };
}

/** Owner 12-03 item 5: Esc (and the cancel gestures that share its end step: right-click on grass, the pad's B) on a
 *  Squig awaiting its declaration only closes local UI. Ending that activation spends it (acting-null), so it goes out
 *  only from the explicit End Activation row. */
export function squigEndGestureHeld(game: GameJson | null | undefined, iControl: (playerId: string) => boolean): boolean {
  if (!game || !squigAwaitingDeclaration(game)) return false;
  const actingId = actingIdOf(game);
  return !!actingId && iControl(actingId);
}

/** Owner 12-03: the one-time "still being tested" notice. The game it is shown for (one notice per game id), or null
 *  when neither roster fields a Squig Rage player. Coach, spectator and replay alike. */
export function squigTestingNoticeGameKey(game: GameJson | null | undefined): string | null {
  if (!game || !rosterHasSquigRage(game)) return null;
  const id = String(game.gameId ?? '');
  return id || 'local';
}

/** The games whose testing notice the coach dismissed (this session; survives a view remount, e.g. a reconnect). */
export const squigTestingNoticeDismissed = new Set<string>();

/** Gap between the lowest coach plate and the testing notice. */
export const SQUIG_NOTICE_GAP_PX = 8;
/** Rig g1171 (coordinator 12-03): the notice's host-relative top - under BOTH coach plates (they never overlap it),
 *  each at its largest drawn size (the playing scale, or the current one if a running transition is bigger) with its
 *  hanging tabs (RES/OUT, prayer tag) included, plus a gap. A plate the coach moved down the screen is not top chrome
 *  and does not push the notice; the notice never starts below half the host. Null = no plate measured (CSS fallback). */
export function squigNoticeTop(
  plates: ReadonlyArray<{ box: HudTopBox; currentScale: number }>,
  hostHeight: number,
): number | null {
  if (!(hostHeight > 0)) return null;
  let bottom: number | null = null;
  for (const { box, currentScale } of plates) {
    if (![box.top, box.bottom, box.originY].every(Number.isFinite) || box.bottom <= box.top) continue;
    const playing = Number.isFinite(box.scale) && box.scale > 0 ? box.scale : 1;
    const scale = Math.max(playing, Number.isFinite(currentScale) && currentScale > 0 ? currentScale : 0);
    const drawnTop = box.originY + (box.top - box.originY) * scale;
    if (drawnTop > hostHeight * HUD_TOP_BAND_FRACTION) continue;
    const end = box.originY + (box.bottom - box.originY) * scale;
    bottom = Math.max(bottom ?? 0, end);
  }
  if (bottom == null) return null;
  return Math.ceil(Math.min(bottom + SQUIG_NOTICE_GAP_PX, hostHeight / 2));
}

/** What one Esc does on a Squig whose end gesture is held (awaiting its declaration, or in its forced Block), when the
 *  cascade's own step would end the activation (`undeclare`, `clear-selection`, the level-3 end ask). Nothing is ever
 *  sent; the Squig stays selected. Sol r2: the top surface goes first - an open Game Menu / Settings closes (the
 *  cascade ranks a staged attack above it, which left Esc unable to close the menu); then a staged forced-Block target
 *  is dropped (the local attack stage, as abort-preview); then a context menu / popup closes; then the keyboard's Esc
 *  opens the Game Menu (concede, settings). The pad's B never opens it. */
export type SquigEscStep = 'close-game-menu' | 'drop-staged-attack' | 'close-local' | 'open-game-menu' | 'none';
export function squigEscStep(input: {
  decisionKind: string;
  gameMenuOrSettingsOpen: boolean;
  localOpen: boolean;
  pad: boolean;
}): SquigEscStep {
  if (input.gameMenuOrSettingsOpen) return 'close-game-menu';
  if (input.decisionKind === 'undeclare') return 'drop-staged-attack';
  if (input.localOpen) return 'close-local';
  return input.pad ? 'none' : 'open-game-menu';
}
