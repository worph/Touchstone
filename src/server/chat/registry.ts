/**
 * What the administrator chat is allowed to do.
 *
 * The shape is Newsdesk's: a tool declares a name, a description, a JSON-Schema input and a
 * handler, and the catalogue the model reads is *rendered from this array*. Nothing else
 * describes the tools, so the prompt and the dispatcher cannot drift apart — a tool the model
 * is told about is by construction a tool that exists.
 *
 * Every one is a thin wrapper over something the API already does; the chat is a way of
 * reaching the app by conversation, not a second implementation of it.
 *
 * **Thirteen of the eighteen read, and five act.** (`get_workshop` is the thirteenth, and the
 * workshop's verbs are deliberately not here — see its tool.) The chat began with three tools, two of which
 * described the *live process* — `runner.status()`, the ledger — and that was the wrong half
 * of the app to know about. An audit takes minutes, a turn takes seconds, and `tsx watch`
 * restarts the process on any edit; so by the time the operator asked what came of a run,
 * the only thing the chat could see was gone, and it answered "nothing yet" over an archive
 * holding ten assays. `get_board`, `get_subject`, `get_report`, `get_fix_brief`,
 * `list_activity` and `get_schedule` read what is written down instead — the report
 * frontmatter and body, the log, the backlog — which is durable, is what the pages show, and
 * is what the question was actually about.
 *
 * They are also four depths of the same question, which the descriptions have to keep
 * distinct or the model picks by luck: `get_board` is every app at a glance, `get_subject`
 * one app's hallmark, `get_fix_brief` its findings composed for whoever must fix them, and
 * `get_report` the audit file verbatim — the only one carrying the evidence behind a
 * requirement that *passed*.
 *
 * **There is no tool that writes a verdict, and there will not be one** — the same rule that
 * governs `routes/mcp.ts`. The moment a model can post an outcome, the protocol's gate stops
 * being a gate. `run_assay` starts an audit; what that audit concludes is the runner's to
 * record. Reading more does not weaken that rule: invariant 6 is about writes, and the read
 * surface being thin was never an argument, only an accident of what got built first.
 *
 * **`edit_protocol` is the one tool that changes what a future audit concludes, and it still
 * does not write a verdict.** It rewrites a rubric's prose; the gate stays Touchstone's to
 * compute. Three things keep that from being a distinction on paper. `ProtocolStore.save()`
 * carries the frontmatter over as bytes, so no caller here can mint a section, name an
 * executor or flip `scores:` — invariants 6 and 11 hold by how a save is written rather than
 * by a check in a handler. Every edit is a revision with a required reason, so the archive can
 * still resolve the hash an assay recorded back to text. And it is marked `writes`, so an
 * installation serving this registry over MCP with `read_only` does not serve it at all.
 *
 * **`set_control` is the second of those, and it is about this instance rather than about any
 * app.** It changes the cadence the loop runs at, how stale a result may get, and the two
 * safety switches — the values `domain/controls.ts` lists because something live re-reads
 * them. It is not "the chat can edit `config.yaml`": a setting nothing re-reads is not on
 * that list and cannot be put there from here. A change is written into `config.yaml` (since
 * 2026-10-27; before, it was an override beside it), and every change is an event naming what
 * moved, from what, and by whom. The
 * question it answers used to have no answer at all — asked to make the re-audit window a
 * fortnight, the chat could read the window and then send the operator to a page.
 *
 * **`flag_reaudit` used to be the sixth, and it is gone.** It set a timestamp the scheduler
 * read, and it was separate from `run_assay` on the reasoning that "audit this again" and
 * "audit this now" are different asks: the second took the single agent from whatever else
 * wanted it, so the first had to exist for the operator who merely wanted the app looked at.
 * The request queue made that distinction disappear. `run_assay` writes the same timestamp,
 * and whether it starts now or waits is a fact about the line rather than a choice the caller
 * makes — so two tools would have been two spellings of one request, which is exactly the
 * confusion the queue was built to end. One verb.
 */

import { standardLabel } from '../../shared/standard.js';
import { blockedReasonClause, outcomeClause, type EventLevel, type EventRecord } from '../../shared/activity.js';
import { lineDiff, type Diff } from '../../shared/linediff.js';
import {
  WISH_BUCKETS,
  wishBucket,
  wishStatus,
  type ProposalSummary,
  type WishBucket,
  type WishRow,
  type WorkshopView,
} from '../../shared/workshop.js';
import type { Revision } from '../../shared/standard.js';
import {
  asSubjectKey,
  DEFAULT_ORIGIN,
  subjectName,
  subjectOrigin,
  type SubjectKey,
} from '../../shared/subject.js';
import type { AssayRecord, Section, SubjectState } from '../../shared/types.js';
import { isOperatorOnly, listControls, resetControl, setControl, type ControlPorts } from '../domain/controls.js';
import { buildFixReport } from '../domain/fixreport.js';
import { saveProtocol } from '../domain/protocoledit.js';
import { hallmarks, LEGS, subjectHallmark, subjectNames, type LegState } from '../domain/hallmark.js';
import { readStandards } from '../domain/standards.js';
import { recordsForSubject, type AssayStore } from '../domain/store.js';
import { ambiguousMessage, resolveSubjectKey } from '../domain/subjects.js';
import type { Forecast, Runner } from '../runner/index.js';
import type { Scheduler } from '../scheduler/index.js';
import type { Protocol, ProtocolStore } from '../store/protocols.js';
import type { SubjectRegistry } from '../store/registry.js';
import type { RevisionStore } from '../store/revisions.js';
import { isAppDirName } from '../store/trials.js';
import { ACTIVE_STATES } from '../store/workshop.js';
import { StoreDocError, type StoreDocReader } from '../services/storedoc.js';
import type { RunLedger } from '../services/ledger.js';
import type { AlertStore } from '../services/alerts.js';
import type { EventLog } from '../services/events.js';
import type { PortProber } from '../services/ports.js';
import { rubricOf } from '../../shared/target.js';
import type { Targets } from '../services/bench.js';
import {
  enqueueTrial,
  buildSpec,
  trialIndex,
  trialsReady,
  type TrialRunDeps,
} from '../services/trialrun.js';
import { coverageOf } from '../services/ledger.js';

export interface ChatToolContext {
  runner?: Runner;
  registry?: SubjectRegistry;
  ledger?: RunLedger;
  alerts?: AlertStore;
  ports?: PortProber;
  targets?: Targets;
  /** The archive. Absent means the read tools say so rather than answering emptily. */
  store?: AssayStore;
  events?: EventLog;
  scheduler?: Scheduler;
  /**
   * The conversation this call belongs to, set per turn by `runTurn`.
   *
   * Carried so a run started here can report back into the thread that asked for it. It is
   * not an argument the model supplies and there is no tool that takes one: a turn may only
   * write into its own conversation.
   */
  threadId?: string;
  /** How a started run is actually dispatched — the same path `POST /assays` takes. */
  /**
   * Put one app in the request queue, and say where it landed.
   *
   * Returns rather than fires, since the queue: "started" and "third in line" are different
   * answers and a tool that could not tell them apart would report a run that had not begun.
   */
  startAssay?: (
    job: { subject: SubjectKey },
    opts?: { threadId?: string },
  ) => Promise<{ started: boolean; position?: number }> | { started: boolean; position?: number };
  /**
   * Everything a trial needs — the same bundle `routes/trials.ts` assembles for `POST /trials`.
   *
   * One bundle rather than four fields, because starting a trial is one operation with one set
   * of preconditions, and a tool that could hold three of the four would have to invent an
   * answer for the fourth.
   */
  trials?: TrialRunDeps;
  /** The store repo an origin came from, so a trial can inherit it instead of being told. */
  originRepo?: (origin: string) => string | undefined;
  /**
   * The rubric, readable and — through `domain/protocoledit.ts` — writable.
   *
   * The three of these travel together because a save is all three: replace the prose, record
   * the revision with its reason, log it. A context holding the store but not the history
   * could save a rubric that the archive could never resolve back to text.
   */
  protocols?: ProtocolStore;
  revisions?: RevisionStore;
  /** Reads a file out of a configured store's repo. Not a URL fetcher — see `storedoc.ts`. */
  storedoc?: StoreDocReader;
  /**
   * The instance's own settings — the cadence, the two safety switches, the bench guard.
   *
   * The same bundle `routes/controls.ts` takes, so a cooldown changed by conversation is the
   * same write as one typed on the Automation page: one validator, one event, one file. What
   * it reaches is `domain/controls.ts`'s closed list, which is why this is not "the chat can
   * edit config.yaml" — a value nothing re-reads is not in the list and cannot be put there
   * from here.
   */
  controls?: ControlPorts;
  /**
   * The workshop, **read-only from here**. `get_workshop` reads it; nothing in this registry
   * proposes, submits, discards or clears memory — those open pull requests under a person's
   * GitHub identity, and this registry is also served by an MCP surface that authenticates
   * nobody (docs/auto-app-pr.md §10).
   */
  workshop?: { view(): Promise<WorkshopView> };
}

export interface ChatToolResult {
  text: string;
  /** True when the call could not do what was asked. The row is kept either way. */
  failed?: boolean;
}

export interface ChatTool {
  name: string;
  description: string;
  /**
   * True for the one tool that makes something happen rather than reporting what already did.
   *
   * The chat itself does not read this — a turn may call everything in the registry. It exists
   * because the same registry is served over MCP (`routes/mcp-admin.ts`), where the caller is
   * not necessarily the operator sitting in front of the app, and an installation that wants
   * that surface to be answers-only needs the split to be a property of the tool rather than a
   * list of names kept somewhere else and forgotten when a second write tool is added.
   */
  writes?: boolean;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
  handler: (input: Record<string, unknown>, ctx: ChatToolContext) => Promise<ChatToolResult>;
}

/** `a`, `a and b`, `a, b and c` — a run's sections read as a sentence, not an array. */
function list(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? 'nothing';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function ok(text: string): ChatToolResult {
  return { text };
}

function failed(text: string): ChatToolResult {
  return { text, failed: true };
}

/** Failed requirements quoted inline before the tool points at `get_fix_brief` instead. */
const MAX_FAILED = 8;

/** Backlog rows a turn is shown. Past this it is reading a table, not an answer. */
const QUEUE_ROWS = 10;

const ACTIVITY_LIMIT = 30;
const ACTIVITY_MAX = 200;

const EVENT_LEVELS: EventLevel[] = ['debug', 'info', 'warn', 'error'];

/**
 * Which subject somebody means — the resolution, with no opinion about what a miss means.
 *
 * The archive first, then the registry — because "not in the archive" is not "not a subject":
 * an app that has never been assayed is in the registry and in no report, and it is exactly
 * the one an operator asks about. `routes/index.ts` does the same two passes for the same
 * reason; both call `resolveSubjectKey`, so there is still one matcher.
 *
 * Split from `locate` so the one caller that can *act* on a miss is able to tell the two kinds
 * apart. `unknown` and `ambiguous` are different answers: nothing here knows that name, versus
 * several things do. Every read tool wants a refusal for both, and `open_trial` wants a refusal
 * for the second only — see its handler.
 */
type Resolution =
  | { kind: 'ok'; key: SubjectKey; records: readonly AssayRecord[] }
  | { kind: 'ambiguous'; candidates: readonly string[] }
  | { kind: 'unknown' }
  | { kind: 'no-archive' };

function resolveSubject(ctx: ChatToolContext, raw: string): Resolution {
  const subject = raw.trim();
  const store = ctx.store;

  const inArchive = resolveSubjectKey(subject, store ? subjectNames(store.all()) : []);
  if (inArchive.kind === 'ambiguous') return { kind: 'ambiguous', candidates: inArchive.candidates };
  if (inArchive.kind === 'ok' && store) {
    return { kind: 'ok', key: inArchive.key, records: recordsForSubject(store, inArchive.key) };
  }

  const inRegistry = resolveSubjectKey(subject, ctx.registry?.list() ?? []);
  if (inRegistry.kind === 'ambiguous') return { kind: 'ambiguous', candidates: inRegistry.candidates };
  if (inRegistry.kind === 'ok') return { kind: 'ok', key: inRegistry.key, records: [] };

  return store ? { kind: 'unknown' } : { kind: 'no-archive' };
}

/**
 * The same resolution, for the tools that can only answer *about* a subject that exists.
 *
 * Returns a `ChatToolResult` on failure so a caller can hand it straight back — a refusal the
 * model can act on ("call list_subjects"), not an exception.
 */
function locate(
  ctx: ChatToolContext,
  raw: string,
): { key: SubjectKey; records: readonly AssayRecord[] } | ChatToolResult {
  const subject = raw.trim();
  if (!subject) return failed('That needs an app name.');

  const found = resolveSubject(ctx, subject);
  if (found.kind === 'ok') return { key: found.key, records: found.records };
  if (found.kind === 'ambiguous') {
    return failed(`${ambiguousMessage(subject, found.candidates)}. Call list_subjects to see the ids.`);
  }
  return failed(
    found.kind === 'unknown'
      ? `There is no subject called "${subject}". Call list_subjects to see the names.`
      : `There is no archive wired up, so nothing can be read about "${subject}".`,
  );
}

function oneLine(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/**
 * One section of one subject, as sentences.
 *
 * `blocked` is spelled out as infra rather than as a result, every time — invariant 4. A model
 * shown `functional: blocked` beside `static: non-compliant` will otherwise report two
 * failures, and one of them is not the app's.
 */
function describeSection(id: Section, state: LegState): string[] {
  const current = state.current;
  if (!current) return [`${id}: never assayed.`];

  const meta = current.meta;
  const lines: string[] = [];

  if (meta.status === 'blocked') {
    lines.push(
      `${id}: blocked — ${meta.blocked_reason ?? 'no reason recorded'} (${meta.finished_at}). ` +
        'Infra prevented the assay; nothing was decided about the app.',
    );
  } else if (meta.status === 'running') {
    lines.push(`${id}: an assay started ${meta.started_at} and has no recorded end.`);
  } else {
    lines.push(
      `${id}: ${meta.verdict ?? 'no verdict recorded'}, top severity ${meta.top_severity}, ` +
        `risk ${meta.risk_score} — judged by ${standardLabel(meta)}, finished ${meta.finished_at}.`,
    );
    const cov = meta.coverage;
    if (cov) {
      lines.push(
        `  ${cov.verified} of ${cov.applicable} requirements settled — ` +
          `${cov.passed} passed, ${cov.failed} failed, ${cov.unverified} unverified, ${cov.not_applicable} not applicable.`,
      );
    }
    const failures = (meta.requirements ?? []).filter((r) => r.verdict === 'fail');
    for (const req of failures.slice(0, MAX_FAILED)) {
      lines.push(
        `  ✗ ${req.id}${req.severity ? ` (${req.severity})` : ''}` +
          (req.requirement ? ` — ${oneLine(req.requirement)}` : ''),
      );
    }
    if (failures.length > MAX_FAILED) {
      lines.push(`  …and ${failures.length - MAX_FAILED} more failed — get_fix_brief has all of them.`);
    }
  }

  // A newer blocked or running assay does not retract the verdict the subject still carries.
  if (meta.status !== 'done' && state.hallmark) {
    const stood = state.hallmark.meta;
    lines.push(
      `  The verdict it still carries is ${stood.verdict} (risk ${stood.risk_score}), from ${stood.finished_at}.`,
    );
  }
  lines.push(`  Report: ${current.path}`);
  return lines;
}

/** Every section a subject has a slot for, the two the Overview names first. */
function sectionIds(state: SubjectState): Section[] {
  return Array.from(new Set<Section>([...LEGS, ...(Object.keys(state.sections) as Section[])]));
}

/**
 * The platforms still audited on, for every hallmark a tool composes — the same filter the
 * Store page and the board apply, so the chat cannot report a verdict about a retired target
 * that neither of them shows.
 */
function targetsOf(ctx: ChatToolContext): { targets?: readonly string[] } {
  return ctx.targets ? { targets: ctx.targets.ids } : {};
}

/**
 * One subject as one line, for the board.
 *
 * `describeSection` is the long form and runs to five lines a section; sixty of those is a
 * table nobody reads, which is the thing this tool exists to avoid. What it must **not** trade
 * away is invariant 4: a blocked section is spelled as infra here exactly as it is there, so a
 * model scanning the board cannot read `functional blocked` as a second failure of the app.
 */
/**
 * The rubric in force, when there is a protocol store to ask — `domain/standards.ts`.
 *
 * Never fatal: a board that cannot read the rubric is still a board, it just has nothing to
 * qualify its rows with. The revision log is not consulted, because the caveat only needs
 * each section's current hash.
 */
async function currentStandards(ctx: ChatToolContext) {
  if (!ctx.protocols) return undefined;
  try {
    return (await readStandards(ctx.protocols)).sections;
  } catch {
    return undefined;
  }
}

function boardRow(state: SubjectState): string {
  const cells = sectionIds(state).map((id) => {
    const record = state.sections[id];
    if (!record) return `${id} never assayed`;
    const meta = record.meta;
    if (meta.status === 'blocked') {
      return `${id} blocked (infra: ${meta.blocked_reason ?? 'unrecorded'})`;
    }
    if (meta.status === 'running') return `${id} running`;
    return `${id} ${meta.verdict ?? 'no verdict'}/${meta.top_severity}`;
  });
  const age = state.age_days === null ? 'never assayed' : `${state.age_days}d old`;
  // Said in words rather than left to be inferred: "are these verdicts still current against
  // the rubric?" was the question that could not be answered from this board at all, and a
  // model that cannot see the caveat will confidently report a pass as settled.
  const standard =
    state.standard === 'older'
      ? ' · judged by an older revision of the standard'
      : state.standard === 'unknown'
        ? ' · names no standard revision'
        : '';
  // Kept separate from the standard clause, because they are different claims: one says the
  // rubric moved, the other says the app did. A model told only "out of date" cannot tell an
  // author which of the two happened.
  const version = state.subject_version === 'changed' ? ' · the app has changed in the store since' : '';
  // Said loudest of the three, and first among them, because it is the only one that changes
  // whether the row belongs in an answer at all. The other two qualify a verdict; this one
  // says the app it is about is not in the store any more, so counting it among "the apps
  // that are failing" is counting something nobody can install.
  const gone = state.delisted ? ' · DELISTED: no longer in the store' : '';
  return `${state.label} (${state.origin}) · risk ${state.risk} · ${cells.join(' · ')} · ${age}${gone}${standard}${version}`;
}

/**
 * The one sentence a delisted subject has to carry into every tool that reads about it.
 *
 * Prepended rather than appended: a model that stops reading a long report early must still
 * have seen it, and a report *is* long. Says what to do about it as well as what it is,
 * because "delisted" on its own is a word a model will helpfully interpret, and the
 * interpretation that matters — leave it out of the roll-up — is not the obvious one.
 */
function delistedNote(ctx: ChatToolContext, key: string): string | null {
  if (!ctx.registry?.isDelisted(key)) return null;
  return (
    `NOTE: ${subjectName(key)} is DELISTED — the store no longer offers this app. ` +
    'What follows is a historical record about something nobody can install now. It will ' +
    'never be audited again, so its verdicts cannot improve. Do not count it in a roll-up of ' +
    'what is failing, what needs fixing or what the store\'s conformance is; say it is ' +
    'delisted if you mention it at all.'
  );
}

function describeEvent(event: EventRecord): string {
  return (
    `${event.at} ${event.level} ${event.code}` +
    (event.subject ? ` [${subjectName(event.subject)}${event.section ? `/${event.section}` : ''}]` : '') +
    ` — ${event.message}`
  );
}

/** One line of the protocol menu: what the section is, who performs it, when it last moved. */
function protocolRow(p: Protocol, rev?: Revision): string {
  const bits = [p.meta.kind, p.meta.order === undefined ? null : `order ${p.meta.order}`]
    .filter(Boolean)
    .join(', ');
  const executor = typeof p.meta.executor === 'string' && p.meta.executor.trim() !== '' ? p.meta.executor : 'agent';
  const requires = Array.isArray(p.meta.requires) && p.meta.requires.length > 0 ? ` · needs ${p.meta.requires.join('+')}` : '';
  // `scores: false` is worth saying on the menu rather than leaving to be inferred from the
  // body: a reading is measured and reported but never reaches the hallmark (invariant 12).
  const scores = p.meta.scores === false ? ' · a reading, invisible to the hallmark' : '';
  const changed = rev ? ` · last changed ${rev.at.slice(0, 10)}${rev.message ? `: ${rev.message}` : ' (noticed on disk, no reason given)'}` : '';
  return `${p.meta.id} — ${p.meta.name} · ${bits} · run by ${executor}${requires}${scores} · ${p.bytes} bytes · ${p.sha256.slice(0, 12)}${changed}`;
}

/** Diff lines a tool result carries. Past this the turn is reading a file, not a change. */
const DIFF_LINES = 60;

/**
 * The change, in the shape a person reads a diff in.
 *
 * Handed back so the turn can report what it *actually* wrote rather than what it meant to —
 * the two differ often enough that "saved" alone is not an answer the operator can check.
 */
function renderDiff(diff: Diff): string {
  const out: string[] = [];
  for (const hunk of diff.hunks) {
    out.push(`@@ -${hunk.old_start},${hunk.old_lines} +${hunk.new_start},${hunk.new_lines} @@`);
    for (const line of hunk.lines) {
      out.push(`${line.op === 'add' ? '+' : line.op === 'remove' ? '-' : ' '}${line.text}`);
    }
  }
  if (out.length > DIFF_LINES) {
    return [...out.slice(0, DIFF_LINES), `…and ${out.length - DIFF_LINES} more diff line(s).`].join('\n');
  }
  return out.join('\n');
}

/** One audit in flight, and how far its ledger has got. */
function runningLine(run: ReturnType<Runner['status']>['runs'][number], ledger?: RunLedger): string {
  const live = ledger?.liveFor(run.id);
  const cov = live ? coverageOf(live.requirements) : null;
  return (
    `Running: ${run.subject}${run.target ? ` on ${run.target}` : ''}${run.sections?.length ? ` (${run.sections.join(' + ')})` : ''}, started ${run.started_at}` +
      (cov ? ` — ${cov.verified} of ${cov.applicable} requirements settled so far.` : '.')
  );
}

/**
 * One line per pool. Reported off the demo pool alone, a second platform's outage was
 * invisible to every question the chat can be asked about whether auditing is working.
 */
function poolLines(targets: Targets): string[] {
  const lines: string[] = [];
  for (const pool of targets.health()) {
    if (pool.total === 0) continue;
    const rows = targets.list().filter((b) => b.target === pool.id);
    lines.push(
      `${pool.label} pool: ${pool.leasable} of ${pool.total} usable — ` +
        rows.map((b) => `${b.name} ${b.status}`).join(', ') +
        '.',
      // When it changes, not only what it is. A turn that reports "0 of 2 usable" and
      // stops there leaves the operator with no next step and no time to wait for.
      `${pool.window}.`,
    );
  }
  return lines;
}

/** Why a name the registry does not offer cannot be audited, and what to do instead. */
function notOffered(ctx: ChatToolContext, subject: string): ChatToolResult {
  // A delisted app is absent from `known` on purpose, so without this the refusal
  // would be "no such subject" — which reads as a misspelling and sends the turn
  // hunting for one that does not exist.
  const gone = resolveSubjectKey(subject, ctx.registry?.delisted() ?? []);
  if (gone.kind === 'ok') {
    return failed(
      `${subjectName(gone.key)} is delisted — the store no longer offers it, so there is nothing to fetch and audit. Its existing reports are still readable with get_subject and get_report. Nothing was started.`,
    );
  }
  // Naming the trial route here is the whole point of the sentence. An audit is about
  // an app **the store offers** — that is what makes it a hallmark — so a name the
  // registry does not know is genuinely un-auditable, and a refusal that stopped at
  // "call list_subjects" read as "you misspelled it" and sent the caller looking for a
  // spelling that does not exist. The question behind it is usually the other one:
  // files that are not in a store yet, which is what a trial is for.
  return failed(
    `There is no subject called "${subject}". Call list_subjects to see the names. An audit is only ever of an app a configured store offers; to check files that are not in a store yet — a new app, or a fix you have not pushed — use open_trial and run_trial instead.`,
  );
}

/** Where a request landed in the line; nothing to say when it started at once. */
function queuePlace(placed?: { started: boolean; position?: number }): string {
  if (placed?.started) return '';
  return placed?.position && placed.position > 1
    ? ` It is number ${placed.position} in the queue.`
    : ' It runs as soon as the agent is free.';
}

/**
 * Guarded twice over: a rig may hand the chat a runner without this method, and a
 * forecast that cannot be made must never cost the operator the fact that it was queued.
 */
async function forecastOf(runner: Runner): Promise<Forecast | null> {
  try {
    return (await runner.forecast?.()) ?? null;
  } catch {
    return null;
  }
}

/** The reply to a request, qualified by which sections could run on the world as it stands. */
function forecastReply(
  ctx: ChatToolContext,
  key: SubjectKey,
  verb: string,
  headline: string,
  forecast: Forecast,
): ChatToolResult {
  if (forecast.noProtocol) {
    return ok(
      `${verb} ${subjectName(key)}, but there is no protocol on disk to audit against, so the run will stop without writing anything.`,
    );
  }

  // Every reason names the same condition once, so a run blocked on two things does not
  // read as two outages.
  const why = [...new Set(forecast.blocked.map((b) => blockedReasonClause(b.reason)))].join(' and ');
  // The window of whichever pools are empty — naming the demo pool's countdown while the
  // FOSS line is the one that is held tells the operator to wait for the wrong thing.
  const window = (ctx.targets?.windows() ?? [])
    .filter((p) => p.leasable === 0)
    .map((p) => p.window)
    .join('; ');
  const because = window ? `${why} (${window})` : why;

  if (forecast.run.length === 0) {
    return ok(
      `${verb} ${subjectName(key)}, but on the world as it stands no section could run — ${because}. ` +
        'The request stays in the queue and holds it: nothing behind it starts either, and nothing dispatches until that is fixed. ' +
        'It costs the app neither a try nor its place in the backlog.',
    );
  }
  if (forecast.blocked.length === 0) {
    return ok(`${headline} On the world as it stands, every section would run — ${list(forecast.run)}.`);
  }
  return ok(
    `${headline} On the world as it stands, ${list(forecast.run)} would run and ${list(forecast.blocked.map((b) => b.section))} would be recorded blocked — ${because}. ` +
      `That costs ${subjectName(key)} nothing and is not a statement about the app, but a blocked section is NOT retried automatically: once that is fixed, ask for it again. ` +
      'The runner re-checks at dispatch, so this is a forecast rather than a promise — get_status reports what it settled on.',
  );
}

/**
 * Two archives, and only one of them is *the* archive.
 *
 * A trial's reports live where the report index never looks — that is the whole point of
 * a trial — so reading one means opening its own tree. Without this branch the loop
 * breaks exactly where it matters: you can see *that* your change still fails something
 * and not *why*, which sends you back to the filesystem the tools exist to replace.
 */
async function reportSource(
  ctx: ChatToolContext,
  trial: string,
  subject: string,
): Promise<{ store: AssayStore; key: SubjectKey; records: readonly AssayRecord[] } | ChatToolResult> {
  if (trial) {
    const deps = ctx.trials;
    const row = deps?.trials?.get(trial);
    if (!deps?.trialsRoot || !row) return failed(`There is no trial called "${trial}".`);
    const index = await trialIndex(deps.trialsRoot, row.slug);
    return { store: index, key: asSubjectKey(`${row.slug}~${row.subject}`), records: index.all() };
  }
  const found = locate(ctx, subject);
  if ('text' in found) return found;
  if (!ctx.store) return failed('There is no archive wired up, so no report can be read.');
  return { store: ctx.store, key: found.key, records: found.records };
}

/** The store repo a trial's files are judged as: the one asked for, else the app's own, else the first store. */
function judgedRepo(ctx: ChatToolContext, asked: string, known: SubjectKey | undefined): string {
  // Nominal, and the rubric leans on it: `static.md` requires asset URLs point at
  // `<repo>@main` and reads that repo's CONTRIBUTING.md as the definition of every item.
  // Nothing is fetched from it for the app's own content. The fallback for an app no store
  // has is this installation's first store — the same anchor `rubricRepo` will pick when
  // the trial runs, so the session cannot promise one repo and be judged against another.
  return (
    asked ||
    (known ? ctx.originRepo?.(subjectOrigin(known)) : undefined) ||
    ctx.trials?.origins?.[0]?.repo ||
    ctx.originRepo?.(DEFAULT_ORIGIN) ||
    ''
  );
}

/** One due app: its place, why it is due, and which try this would be. */
function backlogRow(row: Awaited<ReturnType<Scheduler['previewQueue']>>[number]): string {
  return (
    `  ${row.position}. ${subjectName(row.subject)} — ` +
      // `never` already says it; repeating the state as well reads as a stutter.
      (row.days === undefined
        ? 'never audited'
        : `${row.state}, ${row.days} day(s) since its last`) +
      (row.try_n > 1 ? `, try ${row.try_n}` : '') +
      (row.tier === 'changed' && row.days !== undefined ? ' — changed in the store' : '') +
      (row.tier === 'standard' ? ' — only the standard moved (filler)' : '') +
      '.'
  );
}

/** `find`/`replace`: the rubric with one passage rewritten, or why that passage will not do. */
function replacePassage(current: string, input: Record<string, unknown>): string | ChatToolResult {
  const find = String(input.find);
  if (find === '') return failed('`find` is empty. Copy the passage to rewrite out of get_protocol.');
  if (typeof input.replace !== 'string') {
    return failed('`find` needs a `replace` — pass an empty string to delete the passage.');
  }
  const hits = current.split(find).length - 1;
  if (hits === 0) {
    return failed(
      'That passage is not in the protocol as written. Read it with get_protocol and copy the text exactly, whitespace included.',
    );
  }
  if (hits > 1) {
    return failed(`That passage appears ${hits} times, so it does not say which one to change. Include enough surrounding text to make it unique.`);
  }
  return current.replace(find, String(input.replace));
}

/** `body`: the whole rubric rewritten, or why that text cannot stand in for it. */
function replaceBody(current: string, input: Record<string, unknown>): string | ChatToolResult {
  const next = String(input.body);
  if (next.trim() === '') return failed('The protocol body cannot be empty — that would grade every app against nothing.');
  if (next.trimStart().startsWith('---')) {
    // The frontmatter belongs to the file and is carried over as bytes; a body that
    // opens with one is either a paste of the whole file or an attempt to set fields
    // this path deliberately cannot set.
    return failed('Send the prose only — the frontmatter block is the file\'s and is kept as it is.');
  }
  if (next.length * 2 < current.length && input.allow_shrink !== true) {
    return failed(
      `That body is ${next.length} characters against the current ${current.length} — more than half the rubric would be gone. ` +
        'If that is meant, say what is being removed and pass allow_shrink: true.',
    );
  }
  return next;
}

/** The prose an `edit_protocol` call asks for, by whichever of its two shapes was used. */
function editedBody(current: string, input: Record<string, unknown>): string | ChatToolResult {
  const hasAnchor = typeof input.find === 'string';
  const hasBody = typeof input.body === 'string';
  if (hasAnchor && hasBody) {
    return failed('Give either find/replace or body, not both — they are two ways of saying what the new text is.');
  }
  if (hasAnchor) return replacePassage(current, input);
  if (hasBody) return replaceBody(current, input);
  return failed('Nothing to change: give find/replace for one passage, or body for the whole section.');
}

function githubLine(github: WorkshopView['github']): string {
  return `GitHub: ${github.state}${github.login ? ` as ${github.login}` : ''}${github.problems.length ? ` — ${github.problems.join('; ')}` : ''}.`;
}

function quotaLine(v: WorkshopView): string {
  return `Armed: ${v.armed ? 'yes' : 'no'}. Quota: ${v.prs_per_day} a day, ${v.quota.opened_last_24h} opened in the last 24h${v.quota.allowed ? ', a slot is free' : v.quota.next_slot_at ? `, next slot ${v.quota.next_slot_at}` : ''}.`;
}

function proposalLine(p: ProposalSummary): string {
  return `  ${p.id} ${p.kind} ${p.app}: ${p.state}${p.round > 1 ? ` (round ${p.round})` : ''}${p.pr ? ` — PR #${p.pr.number} ${p.pr.url}` : ''}${p.reason ? ` — ${p.reason}` : ''}`;
}

/** How many wishes stand in each bucket — the same count line the Workshop page shows. */
function wishCounts(v: WorkshopView): string {
  const activeWish = new Set(v.proposals.filter((p) => ACTIVE_STATES.includes(p.state) && p.wish_file).map((p) => p.wish_file!));
  const counts = new Map<WishBucket, number>();
  for (const w of v.wishlist) {
    const b = wishBucket(w, activeWish.has(w.file));
    counts.set(b, (counts.get(b) ?? 0) + 1);
  }
  return `Wishlist: ${WISH_BUCKETS.map((b) => `${counts.get(b) ?? 0} ${b.replace('_', ' ')}`).join(', ')}`;
}

function wishLine(w: WishRow): string {
  return `  ${w.file} → ${w.name}${w.problem ? ` — ${w.problem}` : ''}${!w.problem && (w.offered || w.delisted) ? ` — ${wishStatus(w)}` : ''}${w.memory ? ` — last tried ${w.memory.last_attempt_at.slice(0, 10)}: ${w.memory.outcome}${w.memory.reason ? ` (${w.memory.reason})` : ''}` : ''}`;
}

export const CHAT_TOOLS: ChatTool[] = [
  {
    name: 'list_subjects',
    description:
      'The apps Touchstone knows about, from the AppStore registry. Call this when the operator names an app so you use its exact name — "filebrowser" is FileBrowser, and an audit started under the wrong spelling audits nothing. It is the set that can be **audited** (run_assay) and the set that carries hallmarks; it does not bound what can be **trialled**, since open_trial and run_trial audit bytes and will happily name an app no store offers yet.',
    inputSchema: {
      type: 'object',
      properties: {
        contains: { type: 'string', description: 'Optional case-insensitive filter.' },
      },
    },
    handler: async (input, ctx) => {
      const all = ctx.registry?.list() ?? [];
      if (all.length === 0) return failed('The subject registry is empty — it has not been read yet.');
      const needle = String(input.contains ?? '').toLowerCase();
      const match = (name: string) => !needle || name.toLowerCase().includes(needle);
      const hits = all.filter(match);
      /**
       * Delisted apps are listed too, and marked.
       *
       * They are no longer in `list()` — that is also the scheduler's candidate set, and an
       * app the store does not offer is not something to audit. But this tool's job is
       * resolving a name the operator said, and an operator asking about CasaOS by name is
       * owed "it was removed from the store" rather than "no such subject", which reads as a
       * typo and sends the conversation looking for one.
       */
      const gone = (ctx.registry?.delisted() ?? []).filter(match);
      if (hits.length === 0 && gone.length === 0) {
        return failed(`No subject matches "${input.contains}". There are ${all.length} in total.`);
      }
      return ok(
        [
          ...hits,
          ...gone.map((name) => `${name}  [DELISTED — no longer in the store; it cannot be audited]`),
        ].join('\n'),
      );
    },
  },

  {
    name: 'get_board',
    description:
      'Every app and the verdict it currently carries, worst first — one call instead of one per app. Use it to answer "what is failing", "what is worst" or "what has never been audited"; `list_subjects` gives names with no verdicts, and asking `get_subject` sixty times to find the bad ones is the thing this replaces. Each row is a summary: `get_subject` is the detail, `get_fix_brief` the findings, `get_report` the audit itself. A section shown as blocked was prevented by infrastructure and says nothing about that app.',
    inputSchema: { type: 'object', properties: {} },
    handler: async (_input, ctx) => {
      const store = ctx.store;
      if (!store) return failed('There is no archive wired up, so there is nothing to show.');

      // The same composition the Overview and the public board read. A second one here would
      // be a second answer to "what does this app carry", which is the failure a separate
      // surface invites — `routes/public.ts` refuses it for the same reason.
      const rows = hallmarks(store.all(), {
        standards: await currentStandards(ctx),
        ...targetsOf(ctx),
        ...(ctx.registry ? { versions: ctx.registry.versions() } : {}),
        ...(ctx.registry ? { delisted: ctx.registry.delisted() } : {}),
      });
      if (rows.length === 0) {
        return failed('Nothing has been audited yet, so the board is empty. list_subjects has the names.');
      }

      // Counted out of the headline as well as marked on the row. A model handed "72 apps,
      // 20 audited" answers questions about 72 apps, and two of them are no longer on sale —
      // an arithmetic error the per-row mark on its own does not prevent.
      const gone = rows.filter((row) => row.delisted);
      const live = rows.filter((row) => !row.delisted);
      const audited = live.filter((row) => row.age_days !== null).length;
      const lines = [
        `${live.length} app(s) in the store, worst risk first — ${audited} audited, ${live.length - audited} never.`,
        ...(gone.length > 0
          ? [
              `Plus ${gone.length} DELISTED app(s) the store no longer offers — listed below for the record and excluded from those counts. They will never be audited again, so leave them out of any roll-up of what the store carries.`,
            ]
          : []),
        ...rows.map(boardRow),
      ];
      return ok(lines.join('\n'));
    },
  },

  {
    name: 'get_status',
    description:
      'What Touchstone is doing right now: the audit in flight and how far it has got, the last one to finish, open alerts, and whether the agent, the browser and the demo pool are answering. Needs no inference and works when everything else is broken — call it before guessing.',
    inputSchema: { type: 'object', properties: {} },
    handler: async (_input, ctx) => {
      const lines: string[] = [];
      const status = ctx.runner?.status();

      if (!ctx.runner?.enabled) lines.push('The runner is switched off, so no audit can start.');
      if (status && status.runs.length > 0) {
        // One line per run: several go at once, one per free (bench, browser) pair, and the
        // same app may be running on both platforms.
        for (const run of status.runs) lines.push(runningLine(run, ctx.ledger));
      } else {
        lines.push('No audit is running.');
      }

      /**
       * In-memory, and only since this process started: a restart empties it while the
       * archive keeps every assay. So say where it came from and where the durable answer
       * is, or a turn reads "no last run" as "nothing has ever been audited".
       */
      if (status?.last) {
        lines.push(
          `Last finished in this process: ${subjectName(status.last.subject)} at ${status.last.finished_at} — ` +
            `${outcomeClause(status.last.outcome)}.`,
        );
      } else {
        lines.push(
          'Nothing has finished since this process started — which is not the same as nothing having been audited. ' +
            'get_subject reads the archive, and list_activity the log; both survive a restart.',
        );
      }

      // `impact` too, not just the title. `bench.ts` already composes what the condition is
      // stopping and when it lifts; reducing an alert to its title threw that away and left
      // the model to infer the consequence — which is how a turn came to report a dead pool
      // without mentioning that audits still run and cost the app nothing.
      const open = ctx.alerts?.openAlerts() ?? [];
      lines.push(
        open.length === 0
          ? 'No open alerts.'
          : `Open alerts: ${open.map((a) => (a.impact ? `${a.title} — ${a.impact}` : a.title)).join('; ')}.`,
      );

      for (const p of ctx.ports?.list() ?? []) lines.push(`Port ${p.name} (${p.kind}): ${p.status}.`);
      if (ctx.targets) lines.push(...poolLines(ctx.targets));
      return ok(lines.join('\n'));
    },
  },

  {
    name: 'run_assay',
    writes: true,
    description:
      'Ask for one app to be audited. It joins the request queue and runs as soon as the single agent is free — immediately if nothing else is waiting, otherwise behind whatever was asked for first. It returns as soon as the request is QUEUED, never with a verdict: an audit takes minutes, far longer than this conversation will wait, so do not call it twice hoping for one — a second call on the same app changes nothing and does not move it up. Use it for both "audit this now" and "audit this again", which are the same request; the reply says whether it started or where it is in the line. An audit covers every section of the protocol; a section that needs something unavailable — a demo instance, a browser — is not attempted and is recorded as blocked, which never counts against the app. The operator is notified when it finishes. It audits an app **a configured store offers**, and only that: the subject must be one list_subjects gives, because the audit fetches the app from its store. Files that are not in a store — a new app, or a fix nobody has pushed — are a trial, not an audit: see open_trial.',
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'The app name, exactly as list_subjects gives it.' },
      },
      required: ['subject'],
    },
    handler: async (input, ctx) => {
      const subject = String(input.subject ?? '').trim();
      if (!subject) return failed('run_assay needs a subject.');

      const runner = ctx.runner;
      if (!runner) return failed('No runner is wired, so nothing can be audited.');
      if (!runner.enabled) {
        return failed('The runner is switched off — set runner.enabled in config.yaml. Nothing was queued.');
      }
      // A busy agent is no longer a refusal. That was the whole complaint: the tool that meant
      // "now" failed whenever anything else was running, and the tool that always worked
      // looked like it did nothing. There is one verb, and it queues.

      // Resolve against the registry so a near-miss becomes a correction rather than an
      // audit of a name that does not exist. The same matcher the HTTP routes use — one
      // definition, so the chat and the button cannot disagree about what a name means.
      //
      // Note what is deliberately absent: there is no repo or ref parameter here, and there
      // must not be. The model may say *which* subject, never *where it comes from*. That is
      // invariant 6's reasoning one step on — the registry is the one surface a model reaches,
      // and repo+ref is the single input that would turn "audit an app" into "run `gh` against
      // a URL of the model's choosing", with the result treated as data inside an audit prompt.
      const known = ctx.registry?.list() ?? [];
      const resolved = resolveSubjectKey(subject, known);
      if (resolved.kind === 'ambiguous') {
        return failed(
          `${ambiguousMessage(subject, resolved.candidates)}. Call list_subjects to see the ids.`,
        );
      }
      if (known.length > 0 && resolved.kind !== 'ok') return notOffered(ctx, subject);

      const key = resolved.kind === 'ok' ? resolved.key : asSubjectKey(subject);
      // The thread comes from the turn, not from the model — when the audit ends, minutes
      // after this conversation has moved on, it reports back into the conversation that
      // asked for it. Without that the chat has no memory of work it started, and the
      // operator has to ask a second time to find out what it did.
      const placed = await ctx.startAssay?.(
        { subject: key },
        ctx.threadId ? { threadId: ctx.threadId } : undefined,
      );
      const started = placed?.started ?? false;
      const verb = started ? 'Started an audit of' : 'Queued an audit of';
      const place = queuePlace(placed);

      // Forecast *after* the request, deliberately: `execute()` resolves capabilities after
      // its own sweep and protocol read, so a forecast taken here is nearer that moment.
      //
      // There is no longer a busy-check window to protect. The old comment here explained why
      // no `await` could be inserted before the dispatch — "not busy, therefore mine" was true
      // only for a zero-length window — and the queue removed the claim that depended on it:
      // this call no longer asserts that a run began, it reports what the scheduler decided.
      const forecast = await forecastOf(runner);

      const headline = `${verb} ${subjectName(key)}.${place} The operator gets a notification when it finishes.`;
      if (!forecast) return ok(headline);
      return forecastReply(ctx, key, verb, headline, forecast);
    },
  },

  {
    name: 'get_subject',
    description:
      'What the archive says about one app: the hallmark it carries, section by section — verdict, top severity, risk, which standard version judged it, when it finished, and which requirements failed. This reads the **record on disk**, so it answers after a run has ended, after a restart, and about an audit somebody else started. `get_status` is what is happening now; this is what was decided. When the operator asks how an app did, or what came of a run, this is the tool.',
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'The app name, exactly as list_subjects gives it.' },
      },
      required: ['subject'],
    },
    handler: async (input, ctx) => {
      const found = locate(ctx, String(input.subject ?? ''));
      if ('text' in found) return found;

      const { state, legs } = subjectHallmark(found.key, found.records, targetsOf(ctx));
      const lines = [
        ...(delistedNote(ctx, found.key) ? [delistedNote(ctx, found.key)!] : []),
        `${state.label} (${state.origin}) — total risk ${state.risk}, ` +
          (state.age_days === null
            ? 'never assayed.'
            : `most recent assay ${state.age_days} day(s) old.`),
      ];

      // The two the Overview names first, then whatever else the protocol declared — the
      // order a person reading the table would expect, rather than the alphabet.
      const ids = [...LEGS, ...Object.keys(legs).filter((id) => !LEGS.includes(id))].filter(
        (id) => legs[id],
      );
      const known = ids.filter((id) => legs[id]?.current);
      if (known.length === 0) {
        lines.push('It is in the registry and nothing more: no assay of it exists yet.');
        return ok(lines.join('\n'));
      }
      for (const id of ids) lines.push(...describeSection(id, legs[id]!));
      return ok(lines.join('\n'));
    },
  },

  {
    name: 'get_fix_brief',
    description:
      'The findings themselves, composed for whoever has to fix the app: every failed requirement with its severity, the evidence the assay recorded, and the remedy it proposed — or, where it proposed none, the fact that it did not. Markdown, the same document `GET /subjects/:name/fix.md` serves. Call it when the operator asks *why* an app failed or what to do about it; `get_subject` is the summary, this is the detail.',
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'The app name, exactly as list_subjects gives it.' },
      },
      required: ['subject'],
    },
    handler: async (input, ctx) => {
      const found = locate(ctx, String(input.subject ?? ''));
      if ('text' in found) return found;

      const { state } = subjectHallmark(found.key, found.records, targetsOf(ctx));
      const markdown = buildFixReport({
        subject: state.label,
        sections: Object.values(state.sections)
          .filter((rec): rec is NonNullable<typeof rec> => Boolean(rec))
          .map((rec) => ({ meta: rec.meta, path: rec.path })),
      });
      // The route answers 404 here, and for the same reason: an empty brief would read as a
      // clean bill of health, which is the one thing "no assay" does not mean.
      if (!markdown) {
        return failed(
          `There is no assay of ${state.label} to brief anyone on. get_subject says what it does and does not have.`,
        );
      }
      // The note goes above the document rather than inside it — `buildFixReport` composes
      // the same markdown the route serves to a person, and a fact about the store is not
      // part of the brief that is handed to whoever fixes the app.
      const note = delistedNote(ctx, found.key);
      return ok(note ? `${note}\n\n${markdown}` : markdown);
    },
  },

  {
    name: 'get_report',
    description:
      'The audit itself, verbatim — the report file as it sits on disk, frontmatter and all. This is the only tool that carries the evidence behind requirements that **passed**: `get_fix_brief` quotes the failures and lists the passes as bare ids, and the file says why each one passed. Pass `trial` to read a trial\'s own report rather than the archive, which is how you find out *why* a change you just trialled still fails something. Call it when the summary is not enough — checking whether a requirement was judged on the evidence you expect, or reading the prose observations, which live nowhere else. Long: a report runs to hundreds of lines, so prefer `get_subject` or `get_fix_brief` unless you need the whole record.',
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'The app name, exactly as list_subjects gives it.' },
        section: {
          type: 'string',
          description:
            'Which section — static or functional. Defaults to whichever was assayed most recently.',
        },
        trial: {
          type: 'string',
          description:
            'Read a trial\'s own report instead of the archive — the id get_trial gives. Then `subject` is not needed.',
        },
      },
      required: [],
    },
    handler: async (input, ctx) => {
      const wantedTrial = String(input.trial ?? '').trim();
      const source = await reportSource(ctx, wantedTrial, String(input.subject ?? ''));
      if ('text' in source) return source;
      const { store, key, records } = source;

      const { state } = subjectHallmark(key, records, targetsOf(ctx));
      const wanted = String(input.section ?? '').trim().toLowerCase();
      const present = sectionIds(state).filter((id) => state.sections[id]);

      if (present.length === 0) {
        return failed(
          `There is no assay of ${state.label} to read. get_subject says what it does and does not have.`,
        );
      }

      let record: AssayRecord | null | undefined;
      if (wanted) {
        record = present.includes(wanted as Section) ? state.sections[wanted as Section] : undefined;
        if (!record) {
          return failed(
            `${state.label} has no ${wanted} report. It has: ${present.join(', ')}.`,
          );
        }
      } else {
        // Most recently settled wins. `finished_at` is absent on a run that never ended, so
        // fall back to when it started rather than dropping the row.
        const stamp = (rec: AssayRecord) => rec.meta.finished_at ?? rec.meta.started_at ?? '';
        record = present
          .map((id) => state.sections[id]!)
          .reduce((newest, rec) => (stamp(rec) > stamp(newest) ? rec : newest));
      }

      const stored = await store.read(record.path);
      // The index holds frontmatter; the body is read per request. A record whose file has
      // gone is a real state (a hand-deleted archive), and saying so beats an empty answer.
      if (!stored) return failed(`The report file is missing from disk: ${record.path}`);

      // Above the file, never inside it — what comes back is meant to be the bytes on disk,
      // and a note spliced into the frontmatter would be a report that says something the
      // report does not say. A trial has no store row to be delisted from, hence the guard.
      const raw = stored.raw ?? stored.body;
      const note = wantedTrial ? null : delistedNote(ctx, key);
      return ok(note ? `${note}\n\n${raw}` : raw);
    },
  },

  {
    name: 'open_trial',
    writes: true,
    description:
      'Open a place to put an app\'s files so they can be audited **without committing anything**. Returns an upload url and a token; PUT each file to `<upload_url>/<name>`, then call `run_trial`. This is the loop to use when you are fixing an app: change the file, trial it, read the result, change it again — no branch, no push, and nothing that could be served from a stale cache. **Send only what you changed.** The session is laid over the app as its store already has it, so a one-line compose fix is a one-file upload: what you send replaces its counterpart, and every file you leave out — icons, screenshots, `rationale.md`, a `seed/` tree — is inherited unchanged. The one thing an overlay cannot say is that a file was *removed*; audit that as a `store_url` trial of a branch. **An app no store has yet is a normal subject here** — name it and the session opens, which is how a new app is checked before anybody commits it; the name becomes its directory, so it must look like one. There is nothing to inherit in that case, so send the whole directory, assets included, or the missing ones are judged missing. The session expires on its own. Either way it is judged as an app of the store named below, so asset URLs and that store\'s CONTRIBUTING.md are read the way a real audit reads them.',
    inputSchema: {
      type: 'object',
      properties: {
        subject: {
          type: 'string',
          description:
            'The app these files are — as list_subjects gives it for an app that exists, or the directory name a new one will have.',
        },
        repo: {
          type: 'string',
          description:
            'The store repo to judge them as, owner/name. Defaults to the one the app belongs to, or to this installation\'s first store for an app no store has yet.',
        },
      },
      required: ['subject'],
    },
    handler: async (input, ctx) => {
      const uploads = ctx.trials?.uploads;
      if (!uploads) return failed('This installation has no upload sessions configured.');

      const raw = String(input.subject ?? '').trim();
      if (!raw) return failed('That needs an app name.');

      // An unknown name is an answer here, not a refusal. A trial exists to audit files that
      // are not in a store — `buildSpec` already says so where it resolves `compare_to`: "a
      // branch adding a new app has no counterpart, which is a normal PR and not an error" —
      // and refusing to open a session for one made the new-app case, the one this tool's own
      // `repo` argument was written for, the single thing it could not do. Ambiguity is still
      // a refusal: several apps answering to that name means the caller has not said which.
      const found = resolveSubject(ctx, raw);
      if (found.kind === 'ambiguous') {
        return failed(`${ambiguousMessage(raw, found.candidates)}. Call list_subjects to see the ids.`);
      }
      const known = found.kind === 'ok' ? found.key : undefined;
      const name = known ? subjectName(known) : raw;
      // The name reaches the filesystem — `Apps/<name>/` in the zip, `<slug>/<name>/` in the
      // trial's report tree — so a new one is held to the same shape `validateTrial` holds a
      // `store_url` trial's subject to. `UploadStore.create` checks it again at the boundary.
      if (!known && !isAppDirName(name)) {
        return failed(
          `"${raw}" is not an app directory name, and no store offers an app called that. Use the directory name the app has in Apps/ — letters, digits, dot, dash and underscore.`,
        );
      }

      const repo = judgedRepo(ctx, String(input.repo ?? '').trim(), known);
      if (!repo) {
        return failed(
          `No store repo is configured for ${name}, so there is nothing to judge its assets and checklist against. Pass repo as owner/name.`,
        );
      }

      const session = await uploads.create({ subject: name, repo });
      return ok(
        [
          `Upload session ${session.id} is open for ${name}${known ? '' : ' (an app no store offers yet)'}, judged as ${repo}@main.`,
          known
            ? `PUT the files you changed to /api/v1/uploads/${session.token}/<path> — they are laid over the app as ${repo} already has it, so anything you leave out (icons, screenshots, rationale.md, a seed/ tree) is inherited unchanged.`
            : `PUT each file to /api/v1/uploads/${session.token}/<path> — the whole directory, assets included: no store has this app yet, so there is nothing to inherit and a file you leave out is judged missing.`,
          `GET /api/v1/uploads/${session.token} lists what has arrived.`,
          `Then call run_trial with upload ${session.id}. The session lapses at ${session.expires_at}.`,
        ].join('\n'),
      );
    },
  },

  {
    name: 'run_trial',
    writes: true,
    description:
      'Audit a candidate store — either the files in an upload session, or a store zip at a URL (a GitHub branch or tag archive). Returns as soon as the audit has STARTED — it takes minutes, far longer than this conversation will wait, so do not expect a verdict here and do not call it twice hoping for one; call `get_trial` afterwards. The result is written where the report index never looks, so **a trial can never move what an app currently carries** and never enters the backlog. It runs the FULL protocol, static and functional both: Touchstone serves the exact archive it audited and the demo instance installs that, so the bytes judged and the bytes running are the same. The functional half is skipped only when this installation has no external address configured, and the blocked report says so. **The app does not have to exist in any store**: name a directory inside the archive you point at and it is audited, which is how a branch adding a new app is checked. The archive may come from any GitHub repository — a fork, a scratch repo, a branch — because the rubric is anchored to this installation\'s configured store either way, never to whoever owns the URL.',
    inputSchema: {
      type: 'object',
      properties: {
        upload: { type: 'string', description: 'The session id open_trial returned. Use this OR store_url.' },
        store_url: {
          type: 'string',
          description:
            'A store zip to audit instead — e.g. https://github.com/<owner>/<repo>/archive/refs/heads/<branch>.zip . Must be a GitHub archive; anything else is refused.',
        },
        subject: {
          type: 'string',
          description: 'The app inside that store. Required with store_url; taken from the session otherwise.',
        },
        apps_path: { type: 'string', description: 'Where apps live in that store. Defaults to Apps.' },
      },
    },
    handler: async (input, ctx) => {
      const deps = ctx.trials;
      if (!deps) return failed('This installation has no trials configured.');

      const blocked = trialsReady(deps);
      // A busy agent is no longer a refusal — the trial joins the queue. What is left is a
      // feature that is unconfigured or a runner that is switched off, neither of which
      // waiting fixes.
      if (blocked) return failed(blocked.error);

      const at = new Date().toISOString();
      const built = await buildSpec(deps, input, at);
      if (!built.ok) return failed(built.error);

      const record = await enqueueTrial(deps, built.spec, at, built.compare_to);
      const ahead = (deps.trials?.queued() ?? []).findIndex((t) => t.slug === record.slug);
      // Naming what is running is what makes the reply actionable: it says what this waits on.
      const runs = deps.runner?.status().runs ?? [];
      const busy =
        runs.length > 0
          ? ` ${runs.map((r) => `${subjectName(r.subject)}${r.target ? ` (${r.target})` : ''}`).join(', ')} ${runs.length === 1 ? 'is' : 'are'} running now;`
          : '';
      const place =
        ahead > 0
          ? ` There ${ahead === 1 ? 'is 1 request' : `are ${ahead} requests`} ahead of it.`
          : `${busy || ' It'}${busy ? ' it' : ''} starts as soon as a bench and a browser of its platform are free.`;
      return ok(
        `Trial ${record.slug} is queued — ${record.subject} from ${record.source_url}, judged as ${record.repo}@main.${place} It takes minutes once it starts. Call get_trial with that id for the result.`,
      );
    },
  },

  {
    name: 'get_trial',
    description:
      'What a trial found — the verdict on the files that were audited, section by section, and which requirements failed. Call it after `run_trial`; with no id it reads the most recent trial. This is a fact about the files that were submitted and **not** about what the app currently carries in the store: `get_subject` is the app\'s own hallmark, and a trial never changes it.',
    inputSchema: {
      type: 'object',
      properties: {
        trial: { type: 'string', description: 'The trial id. Defaults to the most recent.' },
      },
    },
    handler: async (input, ctx) => {
      const deps = ctx.trials;
      const store = deps?.trials;
      if (!store || !deps?.trialsRoot) return failed('This installation has no trials configured.');

      const wanted = String(input.trial ?? '').trim();
      const record = wanted ? store.get(wanted) : store.list()[0];
      if (!record) {
        return failed(wanted ? `There is no trial called "${wanted}".` : 'No trial has been run yet.');
      }

      const what = record.upload_id
        ? `uploaded files (session ${record.upload_id})`
        : record.source_url;
      const lines = [`Trial ${record.slug} — ${record.subject} from ${what}, started ${record.started_at}.`];

      if (!record.finished_at) {
        lines.push('It has not finished. A trial takes minutes; ask again shortly.');
        return ok(lines.join('\n'));
      }
      if (record.outcome !== 'verdict') {
        lines.push(
          `It did not complete — ${record.error ?? record.outcome}. That is a fact about this run, not about the files.`,
        );
        return ok(lines.join('\n'));
      }

      lines.push(`Finished ${record.finished_at}: ${record.verdict}, risk ${record.risk_score ?? 0}.`);

      // The trial's own reports, from its own tree. Never the archive — that is the whole
      // point of writing them somewhere the index is not handed.
      const index = await trialIndex(deps.trialsRoot, record.slug);
      const key = asSubjectKey(`${record.slug}~${record.subject}`);
      const { legs } = subjectHallmark(key, index.all());
      const ids = Object.keys(legs).filter((id) => legs[id]?.current);
      for (const id of ids) lines.push(...describeSection(id, legs[id]!));

      if (record.compare_to) {
        lines.push(
          `What ${record.subject} currently carries is a separate question — get_subject answers it. This trial did not change it.`,
        );
      }
      return ok(lines.join('\n'));
    },
  },

  {
    name: 'list_activity',
    description:
      'The log of what Touchstone has actually done, oldest first — audits starting and finishing, scheduler ticks, alerts, restarts. It is the only way to see how a run *ended*, including one cut short by a restart, and unlike the live status it survives one. Use it when the operator asks what happened, or when an audit they expected a result from appears to have gone missing.',
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'Only rows about this app. Optional.' },
        level: {
          type: 'string',
          description: 'Least severe level to include: debug, info, warn or error. Defaults to info.',
        },
        limit: { type: 'number', description: `Rows to return, at most ${ACTIVITY_MAX}. Defaults to ${ACTIVITY_LIMIT}.` },
      },
    },
    handler: async (input, ctx) => {
      const log = ctx.events;
      if (!log) return failed('No event log is wired, so there is no record of what happened.');

      const rawLevel = String(input.level ?? '').toLowerCase();
      if (rawLevel && !EVENT_LEVELS.includes(rawLevel as EventLevel)) {
        return failed(`"${input.level}" is not a level. Use one of: ${EVENT_LEVELS.join(', ')}.`);
      }
      const level = (rawLevel || 'info') as EventLevel;

      // A subject filter is matched against the key the log actually writes, so "filebrowser"
      // finds `yundera~FileBrowser` rather than silently matching nothing.
      let subject: string | undefined;
      const asked = String(input.subject ?? '').trim();
      if (asked) {
        const found = locate(ctx, asked);
        if ('text' in found) return found;
        subject = found.key;
      }

      const limit = Math.min(Math.max(Number(input.limit) || ACTIVITY_LIMIT, 1), ACTIVITY_MAX);
      const rows = log
        .query({ level, limit, ...(subject ? { subject } : {}) })
        // `query` answers newest first, for a page that appends at the top. A turn reads it
        // as a story, so hand it back in the order it happened.
        .reverse();

      if (rows.length === 0) {
        return ok(
          subject
            ? `Nothing at ${level} or above about ${subjectName(subject)} is in the log.`
            : `Nothing at ${level} or above is in the log.`,
        );
      }
      return ok(rows.map(describeEvent).join('\n'));
    },
  },

  {
    name: 'get_schedule',
    description:
      'What the automatic loop thinks: whether it is armed, when it next decides, how long a bench rests between jobs, and the backlog in the order it would be worked — by kind: app changed or never audited, retries, the workshop’s own work, stale, then apps only the standard moved under, all after anything somebody asked for. Call it when the operator asks why nothing is running, when an app will next be audited, or what is next.',
    inputSchema: { type: 'object', properties: {} },
    handler: async (_input, ctx) => {
      const scheduler = ctx.scheduler;
      if (!scheduler) return failed('No scheduler is wired, so nothing is being driven automatically.');

      const snap = scheduler.snapshot();
      const lines = [
        snap.armed
          ? 'Automatic mode is on (scheduler.armed in config.yaml).'
          : 'Automatic mode is off (scheduler.armed in config.yaml), so the loop decides every tick and claims nothing.',
      ];
      if (ctx.runner && !ctx.runner.enabled) {
        lines.push('The runner is switched off as well, so nothing would run even if it were armed.');
      }
      if (snap.last_tick) lines.push(`Last decided ${snap.last_tick.at}: ${snap.last_tick.decision.reason}.`);
      if (snap.next_tick_at) lines.push(`Next decision at ${snap.next_tick_at}.`);
      if (snap.cooldown_left_min > 0) {
        lines.push(`Cooling down for another ${snap.cooldown_left_min} minute(s) after the last audit.`);
      } else if (snap.constants.cooldown_min > 0) {
        lines.push(`Each bench rests ${snap.constants.cooldown_min} minute(s) after any job before the next one starts on it.`);
      }

      const queue = await scheduler.previewQueue();
      const eligible = queue.filter((row) => row.position !== undefined);
      if (eligible.length === 0) {
        lines.push('The backlog is empty — nothing is due.');
      } else {
        lines.push(`Backlog, in the order it would be worked (${eligible.length} due of ${queue.length} known):`);
        for (const row of eligible.slice(0, QUEUE_ROWS)) lines.push(backlogRow(row));
        if (eligible.length > QUEUE_ROWS) lines.push(`  …and ${eligible.length - QUEUE_ROWS} more.`);
      }
      return ok(lines.join('\n'));
    },
  },


  {
    name: 'get_protocol',
    description:
      'The rubric itself — the sections an audit is made of and the requirements each one grades. With no id it is the menu: every section, who performs it, and when it last changed. With an id it is that section\'s full text. This is the *standard*, not a result about any app: `get_report` is what one app was measured against it. The bodies run to thousands of words, so name the section you mean rather than reading all of them.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'A section id from the menu — `static`, `functional`, `currency`. Omit for the menu.',
        },
      },
    },
    handler: async (input, ctx) => {
      const protocols = ctx.protocols;
      if (!protocols) return failed('No protocol store is wired, so the rubric cannot be read here.');

      const all = await protocols.list();
      if (all.length === 0) return failed('There are no protocol files, so nothing defines what an audit checks.');

      const log = (await ctx.revisions?.forFiles(all.map((p) => p.file))) ?? [];
      const headOf = (file: string) => log.find((r) => r.file === file);

      const id = String(input.id ?? '').trim();
      if (id === '') {
        return ok(
          [`${all.length} protocol file(s) in ${protocols.directory}:`, ...all.map((p) => protocolRow(p, headOf(p.file)))].join('\n'),
        );
      }

      // `rubricOf`, because a model reading `functional@foss` off a report is holding a *section*
      // id and this tool answers about *files*. Refusing it would tell the model its own
      // evidence does not exist; the bare rubric is the document it meant.
      const found = all.find((p) => p.meta.id === rubricOf(id));
      if (!found) {
        return failed(`There is no protocol called "${id}". These exist: ${all.map((p) => p.meta.id).join(', ')}.`);
      }
      return ok([protocolRow(found, headOf(found.file)), '', found.body].join('\n'));
    },
  },

  {
    name: 'get_store_file',
    description:
      'A file out of the store an app comes from — CONTRIBUTING.md, a template, one app\'s compose — read at the exact ref Touchstone audits against. This is the other half of `get_protocol`: the document the rubric is meant to track, so "is the protocol still current?" is a question you can answer by reading both rather than by inferring from what audits happened to quote. Give a path relative to the top of the repository; a directory path lists what is in it. Only the stores in this instance\'s configuration are readable, at their pinned refs.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative to the top of the repository — `CONTRIBUTING.md`, `Apps/FileBrowser/docker-compose.yml`, or `.` for the root listing.',
        },
        origin: {
          type: 'string',
          description: 'Which store, when more than one is configured. Omit when there is only one.',
        },
      },
      required: ['path'],
    },
    handler: async (input, ctx) => {
      const reader = ctx.storedoc;
      if (!reader) return failed('No store reader is wired, so files cannot be read from the store repository.');
      const origins = ctx.registry?.origins ?? [];
      if (origins.length === 0) return failed('No store is configured, so there is no repository to read from.');

      const wanted = String(input.origin ?? '').trim();
      let origin = origins[0]!;
      if (wanted !== '') {
        const hit = origins.find((o) => o.id === wanted);
        if (!hit) return failed(`There is no store called "${wanted}". These are configured: ${origins.map((o) => o.id).join(', ')}.`);
        origin = hit;
      } else if (origins.length > 1) {
        return failed(`Name the store: ${origins.map((o) => `${o.id} (${o.repo}@${o.ref})`).join(', ')}.`);
      }

      try {
        const doc = await reader.read(origin, String(input.path ?? ''));
        const head = `${origin.repo}@${origin.ref} — ${doc.path === '' ? '/' : doc.path}`;
        if (doc.kind === 'dir') {
          if (doc.entries.length === 0) return ok(`${head}\n\n(empty)`);
          return ok(
            [`${head} — ${doc.entries.length} entries:`, ...doc.entries.map((e) => `  ${e.name}${e.type === 'dir' ? '/' : ''}`)].join('\n'),
          );
        }
        return ok([`${head} — ${doc.bytes} bytes`, '', doc.text].join('\n'));
      } catch (err) {
        return failed(err instanceof StoreDocError ? err.message : `That file could not be read: ${String(err)}`);
      }
    },
  },

  {
    /**
     * The one tool that changes what every *future* audit is judged by.
     *
     * Two shapes, and the anchored one is not a convenience. `functional.md` is 27 KB: a tool
     * that only took a whole body would make "add this point" a re-emission of the entire
     * rubric, and a paragraph dropped on the way back looks exactly like a paragraph somebody
     * meant to delete. `find`/`replace` keeps the change the size of the change.
     *
     * What it cannot do is not enforced here, and that is the point: `ProtocolStore.save()`
     * carries the frontmatter over as bytes, so no caller of this — the chat, or an agent on
     * the admin MCP — can mint a section, name an executor or flip `scores:`. Invariants 6
     * and 11 hold because of how a save is written, not because of a check in this handler.
     */
    name: 'edit_protocol',
    writes: true,
    description:
      'Change a section\'s prose — add a requirement, correct one that has drifted from the store\'s contribution guide, drop one that no longer applies. Prefer `find`/`replace`: `find` must appear exactly once in the current text and only that passage is rewritten, which keeps the change small enough to check. `body` replaces the whole section and is for a genuine rewrite. Always say why in `reason` — it is recorded with the revision and is the one thing a diff cannot tell anybody later. This edits the standard, so it changes what every *future* audit concludes; it does not re-judge anything already audited, and it is not a way to record a verdict.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The section id — `static`, `functional`, `currency`.' },
        reason: { type: 'string', description: 'Why, in a sentence. Recorded with the revision.' },
        find: {
          type: 'string',
          description: 'The exact passage to rewrite, copied from `get_protocol`. Must occur exactly once.',
        },
        replace: { type: 'string', description: 'What that passage becomes. Empty string deletes it.' },
        body: { type: 'string', description: 'The whole section, rewritten. Use only when `find`/`replace` will not do.' },
        allow_shrink: {
          type: 'boolean',
          description: 'Confirms a whole-body rewrite that drops more than half the text. Say what is going before you set it.',
        },
      },
      required: ['id', 'reason'],
    },
    handler: async (input, ctx) => {
      const protocols = ctx.protocols;
      if (!protocols) return failed('No protocol store is wired, so the rubric cannot be edited here.');

      // The rubric, not the section: a model that read `functional@foss` off a report is
      // naming a platform's *section*, and one rubric judges every platform it declares. The
      // save therefore goes to the file — and to both platforms' next audits, which is what
      // editing a shared rubric means.
      const id = rubricOf(String(input.id ?? '').trim());
      const current = await protocols.get(id);
      if (!current) {
        const all = await protocols.list();
        return failed(`There is no protocol called "${id}". These exist: ${all.map((p) => p.meta.id).join(', ')}.`);
      }

      const next = editedBody(current.body, input);
      if (typeof next !== 'string') return next;

      const result = await saveProtocol(
        { protocols, ...(ctx.revisions ? { revisions: ctx.revisions } : {}), ...(ctx.events ? { events: ctx.events } : {}) },
        { id, body: next, message: String(input.reason ?? ''), via: 'chat' },
      );
      if (!result.ok) return failed(result.error);
      if (!result.changed) return ok(`${id} already said exactly that, so nothing was written and no revision was recorded.`);

      const diff = lineDiff(current.body, result.protocol.body);
      return ok(
        [
          `${id} saved — +${diff.added}/-${diff.removed} lines, now ${result.protocol.sha256.slice(0, 12)}.`,
          result.revision ? `Recorded as revision ${result.revision.seq}, reason: ${result.revision.message ?? ''}` : 'The history could not record it — say so.',
          'The next audit uses this; anything already audited keeps the revision that judged it.',
          '',
          renderDiff(diff),
        ].join('\n'),
      );
    },
  },

  {
    /**
     * What this instance is set to, as opposed to what it has found.
     *
     * Distinct from `get_schedule` on purpose, and the descriptions have to keep it that
     * way: `get_schedule` is what the loop is *doing* — armed, next tick, the backlog in
     * order — and this is what it has been *told*. The two overlap on three numbers and
     * answer opposite questions, and the one that used to be unanswerable is this one: a
     * turn asked to change the re-audit window could read the window and then had nothing
     * to do but tell the operator to go and edit a file.
     */
    name: 'get_controls',
    description:
      'The settings of this instance — how often the loop decides, how long it waits between audits, how old a result may be before an app is re-audited, when it gives up, and the two switches that gate whether anything runs at all. Each row says what it is set to now, what `config.yaml` asks for, and what changing it does. This is what the instance is *told*; `get_schedule` is what it is currently *doing*.',
    inputSchema: { type: 'object', properties: {} },
    handler: async (_input, ctx) => {
      const ports = ctx.controls;
      if (!ports) return failed('Settings are not wired up in this build, so there is nothing to read.');
      const rows = listControls(ports);
      if (rows.length === 0) return failed('Nothing in this instance is settable at runtime.');

      const lines: string[] = [];
      let group = '';
      for (const row of rows) {
        if (row.group !== group) {
          group = row.group;
          lines.push(`${group}:`);
        }
        lines.push(
          `  ${row.key} = ${controlWord(row)}` +
            (row.source === 'override' ? ` (config.yaml says ${controlWord({ ...row, value: row.default })})` : '') +
            (row.settable ? '' : ' — not settable here, the part of the app that owns it is not running') +
            `\n      ${row.description}`,
        );
      }
      lines.push('');
      lines.push('Change one with set_control. A change takes effect without a restart and is written into config.yaml, so it survives one.');
      return ok(lines.join('\n'));
    },
  },

  {
    /**
     * What the workshop is doing — read-only, and the only workshop tool there is.
     *
     * Proposing, opening a PR, discarding and clearing memory are buttons on the Workshop page
     * and nowhere else: each ends in a pull request under a person's GitHub identity or changes
     * what will, and this registry is also the admin MCP's, which authenticates nobody.
     */
    name: 'get_workshop',
    description:
      'The workshop — the proposals Touchstone authors to fix, update or add an app and opens as pull requests on the store. Says whether it is configured and armed, the daily PR quota and when the next slot opens, the proposal being authored now, every proposal and its state (queued, authoring, validating, ready, submitted, merged, closed, failed, cannot), the candidates it would pick next with why each is or is not eligible, and the wishlist. Read-only: proposing and opening pull requests are done by a person on the Workshop page, never from here.',
    inputSchema: { type: 'object', properties: {} },
    handler: async (_input, ctx) => {
      if (!ctx.workshop) return failed('The workshop is not wired up in this build.');
      const v = await ctx.workshop.view();
      const lines: string[] = [];
      lines.push(v.configured ? `Configured, origin ${v.origin}.` : `Not configured: ${v.unconfigured_reason}.`);
      lines.push(githubLine(v.github));
      lines.push(quotaLine(v));
      if (v.live) lines.push(`Authoring now: ${v.live.kind} ${v.live.app}, round ${v.live.round}.`);
      const shown = v.proposals.slice(0, 20);
      if (shown.length > 0) {
        lines.push('', 'Proposals (newest first):');
        for (const p of shown) lines.push(proposalLine(p));
      }
      const cands = v.candidates.slice(0, 15);
      if (cands.length > 0) {
        lines.push('', 'Candidates (first eligible is next):');
        for (const c of cands) lines.push(`  ${c.label}: ${c.eligible ? 'eligible' : c.reasons.join('; ')}`);
      }
      if (v.wishlist.length > 0) {
        lines.push('', wishCounts(v));
        for (const w of v.wishlist) lines.push(wishLine(w));
      }
      return ok(lines.join('\n'));
    },
  },

  {
    /**
     * The tool that answers "can you change the 7-day automation to 14 days?" with a change
     * rather than with directions to a page.
     *
     * It writes no verdict and cannot: `domain/controls.ts` holds a closed list of values
     * that something live re-reads, every one of them about *when* and *whether* an audit
     * happens. Invariant 6 is untouched — what an audit concluded is still the runner's to
     * record, and the rubric it was judged against is still `edit_protocol`'s.
     *
     * Marked `writes`, so an installation serving this registry over MCP with `read_only`
     * does not serve it at all. That matters more here than for `run_assay`: an aggregator
     * that authenticates nobody must not be able to disarm the loop.
     */
    name: 'set_control',
    writes: true,
    description:
      'Change one of this instance\'s settings — the re-audit window, the cooldown, the tick, when it parks an app, the bench runway guard, or either safety switch. Read `get_controls` first for the exact key and what it currently is. Takes effect without a restart: a number the loop reads is applied at the next decision, and the two switches apply at once. A change is written into `config.yaml`, so it also survives a restart. Pass `reset: true` instead of a value to take the key out of `config.yaml`, back to the built-in default. Say what you changed and what it will mean — raising the re-audit window empties the backlog, lowering it fills it.',
    inputSchema: {
      type: 'object',
      properties: {
        key: {
          type: 'string',
          description: 'A key from get_controls — `scheduler.fresh_days`, `scheduler.cooldown_min`, `runner.enabled`.',
        },
        value: {
          description: 'The new value: a whole number, or true/false for a switch. Omit when resetting.',
        },
        reset: {
          type: 'boolean',
          description: 'Take the key out of config.yaml, back to the built-in default. Ignores `value`.',
        },
      },
      required: ['key'],
    },
    handler: async (input, ctx) => {
      const ports = ctx.controls;
      if (!ports) return failed('Settings are not wired up in this build, so nothing here can be changed.');
      const key = String(input.key ?? '').trim();
      // The workshop's switch and quota decide whether pull requests are opened under a
      // person's GitHub identity. No model may move them — docs/auto-app-pr.md §10.
      if (isOperatorOnly(key)) {
        return failed(`${key} can only be changed by a person, on the Workshop or Automation page.`);
      }

      const result =
        input.reset === true
          ? await resetControl(ports, key, 'chat')
          : await setControl(ports, key, input.value, 'chat');
      if (!result.ok) return failed(result.error);

      const row = result.row;
      if (!result.changed) {
        return ok(`${row.key} was already ${controlWord(row)}, so nothing was written.`);
      }
      return ok(
        [
          `${row.key} is now ${controlWord(row)}` +
            (row.source === 'override'
              ? `, but config.yaml still says ${controlWord({ ...row, value: row.default })} — a restart would come back up on that.`
              : ', and config.yaml says so too.'),
          row.effect,
        ].join('\n'),
      );
    },
  },
];

/** `14 days`, `on`, `60 minutes` — a control's value said the way a person would say it. */
function controlWord(row: { kind: 'number' | 'boolean'; value: number | boolean; unit?: string }): string {
  if (row.kind === 'boolean') return row.value ? 'on' : 'off';
  return row.unit ? `${row.value} ${row.unit}` : String(row.value);
}

export function chatTool(name: string): ChatTool | undefined {
  return CHAT_TOOLS.find((t) => t.name === name);
}
