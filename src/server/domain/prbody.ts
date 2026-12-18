/**
 * The pull request a ready proposal becomes — its title and body.
 *
 * Like `fixreport.ts`, it **quotes**: the verdicts, risks and standard hashes come out of the
 * validation trials' frontmatter, the before/after findings out of the archive and the
 * trials, and the narrative out of the author's own submit summary, labelled as such. Nothing
 * is re-derived and nothing is invented — a reviewer is reading evidence, and a body that
 * paraphrased it would be a second, unaccountable opinion.
 */

import type { FindingRow, Proposal, SectionResult } from '../../shared/workshop.js';

/** GitHub refuses a body over 65,536 characters. */
export const PR_BODY_LIMIT = 65_536;

export function prTitle(p: Pick<Proposal, 'kind' | 'app' | 'to_version' | 'major'>): string {
  switch (p.kind) {
    case 'fix':
      return `[touchstone] ${p.app}: fix compliance`;
    case 'currency':
      return `[touchstone] ${p.app}: update${p.to_version ? ` to ${p.to_version}` : ' images'}${p.major ? ' (major)' : ''}`;
    case 'wish':
      return `[touchstone] ${p.app}: add app`;
  }
}

export interface PrBodyInput {
  proposal: Pick<
    Proposal,
    'id' | 'kind' | 'app' | 'summary' | 'major' | 'to_version' | 'round' | 'baseline' | 'baseline_stale'
  >;
  validation: readonly SectionResult[];
  before?: readonly FindingRow[];
  /** Failing requirements in the validation trials — empty when it passed, which it did. */
  after?: readonly FindingRow[];
  /** Report markdown per section, as copied into the proposal's evidence. */
  reports: readonly { section: string; text: string }[];
  /** Where the full trials can be read, when Touchstone has a public address. */
  trialUrl?: (slug: string) => string;
}

const cell = (v: unknown) => String(v ?? '—').replace(/\|/g, '\\|').replace(/\n/g, ' ');

/**
 * D7′, said once for both the PR body and the commit message: what the change was compared to
 * and whether the comparison was whole.
 */
export function regressionLine(p: Pick<Proposal, 'baseline' | 'baseline_stale'>): string {
  if (!p.baseline || Object.keys(p.baseline).length === 0) {
    return 'There was no earlier audit to compare against, so only compliance was checked.';
  }
  const stale = p.baseline_stale ?? [];
  return stale.length === 0
    ? 'No requirement got worse than in the store as it is: nothing newly fails and no severity rose.'
    : `No requirement got worse than in the store as it is. ${stale.map((s) => `\`${s}\``).join(', ')} ${stale.length === 1 ? 'was' : 'were'} last audited under an older standard, so only the requirements both audits judged were compared.`;
}

/** The intro's "…and <what>": what this kind of proposal does to the app. */
function whatItDoes(p: PrBodyInput['proposal']): string {
  switch (p.kind) {
    case 'fix':
      return `fixes the compliance findings of **${p.app}**`;
    case 'currency':
      return `updates **${p.app}**${p.to_version ? ` to \`${p.to_version}\`` : ''}${p.major ? ' — **a major version**' : ''}`;
    default:
      return `adds **${p.app}** to the store`;
  }
}

/** One row per validation trial, with the store's risk beside the change's when there was one. */
function validationTable(input: PrBodyInput): string[] {
  const p = input.proposal;
  const lines = ['| Section | Platform | Verdict | Risk (store → change) | Trial |', '| --- | --- | --- | --- | --- |'];
  for (const r of input.validation) {
    const trial = input.trialUrl ? `[${r.trial}](${input.trialUrl(r.trial)})` : `\`${r.trial}\``;
    const was = p.baseline?.[r.section]?.risk_score;
    const risk = was === undefined || was === null ? cell(r.risk_score) : `${was} → ${cell(r.risk_score)}`;
    lines.push(`| ${cell(r.section)} | ${cell(r.target ?? 'any')} | ${cell(r.verdict ?? r.status)} | ${risk} | ${trial} |`);
  }
  return lines;
}

/** The archive's failing requirements, each marked by whether the validation trials still fail it. */
function findingsTable(before: readonly FindingRow[], after: readonly FindingRow[]): string[] {
  if (before.length === 0) return ['_The archive recorded no failing requirement to quote._'];
  const lines = ['| Requirement | Section | Severity | Now |', '| --- | --- | --- | --- |'];
  const stillFailing = new Set(after.map((f) => `${f.section}:${f.id}`));
  for (const f of before) {
    lines.push(
      `| ${cell(f.requirement ?? f.id)} | ${cell(f.section)} | ${cell(f.severity)} | ${stillFailing.has(`${f.section}:${f.id}`) ? 'still failing' : 'passes'} |`,
    );
  }
  return lines;
}

/**
 * The reports, in order, as many as fit `budget` characters: the first that does not fit is
 * truncated when there is room worth showing, and `cut` says something was left out.
 */
function packReports(reports: PrBodyInput['reports'], budget: number): { parts: string[]; cut: boolean } {
  const parts: string[] = [];
  if (reports.length > 0) parts.push('\n\n## Reports');
  for (const r of reports) {
    const block = `\n\n<details><summary>${r.section}</summary>\n\n${r.text.trim()}\n\n</details>`;
    if (block.length <= budget) {
      parts.push(block);
      budget -= block.length;
      continue;
    }
    if (budget > 400) {
      const keep = r.text.trim().slice(0, budget - 200);
      parts.push(`\n\n<details><summary>${r.section} (truncated)</summary>\n\n${keep}\n\n…\n\n</details>`);
    }
    return { parts, cut: true };
  }
  return { parts, cut: false };
}

export function buildPrBody(input: PrBodyInput): string {
  const p = input.proposal;
  const head: string[] = [];
  head.push(`This pull request was prepared by Touchstone's workshop and ${whatItDoes(p)}.`);
  head.push('');
  head.push(
    `Before it was opened, Touchstone audited the change with the store's standard on every platform it covers, in sessions independent of the one that wrote it. Every scoring section came back **compliant** (round ${p.round}). It still needs a person's review — Touchstone never merges.`,
  );
  head.push('');
  head.push('## What the author says it changed');
  head.push('');
  head.push(p.summary?.trim() || '_The author gave no summary._');
  head.push('');
  head.push('## Validation');
  head.push('');
  head.push(...validationTable(input));
  head.push('');
  head.push(regressionLine(p));
  if (p.kind === 'fix') {
    head.push('');
    head.push('## Findings before and after');
    head.push('');
    head.push(...findingsTable(input.before ?? [], input.after ?? []));
  }
  const standards = input.validation.filter((r) => r.standard_sha256);
  if (standards.length > 0) {
    head.push('');
    head.push('## Standard');
    head.push('');
    for (const r of standards) head.push(`- \`${r.section}\` judged by revision \`${r.standard_sha256!.slice(0, 12)}\``);
  }
  const foot = ['', '---', `<sub>Touchstone workshop · proposal \`${p.id}\` · label \`touchstone\`</sub>`];

  // The reports are the evidence, and the part that gets cut: the fixed part above is what a
  // reviewer needs to decide, the reports are what they need to check it.
  let body = head.join('\n');
  const tail = foot.join('\n');
  const cutNote = '\n\n_The remaining reports were cut to fit GitHub\'s limit; they are on the trials linked above._';
  const budget = PR_BODY_LIMIT - body.length - tail.length - cutNote.length - 64;
  const { parts, cut } = packReports(input.reports, budget);
  body += parts.join('') + (cut ? cutNote : '') + '\n' + tail;
  return body.length > PR_BODY_LIMIT ? body.slice(0, PR_BODY_LIMIT) : body;
}

/**
 * The commit message, in both delivery modes. Without a pull request it is the only place the
 * evidence travels with the change, so it carries the validation in short and two trailers
 * that `git log --grep` can find: the proposal id and its kind.
 */
export function buildCommitMessage(
  p: Pick<Proposal, 'id' | 'kind' | 'app' | 'summary' | 'major' | 'to_version' | 'round' | 'baseline' | 'baseline_stale'>,
  validation: readonly SectionResult[],
): string {
  const lines: string[] = [prTitle(p).replace(/^\[touchstone\] /, ''), ''];
  const summary = p.summary?.trim();
  if (summary) lines.push(summary, '');
  lines.push(`Prepared by Touchstone's workshop and validated on every platform the standard covers (round ${p.round}):`);
  for (const r of validation) {
    const was = p.baseline?.[r.section]?.risk_score;
    const risk = was === undefined || was === null ? `risk ${r.risk_score ?? '—'}` : `risk ${was} → ${r.risk_score ?? '—'}`;
    const std = r.standard_sha256 ? `, standard ${r.standard_sha256.slice(0, 12)}` : '';
    lines.push(`- ${r.section}: ${r.verdict ?? r.status}, ${risk}${std}`);
  }
  lines.push('', regressionLine(p), '', `Touchstone-Proposal: ${p.id}`, `Touchstone-Kind: ${p.kind}`);
  return lines.join('\n');
}
