// The ONE answer to "which platform is this client on" (owner 11-12, Android packaging). Desktop-only features
// (in-app updater, FUMBBL.COM pane, Discord presence, second client window, .jnlp association) and the touch-mode Auto
// rule (Android follows the device posture live, touchMode.ts) ask `isMobile`. Nothing else in the app reads the user
// agent for this.
//
// isMobile / isAndroid: decided once at module load from the user agent - an Android WebView always says "Android",
// and the packaged Android shell has no other cheap synchronous signal. Desktop WebView2 / WKWebView / WebKitGTK never do.
// chromeOS: NEVER from the user agent; the shell's `platform_info` command asks Android's PackageManager
// (src-tauri/src/platform.rs). Resolved once at startup by initPlatform(). Not used by the control scheme (owner 11-12:
// every Android device follows the posture); kept for layout decisions and the tester's bug report.
import { reactive } from 'vue';

function userAgent(): string {
  return typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
}

/** Pure: does this user agent belong to an Android build? */
export function isAndroidUserAgent(ua: string): boolean {
  return /\bAndroid\b/i.test(ua);
}

export const isAndroid: boolean = isAndroidUserAgent(userAgent());
/** Android or iOS shell: desktop-only features are hidden or no-ops. (Only Android is built today.) */
export const isMobile: boolean = isAndroid;

/**
 * Owner 11-13: Android builds are NAMED with an "a" in the middle slot of the version; desktop keeps the 0. Desktop
 * 1.0.324 and Android 1.a.324 are the same release, built from the same version number and kept in step.
 *
 * It is a NAME only - what a person reads (the version stamp, About, the console build line, a bug report's build
 * line, update messages, the APK's file name and Android's own "version name"). Everything that COMPARES versions
 * (the patch channel, the update check, the client version gate, the server-version gate, the shell's shell.min) keeps
 * using the plain numeric version, which is also the only form Cargo, Tauri and the patch manifest accept.
 */
export function androidVersionName(version: string): string {
  return version.replace(/^(v?\d+)\.0\.(?=\d)/, '$1.a.');
}

/** `version` as this build names itself: Android's "1.a.N" on Android, unchanged on desktop. */
export function versionName(version: string, android: boolean = isAndroid): string {
  return android ? androidVersionName(version) : version;
}

export interface PlatformInfoState {
  /** platform_info has answered (or failed / is not needed). Desktop: true from the start. */
  ready: boolean;
  /** Android inside ChromeOS. False everywhere else and whenever the shell could not say. */
  chromeOS: boolean;
}

export const platformInfo = reactive<PlatformInfoState>({ ready: !isAndroid, chromeOS: false });

interface ShellPlatformInfo { os?: unknown; mobile?: unknown; chromeos?: unknown }

/** Pure: the shell's answer to the page's state. Anything but a literal `true` is "not ChromeOS" (fail open to the
 *  plain Android rules). */
export function chromeOSFromShell(answer: unknown): boolean {
  return typeof answer === 'object' && answer !== null && (answer as ShellPlatformInfo).chromeos === true;
}

let started: Promise<void> | null = null;
/** Ask the shell once (App startup, before the touch-mode runtime starts). Never throws; always ends `ready`. */
export function initPlatform(): Promise<void> {
  if (started) return started;
  started = (async () => {
    if (!isAndroid) { platformInfo.ready = true; return; }
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      platformInfo.chromeOS = chromeOSFromShell(await invoke('platform_info'));
    } catch {
      platformInfo.chromeOS = false; // an older shell or a browser build: plain Android rules
    } finally {
      platformInfo.ready = true;
    }
  })();
  return started;
}
