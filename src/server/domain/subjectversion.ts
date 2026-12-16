/**
 * What version of an app the store offers, and whether it has moved.
 *
 * Until 2026-12-16 the version was the git blob sha of `docker-compose.yml` alone. That missed
 * every change that lives beside the compose — above all `seed/`, the files Maison copies into
 * the app's folders on first start — so a fix made there never re-entered the backlog and the
 * finding it fixed stayed on the board for the whole freshness window (LazyLibrarian,
 * 2026-12-11: the workshop fixed `seed/config/config.ini` 23 minutes after the audit, and the
 * compose never moved).
 *
 * The marker is now `<compose sha>+<seed digest>`. The digest covers every blob under
 * `seed/` — what the bench installs — and nothing else in the directory: icons and screenshots
 * are megabytes that change for reasons no audit reads, which is why the directory sha was
 * never used. An app with no seed files still gets a digest (of nothing), so a seed directory
 * that appears later is a change.
 *
 * **Migration.** Every assay written before this carries the bare compose sha. Comparing those
 * exactly against the new marker would call all ~370 apps changed on the first refresh and
 * spend weeks of agent time re-auditing apps nobody touched. So a recorded value without the
 * `+` is compared against the compose half only: it says nothing about the seed, and unknown is
 * not a trigger — the same asymmetry `subjectChanged` already applies to a missing sha. The
 * next audit of each app records the full marker and the rule stops applying to it.
 */

import { createHash } from 'node:crypto';

const SEP = '+';

/**
 * Hex characters kept from the seed's sha256: a git sha1's length, so the seed half reads like
 * the compose half. The marker is persisted (every assay's `subject_sha`, the workshop's
 * `input_sha`), so changing this makes every app look changed and re-audits everything.
 */
const DIGEST_HEX = 40;

/** One blob under the app's `seed/`, path relative to the app directory. */
export interface SeedBlob {
  path: string;
  sha: string;
}

/** The marker for one app: its compose sha and a digest over its seed files. */
export function appVersion(composeSha: string, seed: readonly SeedBlob[]): string {
  const lines = [...seed]
    .map((b) => `${b.path} ${b.sha}`)
    .sort()
    .join('\n');
  const digest = createHash('sha256').update(lines).digest('hex').slice(0, DIGEST_HEX);
  return `${composeSha}${SEP}${digest}`;
}

/** The compose half of a marker — the whole of a pre-2026-12-16 one. */
export function composeHalf(version: string): string {
  const at = version.indexOf(SEP);
  return at === -1 ? version : version.slice(0, at);
}

/** Whether a marker predates the seed digest. */
export function isLegacyVersion(version: string): boolean {
  return !version.includes(SEP);
}

/**
 * Whether the app is still the version an assay recorded.
 *
 * Both sides must be non-empty; callers decide what "unknown" means. A legacy recorded value
 * is compared against the compose half of the current one (see the module comment).
 */
export function sameVersion(recorded: string, offered: string): boolean {
  if (isLegacyVersion(recorded)) return recorded === composeHalf(offered);
  return recorded === offered;
}
