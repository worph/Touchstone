/**
 * MarkdownView — injects the server-rendered report HTML.
 *
 * The reports are almost entirely wide tables (phase tables, checklist tables),
 * so the rule that matters most here: **every table is wrapped in its own
 * `overflow-x: auto` box.** A report must never be able to widen the page and
 * push the findings list off-screen.
 *
 * The HTML is escaped and rendered by the API (MVP.md §6: "Markdown → HTML
 * rendering escapes HTML in source"), so this is an injection point that trusts
 * exactly one producer. It is not for user-authored content.
 */
import { useEffect, useLayoutEffect, useRef } from 'react';

import type { AssayRecord, ReportResponse, Section } from '@shared/types';
import { download } from '../lib/download';
import { stamp } from '../lib/format';
import { Loading } from './Ui';

interface Props {
  html: string | null | undefined;
  raw?: string | null;
  /** `rendered` shows the HTML, `raw` shows the markdown source verbatim. */
  view?: 'rendered' | 'raw';
  /** Forwarded so the parent can scroll this container to a heading. */
  bodyRef?: React.RefObject<HTMLDivElement | null>;
  /** Rendered instead of the report when there is nothing to show. */
  emptyState?: React.ReactNode;
}

/** Words that appear as whole cells in the report tables and carry a verdict. */
const CELL_TONE: Record<string, string> = {
  FAIL: 'cell-fail',
  fail: 'cell-fail',
  UNVERIFIED: 'cell-unverified',
  unverified: 'cell-unverified',
  pass: 'cell-pass',
  PASS: 'cell-pass',
  blocked: 'cell-blocked',
  'n/a': 'cell-blocked',
};

export default function MarkdownView({ html, raw, view = 'rendered', bodyRef, emptyState }: Props) {
  const localRef = useRef<HTMLDivElement>(null);
  const hostRef = bodyRef ?? localRef;
  const mdRef = useRef<HTMLDivElement>(null);

  // Inject imperatively rather than via dangerouslySetInnerHTML: we mutate the
  // result immediately afterwards, and React must not think it owns that DOM.
  useLayoutEffect(() => {
    const el = mdRef.current;
    if (!el || view !== 'rendered') return;
    el.innerHTML = html ?? '';
    decorate(el);
  }, [html, view]);

  // Re-evaluate the "there is more table to the right" affordance on resize.
  useEffect(() => {
    const el = mdRef.current;
    if (!el || view !== 'rendered') return;
    const wraps = Array.from(el.querySelectorAll<HTMLElement>('.md-table-wrap'));
    const sync = () => wraps.forEach(markOverflow);
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    wraps.forEach((w) => w.addEventListener('scroll', () => markOverflow(w), { passive: true }));
    return () => ro.disconnect();
  }, [html, view]);

  const missing = view === 'rendered' ? !html?.trim() : !raw?.trim();
  if (missing) {
    return (
      <div ref={hostRef} className="pane-body">
        {emptyState ?? <DefaultEmpty />}
      </div>
    );
  }

  return (
    <div ref={hostRef} className="pane-body">
      {view === 'raw' ? (
        <pre className="md-raw">{raw}</pre>
      ) : (
        <div ref={mdRef} className="md" />
      )}
    </div>
  );
}

function DefaultEmpty() {
  return (
    <div className="empty">
      <div className="empty-glyph" aria-hidden="true">
        ▨
      </div>
      <div className="empty-title">No report body</div>
      <div className="empty-sub">
        This assay recorded frontmatter but no narrative. The findings are still authoritative.
      </div>
    </div>
  );
}

/** Post-processing of the injected HTML. Idempotent. */
function decorate(root: HTMLElement): void {
  // 1. every table gets its own horizontal scroll box
  for (const table of Array.from(root.querySelectorAll('table'))) {
    if (table.parentElement?.classList.contains('md-table-wrap')) continue;
    const wrap = document.createElement('div');
    wrap.className = 'md-table-wrap';
    wrap.setAttribute('tabindex', '0');
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', 'report table, scrolls horizontally');
    table.parentNode?.insertBefore(wrap, table);
    wrap.appendChild(table);
  }

  // 2. verdict words in table cells get the same three-channel treatment as
  //    StatusCell, so the report and the findings list never disagree visually
  for (const td of Array.from(root.querySelectorAll('td'))) {
    const tone = CELL_TONE[(td.textContent ?? '').trim()];
    if (tone) td.classList.add(tone);
  }

  // 3. external links open away from the app; internal anchors stay put
  for (const a of Array.from(root.querySelectorAll('a'))) {
    const href = a.getAttribute('href') ?? '';
    if (/^https?:\/\//i.test(href)) {
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
    }
  }
}

function markOverflow(wrap: HTMLElement): void {
  const over = wrap.scrollWidth > wrap.clientWidth + 1;
  wrap.dataset.overflowing = String(over);
  const atEnd = wrap.scrollLeft + wrap.clientWidth >= wrap.scrollWidth - 2;
  wrap.dataset.scrolled = atEnd ? 'end' : 'mid';
}

/** The "report file is gone" degraded state from UX.md §4. */
export function MissingReport({ path, onReassay }: { path: string; onReassay?: () => void }) {
  return (
    <div className="empty">
      <div className="empty-glyph" aria-hidden="true">
        ⌫
      </div>
      <div className="empty-title">Report file is missing</div>
      <div className="empty-sub">
        Nothing on disk at <code className="mono">{path}</code>. The findings above still render
        from the index, which is built from frontmatter — but the evidence for them is gone.
      </div>
      <button className="btn" type="button" disabled title="Re-assay lands in MVP-1" onClick={onReassay}>
        Re-assay this subject
      </button>
    </div>
  );
}

/**
 * Which sections have a report, in archive order, and which one the pane opens: the picked one
 * while it still has a record, else the first that does. Nothing here names a section.
 */
export function openSection(
  sections: Record<Section, AssayRecord | null> | undefined,
  selected: Section | null,
): { reported: Section[]; current: Section | null; rec: AssayRecord | null; file: string | null } {
  const reported: Section[] = Object.entries(sections ?? {})
    .filter(([, rec]) => rec)
    .map(([id]) => id);
  const current = (selected && reported.includes(selected) ? selected : reported[0]) ?? null;
  const rec = current ? (sections?.[current] ?? null) : null;
  return { reported, current, rec, file: rec?.file ?? null };
}

export interface ReportPaneProps {
  /** The sections that have a report, in archive order — one tab each when there are two or more. */
  reported: Section[];
  current: Section | null;
  onPick: (id: Section) => void;
  view: 'rendered' | 'raw';
  onView: (view: 'rendered' | 'raw') => void;
  /** The record of the open section. */
  rec: AssayRecord | null;
  report: { data: ReportResponse | null; loading: boolean; error: Error | null };
  /** Named in the missing-report state when the record carries no path. */
  fallbackPath: string;
  bodyRef?: React.RefObject<HTMLDivElement | null>;
}

/**
 * The report pane — section tabs, the rendered/raw toggle, the download, and the body.
 *
 * One component for the subject page and the trial page, because a trial must read like the
 * archive: two copies of this pane are two ways of showing a report.
 */
export function ReportPane({
  reported, current, onPick, view, onView, rec, report, fallbackPath, bodyRef,
}: ReportPaneProps) {
  return (
    <section className="panel pane" style={{ marginTop: 14 }}>
      <div className="pane-head">
        <span className="section-title">report</span>
        {rec ? (
          <span className="dim" style={{ fontSize: 11.5 }}>
            {rec.meta.section} · {stamp(rec.meta.started_at)}
          </span>
        ) : null}
        <span style={{ flex: 1 }} />

        {/* One tab per section that has a report. Two today; the count is the archive's. */}
        {reported.length > 1 ? (
          <div className="seg">
            {reported.map((id) => (
              <button
                key={id}
                type="button"
                aria-pressed={current === id}
                onClick={() => onPick(id)}
              >
                {id}
              </button>
            ))}
          </div>
        ) : null}

        <div className="seg">
          <button type="button" aria-pressed={view === 'rendered'} onClick={() => onView('rendered')}>
            rendered
          </button>
          <button type="button" aria-pressed={view === 'raw'} onClick={() => onView('raw')}>
            raw
          </button>
        </div>

        <button
          className="btn"
          type="button"
          disabled={!report.data?.raw}
          onClick={() => report.data && download(rec?.file ?? 'report.md', report.data.raw)}
        >
          download
        </button>
      </div>

      {report.loading ? (
        <div className="pane-body"><Loading what="report" /></div>
      ) : report.error ? (
        <div className="pane-body">
          <MissingReport path={rec?.path ?? fallbackPath} />
        </div>
      ) : (
        <MarkdownView
          html={report.data?.html}
          raw={report.data?.raw}
          view={view}
          bodyRef={bodyRef}
        />
      )}
    </section>
  );
}
