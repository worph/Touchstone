/**
 * The reads the operator routes and the public board both make.
 *
 * One copy, because the board's claim is that its rows are byte-for-byte the operator table's:
 * what goes into a hallmark — the standard in force, the platforms still audited on, what the
 * store offers now — is exactly what has to stay equal on both sides, and two copies of it were
 * two things nothing tied together.
 *
 * Read-only, like everything `/public` can reach: nothing here has a verb.
 */

import type { FastifyReply } from 'fastify';

import { buildFixReport, fixReportFilename } from '../domain/fixreport.js';
import { subjectHallmark, subjectNames } from '../domain/hallmark.js';
import { readStandards } from '../domain/standards.js';
import { recordsForSubject, type AssayStore } from '../domain/store.js';
import { resolveSubjectKey } from '../domain/subjects.js';
import type { ProtocolStore } from '../store/protocols.js';

/** Where a hallmark's qualifiers come from. Structurally typed: both members are reads. */
export interface HallmarkSources {
  protocols?: ProtocolStore;
  registry?: { versions: () => Record<string, string>; delisted: () => readonly string[] };
}

/**
 * The rubric in force, per section — what the `standard` badge on a row is measured against.
 *
 * Read per request rather than captured, because the protocol directory is a volume: an edit
 * made over SSH has to show up on the next page load, not on the next restart. The revision log
 * is deliberately **not** consulted here — the badge only needs each section's current hash,
 * and `moved_at` (which does read the log) is the scheduler's half.
 *
 * Undefined when there is no protocol store to ask, and every row then comes back without a
 * `standard` at all rather than with a guess.
 */
export async function currentStandards(protocols: ProtocolStore | undefined) {
  if (!protocols) return undefined;
  try {
    return (await readStandards(protocols)).sections;
  } catch {
    // A page that cannot read the rubric still has verdicts worth rendering; it just has
    // nothing to qualify them with. Invariant 7's rule, applied one surface down.
    return undefined;
  }
}

/**
 * What every hallmark composed for a page is qualified with: the standard in force, the
 * platforms still audited on, each app's version in the store, and which apps the store no
 * longer offers — without that last mark a delisted row is indistinguishable from one still
 * being audited.
 */
export async function hallmarkOptions(
  sources: HallmarkSources,
  configuredTargets: { targets?: readonly string[] },
) {
  return {
    standards: await currentStandards(sources.protocols),
    ...configuredTargets,
    ...(sources.registry ? { versions: sources.registry.versions() } : {}),
    ...(sources.registry ? { delisted: sources.registry.delisted() } : {}),
  };
}

/**
 * Resolve what somebody typed against the archive. Subjects are addressed by key,
 * `<origin>~<name>`, but a bare name still resolves — a URL bookmarked before stores existed,
 * or a person typing an app name — and two stores shipping that name is `ambiguous`, naming
 * both, rather than a guess. Only the archive is consulted: what has been assayed, not what is
 * on a backlog.
 */
export function subjectResolver(store: AssayStore) {
  return (input: string) => {
    const resolved = resolveSubjectKey(input, subjectNames(store.all()));
    if (resolved.kind !== 'ok') return resolved;
    return { kind: 'ok' as const, name: resolved.key, records: recordsForSubject(store, resolved.key) };
  };
}

/**
 * Answer a `fix.md` request: the audit, addressed to whoever has to fix the app.
 *
 * Markdown, not JSON, and deliberately: it is handed to a person or pasted into a model, and a
 * document that needs unwrapping first is a document that gets unwrapped wrongly. The operator
 * and the public board serve this same brief, so an app author reads what the operator reads.
 */
export function sendFixReport(
  reply: FastifyReply,
  name: string,
  records: Parameters<typeof subjectHallmark>[1],
  configuredTargets: { targets?: readonly string[] },
) {
  const state = subjectHallmark(name, records, configuredTargets).state;
  const markdown = buildFixReport({
    // The brief is for a person fixing an app, so it is headed with the app's name. The
    // store it came from is already in the `subject_ref` line the report quotes.
    subject: state.label,
    // Every section the subject has, in the order the archive reports them — the brief is
    // as wide as the protocol is, not as wide as a two-column table.
    sections: Object.values(state.sections)
      .filter(Boolean)
      .map((rec) => ({ meta: rec!.meta, path: rec!.path })),
  });
  // No assay at all. There is nothing honest to brief anyone on, and an empty document would
  // read as a clean bill of health — on a page aimed at the app's author, the worst possible
  // thing to be wrong about.
  if (!markdown) return reply.code(404).send({ error: `no assay to report on for ${name}` });

  return reply
    .type('text/markdown; charset=utf-8')
    .header('content-disposition', `inline; filename="${fixReportFilename(state.label)}"`)
    .send(markdown);
}
