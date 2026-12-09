// Owner 11-13, review r1 finding 3: when the page may tell the shell "this patch booted" (app_patch_boot_ok, the boot
// handshake and per-launch alive ping in app_patch.rs). It must mean "the operational shell rendered", not merely "Vue
// called onMounted": production Vue catches a root render exception, renders a comment node and still runs onMounted.
//
// 1. A startup error latch, installed BEFORE mount (main.ts): app.config.errorHandler (render / setup / lifecycle
//    errors Vue would otherwise swallow in production) and window `error` / `unhandledrejection`. It stays open until
//    the confirmation; any latched error = this launch never confirms.
// 2. Review r3 finding 2 (design change): readiness is an explicit BEACON from the operational shell, not one control's
//    geometry (a Settings button scrolled off a narrow Retro ribbon, or absent during a game, used to starve a healthy
//    patch). AppReadyBeacon.vue sits inside App.vue's main-shell branch (after the launch splash / licence / setup
//    gates), in every layout and orientation and while a game is open; it sets data-ready="true" after its own mount
//    plus one rendered frame. Ready = beacon ready and connected, AND the app root (#app, else the shell) has positive
//    size and is not display:none / visibility:hidden / opacity 0 up its ancestor chain. No viewport or button test.
//    The launch splash is not the shell: a launch that never gets past it does not ping.
// DOM checks can never prove a patch is usable, so the Android launcher shortcut "Use built-in version"
// (PatchResetActivity.kt, an unexported activity with a native confirmation, + app_patch.rs consume_reset_marker) is the recovery that does not involve the page at all.
import type { App as VueApp } from 'vue';

export const BOOT_BEACON_SELECTOR = '[data-testid="app-ready-beacon"][data-ready="true"]';
export const BOOT_SURFACE_POLL_MS = 500;

export const bootLatch: { errors: string[]; closed: boolean } = { errors: [], closed: false };
let removeWindowListeners: (() => void) | null = null;

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/** Install before `app.mount`. Keeps Vue's production behaviour of logging the error (console.error). */
export function installBootErrorLatch(app: VueApp, target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window): void {
  const previous = app.config.errorHandler;
  app.config.errorHandler = (error, instance, info) => {
    if (!bootLatch.closed) bootLatch.errors.push(`vue (${info}): ${describe(error)}`);
    if (previous) previous(error, instance, info);
    else console.error(error);
  };
  const onError = (event: Event) => { if (!bootLatch.closed) bootLatch.errors.push(`error: ${describe((event as ErrorEvent).error ?? (event as ErrorEvent).message)}`); };
  const onRejection = (event: Event) => { if (!bootLatch.closed) bootLatch.errors.push(`unhandledrejection: ${describe((event as PromiseRejectionEvent).reason)}`); };
  target.addEventListener('error', onError);
  target.addEventListener('unhandledrejection', onRejection);
  removeWindowListeners = () => {
    target.removeEventListener('error', onError);
    target.removeEventListener('unhandledrejection', onRejection);
  };
}

/** End the boot window (after a confirmation): later errors no longer latch. */
export function closeBootLatch(): void {
  bootLatch.closed = true;
  removeWindowListeners?.();
  removeWindowListeners = null;
}

/** Tests only. */
export function resetBootLatch(): void {
  removeWindowListeners?.();
  removeWindowListeners = null;
  bootLatch.errors = [];
  bootLatch.closed = false;
}


/** Rendered (no viewport requirement): positive width and height, and every element from it up to the root displayed,
 *  visible and not fully transparent. */
export function isRendered(element: Element, view: Pick<Window, 'getComputedStyle'> = window): boolean {
  const rect = element.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) return false;
  for (let node: Element | null = element; node; node = node.parentElement) {
    const style = view.getComputedStyle(node);
    if (style.display === 'none') return false;
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    const opacity = Number.parseFloat(style.opacity);
    if (Number.isFinite(opacity) && opacity <= 0) return false;
  }
  return true;
}

/** The operational shell's beacon reported ready, is connected, and the app root is rendered. */
export function bootSurfaceReady(doc: Pick<Document, 'querySelector' | 'getElementById'>, rendered: (element: Element) => boolean = (el) => isRendered(el)): boolean {
  const beacon = doc.querySelector(BOOT_BEACON_SELECTOR);
  if (!beacon || !beacon.isConnected) return false;
  const root = doc.getElementById('app') ?? beacon.closest('main') ?? beacon.parentElement;
  return !!root && rendered(root);
}
export interface BootConfirmationOptions {
  /** Resolves when platform_info has answered (initPlatform). */
  ready: Promise<unknown>;
  surface: () => boolean;
  confirm: () => Promise<boolean>;
  frame?: (callback: () => void) => void;
  pollMs?: number;
}

/** Wait for `ready` and a rendered frame, then confirm once a surface is ready, unless a boot error was latched (then
 *  never, this launch). Returns a stop function (unmount). */
export function startBootConfirmation(options: BootConfirmationOptions): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const frame = options.frame ?? ((callback: () => void) => requestAnimationFrame(() => callback()));
  const pollMs = options.pollMs ?? BOOT_SURFACE_POLL_MS;
  const attempt = (): void => {
    if (stopped) return;
    if (bootLatch.errors.length) {
      console.warn('[app-patch] boot error latched; this launch does not confirm the app patch', bootLatch.errors[0]);
      return;
    }
    if (options.surface()) {
      stopped = true;
      void options.confirm().finally(() => closeBootLatch());
      return;
    }
    timer = setTimeout(() => frame(attempt), pollMs);
  };
  void options.ready.then(() => { if (!stopped) frame(attempt); }, () => { if (!stopped) frame(attempt); });
  return () => { stopped = true; if (timer) clearTimeout(timer); timer = null; };
}
