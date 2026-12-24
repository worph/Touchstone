/**
 * The Workshop — the one place Touchstone *makes* rather than judges.
 *
 * A proposal is a change to one app's store listing that Touchstone authors against a leased
 * bench, validates with trials on every platform the standard covers, and — within a daily
 * quota — submits under the configured GitHub account: as a pull request, or, with
 * `workshop.delivery: push`, as a fast-forward of the store's branch (docs/auto-app-pr.md §14).
 *
 * Every verb on this page is the operator's and appears nowhere else: the chat and the admin
 * MCP can read the workshop but cannot propose, open a PR, discard, arm it or clear what it
 * remembers, because each of those ends in a pull request under a person's identity.
 *
 * Things the page must be honest about:
 *
 * - **A ready proposal has passed, it has not merged.** Nothing here moves a hallmark; that
 *   happens when the change is on the store's branch — merged, or pushed — and the ordinary
 *   loop audits what the store offers.
 * - **A push is not reviewed.** The button says where it goes and asks first, and Revert is
 *   beside every push so undoing one is as cheap as making it.
 * - **Memory is not a queue.** A task the workshop tried and gave up on waits for its input
 *   to change — the app, the standard, the wish file — and Retry is how a person says "try
 *   again anyway".
 */

import { useCallback, useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';

import {
  WISH_BUCKETS,
  wishBucket,
  wishStatus,
  type CandidateRow,
  type PrMergeable,
  type ProposalDetail,
  type ProposalPr,
  type ProposalSummary,
  type WishBucket,
  type WishRow,
  type WorkshopView,
} from '@shared/workshop';
import { ErrorState, Loading, Notice } from '../components/Ui';
import {
  armWorkshop,
  discardProposal,
  forgetTask,
  getProposal,
  revertProposal,
  getWorkshop,
  proposeWork,
  setControl,
  submitProposal,
} from '../data/client';
import { useAsync } from '../hooks/useAsync';
import { since, until } from '../lib/format';

const ACTIVE = new Set(['queued', 'authoring', 'validating', 'revising', 'ready', 'submitted']);

const STATE_WORD: Record<string, string> = {
  queued: 'waiting for quiet',
  authoring: 'authoring now',
  validating: 'validating',
  revising: 'back for another round',
  ready: 'ready to submit',
  submitted: 'pull request open',
  merged: 'merged',
  reverted: 'pushed, then reverted',
  closed: 'closed unmerged',
  failed: 'given up',
  cannot: 'cannot be done',
  discarded: 'discarded',
};

const KIND_WORD = { fix: 'fix', currency: 'update', wish: 'add' } as const;

/**
 * The three long lists share one slot under State and In flight, which stay on top because
 * they are what an operator acts on. The tab is in `?tab=` so a link can open one directly.
 */
const LIST_TABS = [
  { id: 'candidates', label: 'Candidates' },
  { id: 'wishlist', label: 'Wishlist' },
  { id: 'history', label: 'History' },
] as const;
type ListTab = (typeof LIST_TABS)[number]['id'];

/** Forgetting the last attempt is what makes a task eligible again — say that, not the mechanism. */
const RETRY_TITLE =
  'Forget the last attempt, so this becomes eligible again and is picked up like any other candidate. ' +
  'It costs another authoring round; if nothing has changed, it will likely end the same way.';

/**
 * The first sentence of an outcome reason, the rest folded away. A `cannot` reason is the
 * author's whole write-up — registry evidence, what it tried, what would unblock it — and
 * printed inline it buries the list it sits in.
 */
function firstSentence(text: string): string {
  const flat = text.trim();
  const m = /^[\s\S]*?[.!?](?=\s|$)/.exec(flat);
  const head = (m ? m[0] : flat).split('\n')[0]!.trim();
  return head.length > 240 ? `${head.slice(0, 240).trimEnd()}…` : head;
}

function Reason({ text }: { text: string }) {
  const head = firstSentence(text);
  if (head === text.trim()) return <>{head}</>;
  return (
    <details className="ws-reason">
      <summary>{head}</summary>
      <div className="ws-reason-body">{text.trim()}</div>
    </details>
  );
}

type Delivery = WorkshopView['delivery'];

/** What the submit button says: where the change goes. */
const submitWord = (d: Delivery) => (d.mode === 'push' ? `Push to ${d.branch}` : 'Open PR');

/** A push lands unreviewed, so it asks first. A pull request is reviewed on GitHub. */
function submit(id: string, app: string, d: Delivery): Promise<unknown> {
  if (d.mode === 'push' && !window.confirm(`Push ${app} to ${d.branch}? Nobody reviews a push — it lands as soon as you confirm.`)) {
    return Promise.resolve();
  }
  return submitProposal(id);
}

function revert(id: string, app: string, branch: string): Promise<unknown> {
  if (!window.confirm(`Revert ${app} on ${branch}? Its directory goes back to what it was before Touchstone's push.`)) {
    return Promise.resolve();
  }
  return revertProposal(id);
}

/** The pushed commit, linked, and whether it was reverted. */
function PushedChip({ p }: { p: ProposalSummary | ProposalDetail['proposal'] }) {
  const d = p.delivered;
  if (!d) return null;
  return (
    <>
      {' '}
      <a className="dim" href={d.url} target="_blank" rel="noreferrer" title={`pushed to ${d.branch} ${since(d.at)}`}>
        <code>{d.commit.slice(0, 7)}</code>
      </a>
      {d.reverted ? <span className="dim"> · reverted {since(d.reverted.at)}</span> : null}
    </>
  );
}

/** The intro: where a proposal goes, and what has to happen before it moves a verdict. */
function DeliveryLede({ v }: { v: WorkshopView }) {
  return (
    <p className="dim" style={{ marginTop: -6 }}>
      Proposals Touchstone authors against a bench, validates on every platform and submits to{' '}
      <strong>{v.origin}</strong>{' '}
      {v.delivery.mode === 'push' ? (
        <>
          by pushing to <code>{v.delivery.branch}</code> — at most {v.prs_per_day} a day, with nobody reviewing.
          Nothing here moves a verdict until the next audit of what was pushed.
        </>
      ) : (
        <>
          as pull requests — at most {v.prs_per_day} a day, never merged by itself. Nothing here moves a verdict until a
          person merges.
        </>
      )}
    </p>
  );
}

/** Beside the GitHub account: the first thing in the way, or else what the token lets the workshop do. */
function githubNote(v: WorkshopView): string {
  const problems = v.github.problems.join('; ');
  if (problems) return problems;
  if (v.github.label === false) return 'the "touchstone" label is missing — create it once by hand';
  if (v.github.state === 'unconfigured') return 'no token yet';
  return v.delivery.mode === 'push' ? `can push to ${v.delivery.branch}` : 'can push touchstone/… branches and open pull requests';
}

function GitHubRow({ v }: { v: WorkshopView }) {
  const { state } = v.github;
  return (
    <div className="env-row" data-status={state === 'ok' ? 'healthy' : state === 'unconfigured' ? 'unconfigured' : 'unreachable'}>
      <span className="env-name">GitHub</span>
      <span className="env-status">{state === 'ok' ? `as ${v.github.login}` : state === 'unconfigured' ? 'no token' : state}</span>
      <span className="env-note">
        {v.github.repo ? `${v.github.repo} · ` : ''}
        {githubNote(v)}
        {' · '}
        <Link to="/settings/workshop">{state === 'ok' ? 'token in Settings' : 'set it in Settings'}</Link>
      </span>
    </div>
  );
}

/** How the workshop is set up and what it is doing: one row per switch, each with its own verb. */
function StatePanel({ v, onAct }: { v: WorkshopView; onAct: (w: () => Promise<unknown>) => Promise<void> }) {
  return (
    <section className="act-section">
      <h2 className="act-h">State</h2>
      <div className="env">
        <GitHubRow v={v} />
        <div className="env-row" data-status="unconfigured">
          <span className="env-name">Delivers</span>
          <span className="env-status">{v.delivery.mode === 'push' ? `push to ${v.delivery.branch}` : 'pull request'}</span>
          <span className="env-note">
            {v.delivery.mode === 'push'
              ? 'Fast-forward only, inside the app\'s directory only, and nobody reviews it — Revert is on every push.'
              : 'A touchstone/… branch and a labelled pull request that a person merges.'}{' '}
            Set by <code>workshop.delivery</code> in config.yaml.
          </span>
        </div>
        <div className="env-row" data-status={v.armed ? 'healthy' : 'unconfigured'}>
          <span className="env-name">Picks work</span>
          <span className="env-status">{v.armed ? 'armed' : 'off'}</span>
          <span className="env-note ctl-row" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <span>
              {v.armed
                ? 'Picks its own work when the queue is quiet.'
                : 'Only what a person proposes is authored.'}
            </span>
            <button className="btn btn--sm" type="button" onClick={() => void onAct(() => armWorkshop(!v.armed))}>
              {v.armed ? 'Disarm' : 'Arm'}
            </button>
          </span>
        </div>
        <div className="env-row" data-status={v.auto_submit ? 'healthy' : 'unconfigured'}>
          <span className="env-name">Submits</span>
          <span className="env-status">{v.auto_submit ? 'automatically' : 'on approval'}</span>
          <span className="env-note ctl-row" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <span>
              {v.auto_submit
                ? 'A proposal that passes validation is submitted by itself, within the quota.'
                : 'A person presses the button on every ready proposal.'}
            </span>
            <button
              className="btn btn--sm"
              type="button"
              onClick={() => void onAct(() => setControl('workshop.auto_submit', !v.auto_submit))}
            >
              {v.auto_submit ? 'Require approval' : 'Submit automatically'}
            </button>
          </span>
        </div>
        <div className="env-row" data-status={v.quota.allowed ? 'healthy' : 'unconfigured'}>
          <span className="env-name">Quota</span>
          <span className="env-status">
            {v.quota.opened_last_24h} of {v.prs_per_day} today
          </span>
          <span className="env-note">
            {v.prs_per_day === 0
              ? 'Dry run: proposals are built and validated but never opened.'
              : v.quota.allowed
                ? 'A slot is free.'
                : `Next slot ${until(v.quota.next_slot_at)}.`}
            {' · '}
            <Link to="/settings/workshop">change in Settings</Link>
          </span>
        </div>
        {v.live ? (
          <div className="env-row auto-row" data-state="running">
            <span className="env-name">Now</span>
            <span className="env-status">
              <Link to={`/workshop/${v.live.id}`}>
                {KIND_WORD[v.live.kind]} {v.live.app}
              </Link>
            </span>
            <span className="env-note">round {v.live.round} · started {since(v.live.started_at)}</span>
          </div>
        ) : null}
      </div>
    </section>
  );
}

/** The number on a list tab: what can be picked, what is wished for, what is finished. */
function tabCount(tab: ListTab, v: WorkshopView, done: ProposalSummary[]): number {
  if (tab === 'candidates') return v.candidates.filter((c) => c.eligible).length;
  if (tab === 'wishlist') return v.wishlist.length;
  return done.length;
}

export default function Workshop() {
  const { id } = useParams<{ id: string }>();
  const [params, setParams] = useSearchParams();
  const tab: ListTab = LIST_TABS.find((t) => t.id === params.get('tab'))?.id ?? 'candidates';
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const view = useAsync(() => getWorkshop(), [nonce]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const t = setInterval(reload, 15_000);
    return () => clearInterval(t);
  }, [reload]);

  const act = useCallback(
    async (work: () => Promise<unknown>) => {
      setError(null);
      try {
        await work();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        reload();
      }
    },
    [reload],
  );

  if (view.error && !view.data) return <div className="page"><ErrorState error={view.error} what="the workshop" /></div>;
  if (!view.data) return <div className="page"><Loading what="the workshop" /></div>;
  const v = view.data;
  const live = v.proposals.filter((p) => ACTIVE.has(p.state));
  const done = v.proposals.filter((p) => !ACTIVE.has(p.state));

  return (
    <div className="page page--wide">
      <h1>Workshop</h1>
      <DeliveryLede v={v} />

      {!v.configured ? (
        <Notice tone="warn" title="The workshop is not configured">
          {v.unconfigured_reason}
          {v.github.state === 'unconfigured' ? (
            <>
              {' '}
              — <Link to="/settings/workshop">set the GitHub token in Settings</Link>.
            </>
          ) : null}
        </Notice>
      ) : null}
      {error ? <Notice tone="warn" title="That did not work">{error}</Notice> : null}

      {id ? <ProposalPanel id={id} onAct={act} quota={v.quota} delivery={v.delivery} /> : null}

      <StatePanel v={v} onAct={act} />

      <section className="act-section">
        <h2 className="act-h">
          In flight <span className="act-count">{live.length}</span>
        </h2>
        {live.length === 0 ? (
          <div className="act-quiet">Nothing is being worked on. Press <strong>Propose</strong> on a candidate below, or on an app&apos;s page.</div>
        ) : (
          <ProposalTable rows={live} onAct={act} quotaAllowed={v.quota.allowed} delivery={v.delivery} />
        )}
      </section>

      <div className="proto-tabs" role="tablist" style={{ marginTop: 24 }}>
        {LIST_TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            className="proto-tab"
            aria-pressed={t.id === tab}
            aria-selected={t.id === tab}
            onClick={() =>
              setParams(
                (p) => {
                  if (t.id === 'candidates') p.delete('tab');
                  else p.set('tab', t.id);
                  return p;
                },
                { replace: true },
              )
            }
          >
            {t.label} <span className="act-count">{tabCount(t.id, v, done)}</span>
          </button>
        ))}
      </div>

      {tab === 'candidates' ? <CandidatesTab v={v} onAct={act} /> : null}
      {tab === 'wishlist' ? <Wishlist v={v} onAct={act} /> : null}
      {tab === 'history' ? <HistoryTab done={done} onAct={act} delivery={v.delivery} /> : null}
    </div>
  );
}

function CandidatesTab({ v, onAct }: { v: WorkshopView; onAct: (w: () => Promise<unknown>) => Promise<void> }) {
  return (
    <section className="act-section">
      {v.candidates.length === 0 ? (
        <div className="act-quiet">Nothing to fix, update or add — or the workshop is not configured.</div>
      ) : (
        <div className="env">
          {v.candidates.slice(0, 40).map((c) => (
            <CandidateLine key={c.task_key} c={c} onAct={onAct} />
          ))}
        </div>
      )}
      {v.open_pr_apps === null && v.configured ? (
        <div className="backlog-note">
          <span aria-hidden="true">▨</span>
          <span>Open pull requests could not be read, so nothing is picked automatically until they can.</span>
        </div>
      ) : null}
    </section>
  );
}

function HistoryTab({
  done,
  onAct,
  delivery,
}: {
  done: ProposalSummary[];
  onAct: (w: () => Promise<unknown>) => Promise<void>;
  delivery: Delivery;
}) {
  return (
    <section className="act-section">
      {done.length === 0 ? (
        <div className="act-quiet">No finished proposals yet.</div>
      ) : (
        <ProposalTable rows={done.slice(0, 50)} onAct={onAct} quotaAllowed={false} delivery={delivery} />
      )}
    </section>
  );
}

const BUCKET_WORD: Record<WishBucket, string> = {
  in_progress: 'In progress',
  waiting: 'Waiting',
  blocked: 'Blocked',
  done: 'Done',
  skipped: 'Not needed',
};

const BUCKET_TITLE: Record<WishBucket, string> = {
  in_progress: 'A proposal is being authored or validated, or its pull request is open and not yet in the store.',
  waiting: 'Not tried yet, or due for another try. The workshop picks these when armed and the queue is quiet.',
  blocked: 'The last attempt did not deliver and waits for the wish file or the standard to change, or the file is unusable. Retry tries again anyway.',
  done: 'Added to the store by the workshop.',
  skipped: 'A store already offered this app without the workshop, or it was delisted.',
};

type WishFilter = WishBucket | 'all';

/**
 * The wishlist as a backlog: one bar saying how much is done, in progress, blocked and left,
 * whose segments are also the filter (`?wish=` so a link opens one). Rows are grouped in
 * bucket order, and a waiting wish shows its place in the workshop's queue.
 */
function Wishlist({ v, onAct }: { v: WorkshopView; onAct: (w: () => Promise<unknown>) => Promise<void> }) {
  const [params, setParams] = useSearchParams();
  const raw = params.get('wish');
  const filter: WishFilter = raw && (WISH_BUCKETS as readonly string[]).includes(raw) ? (raw as WishBucket) : 'all';

  const activeWish = new Set(v.proposals.filter((p) => ACTIVE.has(p.state) && p.wish_file).map((p) => p.wish_file!));
  const eligible = v.candidates.filter((c) => c.eligible);
  const position = new Map(eligible.map((c, i) => [c.wish_file, i + 1] as const));
  const candidate = new Map(v.candidates.filter((c) => c.wish_file).map((c) => [c.wish_file!, c] as const));
  const now = new Date();

  const rows = v.wishlist
    .map((w) => ({ w, bucket: wishBucket(w, activeWish.has(w.file), now), pos: position.get(w.file) }))
    .sort(
      (a, b) =>
        WISH_BUCKETS.indexOf(a.bucket) - WISH_BUCKETS.indexOf(b.bucket) ||
        (a.pos ?? Infinity) - (b.pos ?? Infinity) ||
        (b.w.memory?.last_attempt_at ?? '').localeCompare(a.w.memory?.last_attempt_at ?? '') ||
        (a.w.name || a.w.file).localeCompare(b.w.name || b.w.file),
    );
  const counts = Object.fromEntries(WISH_BUCKETS.map((b) => [b, 0])) as Record<WishBucket, number>;
  for (const r of rows) counts[r.bucket]++;
  const shown = filter === 'all' ? rows : rows.filter((r) => r.bucket === filter);
  const total = rows.length;

  const pick = (f: WishFilter) =>
    setParams(
      (p) => {
        if (f === 'all' || f === filter) p.delete('wish');
        else p.set('wish', f);
        return p;
      },
      { replace: true },
    );

  if (total === 0) {
    return (
      <section className="act-section">
        <div className="act-quiet">
          No wishes. Add one file per app to <code>data/wishlist/</code> — see <code>_example.md</code> there.
        </div>
      </section>
    );
  }

  const live = WISH_BUCKETS.filter((b) => b !== 'skipped').reduce((n, b) => n + counts[b], 0);
  // Why the waiting pile is not moving, when the reason is one of the page's own switches.
  const stall =
    counts.waiting === 0
      ? null
      : !v.armed
        ? 'waiting wishes move only when proposed — the workshop is disarmed'
        : !v.quota.allowed
          ? `daily quota used, next slot ${until(v.quota.next_slot_at)}`
          : null;
  return (
    <section className="act-section">
      <div className="wish-summary">
        <div className="wish-lede">
          <strong>{counts.done}</strong> of {live} added
          {counts.skipped ? <span className="wish-aside"> · {counts.skipped} not needed</span> : null}
          {stall ? <span className="wish-aside"> · {stall}</span> : null}
        </div>
        <div className="wish-bar" role="img" aria-label={WISH_BUCKETS.map((b) => `${counts[b]} ${BUCKET_WORD[b].toLowerCase()}`).join(', ')}>
          {WISH_BUCKETS.map((b) =>
            counts[b] ? (
              <span
                key={b}
                className="wish-seg"
                data-bucket={b}
                data-dim={filter !== 'all' && filter !== b ? 'true' : undefined}
                style={{ flexGrow: counts[b] }}
                title={`${counts[b]} ${BUCKET_WORD[b].toLowerCase()}`}
                onClick={() => pick(b)}
              />
            ) : null,
          )}
        </div>
        <div className="wish-chips" role="group" aria-label="Show">
          <button type="button" className="wish-chip" aria-pressed={filter === 'all'} onClick={() => pick('all')}>
            All <span className="act-count">{total}</span>
          </button>
          {WISH_BUCKETS.map((b) => (
            <button
              key={b}
              type="button"
              className="wish-chip"
              data-bucket={b}
              aria-pressed={filter === b}
              title={BUCKET_TITLE[b]}
              disabled={counts[b] === 0}
              onClick={() => pick(b)}
            >
              <span className="wish-dot" aria-hidden="true" />
              {BUCKET_WORD[b]} <span className="act-count">{counts[b]}</span>
            </button>
          ))}
        </div>
      </div>

      {shown.length === 0 ? (
        <div className="act-quiet">Nothing {BUCKET_WORD[filter as WishBucket].toLowerCase()}.</div>
      ) : (
        <div className="env">
          {shown.map(({ w, bucket, pos }) => (
            <WishLine key={w.file} w={w} bucket={bucket} pos={pos} candidate={candidate.get(w.file)} onAct={onAct} />
          ))}
        </div>
      )}
    </section>
  );
}

/** What follows the image on a wish's line: what is wrong with it, and how the last try went. */
function wishNote(w: WishRow, bucket: WishBucket, why: string | undefined): string {
  let note = '';
  if (w.problem) note += ` — ${w.problem}`;
  if (why) note += ` — ${why}`;
  if (!w.memory) return note;

  note += ` — tried ${since(w.memory.last_attempt_at)}`;
  if (bucket === 'waiting') {
    if (w.memory.input_sha !== w.sha256) note += ' (the wish file changed since)';
    note += ` — last time ${w.memory.outcome.replace(/_/g, ' ')}`;
  }
  if (bucket === 'blocked' && w.memory.retry_after) note += `, again ${until(w.memory.retry_after)}`;
  return note;
}

function WishLine({
  w,
  bucket,
  pos,
  candidate: c,
  onAct,
}: {
  w: WishRow;
  bucket: WishBucket;
  pos: number | undefined;
  candidate: CandidateRow | undefined;
  onAct: (w: () => Promise<unknown>) => Promise<void>;
}) {
  const why = bucket === 'waiting' && c && !c.eligible ? c.reasons[0] : undefined;
  return (
    <div className="env-row auto-row wish-row" data-bucket={bucket}>
      <span className="auto-pos" title={pos ? `Place in the workshop's queue` : undefined}>
        {pos ? `#${pos}` : ''}
      </span>
      <span className="env-name">{w.name || w.file}</span>
      <span className="env-status">
        <span className="wish-dot" aria-hidden="true" /> {bucket === 'waiting' && w.memory ? 'due again' : wishStatus(w)}
      </span>
      <span className="env-note">
        <code>{w.file}</code> · {w.image}
        {wishNote(w, bucket, why)}
        {w.memory?.reason ? <>: <Reason text={w.memory.reason} /></> : null}
      </span>
      <span className="auto-flag">
        {w.memory && bucket === 'blocked' ? (
          <button className="btn btn--sm" type="button" title={RETRY_TITLE} onClick={() => void onAct(() => forgetTask(`wish:${w.file}`))}>
            Retry
          </button>
        ) : null}
      </span>
    </div>
  );
}

function ProposalTable({
  rows,
  onAct,
  quotaAllowed,
  delivery,
}: {
  rows: ProposalSummary[];
  onAct: (w: () => Promise<unknown>) => Promise<void>;
  quotaAllowed: boolean;
  delivery: Delivery;
}) {
  return (
    <div className="panel">
      <div className="tbl-wrap">
        <table className="tbl">
          <thead>
            <tr>
              <th>App</th>
              <th>Kind</th>
              <th>State</th>
              <th style={{ textAlign: 'right' }}>Round</th>
              <th style={{ textAlign: 'right' }}>Change</th>
              <th style={{ textAlign: 'right' }}>Asked</th>
              <th aria-label="actions" />
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <ProposalRow key={p.id} p={p} onAct={onAct} quotaAllowed={quotaAllowed} delivery={delivery} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ProposalRow({
  p,
  onAct,
  quotaAllowed,
  delivery,
}: {
  p: ProposalSummary;
  onAct: (w: () => Promise<unknown>) => Promise<void>;
  quotaAllowed: boolean;
  delivery: Delivery;
}) {
  return (
    <tr data-running={p.state === 'authoring' || undefined}>
      <td>
        <Link className="row-link" to={`/workshop/${p.id}`}>
          {p.app}
        </Link>
        {p.reason && !ACTIVE.has(p.state) ? <div className="trial-why trial-why--tight">{p.reason}</div> : null}
      </td>
      <td className="dim">
        {KIND_WORD[p.kind]}
        {p.major ? ' · major' : ''}
        {p.class === 'idle' ? ' · picked' : ''}
      </td>
      <td>
        {p.pr ? (
          <>
            <a href={p.pr.url} target="_blank" rel="noreferrer">
              #{p.pr.number} {STATE_WORD[p.state]}
            </a>
            {p.state === 'submitted' ? <MergeableChip pr={p.pr} /> : null}
          </>
        ) : (
          <>
            {STATE_WORD[p.state]}
            <PushedChip p={p} />
          </>
        )}
      </td>
      <td className="col-num">
        {p.round}/{p.max_rounds}
      </td>
      <td className="col-num dim">{p.diff ? `+${p.diff.added} ~${p.diff.modified} −${p.diff.deleted}` : '—'}</td>
      <td className="col-num dim">{since(p.asked_at)}</td>
      <td className="col-action" style={{ whiteSpace: 'nowrap' }}>
        <ProposalRowActions p={p} onAct={onAct} quotaAllowed={quotaAllowed} delivery={delivery} />
      </td>
    </tr>
  );
}

/** The verbs a proposal still takes in the state it is in: submit, revert, discard. */
function ProposalRowActions({
  p,
  onAct,
  quotaAllowed,
  delivery,
}: {
  p: ProposalSummary;
  onAct: (w: () => Promise<unknown>) => Promise<void>;
  quotaAllowed: boolean;
  delivery: Delivery;
}) {
  return (
    <>
      {p.state === 'ready' ? (
        <button
          className="btn btn--sm"
          type="button"
          disabled={!quotaAllowed}
          title={
            !quotaAllowed
              ? 'The daily quota is spent'
              : delivery.mode === 'push'
                ? `Push it to ${delivery.branch}, unreviewed`
                : 'Open the pull request on GitHub'
          }
          onClick={() => void onAct(() => submit(p.id, p.app, delivery))}
        >
          {submitWord(delivery)}
        </button>
      ) : null}{' '}
      {p.state === 'merged' && p.delivered && !p.delivered.reverted ? (
        <button
          className="btn btn--sm"
          type="button"
          title={`Put ${p.app} back as it was before this push`}
          onClick={() => void onAct(() => revert(p.id, p.app, p.delivered!.branch))}
        >
          Revert
        </button>
      ) : null}{' '}
      {['queued', 'revising', 'validating', 'ready'].includes(p.state) ? (
        <button className="btn btn--sm" type="button" title="Throw it away; charges the task nothing" onClick={() => void onAct(() => discardProposal(p.id))}>
          Discard
        </button>
      ) : null}
    </>
  );
}

function CandidateLine({ c, onAct }: { c: CandidateRow; onAct: (w: () => Promise<unknown>) => Promise<void> }) {
  const remembered = c.reasons.some((r) => r.startsWith('tried '));
  return (
    <div className="env-row auto-row" data-state={c.eligible ? 'waiting' : 'fresh'}>
      <span className="auto-pos">{KIND_WORD[c.kind].charAt(0)}</span>
      <span className="env-name">
        {c.subject ? <Link to={`/s/${encodeURIComponent(c.subject)}`}>{c.app}</Link> : c.app}
      </span>
      <span className="env-status">{c.label}</span>
      <span className="env-note">{c.eligible ? 'eligible — picked when the workshop is armed and the queue is quiet' : c.reasons.join('; ')}</span>
      <span className="auto-flag" style={{ display: 'flex', gap: 4 }}>
        {remembered ? (
          <button className="btn btn--sm" type="button" title={RETRY_TITLE} onClick={() => void onAct(() => forgetTask(c.task_key))}>
            Retry
          </button>
        ) : null}
        {!c.reasons.some((r) => /in flight/.test(r)) ? (
          <button
            className="btn btn--sm"
            type="button"
            title="Queue this proposal now"
            onClick={() =>
              void onAct(() =>
                proposeWork(c.kind === 'wish' ? { wish: c.wish_file!, kind: 'wish' } : { subject: c.subject!, kind: c.kind }),
              )
            }
          >
            Propose
          </button>
        ) : null}
      </span>
    </div>
  );
}

function ProposalPanel({
  id,
  onAct,
  quota,
  delivery,
}: {
  id: string;
  onAct: (w: () => Promise<unknown>) => Promise<void>;
  quota: WorkshopView['quota'];
  delivery: Delivery;
}) {
  const detail = useAsync<ProposalDetail>(() => getProposal(id), [id]);
  if (detail.error) return <Notice tone="warn" title="No such proposal">{detail.error.message}</Notice>;
  if (!detail.data) return <Loading what="the proposal" />;
  const { proposal: p, files, feedback } = detail.data;
  return (
    <section className="act-section">
      <h2 className="act-h">
        {KIND_WORD[p.kind]} {p.app} <span className="act-count">{STATE_WORD[p.state]}</span>
        <span className="act-h-action">
          <Link to="/workshop" className="btn btn--sm">
            Close
          </Link>
        </span>
      </h2>
      <div className="panel" style={{ padding: 14 }}>
        <p className="dim" style={{ marginTop: 0 }}>
          Round {p.round} of {p.max_rounds} · asked {since(p.asked_at)} by {p.by ?? 'the workshop'}
          {p.base_sha ? <> · built on <code>{p.base_sha.slice(0, 7)}</code></> : null}
          {p.pr ? (
            <>
              {' '}
              ·{' '}
              <a href={p.pr.url} target="_blank" rel="noreferrer">
                pull request #{p.pr.number}
              </a>
              {p.state === 'submitted' ? <MergeableChip pr={p.pr} /> : null}
            </>
          ) : null}
          {p.delivered ? (
            <>
              {' '}
              · pushed to <code>{p.delivered.branch}</code>
              <PushedChip p={p} />
            </>
          ) : null}
        </p>
        {p.reason ? <Notice tone="info" title="Why it is where it is">{p.reason}</Notice> : null}
        <ProposalActions p={p} onAct={onAct} quota={quota} delivery={delivery} />
        {p.summary ? (
          <>
            <h3 className="section-title">What the author says it changed</h3>
            <pre style={{ whiteSpace: 'pre-wrap' }}>{p.summary}</pre>
          </>
        ) : null}
        {p.validation?.length ? (
          <>
            <h3 className="section-title">Validation</h3>
            <div className="tbl-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Section</th>
                    <th>Platform</th>
                    <th>Verdict</th>
                    <th>Trial</th>
                  </tr>
                </thead>
                <tbody>
                  {p.validation.map((r) => (
                    <tr key={r.section}>
                      <td>{r.section}</td>
                      <td className="dim">{r.target ?? 'any'}</td>
                      <td>{r.verdict ?? `${r.status}${r.blocked_reason ? ` (${r.blocked_reason.replace(/_/g, ' ')})` : ''}`}</td>
                      <td>{r.trial ? <Link to={`/trials/${encodeURIComponent(r.trial)}`}>{r.trial}</Link> : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
        {p.trials.length > 0 && !p.validation?.length ? (
          <p className="dim">
            Trials:{' '}
            {p.trials.map((t) => (
              <span key={t.slug}>
                <Link to={`/trials/${encodeURIComponent(t.slug)}`}>
                  r{t.round} {t.target}
                </Link>{' '}
              </span>
            ))}
          </p>
        ) : null}
        {feedback ? (
          <details>
            <summary>Feedback from the last failing round</summary>
            <pre style={{ whiteSpace: 'pre-wrap' }}>{feedback}</pre>
          </details>
        ) : null}
        <h3 className="section-title">The change</h3>
        {files.length === 0 ? (
          <p className="dim">No change yet.</p>
        ) : (
          files.map((f) => (
            <details key={f.path} open={files.length <= 3}>
              <summary>
                <code>{f.path}</code> <span className="dim">{f.change} · {f.bytes} bytes</span>
              </summary>
              {f.before !== undefined || f.after !== undefined ? (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 8 }}>
                  {f.before !== undefined ? <pre className="dim" style={{ overflowX: 'auto' }}>{f.before}</pre> : null}
                  {f.after !== undefined ? <pre style={{ overflowX: 'auto' }}>{f.after}</pre> : null}
                </div>
              ) : (
                <p className="dim">Binary.</p>
              )}
            </details>
          ))
        )}
      </div>
    </section>
  );
}


/** The verbs on one proposal: submit it when ready, revert it once pushed. */
function ProposalActions({
  p,
  onAct,
  quota,
  delivery,
}: {
  p: ProposalDetail['proposal'];
  onAct: (w: () => Promise<unknown>) => Promise<void>;
  quota: WorkshopView['quota'];
  delivery: Delivery;
}) {
  return (
    <>
      {p.state === 'ready' ? (
        <p>
          <button className="btn" type="button" disabled={!quota.allowed} onClick={() => void onAct(() => submit(p.id, p.app, delivery))}>
            {delivery.mode === 'push' ? `Push to ${delivery.branch}` : 'Open the pull request'}
          </button>{' '}
          <span className="dim">{quota.allowed ? '' : `The quota is spent; next slot ${until(quota.next_slot_at)}.`}</span>
        </p>
      ) : null}
      {p.state === 'merged' && p.delivered && !p.delivered.reverted ? (
        <p>
          <button className="btn" type="button" onClick={() => void onAct(() => revert(p.id, p.app, p.delivered!.branch))}>
            Revert this push
          </button>{' '}
          <span className="dim">Refused if anybody changed {p.app} on {p.delivered.branch} since.</span>
        </p>
      ) : null}
    </>
  );
}

/**
 * Whether GitHub would merge the open PR as it stands — GitHub's own `mergeable_state`, read
 * by the workshop's PR poll. Words, never colour alone; the title says what to do about it.
 */
const MERGEABLE: Record<PrMergeable, { word: string; tone: 'ok' | 'warn' | 'bad' | 'quiet'; why: string }> = {
  clean: { word: 'mergeable', tone: 'ok', why: 'No conflicts, and every required check and review is satisfied.' },
  unstable: { word: 'mergeable · checks failing', tone: 'warn', why: 'It would merge, but a non-required check is failing.' },
  behind: { word: 'behind base', tone: 'warn', why: 'The base branch has moved on; GitHub wants it brought up to date before merging.' },
  blocked: { word: 'blocked', tone: 'quiet', why: 'A required review or check has not passed yet.' },
  conflicts: { word: 'conflicts', tone: 'bad', why: 'It no longer merges cleanly into the base branch.' },
  unknown: { word: 'checking…', tone: 'quiet', why: 'GitHub has not finished working out whether it merges.' },
};

function MergeableChip({ pr }: { pr: ProposalPr }) {
  if (!pr.mergeable) return null;
  const m = MERGEABLE[pr.mergeable];
  return (
    <span
      className="tag merge-tag"
      data-tone={m.tone}
      title={`${m.why}${pr.mergeable_at ? ` Checked ${since(pr.mergeable_at)}.` : ''}`}
    >
      {m.word}
    </span>
  );
}
