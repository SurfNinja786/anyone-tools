/** The released version. Bump it, and tag the release `v<VERSION>`, in the same commit. */
export const VERSION = "0.1.0";

/**
 * GitHub "owner/repo" that publishes releases. This is the one value set at release time:
 * replace it with the real repository before the first release (see the release task in the plan).
 * While it is this placeholder, `anyone-host update` refuses to run and the build warns.
 */
export const REPO = "OWNER/anyone-tools";
export const REPO_PLACEHOLDER = "OWNER/anyone-tools";
