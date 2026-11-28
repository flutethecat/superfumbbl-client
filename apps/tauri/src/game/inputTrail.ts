// Owner 2026-11-28 (spec-input-trail-2026-11-28.md): "add client side clicks and inputs to the log files for
// troubleshooting … a cache of say the last 200 clicks and returned that as part of the log."
//
// Rulings this module enforces:
//   - In memory only: a ring of the last INPUT_TRAIL_MAX entries, attached to a bug report's appLog. Never written to
//     disk, never on the wire log, gone on restart (module state).
//   - Clicks / taps, gamepad button presses and a keystroke COUNT. No mouse movement, no hover.
//   - Keyboard: NEVER the key identity (no key, code or character), only `keys ×N`; counted ONLY while the game view
//     is the active surface AND the window has focus; never while an editable field (input / textarea / select / contenteditable) is the target,
//     so nothing typed is ever recorded in any form.
//   - Targets are named from static sources only (data-testid prefix, data-tour, role, tag + class), never aria-label,
//     text or value. An input is `input` plus at most its static testid. Password / login fields and the login
//     surfaces produce NO entry at all.
//   - Listeners are passive + capture-phase and never stopPropagation / preventDefault.
//
// The ring + handlers are pure functions over small structural types so they test without a DOM; installInputTrail
// is the one place real window listeners are added (App.vue, once).

export const INPUT_TRAIL_MAX = 200;
const TARGET_TEXT_MAX = 40;

/** Gamepad input names come from gamepad.ts's fixed button table (`A`, `LT+DpadUp`): kept to that alphabet. */
function padName(input: string): string {
  return input.replace(/[^A-Za-z0-9+]/g, '').slice(0, TARGET_TEXT_MAX);
}

export type InputTrailKind = 'click' | 'rclick' | 'tap' | 'keys' | `pad ${string}`;

interface Slot { at: number; kind: InputTrailKind; target: string; screen: string; n: number }

export interface InputTrail {
  push(at: number, kind: InputTrailKind, target: string, screen: string): void;
  /** One keydown. Merges into the newest entry when that is already a `keys` entry (no other entry between). */
  pushKey(at: number, screen: string): void;
  /** Rendered lines, oldest first. */
  lines(): string[];
  readonly size: number;
  clear(): void;
}

/** `HH:MM:SS.mmm` in local time. */
export function formatTrailTime(at: number): string {
  const d = new Date(at);
  const p2 = (n: number) => (n < 10 ? '0' : '') + n;
  const ms = d.getMilliseconds();
  return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${ms < 10 ? '00' : ms < 100 ? '0' : ''}${ms}`;
}

function formatSlot(s: Slot): string {
  const kind = s.kind === 'keys' ? `keys ×${s.n}` : s.kind;
  return `${formatTrailTime(s.at)}  ${kind}${s.target ? `  ${s.target}` : ''}${s.screen ? `  [${s.screen}]` : ''}`;
}

/** A fixed-size ring: slots are allocated once and overwritten, so a long session allocates nothing per event beyond
 *  the target / screen strings. */
export function createInputTrail(cap = INPUT_TRAIL_MAX): InputTrail {
  const slots: Slot[] = [];
  let head = 0; // next write index once full
  let count = 0;
  const newest = (): Slot | null => (count ? slots[(head - 1 + cap) % cap]! : null);
  const write = (at: number, kind: InputTrailKind, target: string, screen: string, n: number): void => {
    let slot = slots[head];
    if (!slot) { slot = { at, kind, target, screen, n }; slots[head] = slot; }
    else { slot.at = at; slot.kind = kind; slot.target = target; slot.screen = screen; slot.n = n; }
    head = (head + 1) % cap;
    if (count < cap) count += 1;
  };
  return {
    push(at, kind, target, screen) { write(at, kind, target, screen, 1); },
    pushKey(at, screen) {
      const last = newest();
      if (last && last.kind === 'keys') { last.n += 1; return; }
      write(at, 'keys', '', screen, 1);
    },
    lines() {
      const out: string[] = [];
      const start = count < cap ? 0 : head;
      for (let i = 0; i < count; i += 1) out.push(formatSlot(slots[(start + i) % cap]!));
      return out;
    },
    get size() { return count; },
    clear() { slots.length = 0; head = 0; count = 0; },
  };
}

// --- target naming -------------------------------------------------------------------------------------------------
//
// Sol 6.1 review (11-28, P1): aria-labels and visible text can carry user / server text (a chat toast's aria-label is
// "sender: message", a key-binding button shows the bound key, roster tabs show team names). Targets are therefore
// named ONLY from static sources: data-testid (cut to its static prefix), then the static allowlist (data-tour, a
// fixed set of roles), else tag + first class. No aria-label, no text, no title, no value - ever.

/** The slice of Element this module reads. */
export interface TrailElement {
  readonly tagName: string;
  readonly className?: unknown;
  getAttribute(name: string): string | null;
  closest(selector: string): TrailElement | null;
}

const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
const INTERACTIVE = 'button, a, [role="button"], [role="menuitem"], [role="tab"], [role="option"], [role="checkbox"], [role="switch"], summary, label';
const DIALOG = '[role="dialog"], [role="alertdialog"], dialog, [aria-modal="true"]';
/** Roles are static markup, never content: the allowlist after data-testid / data-tour. */
const ALLOWED_ROLES = new Set(['button', 'menuitem', 'tab', 'option', 'checkbox', 'switch', 'dialog', 'alertdialog', 'listbox', 'slider', 'radio']);
const SECRET_FIELD = /pass|login|user|secret|token|credential|otp|one-time/i;
/**
 * The login / account surfaces (owner: password and login fields are "never recorded in any form"): a pointerdown or
 * keydown inside one produces NO entry at all. App.vue's credentials + registration dialogs (.creds-menu-backdrop /
 * .creds-menu), the first-launch setup wizard (coach name + password), the Team Builder's inline FUMBBL credentials
 * (.inline-creds), the dev protocol console's connect form (.connect-form) and the Settings account card (.account-card).
 */
export const LOGIN_SURFACES = '.creds-menu-backdrop, .creds-menu, [data-testid="first-launch-setup"], .inline-creds, .connect-form, .account-card';

/** At most this many hyphen segments of a testid / tour / class survive (Sol r2 P4: InducementsPhase builds
 *  `sumcard-<role>-<server inducementType>`, so anything past the second segment can be server text). */
const STATIC_SEGMENTS_MAX = 2;

/** A data-testid / data-tour / class value cut to its static prefix: lower-case kebab segments made of letters only;
 *  the first segment that is not (an id, a number, a name, anything with upper case or spaces) ends it, and at most
 *  the first two segments are kept. <= 40 chars. */
export function staticName(raw: string | null | undefined): string {
  if (!raw) return '';
  const kept: string[] = [];
  for (const seg of raw.split('-')) {
    if (kept.length >= STATIC_SEGMENTS_MAX || !/^[a-z]+$/.test(seg)) break;
    kept.push(seg);
  }
  const name = kept.join('-');
  return name.length > TARGET_TEXT_MAX ? name.slice(0, TARGET_TEXT_MAX) : name;
}

function tagAndClass(el: TrailElement): string {
  const tag = el.tagName.toLowerCase();
  const raw = typeof el.className === 'string' ? el.className : '';
  const first = raw.trim().split(/\s+/)[0] ?? '';
  const cls = staticName(first);
  return cls ? `${tag}.${cls}` : tag;
}

/** A password / login / username ... field (by type, autocomplete, name, id or testid). */
export function isSecretField(el: TrailElement | null): boolean {
  if (!el) return false;
  const type = (el.getAttribute('type') ?? '').toLowerCase();
  if (type === 'password') return true;
  const probe = `${el.getAttribute('autocomplete') ?? ''} ${el.getAttribute('name') ?? ''} ${el.getAttribute('id') ?? ''} ${el.getAttribute('data-testid') ?? ''}`;
  return SECRET_FIELD.test(probe);
}

/** Is the event target (or an ancestor) a field the user types into? */
export function isEditableTarget(target: TrailElement | null): boolean {
  return !!target?.closest?.(EDITABLE);
}

/** Events on a secret field or anywhere on a login surface are not recorded at all. */
export function isLoginTarget(target: TrailElement | null): boolean {
  if (!target || typeof target.closest !== 'function') return false;
  if (target.closest(LOGIN_SURFACES)) return true;
  const field = target.closest(EDITABLE);
  return !!field && isSecretField(field);
}

/**
 * The name of what was hit, from static sources only: data-testid (static prefix), then data-tour, then an allowlisted
 * role, else tag + first class (with the nearest testid'd ancestor). Editable fields are `input` plus at most their
 * static testid. Reads only attributes + closest().
 */
export function describeTarget(target: TrailElement | null): string {
  if (!target || typeof target.closest !== 'function') return '';
  const field = target.closest(EDITABLE);
  if (field) {
    const name = staticName(field.getAttribute('data-testid'));
    return name ? `input(${name})` : 'input';
  }
  const el = target.closest(INTERACTIVE) ?? target;
  const testId = staticName(el.getAttribute('data-testid'));
  if (testId) return testId;
  const tour = staticName(el.getAttribute('data-tour'));
  if (tour) return `tour:${tour}`;
  const role = (el.getAttribute('role') ?? '').toLowerCase();
  const base = ALLOWED_ROLES.has(role) ? `${el.tagName.toLowerCase()}[${role}]` : tagAndClass(el);
  const holder = el.closest('[data-testid]');
  const held = holder ? staticName(holder.getAttribute('data-testid')) : '';
  return held ? `${base} in ${held}` : base;
}

/** The open dialog the target sits in (its static testid, else `dialog`), via closest() only. */
export function dialogOf(target: TrailElement | null): string {
  const dlg = target && typeof target.closest === 'function' ? target.closest(DIALOG) : null;
  if (!dlg) return '';
  return staticName(dlg.getAttribute('data-testid')) || 'dialog';
}

// --- handlers -------------------------------------------------------------------------------------------------------

export interface InputTrailContext {
  /** The game view (live play, spectate or replay) is the active surface: no Game Menu, Settings, wizard, login or
   *  other overlay owning the keyboard. Keys are counted only while this AND hasFocus hold. */
  inGame(): boolean;
  /** The current view / route name. */
  screen(): string;
  hasFocus(): boolean;
  now?(): number;
}

/** Sol 6.1 review (11-28, P1): keystrokes count only while the game view is THE active surface — the game is drawn and
 *  no blocker (Game Menu, Settings, a wizard, login, the Report, a keyboard-owning overlay, a key capture) is up. The
 *  host passes each blocker by name so the gate stays one readable list; a blocker may be a thunk, and they are read in
 *  order and stop at the first that is up, so the host lists the cheap ones first. */
export function gameViewIsActiveSurface(gameShown: boolean, blockers: Readonly<Record<string, boolean | (() => boolean)>>): boolean {
  if (!gameShown) return false;
  for (const name in blockers) {
    const b = blockers[name];
    if (typeof b === 'function' ? b() : b) return false;
  }
  return true;
}

/**
 * Sol r2 P1: keyboard-owning surfaces the App shell cannot see (SpectateView's context menu, notice cards, connection /
 * shutdown overlays, spectator list, PostGamePanel's subpanes, the rejoin modal) publish here, one flag per source;
 * the App gate reads gameOverlayOwnsKeyboard(). Plain module state: it is read on demand per keydown, never watched.
 */
const overlayOwners = new Set<string>();
export function setGameOverlayOwner(source: string, owns: boolean): void {
  if (owns) overlayOwners.add(source); else overlayOwners.delete(source);
}
export function gameOverlayOwnsKeyboard(): boolean { return overlayOwners.size > 0; }

/** Sol r2 P3: a rect read OUTSIDE the capture handler. get() never touches layout; refresh() schedules one read (rAF)
 *  and coalesces repeats. The host refreshes on mount, resize, scroll and after each recorded pitch click. */
export interface RectOrigin { left: number; top: number }
export function createDeferredRect(read: () => RectOrigin | null, schedule: (fn: () => void) => void) {
  let rect: RectOrigin | null = null;
  let pending = false;
  return {
    get: (): RectOrigin | null => rect,
    refresh(): void {
      if (pending) return;
      pending = true;
      schedule(() => {
        pending = false;
        try { const r = read(); rect = r ? { left: r.left, top: r.top } : null; } catch { rect = null; }
      });
    },
  };
}

/** Optional pitch-canvas namer, registered by the game view while its renderer is mounted. */
export type PitchTargetResolver = (target: TrailElement, clientX: number, clientY: number) => string | null;
let pitchResolver: PitchTargetResolver | null = null;
export function setPitchTargetResolver(fn: PitchTargetResolver | null): void { pitchResolver = fn; }

export interface TrailPointerEvent {
  readonly target: unknown;
  readonly pointerType?: string;
  readonly button: number;
  readonly clientX: number;
  readonly clientY: number;
}
export interface TrailKeyEvent { readonly target: unknown; readonly repeat: boolean }

const nowOf = (ctx: InputTrailContext): number => (ctx.now ? ctx.now() : Date.now());

function screenFor(ctx: InputTrailContext, target: TrailElement | null): string {
  const base = ctx.screen();
  const dialog = dialogOf(target);
  return dialog ? `${base} ${dialog}` : base;
}

function asElement(target: unknown): TrailElement | null {
  const t = target as TrailElement | null;
  return t && typeof t.getAttribute === 'function' && typeof t.closest === 'function' ? t : null;
}

export function pointerKind(ev: Pick<TrailPointerEvent, 'pointerType' | 'button'>): InputTrailKind {
  if (ev.pointerType === 'touch' || ev.pointerType === 'pen') return 'tap';
  return ev.button === 2 ? 'rclick' : 'click';
}

export function recordPointer(trail: InputTrail, ctx: InputTrailContext, ev: TrailPointerEvent): void {
  const el = asElement(ev.target);
  if (isLoginTarget(el)) return;
  let target = '';
  if (el && el.tagName.toLowerCase() === 'canvas' && pitchResolver) {
    try { target = pitchResolver(el, ev.clientX, ev.clientY) ?? ''; } catch { target = ''; }
  }
  if (!target) target = describeTarget(el);
  trail.push(nowOf(ctx), pointerKind(ev), target, screenFor(ctx, el));
}

/** Counts one keystroke — never which key. Skipped unless the game view is the active surface (ctx.inGame: no menu,
 *  settings, wizard, login or keyboard-owning overlay), without window focus, on auto-repeat, and whenever the target is
 *  an editable field or a login surface (nothing typed is recorded in any form). */
export function recordKey(trail: InputTrail, ctx: InputTrailContext, ev: TrailKeyEvent): void {
  // Cheapest rejections first (Sol r2 P2): auto-repeat, window focus, the target (closest() only), then the gate.
  if (ev.repeat) return;
  if (!ctx.hasFocus()) return;
  const el = asElement(ev.target);
  if (isEditableTarget(el) || isLoginTarget(el)) return;
  if (!ctx.inGame()) return;
  trail.pushKey(nowOf(ctx), ctx.screen());
}

/** Gamepad presses (button names / chords are not keystrokes). Other pad events (release, stick, direction) skip. */
export function recordPad(trail: InputTrail, ctx: InputTrailContext, ev: { type: string; input?: string }): void {
  if (ev.type !== 'press' || !ev.input) return;
  trail.push(nowOf(ctx), `pad ${padName(ev.input)}`, '', ctx.screen());
}

// --- app wiring -----------------------------------------------------------------------------------------------------

/** The app-wide ring (in memory; cleared on restart). */
export const inputTrail = createInputTrail();
export function inputTrailLines(): string[] { return inputTrail.lines(); }

interface ListenerHost {
  addEventListener(type: string, fn: EventListener, opts: AddEventListenerOptions): void;
  removeEventListener(type: string, fn: EventListener, opts: AddEventListenerOptions): void;
}

/**
 * Install the passive capture-phase listeners (+ the gamepad bus subscription when given). Idempotent: a second call
 * while installed returns the first install's disposer. Handlers swallow their own errors so a naming bug can never
 * reach the app's input path.
 */
let installed: (() => void) | null = null;
export function installInputTrail(
  ctx: InputTrailContext,
  host: ListenerHost = window as unknown as ListenerHost,
  onPad?: (listener: (ev: { type: string; input?: string }) => void) => () => void,
  trail: InputTrail = inputTrail,
): () => void {
  if (installed) return installed;
  const opts: AddEventListenerOptions = { capture: true, passive: true };
  const onPointer = (ev: TrailPointerEvent) => { try { recordPointer(trail, ctx, ev); } catch { /* never affect input */ } };
  const onKey = (ev: TrailKeyEvent) => { try { recordKey(trail, ctx, ev); } catch { /* never affect input */ } };
  host.addEventListener('pointerdown', onPointer as unknown as EventListener, opts);
  host.addEventListener('keydown', onKey as unknown as EventListener, opts);
  const offPad = onPad ? onPad((ev) => { try { recordPad(trail, ctx, ev); } catch { /* never affect input */ } }) : null;
  installed = () => {
    host.removeEventListener('pointerdown', onPointer as unknown as EventListener, opts);
    host.removeEventListener('keydown', onKey as unknown as EventListener, opts);
    offPad?.();
    installed = null;
  };
  return installed;
}
