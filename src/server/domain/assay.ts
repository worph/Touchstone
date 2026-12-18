/**
 * One agent report, one assay file per section.
 *
 * The migration and the runner both turn a single report — one document covering the whole
 * audit — into one file per section of the protocol. They differ only in where the verdict
 * comes from, so the splitting, the phase reading and the body composition live here and the
 * two callers share them.
 *
 * The rule that survives both, ARCHITECTURE principle 3: **the assay's own declaration is
 * authoritative.** The importer reads it off the published headline; the runner takes it
 * from the JSON the agent returned under contract, which is what the headline was generated
 * from. Neither derives a verdict from prose. An earlier importer did, and read eight of
 * twenty non-compliant subjects milder than their own headline.
 */

import type { AssayMeta, Section, Severity, Verdict } from '../../shared/types.js';
import { coverageOf, type RecordedPhase, type RecordedRequirement } from '../services/ledger.js';
import { parsePhases, shapeReport } from './extract.js';

/**
 * Scope a combined `errored` verdict to the section that actually caused it.
 *
 * This is the migration's half of ARCHITECTURE.md §2.5. A report reads `errored` whenever a
 * mandatory phase could not run, and in this corpus that phase is almost always functional
 * — the bench was down. DocmostMCP says so in as many words: *"`non-compliant` would
 * wrongly attribute an infra outage to DocmostMCP, even though the static half
 * independently found a Major fail"*, and its own headline still carries `Major · risk 12`
 * from the static findings that did complete.
 *
 * The predicate is **whether this section is itself unmeasured**, and it used to be
 * "whether the functional section ran". Those are not the same question, and the gap between
 * them cost six apps their static verdict on 2026-08-28/29: the browser sidecar was
 * CDP-wedged, the agent fell back to driving the bench over `curl`, so functional *ran* —
 * seven or eight phases pass — and only `clean-boot` came back `errored`. Under the old
 * predicate that counted as "functional ran", the rescue stood down, and `errored` landed on
 * a static section that had passed 18 of 18 items and never opens a browser at all
 * (`requires: []`). An audit that could not measure one live phase is not a statement about
 * the checklist, whether the live section managed nothing or merely managed most of it.
 *
 * So the primary keeps `errored` only when the primary is what could not be measured.
 * Otherwise it stands on its own tier, and the section that really errored says so itself —
 * see the non-primary branch at the call site.
 */
export function scopeVerdict(
  verdict: Verdict | null,
  tier: Severity,
  erroredHere: boolean,
): Verdict | null {
  if (verdict !== 'errored' || erroredHere) return verdict;
  return tier === 'none' ? 'compliant' : 'non-compliant';
}

export function blockedReasonDetail(section: string): string | null {
  const patterns: [RegExp, string][] = [
    [/401/, 'demo pool rejected every published credential (HTTP 401 on both identity providers)'],
    [/no-demo-available|both hosts have been in .{0,10}Error|demo pool.{0,30}(down|outage)/i, 'no demo instance in a Ready state'],
    [/AppShield .{0,10}SSO failure|HTTP 500/i, 'demo host SSO returned 500'],
    [/browser|CDP/i, 'browser session could not be established'],
  ];
  for (const [re, text] of patterns) if (re.test(section)) return text;
  return null;
}

/**
 * The body of an imported report. The source page is one document covering both legs, so
 * each file carries a provenance header, the shared preamble, its own leg verbatim, and the
 * shared closing sections. Nothing from the source is rewritten — a reader comparing this
 * against Docmost should see the same words.
 */
export function composeBody(
  subject: string,
  section: Section,
  shape: ReturnType<typeof shapeReport> | null,
  sourceUrl: string | null,
  page: string | null,
  /** Overrides the import provenance line — the runner is not importing anything. */
  provenance?: string,
  /** How to name the section in the heading. Defaults to the id. */
  sectionName?: string,
  /** The store this subject came from. The heading names it, as the agent's `title` does. */
  repo = 'Yundera/AppStore',
): string {
  const label = sectionName ?? section;
  const parts: string[] = [];
  parts.push(`# ${repo} — ${subject} · ${label}\n`);
  parts.push(
    provenance ??
    (sourceUrl
      ? `> Imported from the combined audit report at ${sourceUrl}, which covers every section.\n> The ${section} section is reproduced below verbatim.\n`
      : `> No per-app report page exists for ${subject}; this assay is reconstructed from the\n> roll-up index row alone.\n`),
  );
  if (shape?.preamble) parts.push(shape.preamble);
  const body = shape?.sections[section] ?? null;
  if (body) parts.push(body.text.trim());
  else if (page) parts.push(`## ${label}\n\n_The source report has no ${section} section._`);
  if (shape?.tail) parts.push(shape.tail);
  return `\n${parts.join('\n\n')}\n`;
}

// ── the runner's path ──────────────────────────────────────────────────────────────────

export interface Standard {
  name: string;
  /** The sha256 of the protocol file — see `Protocol.sha256`, and invariant 9. */
  sha256: string;
}

/** The agent's declaration, already parsed. Capitalised severity, as the contract states. */
export interface DeclaredResult {
  verdict: 'compliant' | 'non-compliant' | 'errored';
  severity: string;
  risk_score: number;
  report_markdown: string;
}

/**
 * A section of one run: its rubric's identity, its phase plan, and how to find it in the
 * agent's narrative. Assembled by the runner from the leaf protocol files.
 */
export interface AssaySection {
  id: string;
  /** Human name, for the report heading. */
  name: string;
  /**
   * Which platform this section's verdict is about, when it is about one at all.
   *
   * Absent for a section that is not target-scoped — `static` judges bytes in a repo, and the
   * same compose read on two platforms is one finding.
   */
  target?: string;
  /** What judged it, and which revision of it — principle 6, recorded on every assay. */
  standard: Standard;
  /** The ids of its phase plan, in order. Empty for a section that has no phases. */
  phases: string[];
  /**
   * The capabilities the section could not have run without — `bench`, `browser`.
   *
   * Carried here only so that "this section produced nothing at all" can be read differently
   * for a live section than for a desk one. See `sectionRan`.
   */
  requires?: string[];
  /** Heading patterns that mark this section in the narrative report. */
  headings: string[];
}

/**
 * A section the run could not attempt — recorded rather than dropped.
 *
 * ARCHITECTURE principle 4: **sections are independent, and one unavailable resource costs
 * one section.** Until 2026-08-20 a `depth=full` job with nothing leasable returned `blocked`
 * before the agent was even called, so a dead demo pool cost the *static* verdict too — the
 * exact conflation §2.2 exists to complain about, reintroduced one layer down.
 *
 * So the runner attempts the sections whose prerequisites it can satisfy and calls this for
 * each one it cannot. The result is the same set of files any complete run produces: the
 * sections that ran standing on their own merits, and one that says plainly why there is no
 * verdict in it. `verdict` is null and the severity is `none` because **nothing was learned
 * about the subject** — a blocked section is a statement about the environment.
 */
export function blockedSectionAssay(input: {
  subject: string;
  /** Which store the subject came from — decides the folder the report lands in. */
  origin?: string;
  section: AssaySection;
  reason: string;
  startedAt: string;
  finishedAt: string;
  subjectRef?: string;
  /**
   * The app's version at the audited ref (compose sha + seed digest) — `AssayMeta.subject_sha`.
   * Absent when the store offered none, which reads as "no version to compare".
   */
  subjectSha?: string;
  /** Which section carries the run's score, so this one can say where it went. */
  scoredOn?: Section;
}): { meta: AssayMeta; body: string } {
  const { subject, section, reason } = input;
  const why =
    reason === 'browser_unavailable'
      ? 'no browser sidecar was answering, so there was nothing to drive the install with'
      : reason === 'bench_unavailable'
        ? 'no demo instance was usable — the pool was unreachable, mid-cleanup, or too close to its daily wipe'
        : reason === 'bench_unconfigured'
          ? // Not an outage, and the distinction matters to whoever reads this: waiting will
            // not fix it. The rubric asks to be run on a platform this installation has no
            // pool for, which is a configuration answer, not an environment one.
            'this section is audited on a platform this Touchstone has no bench pool configured for, so it could not be attempted'
        : reason === 'store_unreachable'
          ? 'the store this app comes from could not be read, so there was nothing to audit against'
          : reason === 'store_url_unconfigured'
            ? // The whole justification lives here rather than in a code comment, because the
              // blocked report IS where somebody reading a trial result asks the question.
              'a demo instance installs from a store it fetches over the public internet, and ' +
              'Touchstone has not been told its own external address — set `trials.public_base_url` ' +
              'in config.yaml and this section will run. It is not a statement about the app, and ' +
              'not a limitation of trials: with that one setting a trial serves the exact archive ' +
              'it audited, so the bytes installed and the bytes judged are the same'
            : // Not a prerequisite: the agent answered and the answer could not be used. The
              // section is recorded rather than left silent because the subject is charged a
              // try for it, and the two have to move together — see `Runner.recordAttempt`.
              reason === 'agent_error'
              ? 'the audit agent returned an error instead of a report, so this section was never judged'
              : reason === 'parse_failed'
                ? 'the audit agent answered, but the answer carried no report this build could read'
                : `a prerequisite of this section was unavailable (${reason})`;

  return {
    meta: {
      subject,
      ...(input.origin ? { origin: input.origin } : {}),
      section: section.id,
      ...(section.target ? { target: section.target } : {}),
      standard: section.standard.name,
      standard_sha256: section.standard.sha256,
      status: 'blocked',
      verdict: null,
      top_severity: 'none',
      risk_score: 0,
      blocked_reason: reason,
      blocked_detail: why,
      ...(input.scoredOn ? { combined_score_on: input.scoredOn } : {}),
      subject_ref: input.subjectRef ?? `Yundera/AppStore@main:Apps/${subject}`,
      ...(input.subjectSha ? { subject_sha: input.subjectSha } : {}),
      started_at: input.startedAt,
      finished_at: input.finishedAt,
      produced_by: 'touchstone-runner',
    } as unknown as AssayMeta,
    body: [
      `# ${repoOf(input.subjectRef)} — ${subject} · ${section.name}`,
      '',
      `> Produced by Touchstone at ${input.finishedAt}.`,
      '',
      '## Not run',
      '',
      `The ${section.id} section could not be attempted: ${why}.`,
      '',
      'This is a statement about the environment, not about the app. No check in this section',
      'was made, so nothing here counts for or against the subject, and the run cost it no',
      'retry. The other sections of this run completed and carry their own verdicts.',
      '',
      'The section is re-assayed when its prerequisites are available again.',
      '',
    ].join('\n'),
  };
}

export interface AgentAssayInput {
  subject: string;
  declared: DeclaredResult;
  /**
   * The sections that ran, in protocol order.
   *
   * The **first** carries the run's headline: the agent declares one verdict, one tier and
   * one score for the audit as a whole, and attributing them to every section would multiply
   * the archive's risk by the number of sections. The others carry `combined_score_on`.
   */
  sections: AssaySection[];
  /** Sections that were not attempted, and why. Each becomes a `blocked` assay. */
  blocked?: { section: AssaySection; reason: string }[];
  startedAt: string;
  finishedAt: string;
  /** The bench a section ran against, recorded so a result can be traced to a box. */
  benchHost?: string;
  /**
   * *Which build of the platform* that box was running — a fingerprint, not a version.
   *
   * `benchHost` traces a result to a box; this traces it to a moment in that box's life. Two
   * runs of unchanged app bytes that disagree are either an agent inconsistency or an
   * environment change, and without this the archive cannot tell them apart — which is how a
   * platform change came to be recorded as two apps regressing on 2026-08-22.
   */
  benchBuild?: string;
  /** The browser it drove. Same reason: a live result is only as good as the pair. */
  browserEndpoint?: string;
  /**
   * The digest of the knowledge base the agent was given — `AssayMeta.kb_sha256`.
   *
   * On every section of the run, unlike the headline fields: the KB was in front of the agent
   * for the whole of it, so a per-section assay that omitted it would be claiming it was
   * reached without reference material that was there.
   */
  kbSha256?: string;
  /**
   * What the agent recorded requirement by requirement while it worked.
   *
   * These are the record; the narrative body is the evidence for them. Each one knows its
   * section — the ledger resolved that from the protocol that listed the id — so coverage is
   * computed per section rather than heaped onto the first one.
   */
  requirements?: RecordedRequirement[];
  phases?: RecordedPhase[];
  subjectRef?: string;
  /**
   * The app's version at the audited ref (compose sha + seed digest) — `AssayMeta.subject_sha`.
   * Absent when the store offered none, which reads as "no version to compare".
   */
  subjectSha?: string;
  /** Which store the subject came from — decides the folder every report lands in. */
  origin?: string;
}

/**
 * The repo half of a `repo@ref:path/subject` reference.
 *
 * The heading names the store the report is about, matching the `title` the agent is asked to
 * return. Absent or malformed, it falls back to the store there was when every report came
 * from one — which is what every assay in the archive says.
 */
function repoOf(subjectRef: string | undefined): string {
  const at = (subjectRef ?? '').indexOf('@');
  return at > 0 ? subjectRef!.slice(0, at) : 'Yundera/AppStore';
}

const TIERS: Record<string, Severity> = {
  critical: 'critical',
  major: 'major',
  minor: 'minor',
  none: 'none',
};

/**
 * Did this section actually happen?
 *
 * A section with a phase plan has to have produced a real result for at least one planned
 * phase; otherwise reading `H — Cleanup | pass | nothing was installed` as a completed run is
 * exactly the mistake that turns a bench outage into a verdict about the app. A section with
 * no phase plan — the static checklist — has nothing to gate on and always counts as run.
 *
 * Recorded phases are preferred over phases parsed out of the prose: one is the agent saying
 * so through the ledger, the other is a table in a document.
 */
function sectionRan(
  section: AssaySection,
  recorded: RecordedPhase[],
  narrative: string | null,
  settled: number,
): { ran: boolean; failed: boolean; errored: boolean } {
  if (section.phases.length === 0) {
    // A section with no plan has no sequence to gate on. For a desk section — the static
    // checklist — answering at all is the whole of "it ran", and that is the common case.
    //
    // For a section that needed a **bench or a browser**, the same silence means something
    // else: it was dispatched against live infrastructure and came back with no plan, no
    // requirement and no prose. Reading that as a completed audit is fail-open in the one
    // place the system is meant to fail closed — it turns an outage into a verdict about the
    // app, which invariants 3 and 4 exist to forbid. It also has a shape: a rubric whose
    // frontmatter this build could not read declares its steps and derives none.
    //
    // The test is evidence rather than shape, so a live section that genuinely has no
    // sequence still passes it by recording anything at all.
    if ((section.requires ?? []).length === 0) return { ran: true, failed: false, errored: false };
    const evidence = settled > 0 || recorded.length > 0 || Boolean(narrative);
    return { ran: evidence, failed: false, errored: false };
  }
  const plan = section.phases;
  const mine: { id: string; result: string }[] =
    recorded.length > 0
      ? recorded.map((p) => ({ id: p.phase, result: p.result }))
      : narrative
        ? parsePhases(narrative).map((p) => ({ id: p.code, result: p.result }))
        : [];
  const planned = mine.filter((p) => plan.includes(p.id));
  return {
    ran: planned.some((p) => p.result === 'pass' || p.result === 'fail'),
    failed: planned.some((p) => p.result === 'fail'),
    // A planned phase the agent attempted and could not measure. Distinct from `failed`,
    // which is a statement about the app, and distinct from `!ran`, which is the whole
    // section going unattempted: this is the middle case — the section ran, and part of it
    // is missing. It is the only place the run's `errored` headline can honestly be
    // attributed, and before it existed the headline defaulted onto whichever section came
    // first in protocol order.
    errored: planned.some((p) => p.result === 'errored'),
  };
}

/** What `sectionRan` concluded about one section. */
type SectionStatus = ReturnType<typeof sectionRan>;

/** What every section of one run shares. */
interface RunContext {
  subject: string;
  declared: DeclaredResult;
  tier: Severity;
  sections: AssaySection[];
  primary: AssaySection | undefined;
  /** Every requirement the run recorded, whichever section it belongs to. */
  recorded: RecordedRequirement[];
  /** Whether the primary is itself the section that could not be measured. */
  erroredHere: boolean;
  common: Record<string, unknown>;
  benchFields: Record<string, unknown>;
}

/** One section of the run as it was read: what it recorded, and whether it ran. */
interface SectionReading {
  section: AssaySection;
  isPrimary: boolean;
  status: SectionStatus;
  /** The requirements this section recorded. */
  mine: RecordedRequirement[];
  phases: RecordedPhase[];
  narrative: string | null;
}

/**
 * Which capabilities each section declared, so the bench fields can be stamped on the sections
 * that actually used one. They used to ride `common` onto every section of the run, which was
 * harmless while a run had one bench and nothing claimed a platform — and is misleading the
 * moment a record says which platform it is about.
 */
function usedBench(section: AssaySection): boolean {
  return (section.requires ?? []).includes('bench');
}

/**
 * The verdict one section states: the agent's on the primary, scoped by `scopeVerdict`; the
 * section's own outcome on a later one; none on a section that never ran.
 */
function sectionVerdict(
  status: SectionStatus,
  isPrimary: boolean,
  failedHere: boolean,
  declared: DeclaredResult,
  tier: Severity,
  erroredHere: boolean,
): Verdict | null {
  if (!status.ran) return null;
  if (isPrimary) return scopeVerdict(declared.verdict as Verdict, tier, erroredHere);
  // A failure is a statement about the app and outranks a measurement that was never taken;
  // `errored` then says the section ran but part of it is missing, which is the honest word
  // for a live section whose browser died under it. It used to read `compliant` here, so the
  // run that errored static for a wedged sidecar recorded the *functional* section — the one
  // holding the errored phase — as compliant. The two sections had swapped verdicts.
  if (failedHere) return 'non-compliant';
  return status.errored ? 'errored' : 'compliant';
}

/**
 * Where the run's one score lives, said from both sides: a later section names the primary
 * that carries it, and the primary names every section it covers.
 */
function combinedScoreFields(run: RunContext, isPrimary: boolean) {
  if (!isPrimary) return run.primary ? { combined_score_on: run.primary.id } : {};
  // The other half of `combined_score_on`, and the reason it exists: on the primary,
  // `risk_score` covers the whole run while the `coverage` block further down covers only
  // this section's own items. Two different scopes, one document, and until this field they
  // looked like an arithmetic error — a reader comparing `risk_score: 30` against
  // `coverage.risk: 20` had nothing on the record telling them the missing 10 was the
  // functional section's, counted here by design.
  return run.sections.length > 1 ? { combined_score_of: run.sections.map((s) => s.id) } : {};
}

/** What the section recorded as it went: its own items with their coverage, and its phases. */
function evidenceFields(mine: RecordedRequirement[], phases: RecordedPhase[]) {
  return {
    ...(mine.length > 0 ? { coverage: coverageOf(mine), requirements: mine } : {}),
    ...(phases.length > 0 ? { phases } : {}),
  };
}

/**
 * The declared score and the sum of the declared items should agree. When they do not, the
 * agent's arithmetic and its item list came apart — worth recording, not smoothing. Checked
 * against the whole run's items, which is what it was declared for.
 *
 * What gets recorded is the **computed** number. The declared one is already on the record as
 * `risk_score` — invariant 1 keeps it authoritative — so writing it a second time under a
 * second name (which is what this did until 2026-08-23) emitted two identical values and left
 * the disagreement invisible, in the one field whose entire purpose was to make it visible.
 */
function computedRiskField(recorded: RecordedRequirement[], declaredRisk: number): { risk_score_computed?: number } {
  if (recorded.length === 0) return {};
  const computed = coverageOf(recorded).risk;
  return computed === declaredRisk ? {} : { risk_score_computed: computed };
}

/** The bench, its build and the browser a run used — stamped only on the sections that needed a bench. */
function benchFieldsOf(input: AgentAssayInput): Record<string, unknown> {
  return {
    ...(input.benchHost ? { bench_host: input.benchHost } : {}),
    ...(input.benchBuild ? { bench_build: input.benchBuild } : {}),
    ...(input.browserEndpoint ? { browser: input.browserEndpoint } : {}),
  };
}

/** What every section of the run records alike: where the subject came from, when, and by whom. */
function commonFields(input: AgentAssayInput): Record<string, unknown> {
  return {
    ...(input.origin ? { origin: input.origin } : {}),
    subject_ref: input.subjectRef ?? `Yundera/AppStore@main:Apps/${input.subject}`,
    ...(input.subjectSha ? { subject_sha: input.subjectSha } : {}),
    started_at: input.startedAt,
    finished_at: input.finishedAt,
    ...(input.kbSha256 ? { kb_sha256: input.kbSha256 } : {}),
    produced_by: 'touchstone-runner',
  };
}

/** One section's record. Key order is the file's, so the spreads stay in this order. */
function sectionMeta(run: RunContext, here: SectionReading): AssayMeta {
  const { section, isPrimary, status, mine, phases, narrative } = here;
  const blockedDetail = status.ran || !narrative ? null : blockedReasonDetail(narrative);
  const failedHere = status.failed || mine.some((r) => r.verdict === 'fail');
  return {
    subject: run.subject,
    section: section.id,
    standard: section.standard.name,
    standard_sha256: section.standard.sha256,
    status: status.ran ? 'done' : 'blocked',
    verdict: sectionVerdict(status, isPrimary, failedHere, run.declared, run.tier, run.erroredHere),
    // The headline scores the audit as a whole, so it lands on one section. Attributing
    // it to each would multiply the store's risk by the number of sections.
    top_severity: isPrimary ? run.tier : 'none',
    risk_score: isPrimary ? run.declared.risk_score : 0,
    blocked_reason: status.ran ? null : 'bench_unavailable',
    ...combinedScoreFields(run, isPrimary),
    ...(blockedDetail ? { blocked_detail: blockedDetail } : {}),
    ...run.common,
    ...(usedBench(section) ? run.benchFields : {}),
    // **After `...common`, deliberately.** That spread lands last, so a key written earlier
    // in this literal is silently overwritten by it — and `target` is per section, not per
    // run: one run can carry a target-scoped section and a target-less one together.
    ...(section.target ? { target: section.target } : {}),
    ...evidenceFields(mine, phases),
    ...(isPrimary ? computedRiskField(run.recorded, run.declared.risk_score) : {}),
  } as unknown as AssayMeta;
}

/**
 * Build the assay files for one completed run: one per section that ran, plus one per section
 * that could not be attempted.
 *
 * The verdict of the run is the agent's, under contract, and lands on the first section. A
 * later section states its own outcome from what it recorded — a fail in any of its
 * requirements or planned phases is non-compliant — and a section whose phases never produced
 * a real result is `blocked` rather than `done`.
 */
export function assaysFromAgentReport(input: AgentAssayInput): { meta: AssayMeta; body: string }[] {
  const { subject, declared, sections } = input;
  const shape = shapeReport(
    declared.report_markdown,
    sections.map((s) => ({ id: s.id, headings: s.headings })),
  );
  const primary = sections[0];
  const recorded = input.requirements ?? [];
  const recordedPhases = input.phases ?? [];

  const provenance =
    `> Produced by Touchstone at ${input.finishedAt}` +
    (input.benchHost ? ` against ${input.benchHost}` : '') +
    `.\n> The report covers the whole audit; the {leg} section is reproduced below verbatim.\n`;

  /** Requirements and phases belong to their own section; anything unattributed falls to the first. */
  const mineOf = (section: AssaySection): RecordedRequirement[] =>
    recorded.filter((r) => (r.section ?? primary?.id) === section.id);
  const phasesOf = (section: AssaySection): RecordedPhase[] =>
    recordedPhases.filter((p) => (p.section ?? primary?.id) === section.id);

  const readings: SectionReading[] = sections.map((section, i) => {
    const narrative = shape.sections[section.id]?.text ?? null;
    const phases = phasesOf(section);
    const mine = mineOf(section);
    const status = sectionRan(section, phases, narrative, mine.length);
    return { section, isPrimary: i === 0, status, mine, phases, narrative };
  });

  // Whether the *primary* is itself the section that could not be measured, which is what
  // scopes an `errored` headline. An audit reads errored when a mandatory phase could not
  // run; that phase belongs to exactly one section, and the headline is only a statement
  // about the primary when the primary is that section. Everywhere else the primary stands
  // on its own tier and the section that really errored carries the word — see
  // `sectionVerdict`.
  //
  // Reading only the primary's own status is the point. The predicate used to be "did every
  // other section run", which conflated two different worlds: a functional section that never
  // started (browser missing → recorded blocked, static rescued) and one that started and
  // came back with a hole in it (browser wedged mid-run → static wrongly errored). Both are
  // infra, and neither is a statement about the checklist.
  const erroredHere = Boolean(readings[0]?.status.errored);

  const run: RunContext = {
    subject,
    declared,
    tier: TIERS[String(declared.severity).toLowerCase()] ?? 'none',
    sections,
    primary,
    recorded,
    erroredHere,
    benchFields: benchFieldsOf(input),
    common: commonFields(input),
  };

  const out: { meta: AssayMeta; body: string }[] = readings.map((here) => ({
    meta: sectionMeta(run, here),
    body: composeBody(
      subject,
      here.section.id,
      shape,
      null,
      declared.report_markdown,
      provenance.replace('{leg}', here.section.id),
      here.section.name,
      repoOf(input.subjectRef),
    ),
  }));

  for (const skipped of input.blocked ?? []) {
    out.push(
      blockedSectionAssay({
        subject,
        ...(input.origin ? { origin: input.origin } : {}),
        section: skipped.section,
        reason: skipped.reason,
        startedAt: input.startedAt,
        finishedAt: input.finishedAt,
        ...(input.subjectRef ? { subjectRef: input.subjectRef } : {}),
        ...(input.subjectSha ? { subjectSha: input.subjectSha } : {}),
        ...(primary ? { scoredOn: primary.id } : {}),
      }),
    );
  }

  return out;
}
