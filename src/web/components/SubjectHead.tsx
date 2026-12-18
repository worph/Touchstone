/**
 * The parts of a subject page's head that the operator's page and the public one draw alike:
 * the risk figure, and the line of references naming what was audited.
 *
 * What differs stays in the pages — the back link, the store tag, the action buttons, and the
 * tag naming the standard, which links into the protocol history on the operator page and
 * cannot on the public one (`pages/PublicSubject.tsx` says why). That last one is passed in as
 * children.
 */
import type { ReactNode } from 'react';

import type { AssayMeta } from '@shared/types';
import { num } from '../lib/format';

/** The subject's risk, right-aligned at the end of the title line; `—` when nothing was assayed. */
export function RiskFigure({ risk, never }: { risk: number; never: boolean }) {
  return (
    <div style={{ textAlign: 'right' }}>
      <div className="num" style={{ fontSize: 18, fontWeight: 600 }}>
        {never ? '—' : num(risk)}
      </div>
      <div className="section-title">risk</div>
    </div>
  );
}

/** What the verdict is about: the store reference, the images and the commit, then the caller's standard tag. */
export function SubjectRefs({ refs, children }: { refs: AssayMeta; children: ReactNode }) {
  return (
    <div className="subject-refs">
      <div className="ref-line">{refs.subject_ref ?? '—'}</div>
      <div className="ref-line">
        {(refs.images ?? []).map((im) => (
          <span className="tag" key={im}>{im}</span>
        ))}
        {refs.commit ? <span className="tag">commit {refs.commit}</span> : null}
        {children}
      </div>
    </div>
  );
}
