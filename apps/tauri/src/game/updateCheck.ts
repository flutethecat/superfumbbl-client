/** Owner 09-23: "add a version check to the client — open a page with the GH release when an update is needed."
 *  Pure helpers: the App asks GitHub for the latest public release and compares it with the running version.
 *  Dev cuts (a letter after X.Y.Z) never prompt — they are ahead of the published line by construction. */
export const PUBLIC_RELEASES_REPO = 'flutethecat/superfumbbl-client';
export const LATEST_RELEASE_API = `https://api.github.com/repos/${PUBLIC_RELEASES_REPO}/releases/latest`;

export interface LatestRelease { version: string; url: string }

/** "v1.0.21" | "1.0.21" → [1, 0, 21]; anything else → null. */
export function parseVersion(text: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** The running build is a dev cut when a letter follows the bare version ("1.0.20o66kj", "0.2.8d"). */
export function isDevCut(appVersion: string): boolean {
  return /^\d+\.\d+\.\d+[A-Za-z]/.test(appVersion.trim());
}

/** Owner 10-17: a REQUIRED update (insistent flow) is marked by a line `[required]` in its notes (the app-patch
 *  manifest's notes via `publish-app-patch --required`, or the GitHub release body for an installer). The prompt
 *  then has no Later and no dismiss: the coach must Update now (and Restart) before the console is usable again.
 *  Downloads still start only on the coach's click (owner 10-17: no downloads without consent). */
export const REQUIRED_UPDATE_MARKER = '[required]';
export function isRequiredUpdate(notes: string | undefined | null): boolean {
  return !!notes && notes.replace(/\r\n?/g, '\n').split('\n').some((line) => line.trim().toLowerCase() === REQUIRED_UPDATE_MARKER);
}
/** The notes without the marker line (never shown to the coach as text). */
export function stripUpdateMarkers(notes: string | undefined | null): string | undefined {
  if (!notes) return notes ?? undefined;
  return notes.replace(/\r\n?/g, '\n').split('\n').filter((line) => line.trim().toLowerCase() !== REQUIRED_UPDATE_MARKER).join('\n');
}
export function updateAvailable(appVersion: string, latestTag: string): boolean {
  if (isDevCut(appVersion)) return false;
  const cur = parseVersion(appVersion), latest = parseVersion(latestTag);
  if (!cur || !latest) return false;
  for (let i = 0; i < 3; i++) { if (latest[i]! !== cur[i]!) return latest[i]! > cur[i]!; }
  return false;
}

/** Reads GitHub's "latest release" (published, non-draft, non-prerelease). Returns null on any failure. */
export async function fetchLatestRelease(fetchFn: (url: string, init?: RequestInit) => Promise<Response>): Promise<LatestRelease | null> {
  try {
    const res = await fetchFn(LATEST_RELEASE_API, { headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) return null;
    const data = (await res.json()) as { tag_name?: unknown; html_url?: unknown };
    const tag = typeof data.tag_name === 'string' ? data.tag_name : '';
    const url = typeof data.html_url === 'string' ? data.html_url : '';
    return parseVersion(tag) && url ? { version: tag.replace(/^v/, ''), url } : null;
  } catch { return null; }
}

/** Owner 09-25: the IN-APP updater (tauri-plugin-updater, signed release artifacts) runs only in the packaged PUBLIC
 *  edition on a bare version: dev cuts are ahead of the line, the fork edition is a tester build whose updates
 *  never come from the public repo, and the web preview has no installer to replace. Everything else keeps the
 *  "open the release page" prompt. */
/** The app-patch channel (sfapp://, patches in app data): a packaged public build with a bare version, desktop AND
 *  Android. Owner 11-13: on again for `mobile` (Android) now that the signed manifest names its platforms and the
 *  Android shell enforces that (app_patch.rs platform_shell_min: an Android shell never offers, installs, activates
 *  or serves a patch that does not name Android) and drops a patch that never reaches the boot handshake. `mobile`
 *  is kept in the input for the installer gate below. `publicRepo` (buildSource.ts): our official update would replace
 *  what that person built, so such a build only gets the link to the release page. */
export function appPatchEnabled(input: { appVersion: string; inTauri: boolean; forkEdition: boolean; publicRepo?: boolean; mobile?: boolean }): boolean {
  return input.inTauri && !input.forkEdition && !input.publicRepo && !isDevCut(input.appVersion) && parseVersion(input.appVersion) !== null;
}

/** The INSTALLER updater (tauri-plugin-updater): never on `mobile` - there is no updater plugin there; a newer APK is
 *  installed from the release page, which the release-page fallback offers. */
export function inAppUpdaterEnabled(input: { appVersion: string; inTauri: boolean; forkEdition: boolean; publicRepo?: boolean; mobile?: boolean }): boolean {
  return !input.mobile && appPatchEnabled(input);
}

/** Owner 10-03: "check for updates each time it returns to the menu" - true on the edge from a game / replay on
 *  screen back to the console (never on the first load, which the launch check covers, nor on entering a game). */
export function shouldCheckForUpdateOnMenuReturn(wasInGame: boolean | undefined, inGame: boolean): boolean {
  return wasInGame === true && !inGame;
}
/** Let the board tear down before the prompt may appear. */
export const MENU_RETURN_UPDATE_CHECK_DELAY_MS = 800;
