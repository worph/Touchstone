/**
 * The runner — rows D1–D5 and E1, and the thing that makes Touchstone able to audit an app
 * rather than only decide which one to audit.
 *
 * One job in, one assay file per section of the protocol out, and a `SchedulerOutcome` back
 * so the scheduler knows what it cost. The shape is n8n's, node for node:
 *
 *   Build prompt → Call Claude Code → Extract → busy? → Wait → retry once → record
 *
 * **Three rules it exists to keep, all of them the reason the old system hurt:**
 *
 * 1. **A busy agent costs nothing.** `AppStore PR Review` stays in n8n on the same endpoint,
 *    so a 409 is routine and is never the subject's fault. It retries once after a wait, and
 *    if it is still busy the subject goes back to the queue untouched — no try, no last-run.
 * 2. **A dead bench is not a verdict.** A section whose prerequisites are missing is not
 *    attempted and is written `blocked`, never `errored`, and never narrows the rest of the
 *    run. What each section needs is declared by its protocol file (`requires:`), which is
 *    what replaced the old `depth: static | full` — there is no such thing as a partial run
 *    any more, only sections that could run and sections that could not.
 * 3. **The agent's declaration is authoritative.** The runner consumes the JSON contract and
 *    parses no markdown for its verdict, tier or score — principle 3.
 *
 * It ships **disabled** (`runner.enabled: false`). Validation is a single hand-run assay via
 * `POST /assays`, never a loop: two systems auditing the same app contend for one agent.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { splitSubjectKey, type SubjectKey } from '../../shared/subject.js';
import type { AssayMeta, Section } from '../../shared/types.js';
import type { LastRun, RunLive, RunOutcome } from '../../shared/activity.js';
import { assaysFromAgentReport, blockedSectionAssay, type AssaySection } from '../domain/assay.js';
import { assayFromScript } from '../domain/scripted.js';
import type { ReportIndex } from '../store/index.js';
import { recordFor, writeReport } from '../store/reports.js';
import { subjectRefOf, type OriginEntry } from '../store/config.js';
import type { AlertStore } from '../services/alerts.js';
import { DEFAULT_TARGET } from '../../shared/target.js';
import type { Targets } from '../services/bench.js';
import type { PortProber } from '../services/ports.js';
import type { Lease, Leases } from '../services/leases.js';
import { sectionsOf, type ExecutorRef, type ProtocolSection, type ProtocolStore } from '../store/protocols.js';
import type { KbStore } from '../store/kb.js';
import type { RevisionStore } from '../store/revisions.js';
import { coverageOf, type RunLedger, type RunState } from '../services/ledger.js';
import type { EventLog } from '../services/events.js';
import { liveWorld, resolveCapabilities } from './capabilities.js';
import { callAgent, type AgentOptions, type AgentOutcome } from './agent.js';
import { runScript, type ScriptRun } from './exec.js';
import { buildPrompt } from './prompt.js';

export { buildPrompt } from './prompt.js';
export { callAgent, classify, extractText, type AgentReport } from './agent.js';
export { runScript, parseOutput, type ScriptOutput, type ScriptRun } from './exec.js';

/**
 * The sections a run covers: its scope, or all of them.
 *
 * Order is the protocol's throughout — `sectionsOf()` sorted it, and `capabilities.ts` reads
 * `blocked[0]` as "the earliest-ordered blocked section". Filtering preserves that; picking
 * them out in the scope's own order would not.
 */
function scopedTo<T extends { id: string; target?: string }>(
  sections: readonly T[],
  scope: string[] | undefined,
  target?: string,
): T[] {
  if (scope) {
    const want = new Set(scope);
    return sections.filter((s) => want.has(s.id));
  }
  // No scope: every section, filtered to the run's platform. A trial has no line and so no
  // scope, and without this filter it would try to audit *both* platforms in one call — two
  // bench capabilities in a run that can hold one lease, which is the wrong-stack verdict this
  // whole arrangement exists to prevent.
  //
  // A target-less section (`static`, `currency`) belongs to every run: its verdict does not
  // depend on the platform, so whichever run is going may as well establish it.
  return sections.filter((s) => !s.target || s.target === (target ?? DEFAULT_TARGET));
}

/** The protocol as one run reads it: the orchestrator's text and the sections it composes. */
type RunPlan = { orchestrator?: string; sections: ProtocolSection[] };

/** What every assay of one run carries: the app, where it came from, which version, and when. */
type Attempt = { appName: string; origin?: string; subjectRef: string; subjectSha?: string; startedAt: string };

export interface RunnerJob {
  /**
   * Identity, `<origin>~<name>`. The runner splits it: the origin decides which store the
   * subject is fetched from and which folder its report lands in, and the bare name is what
   * the prompt and the report call the app.
   *
   * For a trial the origin half is the trial's slug, so the whole path machinery works
   * unchanged and the reports land under `data/trials/<slug>/<Subject>/`.
   */
  subject: SubjectKey;
  try_n: number;
  /**
   * The sections this run covers, when the scheduler scoped it to one line.
   *
   * Absent means every section the protocol declares — a trial, a hand-run audit, and any
   * installation whose protocol directory could not be read. A section **in** scope that
   * cannot run is still written `blocked` (invariants 2 and 14); a section **outside** it is
   * not written at all, and that is the difference from `depth`: the other line has its own
   * record on its own cadence rather than a hole where an answer should be.
   */
  scope?: string[];
  /**
   * Which platform this run is about.
   *
   * The scheduler derives it from the line it picked. A **trial** has no subject row and so no
   * line to infer one from, which is why it may name one: a trial of a FOSS change should be
   * audited on FOSS. Absent means the default target, which is what every run was before
   * platforms existed.
   */
  target?: string;
  /**
   * The (bench, browser) pair the scheduler reserved for this run when it dispatched it.
   *
   * Reserved **at the tick**, not here, because `execute()` awaits a revision sweep and a
   * protocol read before it reaches the capability check — and a tick that ran in that gap
   * would see the same resources free and dispatch a second run onto them. The runner releases
   * it when the run ends, however it ends. Absent (a test, a caller with no scheduler), the
   * runner reserves for itself at the moment it resolves capabilities.
   */
  lease?: Lease;
  /**
   * Present, this is a **trial**: the same run written where the report index does not look.
   *
   * It overrides the store's repo and ref, redirects the write root, and skips the index
   * upsert. All three travel together — redirecting only the root would write into
   * `data/trials` *and* upsert into the main index, at which point `server/index.ts`'s
   * `archived: () => store.subjects()` would make every trial a schedulable subject.
   */
  trial?: {
    /**
     * The **rubric anchor**, never a place a byte came from.
     *
     * `static.md` resolves the asset rule against `<repo>@main` and reads that repo's
     * `CONTRIBUTING.md` as the definition of every checklist item, so a run carrying no repo
     * would throw a false Major on every asset URL and apply a rubric whose terms it could not
     * look up. The ref is `main` for the same reason and is not a field: a trial audits an
     * archive, not a branch, and `prompt.ts` rebinds the asset rule for any other value —
     * which is right for a store pinned to a branch and wrong for a working copy.
     */
    repo: string;
    apps_path: string;
    root: string;
    /**
     * The app's files, read out of the store archive this trial audits.
     *
     * Always present: a trial resolves to a store zip before it reaches here, whatever the
     * caller named, and that zip is where these come from. It is also where `store_url` points,
     * so the bytes judged and the bytes installed are the same by construction rather than by
     * the hand-written compose assertion `functional.md` v6 had to add.
     */
    source: { files: string[]; compose: string; rationale?: string | null };
    /**
     * Where a bench fetches this trial's own copy of that archive.
     *
     * Absent only when `trials.public_base_url` is unset — Touchstone cannot serve a store it
     * has no external address for, and the functional section then records
     * `store_url_unconfigured`. That is the one remaining reason a trial is not a full audit,
     * and it is a fact about this box's configuration rather than about trials.
     */
    store_url?: string;
  };
}

/** What the scheduler needs back. Mirrors `scheduler/record.ts`'s `Outcome`. */
/**
 * Re-exported rather than declared: the shape crosses the wire on `/assays/current`, so it
 * is defined once in `shared/` and both sides compile against that one definition.
 */
export type { RunOutcome };

export interface RunnerOptions {
  /**
   * Where to dump the agent's answer when it cannot be parsed.
   *
   * 800 characters in a log line is enough to see *that* the answer was wrong and never
   * enough to see *why* — a truncated report and a malformed one look identical at that
   * length. One file, overwritten each time, so it never grows.
   */
  dumpDir?: string;
  /** False means refuse every job and say so. The default, until reviewed. */
  enabled: boolean;
  /**
   * How long a section's script may take before it is stopped.
   *
   * A script that hangs does not fail one section — it holds that run's bench and browser,
   * and so that platform's line, behind itself. Generous, because a check with fifty images to resolve is
   * doing fifty round-trips, and still bounded.
   */
  scriptTimeoutMs?: number;
  reportsRoot: string;
  /**
   * The stores, by id — where a subject's repo, ref and apps path come from.
   *
   * Absent, or missing the job's origin, the runner falls back to the Yundera store's values,
   * which is what every assay written before origins existed was judged against.
   */
  origins?: OriginEntry[];
  /**
   * Whether a store can be read right now — `SubjectRegistry.reachable`.
   *
   * Asked before anything is dispatched. A store we have never reached is an **infra**
   * condition, and invariant 3 says an infra condition may not cost the subject a retry: a
   * subject still in the backlog from a last-known list, audited against a dead source, would
   * error, burn a try, and after three ticks park an app that has nothing wrong with it.
   */
  storeReachable?: (origin: string) => boolean;
  /** Why not, for the blocked report. One clause, never an error object. */
  storeFailure?: (origin: string) => string | undefined;
  /**
   * The version of the subject the store is offering — `SubjectRegistry.versionOf`.
   *
   * A callback rather than the registry itself, exactly as `storeReachable` is: the runner
   * asks a question and is handed an answer, so a test needs no GitHub. Recorded onto every
   * assay of the run so the archive can later say whether a verdict is about the app as it
   * stands. Absent — no registry, a store that offers no compose, a tree fetch that failed —
   * writes nothing, which reads downstream as "no version to compare" and never as "changed".
   */
  subjectVersion?: (key: string) => string | undefined;
  events: EventLog;
  /**
   * The alert set, for the one condition only the runner can see.
   *
   * `services/ports.ts` deliberately raises no alerts and should not start: it probes with
   * `tools/list`, which a Claude Code endpoint answers perfectly well while its session is
   * dead — which is how "Port agent: healthy" sat beside three days of failing audits. The
   * only code that ever learns the session is gone is the one making the call.
   */
  alerts?: AlertStore;
  index?: ReportIndex;
  /**
   * Every platform this installation audits on — `services/bench.ts`'s `Targets`.
   *
   * Was a single `prober` until two platforms existed. The name change is deliberate rather
   * than cosmetic: `liveWorld` spreads these options, so a field left called `prober` would
   * have gone on compiling while supplying no pools at all, and every live section would have
   * been recorded blocked with nothing to say why.
   */
  targets?: Targets;
  /** The agent and browser endpoints, so a section that needs a browser can lease one. */
  ports?: PortProber;
  /**
   * Who holds which bench and browser. Absent, a run reads the unreserved lists as it always
   * did — which is only safe with one run in flight, and is what the tests that predate
   * concurrency rely on.
   */
  leases?: Leases;
  /** The rubric, read fresh per run so an edit takes effect on the next audit, not the next boot. */
  protocols?: ProtocolStore;
  /**
   * The protocol history. Optional, and a run proceeds without it — a box that cannot write
   * its history must still be able to audit (invariant 7).
   */
  revisions?: RevisionStore;
  /**
   * The knowledge base, read fresh per run for the same reason the rubric is: a page edited
   * on the volume is meant to reach the next audit, not the next boot.
   *
   * Absent — and it is absent on any box whose volume has no `kb/` — the prompt is exactly
   * what it was before the KB existed and no assay records a digest.
   */
  kb?: KbStore;
  /** The KB's own history, so a recorded `kb_sha256` resolves to bytes. Same optionality. */
  kbRevisions?: RevisionStore;
  /** Where the agent records requirements as it settles them. Absent = the old blob-only path. */
  ledger?: RunLedger;
  /** How the agent reaches this app's MCP surface. Named in the prompt. */
  callbackUrl?: string;
  agent?: AgentOptions;
  /** How long to wait before the one retry. n8n waits ten minutes. */
  busyBackoffMs?: number;
  /** Injected in tests so the backoff does not actually take ten minutes. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

const DEFAULT_BACKOFF_MS = 10 * 60_000;

/** What the UI needs to show the runs in progress, and what became of the last one. */
export interface RunnerStatus {
  /** Every run in flight, oldest first. One per (subject, platform) at most. */
  runs: RunLive[];
  last: LastRun | null;
}

/**
 * A run's identity while it is in flight: one subject on one platform.
 *
 * Two runs of the same app on two platforms are legitimate and concurrent — they use different
 * benches and say different things — while two of the same app on the same platform would be
 * one audit twice, and the second would contend for its own report files.
 */
export function runIdOf(subject: string, target: string | undefined): string {
  return `${subject}@${target ?? DEFAULT_TARGET}`;
}

/** What a run started now would cover. See `Runner.forecast()`. */
export interface Forecast {
  /** Section ids that would be attempted, in protocol order. */
  run: Section[];
  /** Those that would be recorded blocked, with the archive's own reason codes. */
  blocked: { section: Section; reason: string }[];
  /** No protocol on disk: the run would stop without writing anything. Not "nothing runs". */
  noProtocol?: boolean;
}

export class Runner {
  private readonly opts: RunnerOptions;
  private readonly live = new Map<string, RunLive>();
  private previous: RunnerStatus['last'] = null;
  /** Set when someone switched the runner on or off at runtime. Absent, the config stands. */
  private enabledOverride?: boolean;
  private backoffOverrideMs?: number;

  constructor(opts: RunnerOptions) {
    this.opts = opts;
  }

  get enabled(): boolean {
    return this.enabledOverride ?? this.opts.enabled;
  }

  /** What `config.yaml` asked for, which is what a fresh boot falls back to. */
  get enabledDefault(): boolean {
    return this.opts.enabled;
  }

  /**
   * Switch the runner on or off while the process is up — `domain/controls.ts`.
   *
   * It gates hand-run assays as well as the loop's, which is why it is a separate switch
   * from `scheduler.armed` and why turning it off does not stop the audit in flight: the
   * flag is read when a job arrives, so a run already dispatched finishes and records. The
   * override is not persisted here; `ControlStore` owns the file and the composition root
   * re-applies it after boot.
   */
  setEnabled(enabled: boolean): void {
    this.enabledOverride = enabled;
  }

  /** Forget the override, back to what the config file says. */
  clearEnabled(): void {
    this.enabledOverride = undefined;
  }

  /** Minutes waited before the single retry when the agent answered 409. */
  get busyBackoffMin(): number {
    return (this.backoffOverrideMs ?? this.opts.busyBackoffMs ?? DEFAULT_BACKOFF_MS) / 60_000;
  }

  get busyBackoffMinDefault(): number {
    return (this.opts.busyBackoffMs ?? DEFAULT_BACKOFF_MS) / 60_000;
  }

  setBusyBackoffMin(minutes: number): void {
    this.backoffOverrideMs = minutes * 60_000;
  }

  clearBusyBackoff(): void {
    this.backoffOverrideMs = undefined;
  }

  /** How many runs are in flight, on every platform together. */
  get active(): number {
    return this.live.size;
  }

  /** Whether this subject is being audited on this platform right now. */
  isRunning(subject: string, target?: string): boolean {
    return this.live.has(runIdOf(subject, target));
  }

  /**
   * Add to what `status()` says about one run already in flight.
   *
   * The bench, the browser and the set of sections are all resolved inside `execute`, after
   * the run is announced. Without this the UI would spend the whole audit describing the job
   * as it was requested rather than as it is being run.
   */
  private note(id: string, patch: Partial<RunLive>): void {
    const run = this.live.get(id);
    if (run) this.live.set(id, { ...run, ...patch });
  }

  /**
   * What is happening, for a page that has to show a six-minute operation honestly.
   *
   * `last` survives the run so a browser that polls a second too late still finds out what
   * happened, rather than seeing "nothing running" and having to guess.
   */
  status(): RunnerStatus {
    return { runs: [...this.live.values()], last: this.previous };
  }

  /**
   * What a run started now would be made of — the answer `run_assay` gives the operator.
   *
   * A method on `Runner` rather than something the chat assembles from `ctx.prober` and
   * `ctx.protocols`: those happen to be the same instances the runner holds today, but
   * `ChatToolContext` takes them as four independent optional fields, so a free function could
   * describe a world the run will not use and nothing would notice. Reading `this.opts` makes
   * "the same collaborators" true by construction.
   *
   * **A forecast, not a promise.** `execute()` resolves capabilities again at dispatch, after
   * its own `plan()` — deliberately, because an operator's protocol edit must reach the next
   * audit — so the answer here can be overtaken. The wording it feeds says so.
   *
   * Four things it must not do, each of which the extraction made easy to get wrong:
   *
   * - **No `revisions.sweep()`.** `execute()` sweeps before reading the protocol. A read that
   *   appended revision rows as a side effect would write an `observed` entry into the history
   *   every time somebody asked a question, which is precisely the corruption the history
   *   exists to make impossible.
   * - **No lease in the answer.** `benchHost` and `browserEndpoint` are internal addresses,
   *   and this reply is reachable from `routes/mcp-admin.ts`, which authenticates nobody.
   * - **No events, no `note()`.** It is a read.
   * - **Section ids only** — no rubric bodies crossing into a chat turn.
   */
  async forecast(job?: Pick<RunnerJob, 'trial' | 'scope' | 'target'>): Promise<Forecast> {
    const plan = await this.plan();
    if (!plan || plan.sections.length === 0) return { run: [], blocked: [], noProtocol: true };
    const { run, blocked } = resolveCapabilities(
      scopedTo(plan.sections, job?.scope, job?.target),
      liveWorld({
        ...this.opts,
        ...(job?.target ? { target: job.target } : {}),
        ...(job?.trial ? { trial: job.trial } : {}),
      }),
    );
    return {
      run: run.map((s) => s.id as Section),
      blocked: blocked.map((b) => ({ section: b.section.id as Section, reason: b.reason })),
    };
  }

  async run(job: RunnerJob): Promise<RunOutcome> {
    // Whatever happens below — refused, blocked, thrown — the pair the scheduler reserved is
    // handed back. A lease leaked on an early return would quietly shrink capacity by one run
    // until the next restart, which reads on the Automation page as a line that is simply slow.
    let selfLease: string | undefined;
    try {
      if (!this.enabled) {
        return { kind: 'blocked', reason: 'runner_disabled' };
      }
      const id = runIdOf(job.subject, job.target);
      if (this.live.has(id)) {
        // The same app on the same platform twice would be one audit run twice, contending for
        // its own report files. Two platforms, or two apps, are what concurrency is for.
        return { kind: 'blocked', reason: 'runner_busy' };
      }
      const startedAt = this.now().toISOString();
      this.live.set(id, {
        id,
        subject: job.subject,
        started_at: startedAt,
        target: job.target ?? DEFAULT_TARGET,
      });
      try {
        const outcome = await this.execute(job, id, (leaseId) => {
          selfLease = leaseId;
        });
        const sections = this.live.get(id)?.sections;
        this.previous = {
          subject: job.subject,
          ...(sections ? { sections } : {}),
          target: job.target ?? DEFAULT_TARGET,
          started_at: startedAt,
          finished_at: this.now().toISOString(),
          outcome,
        };
        return outcome;
      } finally {
        this.live.delete(id);
      }
    } finally {
      this.opts.leases?.release(job.lease?.id);
      this.opts.leases?.release(selfLease);
    }
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  /**
   * The store a subject belongs to.
   *
   * Falls back to the Yundera store rather than failing: a subject whose origin has been taken
   * out of `config.yaml` still has reports and can still be asked for by hand, and refusing to
   * audit it would be a worse answer than auditing it against the store it came from.
   */
  private originOf(id: string): OriginEntry {
    return (
      this.opts.origins?.find((o) => o.id === id) ??
      { id, repo: 'Yundera/AppStore', ref: 'main', apps_path: 'Apps' }
    );
  }

  /** The store a job is audited against: a trial's rubric anchor, or the subject's origin. */
  private storeOf(job: RunnerJob, origin: string): OriginEntry {
    return job.trial
      ? { id: origin, repo: job.trial.repo, ref: 'main', apps_path: job.trial.apps_path }
      : this.originOf(origin);
  }

  /** What every assay of this run carries, however it is produced. */
  private attemptOf(job: RunnerJob, store: OriginEntry, startedAt: string): Attempt {
    const { origin, name: appName } = splitSubjectKey(job.subject);
    // Read once, at dispatch, and carried onto every assay of this run: what the audit is
    // about is the version it started against, not whatever the store holds when it ends.
    const subjectSha = this.opts.subjectVersion?.(job.subject);
    return {
      appName,
      ...(origin ? { origin } : {}),
      subjectRef: subjectRefOf(store, appName),
      ...(subjectSha ? { subjectSha } : {}),
      startedAt,
    };
  }

  /**
   * Only the KB pages that bear on what is being audited. `forSections` reads the frontmatter;
   * a run with no live section is given nothing about the dashboard it never opens.
   */
  private async kbFor(sections: ProtocolSection[]): Promise<Awaited<ReturnType<KbStore['forSections']>> | null> {
    return this.opts.kb ? await this.opts.kb.forSections(sections.map((s) => s.id)).catch(() => null) : null;
  }

  private async execute(
    job: RunnerJob,
    runId: string,
    onSelfLease: (leaseId: string) => void,
  ): Promise<RunOutcome> {
    const events = this.opts.events;
    const startedAt = this.now().toISOString();
    const { origin, name: appName } = splitSubjectKey(job.subject);
    const store = this.storeOf(job, origin);
    // A trial's reports go where the index does not look; an assay's go to the archive.
    const reportsRoot = job.trial?.root ?? this.opts.reportsRoot;

    const unreachable = this.storeGate(job, origin, store.repo, appName);
    if (unreachable) return unreachable;

    // ── what this run is made of ─────────────────────────────────────────────────────────
    // Record what is about to judge this run, before reading it. Every assay stamps the
    // sha256 of the protocol that graded it, and this is what guarantees those bytes are in
    // the history to be read back — including when the rubric was last changed by somebody
    // with an editor and a shell rather than by this app.
    //
    // After the store-reachability gate above on purpose: a run blocked by infra should not
    // manufacture a revision row. Awaited, not fired off, or it races the read below.
    await this.opts.revisions?.sweep();
    // The same guarantee for the reference material: a page that changed what an audit
    // concluded has to be readable back, and this is the last moment before it is read.
    await this.opts.kbRevisions?.sweep();

    const scoped = await this.scopedPlan(job);
    if ('kind' in scoped) return scoped;
    const { plan, sections } = scoped;

    // ── what each section needs, and whether we have it ──────────────────────────────────
    // The bench is chosen here, not by the agent: the management board reports an instance
    // Ready while its login gate is broken, so the host handed to the prompt is one whose
    // login we probed ourselves. Rows D7/D8.
    //
    // A capability is probed only if some section asks for it. Nothing leasable does not abort
    // the run and does not narrow it: principle 4 says sections are independent, and returning
    // `blocked` for the whole job made a dead demo pool cost the static verdict as well —
    // the very conflation §2.2 exists to complain about. The sections that can run, run; the
    // rest are *recorded* as blocked.
    // `capabilities.ts` holds the partition itself, so `Runner.forecast()` can tell the chat
    // what a run would cover without a second copy of this decision. Destructured back into
    // the same names the rest of this method already used: the point of the move is that
    // nothing below it changed.
    const own = this.reserveOwnLease(job, sections, runId, appName, onSelfLease);
    if ('kind' in own) return own;

    const {
      run: runSections,
      blocked: skipped,
      lease: { benchHost, benchBuild, browserEndpoint },
    } = this.resolveRun(job, runId, sections, own.lease);

    if (runSections.length === 0) {
      // Every section blocked. There is no audit to run and nothing to say about the subject,
      // so this costs it no try — the same rule that keeps an outage from parking innocent
      // apps, applied to the case where the outage takes out everything at once.
      return { kind: 'blocked', reason: skipped[0]?.reason ?? 'no_section_runnable' };
    }

    // ── who performs each section ────────────────────────────────────────────────────────
    // The second partition, and the reason it is here rather than inside the prompt builder:
    // a scripted section must not reach the agent at all. It is not a rubric, there is nothing
    // for a model to read, and asking one to do arithmetic it is bad at — over a tag list that
    // would crowd the real audit out of the context — is the thing this seam exists to avoid.
    const agentSections = runSections.filter((s) => s.executor.kind === 'agent');
    const scriptSections = runSections.filter((s) => s.executor.kind !== 'agent');
    const attempt = this.attemptOf(job, store, startedAt);

    // Scripts run first, because they take seconds where the agent takes minutes and the run's
    // own state is simpler while nothing is in flight.
    //
    // They are **not** kept when the agent call then fails: a busy agent must restore the
    // subject exactly as it was (invariant 3), and writing a report file on that path would
    // make "nothing happened" observably untrue. The cost is one wasted reading on an agent
    // outage, which is seconds, against a retry minutes later that takes it again.
    const scriptAssays = await this.runScripts(scriptSections, {
      subject: job.subject,
      ...attempt,
      store,
      ...(job.trial?.source?.compose ? { compose: job.trial.source.compose } : {}),
    });

    // Nothing for the agent to do. A protocol of scripted sections only is a legitimate
    // configuration — and without this the run would build a prompt with an empty rubric and
    // ask the agent to audit nothing.
    if (agentSections.length === 0) {
      const blockedAssays = this.blockedAssays(skipped, attempt, this.now().toISOString());
      return this.publish(job, [...scriptAssays, ...blockedAssays], reportsRoot, events);
    }

    const ticket = this.openTicket(job, runId, agentSections);

    // Closed on every way out, not only the one that reads it: a ticket left open by a busy
    // agent or a throw would stay in the ledger until restart and shadow the next run of this
    // subject in `liveFor`. Closing twice is a no-op, so the normal path below keeps its value.
    try {
      const kb = await this.kbFor(agentSections);

      const prompt = this.promptFor({ job, store, appName, plan, agentSections, skipped, kb, ticket, benchHost, browserEndpoint });

      events.log({
        level: 'info',
        code: 'ASSAY_STARTED',
        message: 'An audit has started',
        subject: job.subject,
        detail: {
          subject: job.subject,
          sections: runSections.map((s) => s.id),
          try_n: job.try_n,
          bench: benchHost ?? null,
          browser: browserEndpoint ?? null,
        },
      });

      const outcome = await this.callWithRetry(prompt, job);
      if (!outcome) return { kind: 'agent_busy' };

      // Whatever the agent recorded, however the run ended. Closed before the outcome is
      // examined precisely so a failure keeps what it established.
      const flagged = ticket ? this.opts.ledger?.close(ticket.token) ?? null : null;

      if (!outcome.ok) {
        return this.fail(job, outcome, flagged, { sections: agentSections, skipped, reportsRoot, ...attempt });
      }

      // ── the result ───────────────────────────────────────────────────────────────────────
      const assays = this.agentAssays(outcome.report, {
        origin,
        attempt,
        agentSections,
        skipped,
        held: { benchHost, benchBuild, browserEndpoint },
        kb,
        flagged,
      });

      return this.publish(job, [...assays, ...scriptAssays], reportsRoot, events);
    } finally {
      if (ticket) this.opts.ledger?.close(ticket.token);
    }
  }

  /**
   * Before anything else, and before a try is spent: if the store this subject came from
   * cannot be read, there is nothing to audit *against*. `blocked` restores the subject
   * untouched — no try burned, no finish stamped — which is the whole distinction between
   * "we could not look" and "the app is broken". Null when the run may go on.
   */
  private storeGate(job: RunnerJob, origin: string, repo: string, appName: string): RunOutcome | null {
    if (job.trial || !this.opts.storeReachable || this.opts.storeReachable(origin)) return null;
    const why = this.opts.storeFailure?.(origin);
    this.opts.events.log({
      level: 'warn',
      code: 'ASSAY_BLOCKED',
      message: `The ${repo} store could not be read, so ${appName} was not audited`,
      subject: job.subject,
      detail: { subject: job.subject, reason: 'store_unreachable' },
    });
    return { kind: 'blocked', reason: why ? `store_unreachable: ${why}` : 'store_unreachable' };
  }

  /**
   * Which sections can run on what this run holds, said out loud: the live note, and one
   * `ASSAY_DEGRADED` per section that cannot.
   */
  private resolveRun(job: RunnerJob, runId: string, sections: ProtocolSection[], lease: Lease | undefined) {
    const resolved = resolveCapabilities(
      sections,
      liveWorld({
        ...this.opts,
        ...(job.target ? { target: job.target } : {}),
        ...(job.trial ? { trial: job.trial } : {}),
        ...(lease ? { lease } : {}),
      }),
    );
    const {
      run: runSections,
      blocked: skipped,
      lease: { benchHost, benchTarget, browserEndpoint },
    } = resolved;

    this.note(runId, {
      sections: runSections.map((s) => s.id),
      blocked: skipped.map((s) => ({ section: s.section.id, reason: s.reason })),
      degraded_reason: skipped[0]?.reason ?? null,
      bench: benchHost ?? null,
      browser: browserEndpoint ?? null,
      browser_name: lease?.browser?.name ?? null,
      // The platform, not just the host it happened to land on.
      target: benchTarget ?? null,
    });

    for (const { section, reason } of skipped) {
      this.opts.events.log({
        level: 'warn',
        code: 'ASSAY_DEGRADED',
        message: 'An audit skipped one section, because it had nothing to run it on',
        subject: job.subject,
        detail: { subject: job.subject, reason, section: section.id },
      });
    }
    return resolved;
  }

  /** The sections that could not run, each written as a blocked assay of this attempt. */
  private blockedAssays(
    skipped: { section: ProtocolSection; reason: string }[],
    attempt: Attempt,
    finishedAt: string,
  ): { meta: AssayMeta; body: string }[] {
    return skipped.map(({ section, reason }) =>
      blockedSectionAssay({
        subject: attempt.appName,
        ...(attempt.origin ? { origin: attempt.origin } : {}),
        section: this.assaySection(section),
        reason,
        startedAt: attempt.startedAt,
        finishedAt,
        subjectRef: attempt.subjectRef,
        ...(attempt.subjectSha ? { subjectSha: attempt.subjectSha } : {}),
      }),
    );
  }

  /** The agent's report, as one assay per section of the run — the ones it ran and the ones it could not. */
  private agentAssays(
    declared: Extract<AgentOutcome, { ok: true }>['report'],
    run: {
      origin: string;
      attempt: Attempt;
      agentSections: ProtocolSection[];
      skipped: { section: ProtocolSection; reason: string }[];
      held: { benchHost?: string; benchBuild?: string; browserEndpoint?: string };
      kb: Awaited<ReturnType<KbStore['forSections']>> | null;
      flagged: RunState | null;
    },
  ): { meta: AssayMeta; body: string }[] {
    const { attempt, held, kb, flagged } = run;
    const finishedAt = this.now().toISOString();
    return assaysFromAgentReport({
      subject: attempt.appName,
      origin: run.origin,
      subjectRef: attempt.subjectRef,
      ...(attempt.subjectSha ? { subjectSha: attempt.subjectSha } : {}),
      declared,
      // The sections that actually ran, and — recorded rather than dropped — the ones that
      // could not, so a run always produces one file per section and the store can say "not
      // checked" instead of nothing.
      sections: run.agentSections.map((s) => this.assaySection(s)),
      blocked: run.skipped.map(({ section, reason }) => ({ section: this.assaySection(section), reason })),
      startedAt: attempt.startedAt,
      finishedAt,
      ...(held.benchHost ? { benchHost: held.benchHost } : {}),
      ...(held.benchBuild ? { benchBuild: held.benchBuild } : {}),
      ...(held.browserEndpoint ? { browserEndpoint: held.browserEndpoint } : {}),
      ...(kb ? { kbSha256: kb.sha256 } : {}),
      ...(flagged ? { requirements: flagged.requirements, phases: flagged.phases } : {}),
    });
  }

  /**
   * The protocol on disk, narrowed to the sections this run covers — or why there is nothing
   * to audit against.
   */
  private async scopedPlan(job: RunnerJob): Promise<{ plan: RunPlan; sections: ProtocolSection[] } | RunOutcome> {
    // Read per run, not cached: an operator who edits the protocol expects the next audit to
    // use it, and a rubric held in memory since boot is the kind of staleness nobody suspects.
    const plan = await this.plan();
    if (!plan || plan.sections.length === 0) {
      this.opts.events.log({
        level: 'error',
        code: 'PROTOCOL_MISSING',
        message: 'There is no protocol on disk, so there is nothing to audit against',
        detail: { dir: this.opts.protocols?.directory ?? '<unset>' },
      });
      return { kind: 'blocked', reason: 'no_protocol' };
    }

    // The line's scope, applied **before** capabilities are resolved so that
    // `capabilities.ts`'s property 1 stays true of this run: `blocked[0]` has to be the
    // earliest-ordered blocked section *of the run*, and that is what the strip says.
    const sections = scopedTo(plan.sections, job.scope, job.target);
    if (sections.length === 0) {
      // A scope naming nothing the protocol declares. Not an audit of zero sections — that
      // would stamp a finish and read as a completed run — but nothing to do, said out loud.
      this.opts.events.log({
        level: 'error',
        code: 'PROTOCOL_MISSING',
        message: 'The scheduler asked for sections this protocol does not declare',
        detail: { dir: this.opts.protocols?.directory ?? '<unset>', scope: job.scope ?? [] },
      });
      return { kind: 'blocked', reason: 'no_protocol' };
    }
    return { plan, sections };
  }

  /**
   * The pair this run will use. The scheduler normally reserved it at dispatch; a run that
   * arrived without one reserves here. Synchronous on purpose: there is no `await` between the
   * reservation and the capability resolution that follows it, so two such runs cannot both
   * read the same free sidecar.
   */
  private reserveOwnLease(
    job: RunnerJob,
    sections: ProtocolSection[],
    runId: string,
    appName: string,
    onSelfLease: (leaseId: string) => void,
  ): { lease?: Lease } | RunOutcome {
    if (job.lease || !this.opts.leases) return job.lease ? { lease: job.lease } : {};
    const wanted = new Set(sections.flatMap((s) => s.requires));
    const got = this.opts.leases.reserve(
      job.target ?? DEFAULT_TARGET,
      { bench: wanted.has('bench'), browser: wanted.has('browser') },
      runId,
    );
    if (!got.ok) {
      // Busy, not broken: every healthy one is in another run's hands. Free (invariant 3),
      // and not written down — "no bench" would be a false account of a pool that is working.
      this.opts.events.log({
        level: 'info',
        code: 'ASSAY_BLOCKED',
        message: `Every ${got.full} was in use by another audit, so ${appName} will wait for one`,
        subject: job.subject,
        detail: { subject: job.subject, reason: `${got.full}_busy` },
      });
      return { kind: 'blocked', reason: `${got.full}_busy` };
    }
    onSelfLease(got.lease.id);
    return { lease: got.lease };
  }

  /**
   * The ticket. Minted per dispatch, dead when the run ends — see `services/ledger.ts` for
   * why this is not a shared secret.
   */
  private openTicket(job: RunnerJob, runId: string, agentSections: ProtocolSection[]) {
    if (!this.opts.ledger || !this.opts.callbackUrl) return null;
    const canonical = agentSections.flatMap((section) =>
      section.requirements
        .filter((r) => r?.id && r?.text)
        .map((r) => ({
          id: String(r.id),
          text: String(r.text),
          // The section comes from the protocol that listed the id, so the ledger never has to
          // ask the agent which section an item belongs to, or guess it from a heading.
          section: section.id,
          ...(r.requires ? { requires: String(r.requires) } : {}),
        })),
    );
    return this.opts.ledger.open({
      subject: job.subject,
      run: runId,
      sections: agentSections.map((s) => ({
        id: s.id,
        name: s.name,
        phases: s.phases.map((p) => p.id),
      })),
      canonical,
    });
  }

  /** The agent's prompt for this run: the store, the sections it runs, and what it holds. */
  private promptFor(run: {
    job: RunnerJob;
    store: OriginEntry;
    appName: string;
    plan: RunPlan;
    agentSections: ProtocolSection[];
    skipped: { section: ProtocolSection; reason: string }[];
    kb: Awaited<ReturnType<KbStore['forSections']>> | null;
    ticket: { token: string } | null;
    benchHost?: string;
    browserEndpoint?: string;
  }): string {
    const { job, store, plan, kb, ticket, benchHost, browserEndpoint } = run;
    return buildPrompt({
      app_name: run.appName,
      repo: store.repo,
      ref: store.ref,
      apps_path: store.apps_path,
      // A trial always supplies its own bytes; an assay fetches the subject with `gh`.
      ...(job.trial ? { source: job.trial.source } : {}),
      ...(job.trial?.store_url ? { store_url: job.trial.store_url } : {}),
      protocols: {
        ...(plan.orchestrator ? { orchestrator: plan.orchestrator } : {}),
        sections: run.agentSections.map((s) => ({
          id: s.id,
          name: s.name,
          body: s.body,
          phases: s.phases,
          requires: s.requires,
        })),
      },
      ...(kb ? { kb: { index: kb.index, docs: kb.docs.map((d) => ({ file: d.file, title: d.title, body: d.body })) } } : {}),
      skipped: run.skipped.map(({ section, reason }) => ({ id: section.id, name: section.name, reason })),
      ...(ticket && this.opts.callbackUrl
        ? { callback: { url: this.opts.callbackUrl, run_token: ticket.token } }
        : {}),
      ...(benchHost ? { demo_host: benchHost } : {}),
      ...(browserEndpoint ? { browser_endpoint: browserEndpoint } : {}),
    }).prompt;
  }

  /**
   * The agent call, with the one retry of row D5. Null means it was still busy after the
   * retry, and the subject is to be put back exactly as it was.
   */
  private async callWithRetry(prompt: string, job: RunnerJob): Promise<AgentOutcome | null> {
    const events = this.opts.events;
    const agent = {
      ...this.opts.agent,
      usageTag: { kind: job.trial ? ('trial' as const) : ('assay' as const), subject: job.subject },
    };
    const outcome = await callAgent(prompt, agent);
    if (outcome.ok || outcome.error !== 'agent-busy') return outcome;

    const waitMs = this.backoffOverrideMs ?? this.opts.busyBackoffMs ?? DEFAULT_BACKOFF_MS;
    events.log({
      level: 'info',
      code: 'AGENT_BUSY',
      message: 'The agent was busy, so the audit will wait and try once more',
      subject: job.subject,
      detail: { subject: job.subject, waitMs, attempt: 1 },
    });
    await (this.opts.sleep ?? sleep)(waitMs);
    const retried = await callAgent(prompt, agent);
    if (retried.ok || retried.error !== 'agent-busy') return retried;

    // Still busy. The subject is put back exactly as it was — this is the branch that
    // must never burn a try, and the one that parked thirteen innocent apps when the old
    // system got it wrong for a bench instead of an agent.
    events.log({
      level: 'warn',
      code: 'AGENT_BUSY',
      message: 'The agent was still busy after the retry, so the app keeps its place',
      subject: job.subject,
      detail: { subject: job.subject, waitMs, attempt: 2 },
    });
    return null;
  }

  /**
   * Write one run's assays, index them, log the completion and answer the scheduler.
   *
   * Shared by the agent path and the scripts-only path so there is one definition of what
   * finishing means. The headline comes from `assays[0]`, which is the first section in
   * protocol order — a scripted, non-scoring section carries `verdict: null`, so a run made
   * entirely of measurements answers `none` rather than inventing a verdict.
   */
  private async publish(
    job: RunnerJob,
    assays: { meta: AssayMeta; body: string }[],
    reportsRoot: string,
    events: EventLog,
  ): Promise<RunOutcome> {
    // An answer we could use is proof the session is alive. Resolving here rather than from a
    // prober is the same argument as opening there: this is the only place that finds out.
    this.opts.alerts?.resolve('agent.auth', 'The audit agent is answering again');
    this.opts.alerts?.resolve('agent.unavailable', 'The audit agent is reachable again');
    const files: string[] = [];
    for (const assay of assays) {
      const res = await writeReport(reportsRoot, assay.meta, assay.body);
      files.push(res.rel);
      // `recordFor` rather than a second literal: how a record is derived from a file is one
      // definition, shared with `buildIndex`'s scan, so the in-memory record and the one a
      // restart would rebuild cannot drift apart.
      //
      // A trial is deliberately not upserted. This one line is what keeps an unmerged branch
      // from moving a hallmark, entering the backlog, or ageing a subject's freshness.
      if (!job.trial) this.opts.index?.upsert(recordFor(assay.meta, res.rel));
    }

    const blocked = assays.find((a) => a.meta.status === 'blocked');
    const headline = assays[0]?.meta;
    events.log({
      level: 'info',
      code: 'ASSAY_COMPLETED',
      message: blocked
        ? 'An audit finished, but one of its sections could not run'
        : 'An audit finished',
      subject: job.subject,
      detail: {
        subject: job.subject,
        verdict: String(headline?.verdict ?? 'none'),
        risk: headline?.risk_score ?? 0,
        sections: assays.map((a) => a.meta.section),
        blocked: blocked ? String(blocked.meta.blocked_reason ?? 'unknown') : null,
      },
    });

    return {
      kind: 'verdict',
      verdict: String(headline?.verdict ?? 'none'),
      risk: headline?.risk_score ?? 0,
      files,
    };
  }

  /**
   * Perform the sections whose executor is a script, one assay each.
   *
   * Everything a check needs arrives on **stdin**; nothing is interpolated into a command
   * line, because subject names come out of a GitHub directory listing and a directory called
   * `; rm -rf ~` is something a stranger can open a pull request for.
   *
   * `compose` is passed when we already hold the app's own bytes — an upload trial does. When
   * we do not, the coordinates are passed instead and the script fetches for itself, which is
   * what keeps Touchstone from needing to know how any particular store serves a file.
   *
   * A failure here never propagates: the section records blocked, the run carries on, and the
   * subject keeps its place. A check that could take the audit down with it would be a worse
   * deal than not having the check.
   */
  private async runScripts(
    sections: ProtocolSection[],
    ctx: {
      subject: SubjectKey;
      appName: string;
      origin?: string;
      store: OriginEntry;
      subjectRef: string;
      subjectSha?: string;
      startedAt: string;
      compose?: string;
    },
  ): Promise<{ meta: AssayMeta; body: string }[]> {
    const out: { meta: AssayMeta; body: string }[] = [];
    for (const section of sections) {
      const started = this.now().toISOString();
      const file = section.executor.kind === 'script' ? section.executor.file : null;
      // An executor we would not run is recorded, not ignored. Downgrading it to the agent
      // would answer the same question by guesswork and look identical in the archive.
      const ref: ExecutorRef | null = file ? await this.opts.protocols?.executor(file) ?? null : null;

      const run = await this.scriptRunFor(section, ref, ctx);

      const assay = assayFromScript({
        subject: ctx.appName,
        ...(ctx.origin ? { origin: ctx.origin } : {}),
        section: this.assaySection(section),
        executor: ref ?? { file: file ?? '<none>', path: '', sha256: '' },
        run,
        scores: section.scores,
        startedAt: started,
        finishedAt: this.now().toISOString(),
        subjectRef: ctx.subjectRef,
        ...(ctx.subjectSha ? { subjectSha: ctx.subjectSha } : {}),
      });

      if (assay.meta.status === 'blocked') {
        this.opts.events.log({
          level: 'warn',
          code: 'EXECUTOR_FAILED',
          message: 'A scripted check produced no reading, so its section is recorded blocked',
          subject: ctx.subject,
          detail: {
            subject: ctx.subject,
            section: section.id,
            executor: file ?? '<none>',
            reason: String(assay.meta.blocked_reason ?? 'unknown'),
            detail: String(assay.meta.blocked_detail ?? '').slice(0, 400),
          },
        });
      }
      out.push(assay);
    }
    return out;
  }

  /**
   * One section's script run — or, when there is no executor we would run, the `spawn`
   * failure that records why, so both reach `assayFromScript` the same way.
   */
  private async scriptRunFor(
    section: ProtocolSection,
    ref: ExecutorRef | null,
    ctx: { appName: string; origin?: string; store: OriginEntry; subjectRef: string; compose?: string },
  ): Promise<ScriptRun> {
    if (!ref) {
      return {
        ok: false,
        reason: 'spawn',
        detail:
          section.executor.kind === 'invalid'
            ? `\`${section.executor.raw}\` is not a name this app will run — an executor is a \`*.sh\` beside the protocol, with no path`
            : `no such file in the protocol directory`,
        stderr: '',
        ms: 0,
      };
    }
    return runScript({
      path: ref.path,
      input: {
        subject: ctx.appName,
        origin: ctx.origin ?? null,
        section: section.id,
        subject_ref: ctx.subjectRef,
        repo: ctx.store.repo,
        ref: ctx.store.ref,
        apps_path: ctx.store.apps_path,
        compose: ctx.compose ?? null,
        policy: section.policy,
      },
      ...(this.opts.scriptTimeoutMs ? { timeoutMs: this.opts.scriptTimeoutMs } : {}),
    });
  }

  /**
   * The protocol, read fresh: the orchestrator's text and the sections it composes.
   *
   * `null` means there is nothing on disk. That used to be survivable — the prompt fell back
   * to wording that told the agent to fetch the rubric from a wiki — but the rubric lives
   * here now, and there is no wiki to fall back to. A run with no protocol has nothing to
   * judge against and no sections to write, so it stops instead of inventing either.
   */
  private async plan(): Promise<RunPlan | null> {
    if (!this.opts.protocols) return null;
    const all = await this.opts.protocols.list();
    if (all.length === 0) return null;
    const orchestrator = all.find((p) => p.meta.kind === 'orchestrator')?.body;
    return {
      ...(orchestrator ? { orchestrator } : {}),
      sections: sectionsOf(all),
    };
  }

  /**
   * A section, plus the standard that names and versions it — which is the protocol file
   * itself. There is no second file to override it: one that carried its own version could
   * only ever disagree with the rubric it claimed to version, and did (`static-v4.yaml` was
   * still stamping assays v4 after the protocol had been edited to v5).
   */
  private assaySection(section: ProtocolSection): AssaySection {
    return {
      id: section.id,
      name: section.name,
      ...(section.target ? { target: section.target } : {}),
      standard: { name: section.name, sha256: section.sha256 },
      phases: section.phases.map((p) => p.id),
      requires: section.requires,
      headings: section.headings,
    };
  }

  /**
   * The agent's answer, kept where a person can read it.
   *
   * Written for **every** failure class, and to a file named after the class. It used to fire
   * only for `parse-failed`, which left the one class that most needed its evidence with none:
   * an `agent-auth` misclassification in August 2026 survived five days precisely because all
   * that remained of it was 800 characters in `events.jsonl`, and the phrase that had matched
   * sat past the cut. One file per class, so a later parse failure cannot overwrite the auth
   * response somebody is still trying to explain.
   */
  private async dump(job: RunnerJob, outcome: Extract<AgentOutcome, { ok: false }>): Promise<void> {
    if (!this.opts.dumpDir) return;
    try {
      const file = path.join(this.opts.dumpDir, `last-failed-response-${outcome.error}.txt`);
      await fs.mkdir(this.opts.dumpDir, { recursive: true });
      await fs.writeFile(file, `# ${job.subject} · ${this.now().toISOString()}\n\n${outcome.rawText}\n`, 'utf8');
    } catch {
      /* a failed dump must not turn a classified failure into a thrown one */
    }
  }

  /**
   * A failure that is not busy: log it, keep the evidence, and — when the subject is charged
   * for it — leave a record saying we looked.
   *
   * **Charging a try implies writing an attempt record.** That pairing is the rule this
   * function exists to hold. The scheduler keeps two answers to "did we attempt this app?" —
   * `try_n`/`parked_at` in `state/schedule.json`, and `lastAttemptAt` derived from the archive
   * — and until 2026-08-31 a failed run moved the first and not the second. Everything that
   * asks "have we looked since X" reads the second: the re-audit flag, `standardMoved`,
   * `subjectChanged`. So a charged failure left a subject walking toward parking while its
   * flag stayed set for ever and the standard clause never settled. An outcome now either
   * costs nothing and records nothing, or costs a try and leaves a record.
   *
   * `agent-auth` is the free half of that: no try (invariant 3 — nothing about the app is
   * wrong and retrying will not help), and therefore no record either. `agent_busy` never
   * reaches here at all.
   */
  private async fail(
    job: RunnerJob,
    outcome: Extract<AgentOutcome, { ok: false }>,
    flagged: RunState | null,
    attempt: {
      sections: ProtocolSection[];
      skipped: { section: ProtocolSection; reason: string }[];
      reportsRoot: string;
      appName: string;
      origin?: string;
      subjectRef: string;
      subjectSha?: string;
      startedAt: string;
    },
  ): Promise<RunOutcome> {
    void this.dump(job, outcome);
    const isAuth = outcome.error === 'agent-auth';
    const isMissing = outcome.error === 'agent-missing';
    // A run that died at requirement 12 of 16 established twelve facts. Saying so is the
    // difference between "we know nothing" and "we know most of it and the rest is unknown".
    const partial = flagged ? coverageOf(flagged.requirements) : null;
    this.opts.events.log({
      level: 'error',
      code: isAuth ? 'AGENT_UNAUTHENTICATED' : isMissing ? 'AGENT_UNAVAILABLE' : 'ASSAY_FAILED',
      message: isAuth
        ? 'The audit agent is not logged in, so no audit can run'
        : isMissing
          ? 'The audit agent cannot be reached, so no audit can run'
          : 'An audit failed to produce a report',
      subject: job.subject,
      detail: {
        subject: job.subject,
        error: outcome.error,
        // Still trimmed hard. `classify` keeps 20 000 characters and `dump` writes them to a
        // file; `events.jsonl` is append-only and read whole at boot, so it gets the excerpt.
        raw: outcome.rawText.slice(0, 800),
        ...(partial ? { verified: partial.verified, of: partial.applicable } : {}),
      },
    });

    if (isAuth) {
      // The condition, not the run. A dead session stops every audit rather than one, which
      // is what makes it an alert instead of one more error row — and `AlertStore.open`
      // refreshes an open key rather than stacking, so a fourth failure adds no second card.
      this.opts.alerts?.open({
        key: 'agent.auth',
        title: 'The audit agent is not logged in',
        detail: `${job.subject} → the agent's session was rejected`,
        // Only true because `agent-auth` is free in `scheduler/record.ts`. The two shipped
        // together for that reason: a banner promising no app is charged, over code that
        // charged them, is worse than no banner.
        impact:
          'no audit can complete until the agent is logged in again · no app is charged a retry for this and no verdict is reached about one',
      });
      return { kind: 'agent_auth' };
    }

    if (isMissing) {
      // `agent-auth`'s twin: the endpoint answered, and the answer was that there is no agent
      // behind it. Same key the port prober opens, so the two refresh one card.
      this.opts.alerts?.open({
        key: 'agent.unavailable',
        title: 'The audit agent cannot be reached',
        detail: `${job.subject} → ${outcome.rawText.slice(0, 200)}`,
        impact:
          'no audit, trial or chat turn can run until it is back · no app is charged a retry for this and no verdict is reached about one',
      });
      return { kind: 'agent_unavailable' };
    }

    // `AgentFailure` is hyphenated (`agent-error`); `blocked_reason` is underscored, as
    // `bench_unavailable` and `store_unreachable` are. One convention per field.
    await this.recordAttempt(job, outcome.error.replace(/-/g, '_'), attempt);
    return { kind: 'error', reason: outcome.error };
  }

  /**
   * One `blocked` assay per section the run meant to cover, so the archive records that we
   * looked and learned nothing.
   *
   * `blocked` rather than a new status, because it already means exactly this and is already
   * read exactly the right way: `ReportIndex.latest()` filters it out of `lastDoneAt` so the
   * subject's freshness and its hallmark are untouched, while `latestAny()` feeds
   * `lastAttemptAt` so the flag is spent and the standard clause settles. Invariant 4 holds —
   * this is still never a statement about the app, only about what stopped us.
   *
   * A failure to write one must not turn a classified failure into a thrown one; the scheduler
   * has already been told what happened by the return value.
   */
  /**
   * Write the attempt record for a run that never got as far as running — invariant 14.
   *
   * `Scheduler.dispatchFailed` charges the subject a try when a dispatcher throws, and it is
   * right to: a run that died did consume an attempt, and E7 needs a reliably failing app to
   * park rather than stay the stalest row for ever. But it charged **without recording**, and
   * that half is the violation. Everything that asks "have we looked since X" reads the
   * archive — the re-audit request, `standardMoved`, `subjectChanged` — so a charged failure
   * walked the subject toward a park while its request stayed outstanding for ever. Once that
   * request is the head of a queue, the queue stops moving.
   *
   * Assembles the little context `recordAttempt` needs and writes one `blocked` assay per
   * section the run would have covered. Never throws: the caller is already handling a
   * failure, and a second one must not replace the first.
   */
  async recordFailedDispatch(
    subject: SubjectKey,
    reason: string,
    scope?: string[],
    target?: string,
  ): Promise<void> {
    const startedAt = this.now().toISOString();
    try {
      const { origin, name: appName } = splitSubjectKey(subject);
      const store = this.originOf(origin);
      const plan = await this.plan();
      // No protocol means no sections to record against, and nothing sensible to write. The
      // charge stands — something did fail — but there is no record to make.
      if (!plan || plan.sections.length === 0) return;
      // **Scoped**, and that is invariant 14's converse rather than tidiness. Unscoped this
      // writes one blocked assay per section of the *whole* protocol, so a Yundera run that
      // failed to dispatch would stamp a `functional-foss` attempt — silently spending the
      // FOSS line's request and resetting its due-ness, for a run that never touched it.
      const sections = scopedTo(plan.sections, scope, target);
      if (sections.length === 0) return;
      await this.recordAttempt({ subject, try_n: 0 }, reason, {
        sections,
        skipped: [],
        reportsRoot: this.opts.reportsRoot,
        appName,
        origin,
        subjectRef: subjectRefOf(store, appName),
        startedAt,
      });
    } catch (err) {
      this.opts.events.log({
        level: 'warn',
        code: 'ASSAY_FAILED',
        message: 'An attempt record could not be written for a failed dispatch',
        subject,
        detail: {
          subject,
          error: err instanceof Error ? err.message : String(err),
          raw: reason,
        },
      });
    }
  }

  private async recordAttempt(
    job: RunnerJob,
    reason: string,
    attempt: {
      sections: ProtocolSection[];
      skipped: { section: ProtocolSection; reason: string }[];
      reportsRoot: string;
      appName: string;
      origin?: string;
      subjectRef: string;
      subjectSha?: string;
      startedAt: string;
    },
  ): Promise<void> {
    const finishedAt = this.now().toISOString();
    // A section the run never got to keeps its own reason — "no bench" is a truer account of
    // that section than "the agent's answer was unusable", which is only true of the rest.
    const all = [
      ...attempt.sections.map((section) => ({ section, reason })),
      ...attempt.skipped,
    ];
    for (const { section, reason: why } of all) {
      try {
        const assay = blockedSectionAssay({
          subject: attempt.appName,
          ...(attempt.origin ? { origin: attempt.origin } : {}),
          section: this.assaySection(section),
          reason: why,
          startedAt: attempt.startedAt,
          finishedAt,
          subjectRef: attempt.subjectRef,
          ...(attempt.subjectSha ? { subjectSha: attempt.subjectSha } : {}),
        });
        const res = await writeReport(attempt.reportsRoot, assay.meta, assay.body);
        if (!job.trial) this.opts.index?.upsert(recordFor(assay.meta, res.rel));
      } catch (err) {
        this.opts.events.log({
          level: 'warn',
          code: 'ASSAY_FAILED',
          message: 'An attempt record could not be written',
          subject: job.subject,
          detail: {
            subject: job.subject,
            error: err instanceof Error ? err.message : String(err),
            raw: section.id,
          },
        });
      }
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
