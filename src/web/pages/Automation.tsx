/**
 * Automation — the loop that audits every app in turn, and the two questions you have about
 * it: is it on, and what is it going to do next.
 *
 * The loop is not new here. `scheduler/` has driven it since P3; what this page adds is a
 * switch that does not require editing `config.yaml` and a restart, and a view of the queue
 * the pick comes out of. Blocks in the order the questions arrive: the switch and why it is or
 * is not currently doing anything, what it last decided, and the queue. The numbers it runs by
 * are tuned on Settings → Automation (they were a block here until 2026-10-05).
 *
 * It degrades like Activity does — every block falls back to a sentence rather than an
 * error, because a page about whether the machine is running must render when it is not.
 */
import { subjectName } from '@shared/subject';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import type { LineHold, QueueRow, QueueState, RequestRow, ScheduleResponse } from '@shared/schedule';
import AuditControl from '../components/AuditControl';
import { ErrorState, Loading, Notice } from '../components/Ui';
import {
  flagSubject,
  getSchedule,
  setArmed,
  tickNow,
} from '../data/client';
import { plural, since, stamp, until } from '../lib/format';

const REFRESH_MS = 15_000;

/**
 * Why a row is where it is, in words. The state word is never carried by colour alone — the
 * same rule the bench and port rows follow.
 */
const STATE_LABEL: Record<QueueState, string> = {
  running: 'being audited now',
  retry: 'retrying after an error',
  never: 'never audited',
  due: 'due',
  fresh: 'recently audited',
  parked: 'parked',
};

export default function Automation() {
  const [data, setData] = useState<ScheduleResponse | null>(null);
  const [error, setError] = useState<Error | null>(null);
  /** Set while a button is in flight, so the switch cannot be pressed twice. */
  const [busy, setBusy] = useState<'arm' | 'tick' | null>(null);

  const refresh = useCallback(async () => {
    try {
      setData(await getSchedule());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  /** Both buttons answer with the full state, so neither optimistically guesses at it. */
  const act = useCallback(async (which: 'arm' | 'tick', run: () => Promise<ScheduleResponse>) => {
    setBusy(which);
    try {
      setData(await run());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setBusy(null);
    }
  }, []);

  /**
   * Repaint from the schedule a flag write returned.
   *
   * The response is the whole schedule, so the row moves into or out of the backlog and every
   * position below it renumbers in the same paint. Nothing is guessed at optimistically:
   * whether a flag actually produces a queue position depends on rules this page does not hold
   * a copy of — and since a flag now releases a park, a parked row can become position 1.
   *
   * The request itself lives in `FlagControl`, shared with the Store table and the subject
   * page. This is only what to do with the answer.
   */
  const flag = useCallback((schedule: ScheduleResponse) => {
    setData(schedule);
    setError(null);
  }, []);

  if (!data && error) return <ErrorState error={error} what="automated mode" />;
  if (!data) return <Loading what="automated mode" />;

  const wired = data.armed !== null;
  const runningRows = data.queue.filter((r) => r.state === 'running');
  const backlog = data.queue.filter((r) => r.position !== undefined);
  /** What a person asked for — the line's foreground. Background rows follow it (requirements §26). */
  const asked = data.requests.filter((r) => !r.background);

  return (
    <div className="page page--wide">
      {error ? (
        <Notice tone="error" title="This page is not refreshing">
          {error.message} Whatever the loop was doing, it is still doing — this is the view,
          not the driver.
        </Notice>
      ) : null}

      {!wired ? (
        <Notice tone="warn" title="No scheduler is wired up">
          This build has no driver, so there is nothing to start. Audits can still be run by
          hand from an app’s own page.
        </Notice>
      ) : null}

      {/* ── the switch ───────────────────────────────────────────────────── */}
      <AutoSwitch
        data={data}
        wired={wired}
        asked={asked.length}
        runningRows={runningRows}
        busy={busy}
        act={act}
      />

      {/* ── what it last decided, and when it decides again ───────────────── */}
      <LastDecision
        data={data}
        wired={wired}
        backlog={backlog}
        running={runningRows.length > 0}
        busy={busy}
        act={act}
      />

      {/* ── what somebody asked for ───────────────────────────────────────── */}
      {/* Its own section, above the backlog and not merged into it, because they answer
          different questions. This is work the loop was *told* to do: it drains in the order
          it was asked for, ahead of all background work, and it runs whether or not the switch
          above is on. The backlog is the rotation the loop works out for itself, which that
          switch gates. Rendering them as one list is how an operator comes to believe a
          request started something, or that stopping the loop stopped their audit. */}
      <RequestedSection data={data} asked={asked.length} onChanged={flag} />

      {/* ── the backlog the loop works out for itself ─────────────────────── */}
      <section className="act-section">
        <h2 className="act-h">
          Backlog <span className="act-count">{data.queue.length}</span>
        </h2>

        {data.queue.length === 0 ? (
          <div className="act-quiet">
            The registry is empty, so there is nothing to audit.
            {data.registry.live ? null : ' The app list has not been read from GitHub yet.'}
          </div>
        ) : (
          <div className="env">
            {data.queue.map((row) => (
              <QueueLine
                key={row.subject}
                row={row}
                maxTries={data.constants.max_tries}
                onFlag={flag}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
type Busy = 'arm' | 'tick' | null;
type Act = (which: 'arm' | 'tick', run: () => Promise<ScheduleResponse>) => Promise<void>;
type Line = NonNullable<ScheduleResponse['lines']>[number];

/** The switch, and why it is or is not currently doing anything. */
function AutoSwitch({
  data,
  wired,
  asked,
  runningRows,
  busy,
  act,
}: {
  data: ScheduleResponse;
  wired: boolean;
  /** How many requests a person made — they run whether or not the switch is on. */
  asked: number;
  runningRows: QueueRow[];
  busy: Busy;
  act: Act;
}) {
  const armed = data.armed === true;
  const runnerOff = data.runner_enabled === false;
  return (
    <section className="act-section">
      <h2 className="act-h">Automated mode</h2>

      <div className="auto-switch" data-armed={armed ? 'yes' : 'no'}>
        <div className="auto-switch-state">
          <span className="auto-dot" aria-hidden="true" />
          <div>
            <div className="auto-state-word">{armed ? 'Running' : 'Stopped'}</div>
            <div className="auto-state-sub">
              {switchSubtext(armed, asked, data.constants.cooldown_min)}
            </div>
          </div>
        </div>
        <button
          type="button"
          className={`btn auto-btn ${armed ? 'auto-btn--stop' : 'auto-btn--start'}`}
          disabled={!wired || busy !== null}
          onClick={() => void act('arm', () => setArmed(!armed))}
        >
          {busy === 'arm' ? 'working…' : armed ? 'Stop' : 'Start'}
        </button>
      </div>

      {/* Stopping is only "claim nothing further" — say so before it is pressed, not
          after, because the alternative reading is that Stop kills the audit in flight. */}
      {armed && runningRows.length > 0 ? (
        <div className="backlog-note">
          <span aria-hidden="true">◴</span>
          <span>
            {runningRows.map((r) => subjectName(r.subject)).join(', ')}{' '}
            {runningRows.length === 1 ? 'is' : 'are'} being audited now. Stopping lets{' '}
            {runningRows.length === 1 ? 'it' : 'them'} finish and record — nothing new starts
            after.
          </span>
        </div>
      ) : null}

      {runnerOff ? (
        <Notice tone="warn" title="The runner is switched off">
          The scheduler will pick an app and then be told the runner is disabled, so no
          audit happens. Turn it on in <Link to="/settings/automation">Settings</Link> — it is
          a separate switch on purpose, because it also gates audits you start by hand.
        </Notice>
      ) : null}

      {data.armed_source === 'override' ? (
        <div className="auto-foot">
          Running on a value <code>config.yaml</code> does not hold — it says{' '}
          <code>armed: {String(data.armed_default)}</code>. The switch above writes the file.
        </div>
      ) : null}
    </section>
  );
}

/** The sentence under the switch's state word. */
function switchSubtext(armed: boolean, asked: number, cooldownMin: number): string {
  if (armed) {
    return `Working through the backlog on every platform at once — as many apps as there are free benches and browsers — after everything somebody asked for, each bench resting ${cooldownMin} minutes between jobs.`;
  }
  if (asked > 0) {
    return `The backlog is not being worked. ${plural(asked, 'request')} will still run — this switch stops the loop helping itself, not work somebody asked for.`;
  }
  return 'The backlog is not being worked. Audits you ask for still run.';
}

/** What the loop last decided, and when it decides again. */
function LastDecision({
  data,
  wired,
  backlog,
  running,
  busy,
  act,
}: {
  data: ScheduleResponse;
  wired: boolean;
  backlog: QueueRow[];
  running: boolean;
  busy: Busy;
  act: Act;
}) {
  const next = backlog.find((r) => r.state !== 'running');
  const held = data.last_tick?.decision.held;
  return (
    <section className="act-section">
      <h2 className="act-h">
        Last decision
        <button
          type="button"
          className="btn btn--sm act-h-action"
          disabled={!wired || busy !== null}
          onClick={() => void act('tick', () => tickNow())}
        >
          {busy === 'tick' ? 'deciding…' : 'decide now'}
        </button>
      </h2>

      {data.last_tick ? (
        <div className="auto-tick">
          <div className="auto-tick-state">{data.last_tick.state}</div>
          <div className="auto-tick-when">
            {stamp(data.last_tick.at)} · {since(data.last_tick.at)}
            {data.next_tick_at ? <> · next check {until(data.next_tick_at)}</> : null}
          </div>
        </div>
      ) : (
        <div className="act-quiet">
          The scheduler has not decided anything yet. It decides on boot and every{' '}
          {data.constants.tick_min} minutes after that.
        </div>
      )}

      <div className="auto-facts">
        <Fact label="Backlog" value={`${backlog.length} of ${data.queue.length}`} />
        <Fact
          label="Next up"
          value={
            next ? subjectName(next.subject) : running ? 'after the current one' : 'nothing due'
          }
        />
        {/* With a lease registry the gap belongs to each bench (requirements §26); the
            per-platform countdown is only what a single-flight rig still runs on. */}
        <Fact label={data.browsers ? 'Bench rest' : 'Cooldown'} value={cooldownText(data)} />
        <Fact label="Checks every" value={`${data.constants.tick_min}m`} />
        <Fact label="Re-audits after" value={`${data.constants.fresh_days}d`} />
        <Fact label="Gives up after" value={`${data.constants.max_tries} failed tries`} />
      </div>

      {/* One row per platform: each has its own line and its own benches, each bench its own rest,
          and shares the browsers with the others. "Full" and "no usable bench" are different
          facts — a busy pool is working — so the row says which. */}
      {data.lines && data.lines.length > 0 ? (
        <div className="auto-lines">
          {data.lines.map((l) => (
            <LineRow key={l.line} line={l} hold={held?.find((h) => h.line === l.line)} />
          ))}
          {data.browsers ? (
            <div className="auto-line">
              <span className="auto-line__name">Browsers</span>
              <span className="auto-line__cap num">
                {data.browsers.free} of {data.browsers.total} free
              </span>
              <span className="auto-line__cool dim">shared by every platform</span>
              <span className="auto-line__why" />
            </div>
          ) : null}
        </div>
      ) : null}

      {/* The freshness rule is the one number that decides whether "continuous" means a
          carousel or a weekly sweep, and it is not obvious from the number alone. */}
      <div className="auto-foot">
        The backlog is worked by kind: apps that changed in the store or were never audited
        first, then retries, then the workshop’s own work, then apps past{' '}
        {data.constants.fresh_days} days, and last — as filler — apps only the standard moved
        under. Anything somebody asks for goes before all of it, in the order it was asked.
        The loop idles only when none of that is due. The cadence,
        retries and bench guard are set in <Link to="/settings/automation">Settings</Link>.
      </div>
    </section>
  );
}

/** The gap between jobs: per bench with a lease registry, a countdown on a single-flight rig. */
function cooldownText(data: ScheduleResponse): string {
  const cooldown = data.constants.cooldown_min;
  if (data.browsers) return `${cooldown}m between jobs`;
  if (data.cooldown_left_min > 0) return `${data.cooldown_left_min}m left of ${cooldown}m`;
  return `clear (${cooldown}m between audits)`;
}

/** One platform's line: its benches, their rest, and why the last decision held it. */
function LineRow({ line: l, hold }: { line: Line; hold: LineHold | undefined }) {
  return (
    <div className="auto-line" data-why={hold?.why}>
      <span className="auto-line__name">{l.label}</span>
      {l.benches ? (
        <span className="auto-line__cap num">
          {l.benches.free} of {l.benches.total} {l.benches.total === 1 ? 'bench' : 'benches'} free
        </span>
      ) : null}
      <span className="auto-line__cool">{restText(l)}</span>
      <span className="auto-line__why dim">{hold ? hold.reason : ''}</span>
    </div>
  );
}

function restText(l: Line): string {
  if (l.benches) return l.benches.resting ? `${l.benches.resting} resting` : 'none resting';
  return l.cooldown_left_min > 0 ? `cooldown ${l.cooldown_left_min}m` : 'no cooldown';
}

/** What somebody asked for, and why the head of that line is not moving when it is not. */
function RequestedSection({
  data,
  asked,
  onChanged,
}: {
  data: ScheduleResponse;
  asked: number;
  onChanged: (s: ScheduleResponse) => void;
}) {
  const requested = data.requests;
  /**
   * The head of the request queue, when there is one and nothing is moving.
   *
   * Read off the last decision rather than recomputed here: `waiting_on` is set by the same
   * function that made the pick, so the page cannot disagree with the loop about which item
   * is being held up or why.
   */
  const waitingOn = data.last_tick?.decision.waiting_on ?? null;
  return (
    <section className="act-section">
      <h2 className="act-h">
        Requested <span className="act-count">{asked}</span>
      </h2>

      {requested.length === 0 ? (
        <div className="act-quiet">
          Nothing has been asked for. Press <strong>Audit</strong> on any app to put it here.
        </div>
      ) : (
        <div className="env">
          {requested.map((row) => (
            <RequestLine key={`${row.kind}:${row.id}`} row={row} onChanged={onChanged} />
          ))}
        </div>
      )}

      {/* The one thing no row can say: why the head is not moving. Without it "waiting" and
          "nothing is happening" render identically, and the operator has no way to tell a
          queue that is working from one that is stuck. */}
      {waitingOn ? (
        <div className="backlog-note">
          <span aria-hidden="true">▨</span>
          <span>
            Nothing is starting — {data.last_tick?.decision.reason ?? 'the loop is waiting'}.
            The queue holds rather than skipping, so {waitingOn} and everything behind it wait
            for this to clear.
          </span>
        </div>
      ) : null}
      {/* The workshop is last in this line and says why it is not starting, which is a
          different thing from the queue being stuck: it is waiting for quiet on purpose. */}
      {data.last_tick?.decision.workshop_hold ? (
        <div className="backlog-note">
          <span aria-hidden="true">⚒</span>
          <span>The workshop {data.last_tick.decision.workshop_hold}.</span>
        </div>
      ) : null}
    </section>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="auto-fact">
      <div className="auto-fact-label">{label}</div>
      <div className="auto-fact-value">{value}</div>
    </div>
  );
}

/**
 * One row. Eligible subjects carry their position, everyone else carries the reason they do
 * not have one — "why is my app not being tested" is the question this list answers.
 */
function QueueLine({
  row,
  maxTries,
  onFlag,
}: {
  row: QueueRow;
  maxTries: number;
  onFlag: (schedule: ScheduleResponse) => void;
}) {
  return (
    <div className="env-row auto-row" data-state={row.state} data-flagged={String(Boolean(row.flagged))}>
      <span className="auto-pos" aria-hidden="true">
        {row.position ?? '·'}
      </span>
      <Link className="env-name" to={`/s/${encodeURIComponent(row.subject)}`}>
        {subjectName(row.subject)}
      </Link>
      <span className="env-status">{STATE_LABEL[row.state]}</span>
      <span className="env-note">{note(row, maxTries)}</span>
      <FlagCell row={row} onChanged={onFlag} />
    </div>
  );
}

/**
 * The flag, on the row it applies to.
 *
 * Only on rows where it would mean something — which since 2026-08-31 includes a **parked**
 * one. It did not: `plan()` skips a parked row before it looks at any eligibility clause, so
 * flagging one changed nothing and the control was hidden rather than lie about it. That left
 * the one row an operator most wants to act on as the one row offering nothing, which is how
 * `yundera~UptimeKuma` sat parked for three days with no control anywhere on the page.
 * `Scheduler.setFlagged` now releases the park, so the button means what it says. A `running`
 * subject is still exempt: it is being looked at right now, and the flag would be spent by the
 * attempt already in flight.
 *
 * `AuditControl` rather than a button of its own — it is the same verb as the Store table's
 * and the subject page's, and five spellings of one action is what this replaced.
 */
function FlagCell({ row, onChanged }: { row: QueueRow; onChanged: (s: ScheduleResponse) => void }) {
  if (row.state === 'running') {
    return <span className="auto-flag" aria-hidden="true" />;
  }
  return (
    <span className="auto-flag">
      <AuditControl
        variant="row"
        subject={row.subject}
        label={subjectName(row.subject)}
        queued={Boolean(row.flagged)}
        onChanged={(next) => next && onChanged(next)}
      />
    </span>
  );
}

/**
 * One thing somebody asked for.
 *
 * Deliberately a different row from `QueueLine`: a request has a place in a line and a kind,
 * and a backlog row has a staleness and a try count. Rendering both through one component
 * meant one of the two sets of columns was always empty and the other always needed a caveat.
 */
function RequestLine({
  row,
  onChanged,
}: {
  row: RequestRow;
  onChanged: (s: ScheduleResponse) => void;
}) {
  return (
    <div className="env-row auto-row" data-state={row.state}>
      <span className="auto-pos num">{row.position}</span>
      <span className="env-name">
        {row.kind === 'trial' ? (
          <Link to={`/trials/${encodeURIComponent(row.id)}`}>{row.label}</Link>
        ) : row.kind === 'workshop' ? (
          // An idle candidate has no proposal yet (`cand:…`), so it links to the page, not a row.
          <Link to={row.id.startsWith('cand:') ? '/workshop' : `/workshop/${encodeURIComponent(row.id)}`}>{row.label}</Link>
        ) : (
          <Link to={`/s/${encodeURIComponent(row.id)}`}>{row.label}</Link>
        )}
      </span>
      <span className="env-status">
        {row.kind === 'workshop'
          ? row.state === 'running'
            ? 'being authored now'
            : row.background
              ? 'workshop · background'
              : 'workshop'
          : row.state === 'running'
            ? 'being audited now'
            : row.kind === 'trial'
              ? row.background
                ? 'validation · background'
                : 'trial'
              : 'audit'}
      </span>
      <span className="env-note">
        {row.background ? `queued ${since(row.requested_at)}` : `asked for ${since(row.requested_at)}`}
      </span>
      {/* Only an audit can be withdrawn from here. A trial is a whole record with its own
          files — dropping it is a delete, and it lives on the trial's own page where the
          consequence is visible. */}
      <span className="auto-flag">
        {row.kind === 'audit' && row.state !== 'running' ? (
          <WithdrawButton subject={row.id} label={row.label} onChanged={onChanged} />
        ) : null}
      </span>
    </div>
  );
}

/** Take one request back out of the line. The same write the row control makes. */
function WithdrawButton({
  subject,
  label,
  onChanged,
}: {
  subject: string;
  label: string;
  onChanged: (s: ScheduleResponse) => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      className="btn btn--sm"
      type="button"
      disabled={busy}
      title={`Withdraw the audit request for ${label}`}
      aria-label={`Withdraw the audit request for ${label}`}
      onClick={() => {
        setBusy(true);
        void flagSubject(subject, false)
          .then(onChanged)
          .finally(() => setBusy(false));
      }}
    >
      ×
    </button>
  );
}

function note(row: QueueRow, maxTries: number): string {
  if (row.state === 'running') return `claimed ${since(row.claim_since)}`;
  if (row.state === 'parked')
    return `${row.try_n} of ${maxTries} tries failed · parked ${since(row.parked_at)}`;
  if (row.state === 'never') return 'no result on file';
  const last = row.last_done_at ? `last ${stamp(row.last_done_at)}` : '';
  if (row.state === 'retry') return `try ${row.try_n + 1} of ${maxTries} · ${last}`;
  // Otherwise a row audited yesterday reads as `due` with a recent date beside it and no
  // account of itself. This is the whole of the explanation: the calendar did not make it
  // due — an edit to the rubric did, or the app moved, or somebody asked. Three independent
  // reasons, and a row can carry all of them.
  const why = [
    row.standard_moved ? 'standard revised since' : '',
    row.subject_changed ? 'app changed in the store' : '',
    row.flagged ? 'flagged for re-audit' : '',
  ].filter(Boolean);
  // The tier is what set the row's place in the line (requirements §26). `never`, `retry`
  // and app-changed already say so in their own words; stale and filler are otherwise a date.
  const tier = row.tier === 'stale' ? 'stale' : row.tier === 'standard' ? 'filler' : '';
  return [tier, last, ...why].filter(Boolean).join(' · ');
}
