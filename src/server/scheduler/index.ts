/**
 * The driver — the timer, the state file, and the wiring that turns `policy.decide` into
 * something that happens. Rows A1–A3, B1–B9, C1–C2 and the D7 gate.
 *
 * **It ships dry-run and that is not a placeholder.** With `scheduler.armed: false` it
 * derives the full decision, writes the tick to the event log, and dispatches nothing —
 * which is exactly what shadow mode needs: n8n keeps driving, the importer keeps refreshing
 * the archive every fifteen minutes, and the two systems' picks can be compared over ~150
 * real ticks before anything of ours is allowed to claim a subject.
 *
 * Reads that the decision needs, and where each comes from:
 *
 * | Input | Source | Why there |
 * | --- | --- | --- |
 * | subjects | `SubjectRegistry` | GitHub `Apps/`, with the built-in list as cold start |
 * | last run per subject | `ReportIndex.latest()` | *completed* assays only — a blocked run is not a run |
 * | try / park / claim | `state/schedule.json` | scheduling policy, not a property of any assay |
 * | cooldown anchor | the roll-up, then the archive | see `lastFinishedAt` below |
 * | bench | `BenchProber.leasable()` | row D7, and D8's runway rule with it |
 */

import path from 'node:path';

import { asSubjectKey, isSubjectKey, type SubjectKey } from '../../shared/subject.js';
import { readJson, writeJsonAtomic } from '../store/state.js';
import type { ReportIndex } from '../store/index.js';
import type { SubjectRegistry } from '../store/registry.js';
import type { Targets } from '../services/bench.js';
import type { Lease, LeaseNeeds, Leases } from '../services/leases.js';
import type { EventLog } from '../services/events.js';
import {
  cooldownLeftMin,
  decide,
  isFlaggedForReaudit,
  queue,
  requests,
  stateLine,
  type PolicyInput,
  type SchedulerConstants,
  type SubjectSchedule,
  type TickDecision,
} from './policy.js';
import { DEFAULT_TARGET } from '../../shared/target.js';
import {
  lineOf,
  type LegacySubjectSchedule,
  type LineKey,
  type LineSchedule,
  type QueueRow,
  type RequestRow,
  type ScheduleConstants,
} from '../../shared/schedule.js';
import { openClaim, recordResult, type Outcome } from './record.js';

/** One run a tick decided on. */
type TickDispatch = NonNullable<TickDecision['dispatches']>[number];

/**
 * Re-key a `state/schedule.json` written before a subject was `<origin>~<name>`.
 *
 * Load-bearing, and it must never be dropped: without it every row is orphaned on the first
 * boot after the rename. Try counters reset, parks lift, the cooldown anchor is lost and every
 * subject reads as never audited — so the first tick reports the entire store as backlog. That
 * is the same class of error as the "69 against n8n's 32" divergence in HANDOFF, and it is
 * invisible until you compare the two systems.
 *
 * Idempotent: a key that already carries the separator is left alone.
 */
function migrateKeys(
  stored: Record<string, SubjectSchedule | undefined>,
): Record<string, SubjectSchedule> {
  const out: Record<string, SubjectSchedule> = {};
  for (const [key, row] of Object.entries(stored)) {
    if (!row) continue;
    out[isSubjectKey(key) ? key : asSubjectKey(key)] = row;
  }
  return out;
}

/**
 * Fan a row written before lines existed onto every line this installation has.
 *
 * **The whole of this function is the refusal to read absence as state.** A v1 row says
 * `{try_n: 2, parked_at: "..."}` and means "this subject, on the only platform there was". A
 * reader that took `row.lines ?? {}` would see no entry for any line and conclude that
 * nothing has ever been attempted: the error streak erased, **every parked app silently
 * unparked and back in the backlog at once**, and a claim held across the restart dropped so
 * the next tick opens a second one on the same subject. On disk "no state" and "state that
 * predates lines" are byte-identical and they mean opposite things.
 *
 * Three rules, each load-bearing:
 *
 * 1. **Idempotent** — a row that already carries `lines` is left exactly as it is.
 * 2. **`known` empty means keep, never discard.** The protocol directory may be unreadable at
 *    boot, and this scheduler has always had to survive that. The v1 body is parked in
 *    `legacy`, which every reader falls back to, so a parked subject stays parked until there
 *    is something to fan it onto. `legacy` is dropped once every known line has its own cell.
 * 3. **A line the file has never seen gets no cell** — `bench.foss` on the day it lands — and
 *    absence *there* correctly means "never looked at". That is precisely why the v1 body has
 *    to be fanned out explicitly rather than left to mean absence: the two cases are
 *    indistinguishable on disk and only one of them is "nothing has happened yet".
 */
export function migrateLines(
  stored: Record<string, LegacySubjectSchedule | undefined>,
  known: readonly LineKey[],
): Record<string, SubjectSchedule> {
  const out: Record<string, SubjectSchedule> = {};
  for (const [subject, row] of Object.entries(stored)) {
    if (!row) continue;
    const { flagged_at, legacy } = row;
    const lines = renameCapabilityLines(row.lines);
    const body = legacy ?? v1BodyOf(row);

    const next: Record<LineKey, LineSchedule> = { ...lines };
    if (body) for (const line of known) if (!next[line]) next[line] = { ...body };
    // Kept until every known line has a cell of its own — and kept for ever when `known` is
    // empty, which is the unreadable-protocols case rule 2 exists for.
    const settled = body !== undefined && known.length > 0 && known.every((line) => next[line]);

    out[subject] = {
      ...(flagged_at ? { flagged_at } : {}),
      ...(Object.keys(next).length > 0 ? { lines: next } : {}),
      ...(body && !settled ? { legacy: body } : {}),
    };
  }
  return out;
}

/**
 * The state a v1 row held for the only line there was, or `undefined` when it held none.
 */
function v1BodyOf(row: LegacySubjectSchedule): LineSchedule | undefined {
  const { try_n, parked_at, claim, from_rollup } = row;
  if (try_n === undefined && !parked_at && !claim && !from_rollup) return undefined;
  return {
    try_n: try_n ?? 0,
    ...(parked_at ? { parked_at } : {}),
    ...(claim ? { claim } : {}),
    ...(from_rollup ? { from_rollup } : {}),
  };
}

/**
 * Re-key lines written when a line was a bench *capability* rather than a target.
 *
 * v1.1.21 named a line after the capability its sections leased — `bench`, `bench.foss`. A line
 * is a **target** now, so those keys no longer match anything the scheduler asks for, and a row
 * carrying them would read as a subject with no state at all: parks lifted, error streaks reset,
 * a claim held across the restart dropped so the next tick opens a second one.
 *
 * That is the same absence-as-state failure `migrateLines` exists to prevent, arriving through a
 * rename rather than through a new field — which is exactly how it gets missed. On a box with
 * nothing parked and nothing claimed the damage is invisible, so this cannot be left to be
 * noticed later.
 *
 * The mapping is total: `bench` was the one pool there was, so it is the default target;
 * `bench.<id>` named its pool after the target, so it is that target.
 */
function renameCapabilityLines(
  lines: Record<LineKey, LineSchedule> | undefined,
): Record<LineKey, LineSchedule> | undefined {
  if (!lines) return undefined;
  const out: Record<LineKey, LineSchedule> = {};
  for (const [key, cell] of Object.entries(lines)) {
    const target =
      key === 'bench' ? DEFAULT_TARGET : key.startsWith('bench.') ? key.slice('bench.'.length) : key;
    // First wins: a file that somehow holds both spellings keeps the one already using the new
    // name, rather than letting the legacy row overwrite state written since the upgrade.
    if (!out[target]) out[target] = cell;
  }
  return out;
}

/**
 * Which lines the gate is holding, whatever this tick did.
 *
 * Read off `decision.gated` rather than from `action === 'idle'`, and that is the whole point
 * of the field. With two pools the Yundera line can audit happily while the FOSS pool is dead
 * — `action` is then `'audit'`, the old predicate answered `false`, and a second pool could
 * have been down for a week with nothing in the log to say so. The transition below is the
 * only place that outage is ever announced.
 *
 * The trial branch still idles on the default pool alone and keeps the old reason prefix, so
 * a one-pool installation logs exactly what it always did.
 */
function gatedLines(decision: TickDecision | undefined): LineKey[] {
  if (!decision) return [];
  if (decision.gated?.length) return decision.gated;
  return decision.action === 'idle' && decision.reason.startsWith('no usable demo bench')
    ? [DEFAULT_TARGET]
    : [];
}

export { decide, stateLine, queue, requests, cooldownLeftMin } from './policy.js';
export type { PolicyInput, SchedulerConstants, SubjectSchedule, TickDecision } from './policy.js';
export { recordResult, openClaim } from './record.js';
export type { Outcome, RecordResult } from './record.js';

interface ScheduleFile {
  subjects: Record<string, SubjectSchedule>;
  /**
   * The automated-mode switch, when someone has pressed it.
   *
   * `config.yaml` is hand-edited and seeded inert (`store/config.ts`), so the button cannot
   * write there without turning a file people edit into a file the app edits. Absent means
   * "no one has said otherwise" and the config value stands; present, it wins. Deleting this
   * file therefore returns the loop to whatever the config file asks for, which is the
   * behaviour you want from a state file holding a switch that dispatches work.
   */
  armed?: boolean;
  /** Set when *we* record a finish. In shadow mode it stays empty; see `lastFinishedAt`. */
  last_finished_at?: string;
  /**
   * The same, per line — each platform's own cooldown anchor since 2026-10. A file written
   * before it has none, and every line then falls back to `last_finished_at`, which is the
   * cooldown that file's box was actually serving.
   */
  last_finished_by_line?: Record<LineKey, string>;
  /**
   * When each scoring line was first scheduled by this box. A request made before its line
   * existed is not a request for that line — see `flaggedForReaudit`. The default line is
   * recorded as the epoch: it has always existed, and an outstanding request for an app it has
   * never audited must keep counting across the upgrade that introduced this field.
   */
  line_since?: Record<LineKey, string>;
  /** The most recent decision, so the UI can show what the scheduler thinks without a tick. */
  last_tick?: { at: string; state: string; decision: TickDecision };
}

export interface SchedulerOptions {
  constants: SchedulerConstants;
  /**
   * How often the timer fires, in minutes — `config.yaml`'s `scheduler.tick_min`.
   *
   * Not one of `constants`: those five are what `policy.decide` is given, and the cadence is
   * not an input to the decision, it is how often the decision is taken. It is held here so
   * the object knows its own period before `start()` arms it — a `tick_min` control restored
   * at boot has somewhere to land, and `start()` then arms the timer at whatever the cadence
   * ended up being rather than at whatever the caller remembered.
   */
  tickMin?: number;
  /** False means decide and log; never claim, never dispatch. */
  armed: boolean;
  /**
   * Writes `scheduler.armed` into `config.yaml` — the switch's only home since 2026-10-27, when
   * it stopped being an override in `state/schedule.json`. Absent (tests), the switch is held in
   * memory only.
   */
  saveArmed?: (armed: boolean) => Promise<void>;
  stateDir: string;
  index: ReportIndex;
  registry: SubjectRegistry;
  events: EventLog;
  /**
   * Every platform this installation audits on — what the per-line gate reads.
   *
   * Was a single `prober` collapsed into one `benchAvailable` boolean, which had exactly one
   * right answer while there was one pool and none once there were two: a FOSS outage would
   * have stopped either all auditing or none of it, depending which way the boolean fell.
   */
  targets?: Targets;
  /**
   * When the standard last moved — `readStandards().moved_at`, read fresh each tick.
   *
   * A function rather than a value because the protocol directory is a volume an operator
   * edits over SSH: a snapshot taken at boot would be exactly as wrong as the rubric held in
   * memory since boot that `runner.plan()` already re-reads to avoid. Absent, or resolving
   * to `undefined`, leaves the eligibility rule inert.
   */
  standardMovedAt?: () => Promise<Record<LineKey, string | undefined>>;
  /**
   * The sections the protocol declares, and which line each is audited on.
   *
   * Read per tick for the same reason `standardMovedAt` is: `data/protocols/` is a volume an
   * operator edits over SSH, and a snapshot taken at boot would be stale in exactly the way
   * `runner.plan()` re-reads to avoid. Absent, the policy falls back to the single default
   * line, which is what every installation had before there were two.
   */
  sections?: () => Promise<{ id: string; line: LineKey; scores: boolean; requires?: string[] }[]>;
  /**
   * Who holds which bench and browser — `services/leases.ts`.
   *
   * **Present, the scheduler is concurrent**: each tick starts one run per free (bench,
   * browser) pair, reserving the pair *here*, synchronously, before the job is handed over —
   * so a tick that runs while an earlier run is still reading its protocol cannot see the same
   * resources free and start a second run onto them. Absent, it is single-flight, as it was.
   */
  leases?: Leases;
  /**
   * What version of each subject the stores currently offer — `SubjectRegistry.versions()`.
   *
   * Read per tick from the registry's own cached map, so this costs no request of its own:
   * the tree fetch rides the registry refresh that already happens.
   */
  subjectVersions?: () => Record<string, string | undefined>;
  /**
   * Called when an armed scheduler has claimed a subject. Absent until the runner lands
   * (P4), which is why an armed scheduler with no dispatcher still only claims.
   */
  dispatch?: (job: {
    subject: SubjectKey;
    try_n: number;
    /**
     * The sections this run covers — **composed here, never supplied by a caller**.
     *
     * That is the whole difference between a scope and the `depth` parameter this repo
     * removed: `depth` was somebody at the point of pressing choosing to audit half the
     * rubric, and a scope is the line's own answer to what is due on it. `POST /assays` still
     * takes only a subject. Absent means every section, which is what a rig whose protocol
     * directory could not be read must still do.
     */
    scope?: string[];
    /** The platform — the line this run is on. Decides which pool its bench came from. */
    target?: LineKey;
    /** The pair reserved for it. The runner releases it when the run ends. */
    lease?: Lease;
  }) => void | Promise<void>;
  /**
   * Whether the single agent is in somebody's hands — `() => runner.busy`.
   *
   * The scheduler's own single-flight is the claim, and a **trial** holds the agent while
   * holding no claim by design (`routes/trials.ts`: a trial says nothing about a subject's
   * schedule). So without this the tick is blind to half of what the agent does, and the
   * kick below would spin against a running trial for its whole duration.
   */
  agentBusy?: () => boolean;
  /**
   * Write the attempt record for a dispatch that threw — `Runner.recordFailedDispatch`.
   *
   * Absent, `dispatchFailed` charges a try and records nothing, which is invariant 14's
   * violation and, since the request queue, a queue head that can never be spent.
   */
  recordFailedDispatch?: (
    subject: SubjectKey,
    reason: string,
    scope?: string[],
    target?: LineKey,
  ) => Promise<void>;
  /**
   * The trial half of the request queue: what is waiting, what is running, and how to start
   * one.
   *
   * A narrow port rather than the `TrialStore` itself, and the narrowness is the point. The
   * scheduler learns that a trial exists, was asked for at a time, and can be started — and
   * learns nothing else. In particular it never calls `record()` for one, which is what
   * preserves the actual content of the rule that a trial must not touch a subject's
   * schedule: a trial can take the agent, because there is only one; it cannot move a
   * hallmark, a try count or a park.
   */
  trials?: {
    queued: () => { slug: string; subject: string; queued_at: string; target?: string }[];
    running: () => { slug: string; subject: string; queued_at: string; target?: string }[];
    dispatch: (slug: string, lease?: Lease) => void | Promise<void>;
    /** Mark a row failed when its dispatch threw, so it leaves the queue instead of haunting it. */
    failed?: (slug: string, reason: string) => void | Promise<void>;
  };
  /**
   * The workshop — last in the queue (docs/auto-app-pr.md §6.1).
   *
   * The same narrow-port shape as `trials`: the scheduler learns that the workshop has
   * something it would author, whether a session is running, and how to start one. **Which**
   * proposal is the workshop's question; **whether now** is the policy's. Never `record()`ed,
   * never claimed: an authoring session touches no subject's schedule.
   */
  workshop?: {
    slot: () =>
      | { id: string; label: string; class: 'operator' | 'idle'; asked_at: string }
      | undefined
      | Promise<{ id: string; label: string; class: 'operator' | 'idle'; asked_at: string } | undefined>;
    running: () => { id: string; label: string; started_at: string } | undefined;
    dispatch: (id: string, lease?: Lease) => void | Promise<void>;
    failed?: (id: string, reason: string) => void | Promise<void>;
  };
  /**
   * How long after a completed run to look again, in ms. 0 disables the kick entirely.
   *
   * Injectable so the tests that call `record()` directly do not start dispatching real runs
   * and leaking timers. See `kick()`.
   */
  kickMs?: number;
}

export class Scheduler {
  private readonly file: string;
  private readonly opts: SchedulerOptions;
  private subjects: Record<string, SubjectSchedule> = {};
  private lastFinished?: string;
  private lastFinishedByLine: Record<LineKey, string> = {};
  private lineSince: Record<LineKey, string> = {};
  private lastTick?: ScheduleFile['last_tick'];
  /** What `config.yaml` says `scheduler.armed` is — moved by `setArmed`, which writes the file. */
  private armedConfig: boolean;
  /**
   * The cadence numbers someone has changed at runtime — `domain/controls.ts`.
   *
   * Held here rather than persisted here: `domain/controls.ts` writes the value into
   * `config.yaml` alongside, so a restart comes back up on it by reading the file.
   */
  private constantsOverride: Partial<SchedulerConstants> = {};
  private tickMs?: number;
  private timer?: ReturnType<typeof setInterval>;
  /** The one-shot look-again after a completed run. At most one is ever outstanding. */
  private kickTimer?: ReturnType<typeof setTimeout>;
  private running = false;

  constructor(opts: SchedulerOptions) {
    this.opts = opts;
    this.armedConfig = opts.armed;
    this.file = path.join(opts.stateDir, 'schedule.json');
    if (opts.tickMin) this.tickMs = opts.tickMin * 60_000;
  }

  async load(): Promise<void> {
    const stored = await readJson<ScheduleFile>(this.file, { subjects: {} });
    this.subjects =
      stored?.subjects && typeof stored.subjects === 'object'
        ? migrateLines(migrateKeys(stored.subjects), await this.knownLines())
        : {};
    this.lastFinished = stored?.last_finished_at;
    this.lastFinishedByLine =
      stored?.last_finished_by_line && typeof stored.last_finished_by_line === 'object'
        ? { ...stored.last_finished_by_line }
        : {};
    this.lineSince =
      stored?.line_since && typeof stored.line_since === 'object' ? { ...stored.line_since } : {};
    // A file from before per-line cooldowns: the one anchor it has was the cooldown every line
    // was serving, so each known line starts from it. Without this a fresh line would inherit
    // whatever *another* line finished last, via the fallback, until its own first finish.
    if (Object.keys(this.lastFinishedByLine).length === 0 && this.lastFinished) {
      for (const line of await this.knownLines()) this.lastFinishedByLine[line] = this.lastFinished;
    }
    this.lastTick = stored?.last_tick;
    // `armed` in this file is a pre-2026-10-27 override. `store/controls.ts` moves it into
    // `config.yaml` before this runs, so it is not read here.
  }

  get armed(): boolean {
    return this.armedConfig;
  }

  /**
   * Start or stop the loop at runtime — the start/stop button.
   *
   * Stopping is deliberately *only* "claim nothing further". An audit already dispatched
   * runs to its end and records normally, because tearing one down mid-flight burns a try
   * (invariant 3 gives that back only for infra conditions), orphans the ledger token the
   * agent is still writing against, and leaves the claim held until `lease_min` expires. A
   * loop you can stop without corrupting the run in flight is worth the extra half hour.
   */
  async setArmed(armed: boolean, by = 'operator'): Promise<void> {
    if (this.armed === armed) return;
    // The file first: a switch that cannot be saved is refused rather than held in memory,
    // where it would silently undo itself at the next restart.
    await this.opts.saveArmed?.(armed);
    this.armedConfig = armed;
    this.opts.events.log({
      level: 'info',
      code: armed ? 'SCHEDULER_ARMED' : 'SCHEDULER_DISARMED',
      message: armed
        ? 'Automated mode is on — the scheduler will claim and dispatch audits'
        : 'Automated mode is off — any audit already running will finish, and nothing new starts',
      detail: { armed, by, config_default: armed },
    });
  }


  /**
   * Whether a re-audit flag is *counting* for this subject.
   *
   * The same predicate the tick uses, not a second reading of the stored field — otherwise
   * the subject page would offer "unflag" for a flag the queue had already spent, and the
   * two surfaces would disagree about the same word.
   */
  isFlagged(subject: string): boolean {
    // Counting for **any** line. One press asks for every platform and each spends it on its
    // own run, so a request whose Yundera audit has completed while the FOSS line waits for
    // its bench is still a request — and a control that stopped saying so at the first
    // answer would offer to make it again.
    const flaggedAt = this.subjects[subject]?.flagged_at;
    if (!flaggedAt) return false;
    const attempts = this.lastAttemptAt([subject], () => DEFAULT_TARGET)[subject] ?? {};
    const lines = Object.keys(attempts);
    if (lines.length === 0) return isFlaggedForReaudit(flaggedAt, undefined);
    return lines.some((line) => isFlaggedForReaudit(flaggedAt, attempts[line]));
  }

  /**
   * Flag a subject for re-audit, or take the flag off again.
   *
   * Since 2026-09-01 this **is** the request queue for audits — `POST /assays` writes it and
   * `decide()` picks from it ahead of the backlog. All it writes is still a timestamp:
   * eligibility is derived from it on every tick (`flaggedForReaudit` in `policy.ts`) and the
   * request is spent by the next *attempt*, whatever that attempt concluded. There is no
   * second write to lose, a request cannot outlive the audit it asked for, and a run killed
   * mid-flight leaves it correctly still queued rather than stuck.
   *
   * **The guard is the derived state, not the stored field**, and that is a fix rather than a
   * detail. `flagged_at` is never cleared — `record.ts` carries it through every branch on
   * purpose — so after one request and one audit the field is still set while `isFlagged()`
   * correctly reads false. Guarding on `Boolean(row.flagged_at)` therefore refused to write a
   * *new* request for any subject that had ever carried one: harmless while this only moved a
   * glyph, fatal once it is the queue, because Audit would silently do nothing on exactly the
   * apps an operator returns to. Re-requesting overwrites the timestamp, which is also what
   * gives the queue its ordering key.
   *
   * Returns whether anything moved, so the route can answer honestly rather than reporting a
   * change it did not make.
   */
  async setFlagged(subject: string, flagged: boolean, by = 'operator'): Promise<boolean> {
    const row: SubjectSchedule = this.subjects[subject] ?? {};
    if (this.isFlagged(subject) === flagged) return false;
    const at = new Date().toISOString();
    // Flagging releases a park, and that is the point rather than a side effect.
    //
    // `plan()` skips a parked row *before* it looks at any eligibility clause, so until now a
    // flag on a parked subject was a control that quietly did nothing — the Automation page
    // hid the button on those rows for exactly that reason, which left the one row an operator
    // most wants to act on as the one row offering nothing. A park exists to stop a reliably
    // failing app starving the backlog *automatically*; a person asking for a look is not that,
    // and outranks it. The try count goes back to zero with it, or the next single failure
    // would re-park the app immediately and the flag would have bought one attempt.
    //
    // Read off `flagged` rather than off the false→true edge: with the guard above now
    // testing the *derived* state, a subject that was parked while carrying a spent flag is a
    // reachable state, and an unpark that only fired on the edge would skip it — leaving a row
    // that reports itself queued and can never be picked, which is the one thing a queue must
    // not contain.
    // **Every** parked line, not one. A request that released the Yundera park and left the
    // FOSS line parked would be a control that quietly did nothing on the platform the
    // operator was looking at.
    const parkedLines = Object.entries(row.lines ?? {})
      .filter(([, cell]) => cell.parked_at)
      .map(([line]) => line);
    const unparked = flagged && parkedLines.length > 0;
    this.subjects[subject] = {
      ...row,
      flagged_at: flagged ? at : undefined,
      ...(unparked
        ? {
            lines: Object.fromEntries(
              Object.entries(row.lines ?? {}).map(([line, cell]) => [
                line,
                cell.parked_at ? { ...cell, parked_at: undefined, try_n: 0 } : cell,
              ]),
            ),
          }
        : {}),
    };
    this.opts.events.log({
      level: 'info',
      code: flagged ? 'SUBJECT_FLAGGED' : 'SUBJECT_UNFLAGGED',
      message: flagged
        ? unparked
          ? 'An app has been flagged for re-audit, releasing its park, and joins the backlog'
          : 'An app has been flagged for re-audit and joins the backlog'
        : 'An app is no longer flagged for re-audit',
      subject,
      detail: { subject, by, ...(flagged ? { flagged_at: at } : {}), ...(unparked ? { unparked: true } : {}) },
    });
    await this.persist();
    return true;
  }

  /**
   * Drop everything the loop remembers about one subject — its tries, its park, its flag.
   *
   * Called when its archive is deleted, and only then. A `state/schedule.json` row for a
   * subject that no longer exists is harmless (nothing enumerates it; the candidate set is
   * the registry's) but it is the kind of harmless leftover that makes a state file stop
   * being readable by a person, and the whole point of deleting a delisted app is that
   * nothing about it is left.
   *
   * Refuses while the subject holds the claim. A row deleted underneath a run in flight
   * would be re-created by `record.ts` when that run finished, so the delete would appear to
   * work and then quietly undo itself — a worse answer than saying no.
   */
  async forget(subject: string): Promise<boolean> {
    // Any line's claim, because any of them would re-create the row when its run finished.
    if (Object.values(this.subjects[subject]?.lines ?? {}).some((cell) => cell.claim)) return false;
    if (!(subject in this.subjects)) return false;
    delete this.subjects[subject];
    await this.persist();
    return true;
  }

  /**
   * The five constants of `Pick next target` as they stand now — the config file's, with any
   * runtime override laid over the top.
   *
   * Every read inside the scheduler goes through this rather than `opts.constants`, so a
   * changed cooldown applies to the countdown a page is already showing and to the next
   * decision, not only to the next boot.
   */
  get constants(): SchedulerConstants {
    return { ...this.opts.constants, ...this.constantsOverride };
  }

  /** What `config.yaml` asked for, which is what a fresh boot falls back to. */
  get constantsDefault(): SchedulerConstants {
    return { ...this.opts.constants };
  }

  /**
   * Change one or more of them at runtime — `domain/controls.ts`.
   *
   * Nothing else to do: every one of the five is read afresh out of `this.constants` on each
   * tick, so the next decision is made on the new number. `tick_min` is not among them —
   * it is not a policy constant but the timer's own period, and it has `setTickMinutes`.
   */
  setConstants(patch: Partial<SchedulerConstants>): void {
    this.constantsOverride = { ...this.constantsOverride, ...patch };
  }

  /** Forget a runtime override, back to the config file's value. */
  clearConstant(key: keyof SchedulerConstants): void {
    if (!(key in this.constantsOverride)) return;
    const next = { ...this.constantsOverride };
    delete next[key];
    this.constantsOverride = next;
  }

  /** How often the loop decides, in minutes. 0 before `start()`. */
  get tickMinutes(): number {
    return (this.tickMs ?? 0) / 60_000;
  }

  /**
   * Change the cadence while it is running.
   *
   * The only control with machinery behind it: `setInterval` fires at the period it was
   * created with, so a new `tick_min` that merely updated a number would take effect at the
   * next restart while the page said otherwise. Before `start()` — a control restored at
   * boot — remembering the interval is enough, because `start()` is called with it.
   */
  setTickMinutes(minutes: number): void {
    const ms = minutes * 60_000;
    if (this.tickMs === ms) return;
    if (this.timer) {
      this.stop();
      this.start(ms);
    } else {
      this.tickMs = ms;
    }
  }

  snapshot(): {
    armed: boolean;
    armed_default: boolean;
    armed_source: 'config' | 'override';
    subjects: Record<string, SubjectSchedule>;
    last_finished_at?: string;
    last_tick?: ScheduleFile['last_tick'];
    next_tick_at?: string;
    cooldown_left_min: number;
    lines: { line: LineKey; last_finished_at: string | null; cooldown_left_min: number }[];
    constants: ScheduleConstants;
  } {
    const now = new Date();
    const lineIds = this.opts.targets?.ids ?? [DEFAULT_TARGET];
    const lines = lineIds.map((line) => {
      const anchor =
        Object.keys(this.lastFinishedByLine).length > 0
          ? this.lastFinishedByLine[line]
          : this.lastFinishedAt();
      return {
        line,
        last_finished_at: anchor ?? null,
        // With a lease registry nothing waits on this anchor any more — each bench rests
        // instead (requirements §26) — so a countdown here would describe a wait that is not
        // happening. Zero, honestly; the Automation page shows resting benches.
        cooldown_left_min: this.opts.leases
          ? 0
          : cooldownLeftMin({
              now,
              cooldown_min: this.constants.cooldown_min,
              lastFinishedAt: anchor,
            }),
      };
    });
    return {
      armed: this.armed,
      armed_default: this.armedConfig,
      armed_source: 'config',
      subjects: this.subjects,
      last_finished_at: this.lastFinishedAt(),
      last_tick: this.lastTick,
      ...(this.nextTickAt() ? { next_tick_at: this.nextTickAt() } : {}),
      // With per-line cooldowns, the soonest any line may start backlog work.
      cooldown_left_min: this.opts.leases
        ? Math.min(...lines.map((l) => l.cooldown_left_min))
        : cooldownLeftMin({
            now,
            cooldown_min: this.constants.cooldown_min,
            lastFinishedAt: this.lastFinishedAt(),
          }),
      lines,
      // Named one by one rather than spread: `config.yaml`'s scheduler block carries
      // `armed` and `tick_min` too, and a spread would ship the switch inside the block of
      // numbers describing the cadence.
      constants: {
        tick_min: (this.tickMs ?? 0) / 60_000,
        fresh_days: this.constants.fresh_days,
        stuck_days: this.constants.stuck_days,
        lease_min: this.constants.lease_min,
        cooldown_min: this.constants.cooldown_min,
        max_tries: this.constants.max_tries,
      },
    };
  }

  /**
   * When the timer next fires, derived from the last tick rather than from when the process
   * booted — after a restart the two differ by however long the box was down, and a
   * countdown that lies about that is worse than no countdown.
   */
  private nextTickAt(): string | undefined {
    if (!this.tickMs || !this.lastTick) return undefined;
    return new Date(Date.parse(this.lastTick.at) + this.tickMs).toISOString();
  }

  /**
   * The backlog in the order it would be worked. Reads the world exactly as a tick does and
   * decides nothing — safe to call from a route on every poll.
   */
  /**
   * Every subject key the loop knows about — the registry's list.
   *
   * Exposed so the routes can resolve what somebody typed against the same set the scheduler
   * would pick from, rather than against the archive alone: an app that has never been audited
   * is in the registry and in no report, and it is exactly the one a person asks for by hand.
   */
  knownSubjects(): string[] {
    return this.opts.registry.list();
  }

  async previewQueue(now = new Date()): Promise<QueueRow[]> {
    return queue(await this.buildInput({ now }));
  }

  /**
   * What somebody asked for, oldest ask first. Same world-read as the pick, so position 1 is
   * genuinely what the next unblocked tick takes.
   */
  async previewRequests(now = new Date()): Promise<RequestRow[]> {
    return requests(await this.buildInput({ now }));
  }



  private async standardMovedAt(): Promise<Record<LineKey, string | undefined>> {
    if (!this.opts.standardMovedAt) return {};
    try {
      return await this.opts.standardMovedAt();
    } catch (err) {
      this.opts.events.log({
        level: 'warn',
        code: 'STANDARD_UNREADABLE',
        message: 'The standard in force could not be read; scheduling by freshness alone',
        detail: { error: err instanceof Error ? err.message : String(err) },
      });
      return {};
    }
  }

  /**
   * The sections and their lines, or the one default line when they cannot be read.
   *
   * Falling back rather than failing is the same rule the clause above follows: a protocol
   * directory that cannot be read must not stop a tick, it must only cost the rules that
   * depend on it.
   */
  private async sections(): Promise<{ id: string; line: LineKey; scores: boolean }[]> {
    if (!this.opts.sections) return [];
    try {
      return await this.opts.sections();
    } catch (err) {
      this.opts.events.log({
        level: 'warn',
        code: 'STANDARD_UNREADABLE',
        message: 'The protocol could not be read; scheduling the default platform alone',
        detail: { error: err instanceof Error ? err.message : String(err) },
      });
      return [];
    }
  }

  /** When we last finished an audit. Ours alone now that nothing else feeds this. */
  private lastFinishedAt(): string | undefined {
    return this.lastFinished;
  }

  /**
   * Latest *completed* assay per subject — `blocked` and `running` are not completions.
   *
   * `finished_at` is the only source now. It used to prefer `rollup_last_run`, because while
   * n8n owned the loop its wiki row was the scheduling truth even where its own report page
   * was behind. That row no longer exists here: nothing reads the wiki, and the files
   * Touchstone writes carry a real timestamp rather than a date at midnight.
   *
   * Imported files from the migration still carry midnight timestamps. That is accurate to
   * day granularity, which is all `fresh_days` needs.
   */
  private lastDoneAt(
    subjects: string[],
    lineFor: (section: string) => LineKey,
  ): Record<string, Record<LineKey, string | undefined>> {
    return this.newestByLine(subjects, lineFor, (subject, section) => {
      const rec = this.opts.index.latest(subject, section);
      return rec?.meta.finished_at ? String(rec.meta.finished_at) : undefined;
    });
  }

  /**
   * The version each subject's last **attempt** was judged against.
   *
   * The sibling of `lastAttemptAt`, and it reads the same record for the same reason: a run
   * that blocked still looked at that version of the app, and must settle the question.
   * Absent for every assay written before 2026-08-25, which reads as unknown, never changed.
   */
  private auditedVersion(
    subjects: string[],
    lineFor: (section: string) => LineKey,
  ): Record<string, Record<LineKey, string | undefined>> {
    const out: Record<string, Record<LineKey, string | undefined>> = {};
    for (const subject of subjects) {
      const byLine: Record<LineKey, string | undefined> = {};
      const atLine: Record<LineKey, string> = {};
      for (const section of this.opts.index.sections()) {
        const rec = this.opts.index.latestAny(subject, section);
        if (!rec) continue;
        const line = lineFor(section);
        const stamp = String(rec.meta.finished_at || rec.meta.started_at || '');
        if (stamp <= (atLine[line] ?? '')) continue;
        atLine[line] = stamp;
        // Same coercion as `subjectVersionOf` and for the same reason: an all-digit sha comes
        // back from YAML as a number, and reading it as absent would say "unknown" about an
        // app that changed.
        const raw = rec.meta.subject_sha;
        byLine[line] = raw === undefined || raw === null || raw === '' ? undefined : String(raw);
      }
      out[subject] = byLine;
    }
    return out;
  }

  /**
   * A dispatcher that threw instead of reporting back.
   *
   * The claim is this object's to settle, so settling it cannot be left to the dispatcher's
   * good behaviour. Until this existed the throw reached a `console.error` and nothing else:
   * the claim stayed open, every tick for a full `lease_min` said "audit already in
   * progress", the reclaim burned a try, and three of those parked an app for `stuck_days`
   * over six hours — with no event, no alert and no row on any page saying why the loop had
   * stopped. A report the volume would not let us write did exactly that on 2026-08-26, to
   * four apps in a row, and read from the outside as "idle".
   *
   * Recorded as an `error`, not `blocked`, and the difference is the one that matters here.
   * `blocked` keeps the try and does not stamp the finish, so the subject stays the stalest
   * row and is re-picked on the next tick — a fault that persists would then re-run a
   * half-hour audit for ever and the rest of the backlog would never be reached. `error`
   * stamps the finish and burns a try, which is what `record.ts` already describes as this
   * case ("the attempt failed ... the run died") and what E7 asks for: a reliably failing app
   * must not starve the others. Three fast tries park it, the loop moves on, and the event
   * says what happened.
   */
  private dispatchFailed(
    subject: SubjectKey,
    line: LineKey,
    scope: string[] | undefined,
    err: unknown,
  ): void {
    const reason = err instanceof Error ? err.message : String(err);
    this.opts.events.log({
      level: 'error',
      code: 'ASSAY_FAILED',
      message: 'An audit failed to produce a report',
      subject,
      detail: {
        subject,
        error: 'dispatch-failed',
        raw: err instanceof Error ? (err.stack ?? reason) : reason,
      },
    });
    // Charging a try implies writing an attempt record — invariant 14 — and this path charges
    // one below. Without the record `lastAttemptAt` never moves, so the subject's re-audit
    // request is never spent: it walks toward a park while sitting at the head of the queue,
    // and everything behind it waits on a run that already failed.
    //
    // Ordered before the charge and awaited inside the chain, so a subject cannot be charged
    // by a `record()` that landed while the record it implies was still being written.
    //
    // **Scoped**, and that is the second half of invariant 14 rather than tidiness: without
    // it this writes one blocked assay per section of the *whole* protocol, so a Yundera run
    // that failed to dispatch would stamp a `functional-foss` attempt — silently spending the
    // FOSS line's request and resetting its due-ness, for a run that never touched it.
    void Promise.resolve(this.opts.recordFailedDispatch?.(subject, 'dispatch_failed', scope, line))
      .catch((e) => console.error('could not record a failed dispatch attempt', e))
      .then(() =>
        // Nothing above this can be allowed to leave the claim held, so the record is a promise
        // whose own failure is logged rather than thrown into a place with no handler.
        this.record(subject, { kind: 'error', reason: `dispatch failed: ${reason}` }, new Date(), line),
      ).catch(
      (e) => {
        console.error('could not record a failed dispatch', e);
      },
    );
  }

  /**
   * Newest assay of **any status** per subject — a blocked or errored attempt counts.
   *
   * The sibling of `lastDoneAt`, and it exists because the two answer different questions.
   * Freshness and backlog order want the last *result*; "have we pointed the current standard
   * at this app" wants the last *look*, and a run that blocked every section still looked.
   * Without that distinction a permanently blocked section would keep a subject eligible for
   * ever — see `standardMoved` in `policy.ts`.
   *
   * **`started_at`, not `finished_at`** — the moment the run picked the rubric up is the
   * moment that decides which revision judged it, and a half-hour audit can straddle an
   * edit. `yundera~Terminal` did: it started at 12:04:11 on 2026-08-24, both rubrics were
   * rewritten at 12:12:25, and it finished at 12:12:57. Reading the finish made the
   * scheduler say we had looked at it under the new standard when its own assays record the
   * old shas, so the Store page showed an `older standard` chip on a row the backlog called
   * `fresh` and nothing would re-audit it until `fresh_days` ran out. Comparing the start
   * also errs the safe way: the worst a run that straddled an edit can now do is be audited
   * once more under the standard that is actually in force.
   */
  private lastAttemptAt(
    subjects: string[],
    lineFor: (section: string) => LineKey,
  ): Record<string, Record<LineKey, string | undefined>> {
    return this.newestByLine(subjects, lineFor, (subject, section) => {
      const rec = this.opts.index.latestAny(subject, section);
      // `finished_at` is the fallback, for an assay written before `started_at` was
      // recorded; a blocked one may carry no finish time at all.
      return rec ? String(rec.meta.started_at || rec.meta.finished_at || '') : undefined;
    });
  }

  /**
   * The newest timestamp `valueOf` reads for each subject on each line, `lastDoneAt` and
   * `lastAttemptAt` differing only in which record and which stamp they read.
   */
  private newestByLine(
    subjects: string[],
    lineFor: (section: string) => LineKey,
    valueOf: (subject: string, section: string) => string | undefined,
  ): Record<string, Record<LineKey, string | undefined>> {
    const out: Record<string, Record<LineKey, string | undefined>> = {};
    for (const subject of subjects) {
      const byLine: Record<LineKey, string | undefined> = {};
      // Every section, not a fixed two: a line is as fresh as its most recently completed
      // section, whatever the protocol happens to be made of this month.
      for (const section of this.opts.index.sections()) {
        const at = valueOf(subject, section);
        if (!at) continue;
        const line = lineFor(section);
        const newest = byLine[line];
        if (!newest || at > newest) byLine[line] = at;
      }
      out[subject] = byLine;
    }
    return out;
  }

  /**
   * One tick. Safe to call by hand — the timer and a hand-run tick coalesce, because two
   * ticks racing could both claim under single-flight.
   */
  async tick(opts: { now?: Date } = {}): Promise<TickDecision> {
    // A coalesced call gets a decision it must not read as its own. `lastTick` is written at
    // the *end* of `runTick`, so what comes back here is the decision *before* the one in
    // flight — and a caller that treated it as an answer about its own request would report a
    // run that was never considered. Hence `coalesced`, and hence `POST /assays` answering
    // from the claim it can see rather than from what a tick returned.
    if (this.running) {
      return {
        ...(this.lastTick?.decision ?? { action: 'idle', reason: 'a tick is already running', backlog: 0, reclaimed: [], unparked: [] }),
        coalesced: true,
      };
    }
    this.running = true;
    try {
      return await this.runTick(opts);
    } catch (err) {
      this.opts.events.log({
        level: 'error',
        code: 'TICK_FAILED',
        message: 'The scheduler could not complete a tick',
        detail: { error: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    } finally {
      this.running = false;
    }
  }

  /**
   * The world, as the policy wants it. One reader, so a tick and the queue the page renders
   * cannot disagree about who is stale.
   */
  private async buildInput(opts: { now: Date }): Promise<PolicyInput> {
    const subjects = this.opts.registry.list();
    // A protocol directory that cannot be read must not stop a tick: the standard and line
    // clauses go quiet and every other rule decides exactly as it did before they existed.
    const sections = await this.sections();
    // Which line a *recorded* section belongs to. A section the protocol no longer declares
    // is attributed to the default line rather than dropped, so a retired section's dates go
    // on counting somewhere instead of silently making every subject look never-audited.
    const lineOfSection = new Map(sections.map((s) => [s.id, s.line]));
    const lineFor = (section: string): LineKey =>
      lineOfSection.get(section) ?? DEFAULT_TARGET;
    return {
      now: opts.now,
      constants: this.constants,
      subjects,
      sections,
      lastDoneAt: this.lastDoneAt(subjects, lineFor),
      lastAttemptAt: this.lastAttemptAt(subjects, lineFor),
      standardMovedAt: await this.standardMovedAt(),
      ...(this.opts.subjectVersions
        ? {
            currentVersion: this.opts.subjectVersions(),
            auditedVersion: this.auditedVersion(subjects, lineFor),
          }
        : {}),
      schedule: this.subjects,
      lastFinishedAt: this.lastFinishedAt(),
      ...(Object.keys(this.lastFinishedByLine).length > 0
        ? { lastFinishedAtByLine: { ...this.lastFinishedByLine } }
        : {}),
      lineSince: this.noteLines(sections, opts.now),
      agentBusy: this.opts.agentBusy?.() ?? false,
      armed: this.armed,
      ...(this.opts.trials
        ? {
            queuedTrials: this.opts.trials.queued(),
            runningTrials: this.opts.trials.running(),
          }
        : {}),
      capabilities: this.capabilities(),
      ...(this.opts.leases ? this.leaseInput(sections) : {}),
      ...(this.opts.workshop ? { workshop: await this.workshopInput() } : {}),
    };
  }

  private async workshopInput(): Promise<NonNullable<PolicyInput['workshop']>> {
    const ws = this.opts.workshop!;
    const running = ws.running();
    let slot: Awaited<ReturnType<typeof ws.slot>>;
    try {
      slot = running ? undefined : await ws.slot();
    } catch {
      // The workshop failing to pick must never stop a tick.
      slot = undefined;
    }
    return {
      ...(slot ? { slot } : {}),
      ...(running ? { running } : {}),
    };
  }

  /**
   * What the lease registry has free, and what a run on each line would need of it.
   *
   * `needs` comes from the sections' `requires:`, so a line made of `static` alone — none
   * today, but nothing forbids one — is not held waiting for a browser it would never open.
   */
  private leaseInput(
    sections: { line: LineKey; requires?: string[] }[],
  ): Pick<PolicyInput, 'free' | 'needs'> {
    const leases = this.opts.leases!;
    const ids = this.opts.targets?.ids ?? [DEFAULT_TARGET];
    const cap = leases.capacity(ids);
    const usage = leases.usage(ids);
    const needs: Record<LineKey, { bench: boolean; browser: boolean }> = {};
    for (const section of sections) {
      if (!section.requires) continue;
      const n = (needs[section.line] ??= { bench: false, browser: false });
      if (section.requires.includes('bench')) n.bench = true;
      if (section.requires.includes('browser')) n.browser = true;
    }
    return {
      free: {
        benches: cap.benches,
        browsers: cap.browsers,
        browsersHealthy: usage.browsers.total,
        ...(cap.resting ? { resting: cap.resting } : {}),
      },
      ...(Object.keys(needs).length > 0 ? { needs } : {}),
    };
  }

  /**
   * Record the first moment each scoring line was scheduled, and hand back the map.
   *
   * Written into the object rather than persisted here; the tick's `persist()` saves it. A
   * preview (`previewQueue`) may note a line first, which is the same moment to within a poll.
   */
  private noteLines(
    sections: { line: LineKey; scores: boolean }[],
    now: Date,
  ): Record<LineKey, string> {
    for (const section of sections) {
      if (!section.scores || this.lineSince[section.line]) continue;
      this.lineSince[section.line] =
        section.line === DEFAULT_TARGET ? new Date(0).toISOString() : now.toISOString();
    }
    return { ...this.lineSince };
  }

  /** What a run on this line needs, for the reservation the tick makes. */
  private needsOf(decision: TickDecision, line: LineKey, input: PolicyInput): LeaseNeeds {
    void decision;
    return input.needs?.[line] ?? { bench: true, browser: true };
  }

  /**
   * Which bench capabilities can be claimed, and why not when they cannot.
   *
   * **An absent pool registry means available**, which is deliberately the inverse of
   * `runner/capabilities.ts` and the convention this file has always had: a rig with no pool
   * wired still picks a subject, and the runner is then the thing that records the sections
   * needing a bench as blocked. Two files each writing their own `?? true` is how those two
   * conventions would start disagreeing inside one process, so each says which it is and why.
   */
  private capabilities(): Record<string, { available: boolean; note?: string }> {
    const pools = this.opts.targets;
    if (!pools) return {};
    const out: Record<string, { available: boolean; note?: string }> = {};
    for (const id of pools.ids) {
      const available = pools.leasable(id).length > 0;
      out[id] = {
        available,
        ...(available ? {} : { note: this.benchNote(id) }),
      };
    }
    return out;
  }

  private async runTick(opts: { now?: Date }): Promise<TickDecision> {
    const now = opts.now ?? new Date();
    const input = await this.buildInput({ now });
    const decision = decide(input);

    this.applyReclaims(decision, now);
    this.logGateTransitions(decision);

    // Requested work runs whether or not the loop is armed, and that is what `armed` has
    // meant in practice since long before there was a queue: `POST /assays` never consulted
    // it. The switch stops the loop helping itself — it is not a lock on the agent, and an
    // operator who disarms mid-incident and then presses Audit is asking for that one audit.
    // The Automation page has to say so out loud, because "stopped" over a draining queue is
    // the kind of half-truth that sends somebody looking for a bug in the scheduler.
    // Read per dispatch below, since one tick may now start a request and a backlog run.
    // Every run this tick decided on, in queue order. A single-flight scheduler (no lease
    // registry) decides at most one, so this loop is the old branch run once.
    for (const d of decision.dispatches ?? []) {
      // `armed` gates the loop's own *audits* and nothing else: a request is a person asking,
      // and a background trial is the workshop validating work it already started under its
      // own switch (`workshop.armed`) — requirements §26.
      const mayStart = this.armed || d.source !== 'backlog';
      if (d.action === 'trial' && d.trial) this.startTrial(d, d.trial, decision, input, mayStart);
      else if (d.action === 'workshop' && d.workshop) this.startWorkshop(d, d.workshop);
      else if (d.action === 'audit' && d.subject) {
        this.startAudit(d, d.subject as SubjectKey, decision, input, now, mayStart);
      }
    }

    // An idle tick logs nothing: dispatches and bench-gate transitions are logged above, and
    // "nothing to do" once a tick only buried them in the Activity log. The decision is still
    // on `lastTick` (GET /schedule) for anyone asking why the loop is quiet.

    this.lastTick = { at: now.toISOString(), state: stateLine(decision), decision };
    await this.persist();
    return decision;
  }

  /**
   * Apply the reclaims and unparks the decision made.
   *
   * They are state changes the decision already made; they apply whether or not we are armed,
   * because they are bookkeeping about *our own* claims. In dry-run there are none to apply,
   * which is exactly why this is safe.
   */
  private applyReclaims(decision: TickDecision, now: Date): void {
    for (const r of decision.reclaimed) {
      const cell = this.cell(r.subject, r.line);
      if (cell) {
        cell.claim = undefined;
        cell.try_n = r.try_n;
        if (r.outcome === 'parked') cell.parked_at = now.toISOString();
      }
      this.opts.events.log({
        level: 'warn',
        code: 'CLAIM_RECLAIMED',
        message:
          r.outcome === 'parked'
            ? `An audit that never finished has used up its last attempt`
            : `An audit that never finished has released its subject`,
        subject: r.subject,
        detail: { subject: r.subject, line: r.line, try_n: r.try_n, outcome: r.outcome },
      });
    }
    for (const { subject, line } of decision.unparked) {
      const cell = this.cell(subject, line);
      if (cell) {
        cell.parked_at = undefined;
        cell.try_n = 0;
      }
      this.opts.events.log({
        level: 'info',
        code: 'CLAIM_UNPARKED',
        message: 'A parked subject has served its time and is eligible again',
        subject,
        detail: { subject, line },
      });
    }
  }

  /** Log where a line's bench gate closed or opened since the last tick. Read before `lastTick` moves. */
  private logGateTransitions(decision: TickDecision): void {
    // ── the bench gate, as two transitions ───────────────────────────────────────────────
    // On 2026-08-23 a dead pool put nineteen identical `TICK_BENCH_GATED` rows into the log
    // between 12:00 and 13:22 — the "one row per thing" that alerts exist to end, and the rule
    // `bench.ts` already states for its own probe: "a bench that has been down for two days is
    // one alert and one event, not one event every five minutes". The standing condition lives
    // in the `bench.unreachable` alert; the log's job is to say when it started and when it
    // lifted. Demoting the repeat to `debug` would not have done it — `GET /events` does not
    // filter debug and the Activity page opens at `all`, so the rows would still be there.
    //
    // The *ungate* had no row at all before, and that was the sharper gap: on the same day the
    // pool recovered at 13:23:01 and nothing said so, because the alert stayed open on a second
    // bench that was still broken and its resolution therefore never fired either.
    //
    // Both tested on the gate condition rather than on `reason`, which `benchNote()` rewrites
    // every tick as the countdown ticks down — string equality would never match.
    // Per line, so one pool recovering cannot silence the other's outage — and so a tick that
    // dispatched the Yundera line still announces that the FOSS one is held.
    const gatedNow = gatedLines(decision);
    const gatedBefore = gatedLines(this.lastTick?.decision);
    for (const line of gatedNow) {
      if (gatedBefore.includes(line)) continue;
      this.opts.events.log({
        level: 'warn',
        code: 'TICK_BENCH_GATED',
        message: 'The tick found no demo bench worth claiming, so that platform was not audited',
        detail: { line, reason: decision.reason, backlog: decision.backlog },
      });
    }
    for (const line of gatedBefore) {
      if (gatedNow.includes(line)) continue;
      this.opts.events.log({
        level: 'info',
        code: 'TICK_BENCH_UNGATED',
        message: 'A demo bench is claimable again, so sections that need one can run',
        detail: { line, reason: decision.reason, backlog: decision.backlog },
      });
    }
  }

  /** Start one queued trial — or, unarmed for it, log that it would have been. */
  private startTrial(
    d: TickDispatch,
    slug: string,
    decision: TickDecision,
    input: PolicyInput,
    mayStart: boolean,
  ): void {
    const queued = this.opts.trials?.queued().find((t) => t.slug === slug);
    this.opts.events.log({
      level: 'info',
      code: 'TICK_TRIAL_SELECTED',
      message: mayStart
        ? 'The scheduler took the next trial off the queue'
        : 'The scheduler would have started a trial, but it is not armed',
      detail: { slug, line: d.line, reason: d.reason, backlog: decision.backlog, dry_run: !mayStart },
    });
    if (!mayStart) return;
    const lease = this.reserve(d.line, this.needsOf(decision, d.line, input), `trial ${slug}`);
    if (lease === null) return;
    // No claim, and none is wanted: a trial has no schedule row and must not acquire one.
    // What stops a second dispatch of it is the trial store's own `began_at`.
    void Promise.resolve(this.opts.trials?.dispatch(slug, lease)).catch((err) => {
      this.opts.leases?.release(lease?.id);
      this.trialDispatchFailed(slug, queued?.subject ?? slug, err);
    });
  }

  /**
   * Start one workshop authoring session.
   *
   * No `mayStart`: the workshop offers a slot only when it may be worked — an operator
   * proposal is a request, and an idle one already required `workshop.armed`.
   */
  private startWorkshop(d: TickDispatch, id: string): void {
    const lease = this.reserve(d.line, { bench: true, browser: true }, `workshop ${d.reason.replace(/^workshop — /, '')}`);
    if (lease === null) return;
    this.opts.events.log({
      level: 'info',
      code: 'TICK_WORKSHOP_SELECTED',
      message: 'The scheduler started a workshop authoring session',
      detail: { proposal: id, line: d.line, reason: d.reason },
    });
    void Promise.resolve(this.opts.workshop?.dispatch(id, lease)).catch((err) => {
      this.opts.leases?.release(lease?.id);
      void Promise.resolve(this.opts.workshop?.failed?.(id, (err as Error)?.message ?? String(err))).catch(() => {});
    });
  }

  /** Claim one subject on one line and start its audit — or, unarmed, log that it would have. */
  private startAudit(
    d: TickDispatch,
    subject: SubjectKey,
    decision: TickDecision,
    input: PolicyInput,
    now: Date,
    mayStart: boolean,
  ): void {
    this.opts.events.log({
      level: 'info',
      code: 'TICK_SELECTED',
      message: mayStart
        ? 'The scheduler picked the next app to audit'
        : 'The scheduler would have picked an app, but it is not armed',
      subject,
      detail: {
        subject,
        line: d.line,
        reason: d.reason,
        backlog: decision.backlog,
        try_n: d.try_n ?? 1,
        dry_run: !mayStart,
      },
    });
    if (!mayStart) return;

    // Reserved before the claim, so a pair that vanished between the decision and here (a
    // probe landed in between) costs the subject nothing — no claim was ever opened.
    const lease = this.reserve(d.line, this.needsOf(decision, d.line, input), subject);
    if (lease === null) return;

    // The line the decision picked. A claim belongs to a platform, not to an app: the
    // FOSS line auditing FileBrowser must not stop the Yundera line auditing it too.
    const line = d.line;
    this.subjects[subject] = openClaim({ now, line, schedule: this.subjects[subject] });
    const claim = this.subjects[subject]!.lines![line]!.claim!;
    this.opts.events.log({
      level: 'info',
      code: 'CLAIM_OPENED',
      message: 'The scheduler claimed an app and is starting its audit',
      subject,
      detail: { subject, line, try_n: claim.try_n, since: claim.since },
    });
    // Deliberately not awaited. An audit takes half an hour; a tick that waited for it
    // would hold the timer, and the claim just written is what stops the next tick from
    // starting it again. The dispatcher reports back through `record()`.
    void Promise.resolve(
      this.opts.dispatch?.({
        subject,
        try_n: claim.try_n,
        // **The scheduler's answer, never a caller's.** This is what makes a scope not a
        // return of `depth`: nothing outside this line composes it, and `POST /assays`
        // still takes only a subject.
        ...(d.sections ? { scope: d.sections } : {}),
        target: line,
        ...(lease ? { lease } : {}),
      }),
    ).catch((err) => {
      this.opts.leases?.release(lease?.id);
      this.dispatchFailed(subject, line, d.sections, err);
    });
  }

  /**
   * Why no bench, in one clause. Names the hosts and what each said, because "no usable
   * demo bench" on its own sends whoever reads it to go and look the same thing up.
   */
  /**
   * One line's mutable state on a subject, created on demand.
   *
   * Written through rather than replaced, because `runTick` applies reclaims and unparks by
   * mutating what it finds — the same way it always has, one level down.
   */
  /**
   * The lines this installation knows about, for the migration.
   *
   * Empty when the protocol directory cannot be read — which is a state this scheduler has
   * always had to boot in — and `migrateLines` then keeps every v1 row intact under `legacy`
   * rather than guessing. Read once at load, not per tick: a migration that ran again every
   * hour would keep re-deciding a question it already answered.
   */
  private async knownLines(): Promise<LineKey[]> {
    const sections = await this.sections();
    const lines: LineKey[] = [];
    for (const section of sections) if (!lines.includes(section.line)) lines.push(section.line);
    return lines;
  }

  /** Which line currently holds this subject's claim, if any. */
  private claimedLine(subject: string): LineKey | undefined {
    const lines = this.subjects[subject]?.lines ?? {};
    for (const [line, cell] of Object.entries(lines)) if (cell.claim) return line;
    return undefined;
  }

  private cell(subject: string, line: LineKey): LineSchedule | undefined {
    const row = this.subjects[subject];
    if (!row) return undefined;
    if (!row.lines) row.lines = {};
    // A v1 body that has not been fanned out is this line's state until it is: reading past
    // it would unpark an app the moment the tick touched it.
    if (!row.lines[line]) row.lines[line] = { ...(row.legacy ?? { try_n: 0 }) };
    return row.lines[line];
  }

  private benchNote(capability?: string): string {
    const all = this.opts.targets?.list() ?? [];
    // One pool's rows, so a held FOSS line is not explained by the demo pool's countdowns.
    const poolId = capability;
    // A row with no `pool` belongs to whoever is asking: that is a roster written before
    // pools existed, which `load()` backfills, and it is every row on a single-pool box.
    // Filtering it out would leave the note saying "the pool has not been read" about a pool
    // we had just read.
    const rows = poolId ? all.filter((b) => !b.target || b.target === poolId) : all;
    if (rows.length === 0) return 'the pool has not been read';
    return rows
      .map((b) => {
        if (b.status !== 'healthy') return `${b.name} ${b.status}`;
        if (b.processing) return `${b.name} mid-cleanup`;
        if (b.remaining_min !== undefined && b.remaining_min !== null)
          return `${b.name} only ${(b.remaining_min / 60).toFixed(1)}h left`;
        return `${b.name} no countdown`;
      })
      .join(', ');
  }

  /**
   * A trial dispatcher that threw.
   *
   * The subject equivalent above has a claim to release and a try to charge; this one has
   * neither, by design — a trial owns no schedule row. What it does have is a row of its own
   * that will otherwise sit in the queue for ever advertising work nobody is doing, so the
   * whole job here is to make sure the trial store hears about it. The port marks the row
   * failed; if it cannot, the log is the last word.
   */
  private trialDispatchFailed(slug: string, subject: string, err: unknown): void {
    const reason = err instanceof Error ? err.message : String(err);
    this.opts.events.log({
      level: 'error',
      code: 'TRIAL_FAILED',
      message: 'A trial failed to start',
      detail: { slug, subject, reason },
    });
    void Promise.resolve(this.opts.trials?.failed?.(slug, reason)).catch((e) =>
      console.error('could not mark a trial failed', e),
    );
  }

  /**
   * Look again, soon, because the queue may have moved.
   *
   * Without this a request that arrives while something is running waits out `tick_min` —
   * an hour, by default — after the thing in front of it finished. With it the queue drains
   * at the speed of the work rather than the speed of the timer.
   *
   * **Only when an attempt was recorded**, which is the rule that keeps it from becoming a
   * spin loop. Four `blocked` reasons return in milliseconds without touching the agent
   * (`runner_disabled`, `runner_busy`, `store_unreachable`, `no_protocol`), and `agent_busy`
   * and `agent_auth` cost no try and write no record at all — so for every one of them the
   * *next* tick would decide exactly what this one decided, immediately, for ever. An armed
   * box with the runner switched off would rewrite `events.jsonl` past its trim in seconds.
   * An attempt record is the only proof the queue actually moved, which is invariant 14 read
   * forwards.
   */
  private kick(): void {
    const ms = this.opts.kickMs ?? 1_000;
    if (!ms) return;
    if (this.kickTimer) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = undefined;
      void this.tick().catch((err) => console.error('scheduler kick failed', err));
    }, ms);
    this.kickTimer.unref?.();
  }

  /**
   * Take a (bench, browser) pair for one run, or `null` when the pair the decision counted on
   * is gone. `undefined` means there is no lease registry and nothing to reserve — the
   * single-flight scheduler, where the claim is the only lease there has ever been.
   */
  private reserve(line: LineKey, needs: LeaseNeeds, holder: string): Lease | undefined | null {
    if (!this.opts.leases) return undefined;
    const got = this.opts.leases.reserve(line, needs, holder);
    if (got.ok) return got.lease;
    this.opts.events.log({
      level: 'debug',
      code: 'TICK_IDLE',
      message: `Every ${got.full} was taken before ${holder} could start, so it waits for the next look`,
      detail: { line, holder, full: got.full },
    });
    return null;
  }

  /**
   * Look again soon — for a caller outside `record()` that knows the queue may have moved.
   *
   * A finished **trial** is the case: it never reaches `record()` (it owns no schedule row),
   * but it releases a bench and a browser, and with several lines that pair may be exactly
   * what the next request was waiting for.
   */
  nudge(): void {
    this.kick();
  }

  /** Apply a finished attempt — rows E1, E5–E7. */
  async record(subject: string, outcome: Outcome, now = new Date(), line?: LineKey): Promise<void> {
    // The line this attempt was for. Derived from the claim rather than required of the
    // caller: the runner reports an outcome for a subject, and which platform it was on is
    // something this file already knows — asking the caller would be a second place for the
    // answer to be wrong.
    const forLine = line ?? this.claimedLine(subject) ?? DEFAULT_TARGET;
    const result = recordResult({
      now,
      constants: this.constants,
      subject,
      line: forLine,
      outcome,
      schedule: this.subjects[subject],
    });
    this.subjects[subject] = result.schedule;
    if (result.stampsFinish) {
      this.lastFinished = now.toISOString();
      // Each line's own cooldown: a Yundera audit finishing must not hold the FOSS line.
      this.lastFinishedByLine[forLine] = now.toISOString();
    }
    if (result.parked) {
      this.opts.events.log({
        level: 'warn',
        code: 'CLAIM_PARKED',
        message: 'An app has failed too many times in a row and is being left alone for a while',
        subject,
        detail: {
          subject,
          line: forLine,
          try_n: result.schedule.lines?.[forLine]?.try_n ?? 0,
          until_days: this.constants.stuck_days,
        },
      });
    }
    await this.persist();
    // `verdict` and `error` are exactly the two outcomes that wrote an attempt record, and so
    // exactly the two that can have moved the queue on. See `kick()`.
    if (outcome.kind === 'verdict' || outcome.kind === 'error') this.kick();
  }

  /** Arm the timer. With no argument it runs at whatever cadence the object already holds. */
  start(intervalMs?: number): void {
    const ms = intervalMs ?? this.tickMs;
    if (!ms) return;
    this.tickMs = ms;
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => console.error('scheduler tick failed', err));
    }, ms);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.kickTimer) clearTimeout(this.kickTimer);
    this.kickTimer = undefined;
  }

  private async persist(): Promise<void> {
    try {
      await writeJsonAtomic(this.file, {
        subjects: this.subjects,
        last_finished_at: this.lastFinished,
        ...(Object.keys(this.lastFinishedByLine).length > 0
          ? { last_finished_by_line: this.lastFinishedByLine }
          : {}),
        ...(Object.keys(this.lineSince).length > 0 ? { line_since: this.lineSince } : {}),
        last_tick: this.lastTick,
      } satisfies ScheduleFile);
    } catch (err) {
      console.error('could not write schedule.json', err);
    }
  }
}
