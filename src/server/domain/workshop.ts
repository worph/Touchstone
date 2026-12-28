/**
 * The workshop's decisions, as pure functions — what to work on, whether a round passed,
 * whether a PR may be opened now, and what its branch is called.
 *
 * Nothing here reads a file or the clock: `services/workshop.ts` gathers the world and these
 * functions decide, so the rules that matter most — a blocked section is never a pass, infra
 * never charges a task, the quota is a rolling window — are tested without a runner.
 */

import { createHash } from 'node:crypto';

import type { AssayMeta, AssayRecord, SubjectState } from '../../shared/types.js';
import type {
  BaselineSection,
  CandidateRow,
  FindingRow,
  Proposal,
  ProposalKind,
  Regression,
  SectionResult,
  TaskMemory,
  Wish,
} from '../../shared/workshop.js';
import { assertOwnRef } from '../services/github.js';
import { isAppDirName } from '../store/trials.js';
import { composeHalf, isLegacyVersion } from './subjectversion.js';

export const DAY_MS = 86_400_000;

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function taskKey(kind: ProposalKind, id: string): string {
  return `${kind}:${id}`;
}

// ── the quota ───────────────────────────────────────────────────────────────────────────

/**
 * Whether a PR may be opened now: fewer than `prsPerDay` opened in the last 24 hours. A
 * rolling window rather than a calendar day, so there is no time zone to argue about. 0 is
 * the dry run and never allows one.
 */
export function quota(
  prsPerDay: number,
  openedAts: readonly string[],
  now: Date,
): { allowed: boolean; next_slot_at?: string; opened_last_24h: number } {
  const since = now.getTime() - DAY_MS;
  const recent = openedAts
    .map((a) => Date.parse(a))
    .filter((t) => !Number.isNaN(t) && t > since)
    .sort((a, b) => a - b);
  if (prsPerDay <= 0) return { allowed: false, opened_last_24h: recent.length };
  if (recent.length < prsPerDay) return { allowed: true, opened_last_24h: recent.length };
  // The slot reopens when the oldest PR that is filling it leaves the window.
  const oldest = recent[recent.length - prsPerDay]!;
  return { allowed: false, next_slot_at: new Date(oldest + DAY_MS).toISOString(), opened_last_24h: recent.length };
}

// ── the commit's scope ──────────────────────────────────────────────────────────────────

/**
 * Every path a workshop commit writes must be inside `<apps_path>/<App>/` — or be that
 * directory itself, which is how a revert puts the old tree back in one entry.
 *
 * Without a pull request nobody reads the diff before it lands, so this is what keeps a
 * proposal for one app from touching `.github/`, another app, or the store's own files. It
 * runs in both delivery modes; in PR mode it costs nothing and closes the same hole.
 */
export function assertAppScope(paths: readonly string[], appsPath: string, app: string): void {
  if (!isAppDirName(app)) throw new Error(`not an app directory name: ${app}`);
  const root = `${appsPath.replace(/^\/+|\/+$/g, '')}/${app}`;
  if (paths.length === 0) throw new Error('a commit that writes nothing');
  for (const p of paths) {
    const segments = p.split('/');
    const bad = segments.some((x) => x === '' || x === '.' || x === '..');
    if (bad || (p !== root && !p.startsWith(`${root}/`))) {
      throw new Error(`refusing to write ${JSON.stringify(p)}: a proposal for ${app} may only write ${root}/`);
    }
  }
}

// ── the branch ──────────────────────────────────────────────────────────────────────────

/**
 * `refs/heads/touchstone/<kind>/<App>-<yyyymmdd>-<id6>` — the only ref name the workshop
 * produces. The id suffix keeps two proposals for one app on one day from colliding.
 */
export function refFor(p: Pick<Proposal, 'kind' | 'app' | 'id'>, now: Date): string {
  if (!isAppDirName(p.app)) throw new Error(`not an app directory name: ${p.app}`);
  const day = now.toISOString().slice(0, 10).replace(/-/g, '');
  const ref = `refs/heads/touchstone/${p.kind}/${p.app}-${day}-${p.id.slice(0, 6)}`;
  assertOwnRef(ref);
  return ref;
}

// ── validation ──────────────────────────────────────────────────────────────────────────

/** Blocked reasons no retry can fix — configuration answers. */
const CONFIG_FAILURES = new Set(['bench_unconfigured', 'store_url_unconfigured']);

export type Judgement =
  | { kind: 'pass' }
  | { kind: 'fail'; failing: string[] }
  | { kind: 'infra'; sections: string[]; reason: string }
  | { kind: 'impossible'; reason: string };

/**
 * Did this round pass? Every expected scoring section must be `done` and `compliant`.
 *
 * A section that established nothing is **never** a pass, and it is never the author's fault
 * either: it is retried at no cost to the task. That covers a section blocked by
 * infrastructure, one blocked because the *auditor's* answer was unusable (`agent_error`,
 * `parse_failed` — that says nothing about the change under trial), and one that came back
 * `errored` without settling a single failing requirement, which is what an audit writes when
 * the bench would not let it reach the app. Until 2026-10-19 the latter two were failed
 * rounds, and HermesAgent spent two of its three on them — the second with feedback reading
 * "No failing requirement was recorded".
 */
export function judgeValidation(expected: readonly string[], results: readonly SectionResult[]): Judgement {
  const by = new Map(results.map((r) => [r.section, r]));
  const infra: string[] = [];
  const failing: string[] = [];
  for (const id of expected) {
    const r = by.get(id);
    if (!r || r.status === 'missing' || r.status === 'running') {
      infra.push(id);
      continue;
    }
    if (r.status === 'blocked') {
      const why = r.blocked_reason ?? '';
      if (CONFIG_FAILURES.has(why)) return { kind: 'impossible', reason: `${id}: ${why.replace(/_/g, ' ')}` };
      infra.push(id);
      continue;
    }
    if (r.verdict === 'errored' && (r.failed ?? 0) === 0) {
      infra.push(id);
      continue;
    }
    if (r.verdict !== 'compliant') failing.push(id);
  }
  if (failing.length > 0) return { kind: 'fail', failing };
  if (infra.length > 0) return { kind: 'infra', sections: infra, reason: `not audited: ${infra.join(', ')}` };
  return { kind: 'pass' };
}

/** One section's record, as a validation result. */
export function resultOf(section: string, slug: string, rec: AssayRecord | null | undefined): SectionResult {
  if (!rec) return { section, status: 'missing', verdict: null, risk_score: null, trial: slug };
  const m = rec.meta;
  return {
    section,
    ...(typeof m.target === 'string' ? { target: m.target } : {}),
    status: m.status,
    verdict: m.verdict ?? null,
    risk_score: typeof m.risk_score === 'number' ? m.risk_score : null,
    ...(m.blocked_reason ? { blocked_reason: String(m.blocked_reason) } : {}),
    ...(typeof m.standard_sha256 === 'string' ? { standard_sha256: m.standard_sha256 } : {}),
    failed: (m.requirements ?? []).filter((r) => r.verdict === 'fail').length,
    trial: slug,
  };
}

// ── findings ────────────────────────────────────────────────────────────────────────────

const RANK: Record<string, number> = { critical: 3, major: 2, minor: 1 };
const rankOf = (severity: string | null | undefined) => RANK[severity ?? ''] ?? 0;

/**
 * What a failed requirement regressed from, or null when it did not regress (D7′): it
 * passed before, failed less severely, or was never judged under the same standard revision.
 */
function regressedFrom(
  was: BaselineSection['requirements'][string] | undefined,
  severity: string | null | undefined,
  sameStandard: boolean,
): string | null {
  if (!was) return sameStandard ? 'absent' : null;
  if (was.verdict !== 'fail') return was.verdict;
  if (rankOf(severity) > rankOf(was.severity)) return was.severity ?? 'fail';
  return null;
}

/** Every failing requirement across a subject's current sections, most severe first. */
export function findingsOf(sections: Record<string, AssayRecord | null>, scoring: ReadonlySet<string>): FindingRow[] {
  const rank = RANK;
  const out: FindingRow[] = [];
  for (const [section, rec] of Object.entries(sections)) {
    if (!rec || !scoring.has(section)) continue;
    for (const r of rec.meta.requirements ?? []) {
      if (r.verdict !== 'fail') continue;
      out.push({
        section,
        id: r.id,
        severity: r.severity ?? null,
        ...(r.requirement ? { requirement: r.requirement } : {}),
      });
    }
  }
  return out.sort((a, b) => (rank[b.severity ?? ''] ?? 0) - (rank[a.severity ?? ''] ?? 0) || a.id.localeCompare(b.id));
}

// ── D7′: never add a finding ────────────────────────────────────────────────────────────

/** The subject's scoring sections, reduced to what D7′ compares. Sections never audited are left out. */
export function baselineOf(
  sections: Record<string, AssayRecord | null>,
  scoring: ReadonlySet<string>,
): Record<string, BaselineSection> {
  const out: Record<string, BaselineSection> = {};
  for (const [section, rec] of Object.entries(sections)) {
    if (!rec || !scoring.has(section) || rec.meta.status !== 'done') continue;
    const requirements: BaselineSection['requirements'] = {};
    for (const r of rec.meta.requirements ?? []) {
      requirements[r.id] = { verdict: r.verdict, ...(r.severity ? { severity: r.severity } : {}) };
    }
    out[section] = {
      ...(typeof rec.meta.standard_sha256 === 'string' ? { standard_sha256: rec.meta.standard_sha256 } : {}),
      risk_score: typeof rec.meta.risk_score === 'number' ? rec.meta.risk_score : null,
      requirements,
    };
  }
  return out;
}

/**
 * What the change made worse, against the baseline it was built on (D7′). Every delivery
 * mode applies it: there is no case for a proposal that raises risk.
 *
 * A requirement regresses when validation fails it and the baseline did not, or fails it more
 * severely. One the baseline never judged counts only when both ran under the same standard
 * revision — otherwise it may simply be new in the rubric, and that section is reported as
 * `stale` instead. `risk_score` is not compared: the agent declares it, and it moves between
 * two runs of the same bytes. A section with no baseline (a wish, a section never audited)
 * has nothing to regress from.
 */
export function regressionsOf(
  baseline: Record<string, BaselineSection> | undefined,
  trial: Record<string, AssayRecord | null>,
): { regressions: Regression[]; stale: string[] } {
  const regressions: Regression[] = [];
  const stale: string[] = [];
  for (const [section, base] of Object.entries(baseline ?? {})) {
    const rec = trial[section];
    if (!rec) continue;
    const sameStandard = !!base.standard_sha256 && base.standard_sha256 === rec.meta.standard_sha256;
    if (!sameStandard) stale.push(section);
    for (const r of rec.meta.requirements ?? []) {
      if (r.verdict !== 'fail') continue;
      const from = regressedFrom(base.requirements[r.id], r.severity, sameStandard);
      if (from === null) continue;
      regressions.push({
        section,
        id: r.id,
        severity: r.severity ?? null,
        ...(r.requirement ? { requirement: r.requirement } : {}),
        was: from,
      });
    }
  }
  regressions.sort((a, b) => rankOf(b.severity) - rankOf(a.severity) || a.id.localeCompare(b.id));
  return { regressions, stale: stale.sort() };
}

// ── currency ────────────────────────────────────────────────────────────────────────────

/**
 * The currency reading's rows, as far as the workshop needs them.
 *
 * `rows` are opaque to `src/` by design (`AssayMeta.rows`): a reading is drawn, not
 * interpreted. This is the first reader, and it stays as shallow as it can — eligibility comes
 * from the typed `badge_state`, and the rows are read only to rank (`days`) and to name a
 * target version (`latest`), defensively, with any surprise reading as "unknown".
 *
 * A `major` row is an image that is current on its own line while upstream has opened a newer
 * one. It is work like the others (D9). `major` says whether the version *named here* crosses
 * a major, so both come from one row: comparing one image's pin with another's target called
 * `docmost 0.98.0 → 0.98.2` a major. While any image is behind on its own line the majors wait
 * (`majorsWait`): that patch may be a security fix, and a migration can fail validation.
 */
export function currencyOf(meta: AssayMeta | undefined): {
  behind: boolean;
  worstDays: number;
  latest?: string;
  major: boolean;
  majorsWait: boolean;
  rowsSha: string;
} {
  if (!meta) return { behind: false, worstDays: 0, major: false, majorsWait: false, rowsSha: '' };
  const rows = Array.isArray(meta.rows) ? meta.rows : [];
  const own = rows.filter((r) => r && r.platform !== true);
  const inLine = own.filter((r) => r.state === 'behind' || r.state === 'stale');
  const newMajor = own.filter((r) => r.state === 'major');
  const behindRows = inLine.length > 0 ? inLine : newMajor;
  const days = behindRows.map((r) => (typeof r.days === 'number' ? r.days : 0));
  const text = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : undefined);
  const targets = behindRows.flatMap((r) => {
    const latest = text(r.latest);
    return latest ? [{ latest, major: r.state === 'major' || crossesMajor(text(r.pinned), latest) }] : [];
  });
  const target = targets.find((t) => t.major) ?? targets[0];
  return {
    behind: meta.badge_state === 'warn' || meta.badge_state === 'bad',
    worstDays: days.length > 0 ? Math.max(...days) : 0,
    ...(target ? { latest: target.latest } : {}),
    major: target?.major ?? false,
    majorsWait: inLine.length > 0 && newMajor.length > 0,
    rowsSha: sha256(JSON.stringify(rows)),
  };
}

/**
 * Best effort: does moving `from` → `to` cross a major version? Only for tags that open with a
 * dotted version: `stable-3111` is a counter and `2025-05-14b` a date, and neither has a major.
 */
export function crossesMajor(from: string | undefined, to: string | undefined): boolean {
  const major = (v: string | undefined) => {
    const m = /^v?(\d+)\.\d/i.exec(String(v ?? ''));
    return m ? Number(m[1]) : null;
  };
  const a = major(from);
  const b = major(to);
  return a !== null && b !== null && a !== b;
}

// ── candidates ──────────────────────────────────────────────────────────────────────────

export interface CandidateInput {
  subjects: readonly SubjectState[];
  /** The workshop's origin — no other store is proposed against. */
  origin: string;
  /** Scoring section ids. */
  scoring: ReadonlySet<string>;
  /** The reading section that measures image currency, when there is one. */
  currencySection?: string;
  /** The app version per subject — compose blob sha plus seed digest (`domain/subjectversion.ts`). */
  versions: Record<string, string | undefined>;
  /** The scoring rubrics' hashes now, sorted into the fix input. */
  standardShas: readonly string[];
  /** Apps with an open PR by anybody; `null` when that could not be read. */
  openPrApps: ReadonlySet<string> | null;
  memory: Record<string, TaskMemory>;
  /** Task keys with a live proposal. */
  active: ReadonlySet<string>;
  wishes?: readonly Wish[];
  /** Every app name a readable origin lists today. */
  offered?: ReadonlySet<string>;
  /**
   * App names the archive knows and a readable origin no longer lists. Kept apart from
   * `offered` so a wish for a withdrawn app says so, rather than claiming a store has it.
   */
  delisted?: ReadonlySet<string>;
  /** The clock, for memory that expires (`retry_after`). Without it, no memory expires. */
  now?: Date;
}

/**
 * The task's input hash now, and the same input hashed with the bare compose sha.
 */
function inputShas(
  version: string,
  legacy: string | undefined,
  rest: string,
): { inputSha: string; legacySha: string | undefined } {
  return {
    inputSha: sha256(`${version}|${rest}`),
    legacySha: legacy === undefined ? undefined : sha256(`${legacy}|${rest}`),
  };
}

/**
 * What holds back a task of any kind: its memory, a proposal in flight, an open pull request.
 *
 * `legacySha` is the same input hashed with the bare compose sha, which is what every task
 * remembered before 2026-12-16 was keyed by. Without it, widening the version to cover
 * `seed/` would re-eligible every remembered task at once (`domain/subjectversion.ts`).
 */
function sharedReasons(input: CandidateInput, key: string, app: string, inputSha: string, legacySha?: string): string[] {
  const reasons: string[] = [];
  const mem = input.memory[key];
  if (mem && (mem.input_sha === inputSha || (legacySha !== undefined && mem.input_sha === legacySha))) {
    if (!mem.retry_after) {
      reasons.push(`tried ${mem.last_attempt_at.slice(0, 10)} — ${mem.outcome.replace(/_/g, ' ')}; waits for the input to change`);
    } else if (!input.now || Date.parse(mem.retry_after) > input.now.getTime()) {
      reasons.push(`tried ${mem.last_attempt_at.slice(0, 10)} — ${mem.outcome.replace(/_/g, ' ')}; retries after ${mem.retry_after.slice(0, 10)}`);
    }
  }
  if (input.active.has(key)) reasons.push('a proposal is already in flight');
  if (input.openPrApps === null) reasons.push('open pull requests could not be read');
  else if (input.openPrApps.has(app)) reasons.push('an open pull request already touches this app');
  return reasons;
}

/** A subject with a non-compliant scoring verdict: the fix row, else null. */
function fixRow(
  input: CandidateInput,
  s: SubjectState,
  version: string,
  legacy: string | undefined,
  sortedStandards: string,
): CandidateRow | null {
  const nonCompliant = Object.entries(s.sections).some(
    ([id, r]) => input.scoring.has(id) && r?.meta.status === 'done' && r.meta.verdict === 'non-compliant',
  );
  if (!nonCompliant) return null;
  const app = s.label;
  const key = taskKey('fix', s.name);
  const { inputSha, legacySha } = inputShas(version, legacy, sortedStandards);
  const reasons: string[] = [];
  if (s.delisted) reasons.push('delisted');
  if (s.standard !== 'current') reasons.push('verdict is not under the standard in force — audit first');
  if (s.subject_version === 'changed') reasons.push('the app changed since its verdict — audit first');
  reasons.push(...sharedReasons(input, key, app, inputSha, legacySha));
  const critical = findingsOf(s.sections, input.scoring).filter((f) => f.severity === 'critical').length;
  return {
    task_key: key,
    kind: 'fix',
    label: `fix ${app}`,
    app,
    subject: s.name,
    input_sha: inputSha,
    eligible: reasons.length === 0,
    reasons,
    // critical count, then risk, then oldest verdict
    rank: critical * 1e9 + s.risk * 1e3 + Math.min(999, s.age_days ?? 0),
  };
}

/** A wholly compliant subject whose images are behind: the currency row, else null. */
function currencyRow(input: CandidateInput, s: SubjectState, version: string, legacy: string | undefined): CandidateRow | null {
  if (!input.currencySection) return null;
  const allCompliant =
    Object.keys(s.sections).some((id) => input.scoring.has(id)) &&
    [...input.scoring].every((id) => {
      const r = s.sections[id];
      return r?.meta.status === 'done' && r.meta.verdict === 'compliant';
    });
  if (!allCompliant) return null;
  const c = currencyOf(s.sections[input.currencySection]?.meta);
  if (!c.behind) return null;
  const app = s.label;
  const key = taskKey('currency', s.name);
  const { inputSha, legacySha } = inputShas(version, legacy, c.rowsSha);
  const reasons: string[] = [];
  if (s.delisted) reasons.push('delisted');
  if (s.subject_version === 'changed') reasons.push('the app changed since its reading — audit first');
  reasons.push(...sharedReasons(input, key, app, inputSha, legacySha));
  return {
    task_key: key,
    kind: 'currency',
    label: `update ${app}${c.latest ? ` to ${c.latest}` : ''}${c.major ? ' (major)' : ''}`,
    app,
    subject: s.name,
    input_sha: inputSha,
    eligible: reasons.length === 0,
    reasons,
    rank: c.worstDays,
  };
}

function wishRow(input: CandidateInput, w: Wish): CandidateRow {
  const key = taskKey('wish', w.file);
  const reasons: string[] = [];
  if (w.problem) reasons.push(w.problem);
  if (input.offered?.has(w.name)) reasons.push(`a store already offers ${w.name}`);
  else if (input.delisted?.has(w.name)) {
    reasons.push(`${w.name} was delisted from a store — delete its archive on the Store page to let the workshop add it again`);
  }
  reasons.push(...sharedReasons(input, key, w.name, w.sha256));
  return {
    task_key: key,
    kind: 'wish',
    label: `add ${w.name}`,
    app: w.name,
    wish_file: w.file,
    input_sha: w.sha256,
    eligible: reasons.length === 0,
    reasons,
    rank: -(w.order ?? 100),
  };
}

/**
 * Everything the workshop could pick for itself, with why each is or is not eligible.
 *
 * Ranked fix → currency → wish, and within each by the order docs/auto-app-pr.md §5.1 gives.
 * Derived afresh every time — invariant 8: the memory is a record of attempts, not a queue.
 */
export function candidates(input: CandidateInput): CandidateRow[] {
  const rows: CandidateRow[] = [];
  const sortedStandards = [...input.standardShas].sort().join(',');
  for (const s of input.subjects) {
    if (s.origin !== input.origin) continue;
    const version = input.versions[s.name] ?? '';
    const legacy = version === '' || isLegacyVersion(version) ? undefined : composeHalf(version);
    const row = fixRow(input, s, version, legacy, sortedStandards) ?? currencyRow(input, s, version, legacy);
    if (row) rows.push(row);
  }
  for (const w of input.wishes ?? []) rows.push(wishRow(input, w));

  const kindOrder: Record<ProposalKind, number> = { fix: 0, currency: 1, wish: 2 };
  return rows.sort(
    (a, b) =>
      Number(b.eligible) - Number(a.eligible) ||
      kindOrder[a.kind] - kindOrder[b.kind] ||
      b.rank - a.rank ||
      a.label.localeCompare(b.label),
  );
}
