/**
 * `Audit` — the one verb, on every surface that offers it.
 *
 * There were two controls here until 2026-09-01 and they were the last of five spellings for
 * what an operator experiences as one intention. `AssayButton` said `assay now` / `re-assay` /
 * `first assay` and took the single agent immediately, failing outright whenever anything else
 * held it; `FlagControl` said `flag for re-audit` / `flag` and queued. Two verbs was already
 * the second attempt at a vocabulary — and it was still wrong, because *the difference was
 * never the operator's to make*. Whether an audit starts now or waits is a fact about the line,
 * not a choice at the point of pressing, and the control that always worked was the one that
 * looked like it did nothing.
 *
 * So: one button, one word, three states.
 *
 * - **`Audit`** — press it. The request goes in the queue and the tick decides; on an idle box
 *   that means it starts within the second, which is why the label does not promise either.
 * - **`queued · N`** — it is in the line, at that place, and pressing again withdraws it.
 *   Pressing `Audit` twice must never be two requests, and the row has to say so, or the
 *   operator presses it a third time.
 * - **`auditing… mm:ss`** — a clock, not a spinner. After ninety seconds a spinner reads as
 *   hung, and the elapsed time is the difference between a wait and a black box.
 *
 * The *result* is what has to be unmistakable, since the label no longer forecasts it: the row
 * flips the instant the write returns, from the shared poller rather than from a fetch of its
 * own. Four components polling `/assays/current` on four timers meant four slightly different
 * ideas of what was happening.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type { BenchWindow } from '@shared/activity';
import type { ScheduleResponse } from '@shared/schedule';
import { flagSubject, getSchedule, startAssay } from '../data/client';
import { refreshRunStatus, useRunStatus } from '../data/runStatus';
import { useElapsed } from '../hooks/useElapsed';
import { describeLast, mmss } from '../lib/run';

interface Props {
  /** The subject key — `<origin>~<name>`, never the bare label. */
  subject: string;
  /**
   * Whether a request for this app is currently counting, and where it sits.
   *
   * `undefined` means the server sent no queue state at all — no scheduler is wired — and the
   * control renders nothing rather than offering a button that cannot work. That is not the
   * same as "not queued".
   */
  queued: boolean | undefined;
  /** Its 1-based place in the line, when it is in one. */
  position?: number;
  /**
   * Handed whatever the write returned, so a caller rendering the queue can repaint every
   * position in one go rather than fetching again.
   */
  onChanged: (schedule?: ScheduleResponse) => void;
  /** `row` is the control inside a table; `page` is the labelled button beside a heading. */
  variant?: 'row' | 'page';
  /** The app's display name, for the row variant's accessible label. */
  label?: string;
}

export default function AuditControl({
  subject,
  queued,
  position,
  onChanged,
  variant = 'page',
  label,
}: Props) {
  const status = useRunStatus();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasRunning = useRef(0);

  // This app's runs — one per platform at most, and possibly both at once.
  const mine = (status?.runs ?? []).filter((r) => r.subject === subject);
  const ours = mine.length > 0;
  const elapsed = useElapsed(mine.map((r) => r.started_at).sort()[0]);

  // The moment one of *our* runs stops, pull the new report in — each platform's verdict lands
  // on its own, and the page should not wait for the slower one to show the faster.
  useEffect(() => {
    if (mine.length < wasRunning.current) onChanged();
    wasRunning.current = mine.length;
  }, [mine.length, onChanged]);

  const press = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      if (queued) {
        // Withdrawing is the same write the server has always had for dropping a request.
        onChanged(await flagSubject(subject, false));
      } else {
        await startAssay(subject);
        // **Both branches hand back a schedule**, and the asymmetry that used to be here was a
        // bug you could see: `POST /assays` answers with a placement rather than the whole
        // schedule, so the enqueue branch called `onChanged()` empty — and the Store page,
        // whose schedule is fetched once on mount, went on drawing `Audit` on a row the server
        // had already queued. The press appeared to do nothing, which is the exact failure this
        // control was built to end.
        onChanged(await getSchedule());
      }
      // Do not wait for the next poll tick: the whole design rests on the row changing the
      // instant the press lands, because the label no longer says which way it will go.
      await refreshRunStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not queue that audit.');
    } finally {
      setBusy(false);
    }
  }, [subject, queued, onChanged]);

  if (queued === undefined) return null;

  const off = Boolean(status && !status.enabled);
  const disabled = busy || off || ours;
  const title = error ?? titleFor({ off, ours, queued });

  if (variant === 'row') {
    return (
      <RowAuditButton
        queued={queued}
        position={position}
        ours={ours}
        disabled={disabled}
        name={label ?? subject}
        title={title}
        error={error}
        onPress={() => void press()}
      />
    );
  }

  const last = status?.last?.subject === subject ? status.last : null;

  return (
    <PageAuditButton
      queued={queued}
      position={position}
      ours={ours}
      elapsed={elapsed}
      disabled={disabled}
      title={title}
      onPress={() => void press()}
    >
      <AuditNote error={error} pools={status?.benches} queued={queued} last={last} />
    </PageAuditButton>
  );
}

/** The labelled button beside a heading — the word for the state, a clock while auditing — and its note. */
function PageAuditButton({
  queued,
  position,
  ours,
  elapsed,
  disabled,
  title,
  onPress,
  children,
}: {
  queued: boolean;
  position?: number;
  ours: boolean;
  elapsed: number;
  disabled: boolean;
  title: string;
  onPress: () => void;
  children: React.ReactNode;
}) {
  const word = ours ? `auditing… ${mmss(elapsed)}` : queued ? 'queued' : 'Audit';
  return (
    <span className="reassay">
      <button
        className={`btn${queued ? ' auditbtn--on' : ''}`}
        type="button"
        disabled={disabled}
        onClick={onPress}
        aria-pressed={queued}
        title={title}
      >
        {word}
        {queued && position ? ` · ${position}` : ''}
      </button>

      {children}
    </span>
  );
}

/** The one note beside the page button: the error, else a pool that cannot take the audit, else the last result. */
function AuditNote({
  error,
  pools,
  queued,
  last,
}: {
  error: string | null;
  pools: BenchWindow[] | undefined;
  queued: boolean;
  last: Parameters<typeof describeLast>[0] | null;
}) {
  if (error) return <span className="reassay-note reassay-note--bad">{error}</span>;
  // One press asks for an audit on every platform, so the note is about whichever pools
  // cannot currently take one — not about "the pool", which stopped having a referent.
  const empty = pools?.filter((p) => p.leasable === 0) ?? [];
  if (pools && pools.length > 0 && empty.length > 0) return <PoolNote pools={pools} empty={empty} />;
  if (!queued && last) return <span className="reassay-note">{describeLast(last)}</span>;
  return null;
}

/** What pressing would do, or why it cannot be pressed. */
function titleFor({ off, ours, queued }: { off: boolean; ours: boolean; queued: boolean }): string {
  if (off) return 'The runner is off — set runner.enabled in config.yaml';
  if (ours) return 'This app is being audited now.';
  if (queued) return 'This app is in the queue. Press again to withdraw the request.';
  return 'Audit this app on every platform. Each starts as soon as a bench and a browser of its platform are free — immediately if nothing is waiting.';
}

/** The control inside a table row: a glyph for the state, the words in its labels. */
function RowAuditButton({
  queued,
  position,
  ours,
  disabled,
  name,
  title,
  error,
  onPress,
}: {
  queued: boolean;
  position?: number;
  ours: boolean;
  disabled: boolean;
  name: string;
  title: string;
  error: string | null;
  onPress: () => void;
}) {
  return (
    <span className="row-audit">
      <button
        className={`btn btn--sm row-audit__btn${queued ? ' row-audit__btn--on' : ''}`}
        type="button"
        disabled={disabled}
        onClick={onPress}
        aria-pressed={queued}
        aria-label={`${queued ? 'Withdraw the audit request for' : 'Audit'} ${name}`}
        title={title}
      >
        {ours ? '◴' : queued ? `⏳${position ? ` ${position}` : ''}` : 'Audit'}
      </button>
      {error ? <span className="row-action__err" role="alert">!</span> : null}
    </span>
  );
}

/**
 * The condition *and* when it lifts. Naming only the fault leaves an operator with nowhere to
 * go and nothing to wait for. Since the queue, a dead pool no longer degrades a run — it holds
 * the line — so the note says that instead.
 */
function PoolNote({ pools, empty }: { pools: BenchWindow[] | undefined; empty: BenchWindow[] }) {
  return (
    <span className="reassay-note">
      {empty.length === pools?.length
        ? 'no usable bench'
        : `no usable ${empty.map((p) => p.label).join(', ')} bench`}
      {' '}— that line waits rather than auditing half the rubric
      {empty[0]?.window ? ` · ${empty[0].window}` : ''}
    </span>
  );
}
