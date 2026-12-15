/**
 * Owner 12-14: a build from the public repo says so (window title, version stamp, bug reports, the client name FUMBBL's
 * server logs). Official builds come from the private tree, where this is false; scripts/public-export.mjs writes the
 * public repo's copy with true. A label, not a lock.
 */
export const PUBLIC_REPO_BUILD: boolean = true;

/** The app's name in such a build (not translated). */
export const PUBLIC_REPO_NAME = 'Super FUMBBL - Public Repo Build';
