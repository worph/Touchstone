/**
 * Starting a trial — the part `POST /trials` and the chat's `run_trial` tool both need.
 *
 * It lives here rather than in the route because there are two callers, and a second
 * implementation of "what happens when a trial starts" is a second place for the record, the
 * log line and the dispatch to drift apart. That is the same reasoning that keeps the admin MCP
 * surface serving the chat's own registry instead of a parallel one.
 *
 * ## One pipeline, because a store zip is both halves of an audit
 *
 * A trial used to come in two shapes — a `repo@ref` the static section fetched with `gh`, and
 * an upload session whose bytes were inlined — with a spec builder, a slug, a prompt branch and
 * a `kind` field each. The two are now one: **whatever the caller names, it resolves to a store
 * zip**, and a store zip is simultaneously the files the static section reads and the bytes the
 * bench installs. That is not merely tidier. A ref trial used to read its bytes from a place
 * the bench never installed from, which is precisely the disagreement `functional.md` v6 had to
 * add a hand-written compose assertion to catch.
 *
 * Two steps, deliberately separate. `buildSpec` resolves and fetches, and is where a bad URL,
 * an empty session or an app that is not in the archive is refused; `dispatchTrial` writes the
 * row, saves the store, logs, and fires the run without waiting for it. The split is what lets
 * the route answer 400 or 404 with a status code while the tool answers the same refusals as a
 * sentence.
 */

import path from 'node:path';
import { randomBytes } from 'node:crypto';

import { subjectKey } from '../../shared/subject.js';
import type { TrialRecord } from '../../shared/trials.js';
import { resolveSubjectKey } from '../domain/subjects.js';
import type { Runner } from '../runner/index.js';
import type { EventLog } from './events.js';
import type { Lease, Leases } from './leases.js';
import { TrialInputError, trialSlug, validateTrial, type TrialStore } from '../store/trials.js';
import { buildIndex, type ReportIndex } from '../store/index.js';
import type { UploadStore } from '../store/uploads.js';
import type { OriginEntry } from '../store/config.js';
import {
  archiveUrlFor,
  extractApp,
  fetchStoreZip,
  packAppStore,
  readStoreZip,
  saveStoreZip,
  sourceOf,
  TrialStoreError,
  type TrialSource,
} from './trialstore.js';

/** What to audit, once it no longer matters how the caller said it. */
export interface TrialSpec {
  slug: string;
  subject: string;
  apps_path: string;
  /** Which platform to audit on. See `TrialRequest.target`. */
  target?: string;
  /**
   * The **rubric anchor** — never a place a byte came from.
   *
   * `data/protocols/static.md` resolves the `assets` item against `<repo>@main` and reads that
   * repo's `CONTRIBUTING.md` as the definition of every checklist item, so a run carrying no
   * repo would throw a false Major on every asset URL and apply a rubric whose terms it could
   * not look up. Resolved from the configured origins rather than supplied by the caller,
   * because contribution rules belong to the store, not to the branch under trial.
   */
  repo: string;
  /** Where the archive came from, for the record. `upload:<id>` when there was no remote one. */
  source_url: string;
  upload_id?: string;
  /** The app's own files, read out of the archive and inlined into the prompt. */
  source: TrialSource;
  /**
   * A store holding **only this app**, saved into the trial's directory and re-served.
   *
   * Never the archive it was extracted from. A real store is 96 MB and fifty apps, and the
   * trial says nothing about the other forty-nine — copying it per trial would be gigabytes,
   * and it would hand the bench a catalogue to pick the wrong entry out of.
   */
  zip: Buffer;
  /** The unguessable name this trial's copy is served under. */
  store_token: string;
  /** The workshop proposal this trial validates, when it is one. */
  proposal_id?: string;
  /** Served in the background — see `TrialRecord.background`. */
  background?: boolean;
  /** The ordering key, when earlier than the queue time — see `TrialRecord.asked_at`. */
  asked_at?: string;
}

export interface TrialRunDeps {
  runner?: Runner;
  /** So a trial that will not start can hand back the pair the tick reserved for it. */
  leases?: Leases;
  trials?: TrialStore;
  uploads?: UploadStore;
  trialsRoot?: string;
  events?: EventLog;
  /** Every subject key the loop knows, for resolving what the trial is about. */
  known?: () => string[];
  /** The configured stores, so a trial can be judged against the right CONTRIBUTING.md. */
  origins?: OriginEntry[];
  /**
   * Touchstone's own address as a demo bench would reach it, from `config.trials`.
   *
   * Empty is a supported state, not a misconfiguration — but it is the *only* thing now
   * standing between a trial and a full audit. Without it a trial cannot serve the archive it
   * fetched, so the functional section records `store_url_unconfigured` and says so.
   */
  publicBaseUrl?: string;
  /** Injected in tests so a trial can be started without reaching GitHub. */
  fetchImpl?: typeof fetch;
  onError?: (err: unknown, slug: string) => void;
  /**
   * Ask the scheduler to look again now that something is in the queue.
   *
   * Without it a trial queued on a completely idle box waits out `tick_min` — an hour — for a
   * loop that had nothing else to do. The tick still decides; this only shortens the wait
   * before it is asked.
   */
  kick?: () => void;
  /**
   * A trial finished and handed back its bench and browser. The scheduler looks again: with
   * several lines that pair may be exactly what the next request was waiting for, and a trial
   * never reaches `Scheduler.record()`, whose kick covers every audit.
   *
   * Carries the slug since the workshop: a proposal's validation is a pair of trials, and the
   * workshop has to learn that one of *its* trials ended without subscribing to the event log.
   */
  finished?: (slug: string) => void;
}

export type Refusal = { ok: false; code: number; error: string };

/**
 * Everything that must be true before a trial can be **queued**, in the order worth saying.
 *
 * It no longer refuses because the agent is busy, and that is the point of the request queue:
 * a trial asked for while an audit is running used to come back `409 a run is already in
 * progress`, which is not an answer, it is the caller being told to press the button again
 * later. It takes its place in the line instead.
 *
 * What is left are the two conditions a queue cannot fix, and both name what to change: the
 * feature is unconfigured, or the runner is switched off. Those are configuration answers
 * rather than admission decisions — admission is the tick's job — so they are refused here at
 * the door instead of being enqueued into work that could never run.
 */
export function trialsReady(deps: TrialRunDeps): Refusal | null {
  if (!deps.trials || !deps.trialsRoot) return { ok: false, code: 503, error: 'trials are not configured' };
  if (!deps.runner) return { ok: false, code: 503, error: 'no runner configured' };
  if (!deps.runner.enabled) {
    return { ok: false, code: 409, error: 'the runner is disabled — set runner.enabled in config.yaml' };
  }
  return null;
}

/**
 * Which store's rules this app is judged by.
 *
 * The origin the subject already belongs to, when it belongs to one — so a trial of an app in a
 * second store is judged against *that* store's `CONTRIBUTING.md` rather than Yundera's. A
 * branch adding an app no store has yet falls back to the first configured origin, which is the
 * only answer available and the right one in the single-store case that is every case today.
 */
function rubricRepo(deps: TrialRunDeps, compareTo: string | undefined): string {
  const origins = deps.origins ?? [];
  const originId = compareTo?.split('~')[0];
  const found = originId ? origins.find((o) => o.id === originId) : undefined;
  return found?.repo ?? origins[0]?.repo ?? 'Yundera/AppStore';
}

/**
 * The app directory an upload session is a working copy *of*, or nothing.
 *
 * An upload trial audits the session laid over this. Fetching it is what stops a compose-only
 * trial from filing a Major against an icon that is sitting in the repo untouched — the
 * `OpenClaw@fcb4e4c9` failure of 2026-09-07, and the reason `UploadStore.zipStore` takes a base
 * at all. The origin is resolved from the subject, so the bytes come from the same store whose
 * `CONTRIBUTING.md` will judge them and whose `apps_path`/`ref` say where they live — never the
 * hardcoded `Apps` that is correct only for our own repack.
 *
 * **Returns undefined rather than throwing, on every failure.** Three of them are ordinary and
 * indistinguishable from here: an app no store has yet (the documented new-app case), an origin
 * that is unreachable, and a rate limit. None is a reason to refuse a trial the caller can
 * otherwise have — the session's own bytes are still a complete answer, and inheriting nothing
 * is exactly the behaviour that shipped before this existed.
 */
async function baseAppFor(
  deps: TrialRunDeps,
  subject: string,
): Promise<Map<string, Uint8Array> | undefined> {
  const match = resolveSubjectKey(subject, deps.known?.() ?? []);
  if (match.kind !== 'ok') return undefined;
  const origin = (deps.origins ?? []).find((o) => o.id === match.key.split('~')[0]);
  if (!origin) return undefined;
  try {
    const zip = await fetchStoreZip(archiveUrlFor(origin.repo, origin.ref), {
      ...(deps.publicBaseUrl ? { publicBaseUrl: deps.publicBaseUrl } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
    return extractApp(zip, origin.apps_path, subject);
  } catch {
    return undefined;
  }
}

/** A store archive and where the app sits in it, before anything is extracted. */
type StoreZip = { ok: true; zip: Buffer; sourceUrl: string; subject: string; appsPath: string; uploadId?: string };

/** `{ upload }`: the session's bytes laid over the app as its store has it. */
async function fromUpload(deps: TrialRunDeps, wantedUpload: string): Promise<StoreZip | Refusal> {
  if (!deps.uploads) return { ok: false, code: 503, error: 'upload sessions are not configured' };
  const session = deps.uploads.get(wantedUpload);
  if (!session || deps.uploads.expired(session)) {
    return { ok: false, code: 404, error: `no such upload session: ${wantedUpload}` };
  }
  // Checked before zipping, so an empty session gets the answer it deserves. The generic
  // "no such directory in that archive" `readAppFromZip` would otherwise give is true but
  // useless here: the caller's mistake is not naming the wrong app, it is not having
  // uploaded anything yet.
  if (!(await deps.uploads.readText(session, 'docker-compose.yml'))) {
    return {
      ok: false,
      code: 400,
      error: 'that session has no docker-compose.yml — upload one before running the trial',
    };
  }
  return {
    ok: true,
    zip: await deps.uploads.zipStore(session, await baseAppFor(deps, session.subject)),
    sourceUrl: `upload:${session.id}`,
    subject: session.subject,
    // An upload session builds its zip in `Apps/<subject>/` unconditionally, so this is not a
    // caller's claim about the archive — it is a fact about how we just built it.
    appsPath: 'Apps',
    uploadId: session.id,
  };
}

/** `{ store_url }`: an archive fetched through the allowlist in `services/trialstore.ts`. */
async function fromStoreUrl(deps: TrialRunDeps, body: Record<string, unknown>): Promise<StoreZip | Refusal> {
  let input;
  try {
    input = validateTrial(body);
  } catch (err) {
    if (err instanceof TrialInputError) return { ok: false, code: 400, error: err.message };
    throw err;
  }
  let zip: Buffer;
  try {
    zip = await fetchStoreZip(input.store_url, {
      publicBaseUrl: deps.publicBaseUrl,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
  } catch (err) {
    if (err instanceof TrialStoreError) return { ok: false, code: 400, error: err.message };
    return { ok: false, code: 502, error: `could not fetch the store: ${(err as Error).message}` };
  }
  return { ok: true, zip, sourceUrl: input.store_url, subject: input.subject, appsPath: input.apps_path };
}

/**
 * Turn whatever the caller said into one auditable store.
 *
 * `{ upload }` lays the bytes in a session over the app as its store has it — see `baseAppFor`.
 * `{ store_url }` fetches an archive, through the allowlist in `services/trialstore.ts`. Past
 * this function the two are indistinguishable, which is the entire point.
 */
export async function buildSpec(
  deps: TrialRunDeps,
  body: Record<string, unknown>,
  at: string,
): Promise<{ ok: true; spec: TrialSpec; compare_to?: string } | Refusal> {
  const wantedUpload = String(body.upload ?? '').trim();
  const source = wantedUpload ? await fromUpload(deps, wantedUpload) : await fromStoreUrl(deps, body);
  if (!source.ok) return source;
  const { zip, sourceUrl, subject, appsPath, uploadId } = source;

  // The app comes out of the archive once, and everything downstream is built from *those*
  // bytes: the prompt's view of the files, and the store the bench installs. They cannot
  // disagree, because there is only one copy.
  let files: Map<string, Uint8Array>;
  try {
    files = extractApp(zip, appsPath, subject);
  } catch (err) {
    if (err instanceof TrialStoreError) return { ok: false, code: 400, error: err.message };
    throw err;
  }
  return specFromFiles(
    deps,
    {
      subject,
      files,
      apps_path: appsPath,
      source_url: sourceUrl,
      ...(uploadId ? { upload_id: uploadId } : {}),
      ...(body.target ? { target: String(body.target) } : {}),
    },
    at,
  );
}

/**
 * The tail of `buildSpec`, for a caller that already holds the app's files.
 *
 * The workshop's validation is that caller: its working copy is a map of bytes, never a zip
 * or an upload session, and going through either would be a second copy of the app that could
 * disagree with the one being committed.
 */
export function specFromFiles(
  deps: TrialRunDeps,
  input: {
    subject: string;
    files: Map<string, Uint8Array>;
    apps_path?: string;
    source_url: string;
    upload_id?: string;
    target?: string;
    /** The rubric anchor, when the subject resolves to no origin (a wish). */
    repo?: string;
    proposal_id?: string;
    background?: boolean;
    asked_at?: string;
  },
  at: string,
): { ok: true; spec: TrialSpec; compare_to?: string } | Refusal {
  const { subject, files } = input;
  const appsPath = input.apps_path ?? 'Apps';
  const sourceUrl = input.source_url;
  const uploadId = input.upload_id;
  let source: TrialSource;
  try {
    source = sourceOf(files, appsPath, subject);
  } catch (err) {
    if (err instanceof TrialStoreError) return { ok: false, code: 400, error: err.message };
    throw err;
  }

  // What this trial is *about*, when the app also exists in a configured store — so the result
  // can be put beside what that subject currently carries, and so the rubric anchor is that
  // store's. A branch adding a new app has no counterpart, which is a normal PR and not an error.
  const match = resolveSubjectKey(subject, deps.known?.() ?? []);
  const compareTo = match.kind === 'ok' ? match.key : undefined;

  const slug = trialSlug(subject, at);
  return {
    ok: true,
    ...(compareTo ? { compare_to: compareTo } : {}),
    spec: {
      slug,
      subject,
      apps_path: appsPath,
      // Named by the caller, because a trial has no schedule row and so no line to infer a
      // platform from. Unvalidated here on purpose: an unknown target is recorded
      // `bench_unconfigured` by the runner, which is a better answer than a 400 that cannot
      // say which platforms this installation actually has.
      ...(input.target ? { target: input.target } : {}),
      repo: compareTo ? rubricRepo(deps, compareTo) : (input.repo ?? rubricRepo(deps, compareTo)),
      source_url: sourceUrl,
      ...(uploadId ? { upload_id: uploadId } : {}),
      source,
      zip: packAppStore(files, subject, slug),
      store_token: randomBytes(24).toString('base64url'),
      ...(input.proposal_id ? { proposal_id: input.proposal_id } : {}),
      ...(input.background ? { background: true } : {}),
      ...(input.asked_at ? { asked_at: input.asked_at } : {}),
    },
  };
}

/**
 * Save the store, write the row, log it, and put it in the queue.
 *
 * Enqueue only — it starts nothing. Splitting this from `startTrial` is what lets a trial be
 * asked for while the agent is busy: the row is the request, the scheduler takes it off the
 * queue when the agent is free, and the caller gets the record back immediately either way.
 *
 * The zip is saved *before* the row exists, because a row whose store is missing would
 * advertise a URL that 404s at the bench — and now also because the saved zip is what
 * `startTrial` reads the app back out of, possibly in a different process.
 */
export async function enqueueTrial(
  deps: TrialRunDeps,
  spec: TrialSpec,
  startedAt: string,
  compareTo?: string,
): Promise<TrialRecord> {
  // `trialsReady` is the precondition, and both callers check it — but "both callers check it"
  // is the kind of contract that holds until there are three. Asserting it here means a third
  // caller that forgets fails loudly at the call rather than quietly on `undefined.run`.
  const { trials, runner, trialsRoot } = deps;
  if (!trials || !runner || !trialsRoot) {
    throw new Error('dispatchTrial called without trials, a runner or a trials root — check trialsReady first');
  }
  const root = path.join(trialsRoot, spec.slug);

  // The trial's own copy, inside its own directory — so it is deleted with the trial and there
  // is no second lifetime to keep in step. Saved *before* the row exists, because a row whose
  // store is missing would advertise a URL that 404s at the bench.
  await saveStoreZip(trials.storeZipPath(spec.slug), spec.zip);

  /**
   * The address the bench fetches. Minted per trial, so Maison's in-process store cache — the
   * one `functional.md` records having cost a day on 2026-08-20 — has never seen it and cannot
   * serve an older copy. Pointing the bench at the caller's own URL would have reintroduced
   * exactly that: a branch archive's URL is stable across pushes.
   */
  const benchStoreUrl = deps.publicBaseUrl
    ? `${deps.publicBaseUrl.replace(/\/+$/, '')}/api/v1/trialstore/${spec.store_token}.zip`
    : undefined;

  const record: TrialRecord = {
    slug: spec.slug,
    source_url: spec.source_url,
    ...(spec.upload_id ? { upload_id: spec.upload_id } : {}),
    repo: spec.repo,
    apps_path: spec.apps_path,
    ...(spec.target ? { target: spec.target } : {}),
    subject: spec.subject,
    ...(compareTo ? { compare_to: compareTo } : {}),
    store_token: spec.store_token,
    ...(spec.proposal_id ? { proposal_id: spec.proposal_id } : {}),
    ...(spec.background ? { background: true } : {}),
    ...(spec.asked_at ? { asked_at: spec.asked_at } : {}),
    started_at: startedAt,
    // The marker that this row entered a queue, as opposed to having been started outright by
    // a version that had none. `queued()` requires it; `reconcile()` closes rows without it.
    queued_at: startedAt,
  };
  await trials.add(record);

  deps.events?.log({
    level: 'info',
    code: 'TRIAL_QUEUED',
    message: `Queued a trial of ${spec.subject} from ${spec.source_url}`,
    detail: { slug: spec.slug, source: spec.source_url, subject: spec.subject },
  });
  if (spec.upload_id) await deps.uploads?.setTrial(spec.upload_id, spec.slug);

  // Nothing here starts a run. Ask the loop to look now rather than at the top of the hour.
  deps.kick?.();

  return record;
}

/**
 * Take one queued trial off the queue and run it. Called by the scheduler, and only by it.
 *
 * The app's own files are read back out of **the trial's saved zip** rather than carried in
 * memory from `buildSpec`, and that is what makes the queue survive a restart: a trial queued
 * before the process stopped is still queued after it, with everything it needs on disk. It is
 * also the same bytes the bench installs, which is the property `enqueueTrial` was already
 * built around — there is one copy of this app anywhere in the system.
 */
export async function startTrial(deps: TrialRunDeps, slug: string, lease?: Lease): Promise<void> {
  const { trials, runner, trialsRoot } = deps;
  if (!trials || !runner || !trialsRoot) {
    throw new Error('startTrial called without trials, a runner or a trials root');
  }
  const record = trials.get(slug);
  if (!record) throw new Error(`no such trial: ${slug}`);
  // Already taken. The scheduler only dispatches queued rows, so it is a bug rather than a race
  // worth tolerating quietly — but throwing would mark the row failed, which is a worse answer
  // than leaving the run that is genuinely in flight alone. The pair it was handed goes back.
  if (record.began_at) {
    deps.leases?.release(lease?.id);
    return;
  }

  const root = path.join(trialsRoot, slug);
  const zip = await readStoreZip(trials.storeZipPath(slug));
  // `packAppStore` writes `<root>/Apps/<subject>/`, unconditionally and regardless of where the
  // app sat in the archive it came from. So this is a fact about how we built the file, not a
  // claim about the original store — which is why it does not read `record.apps_path`.
  const source = sourceOf(extractApp(zip, 'Apps', record.subject), 'Apps', record.subject);

  const benchStoreUrl =
    deps.publicBaseUrl && record.store_token
      ? `${deps.publicBaseUrl.replace(/\/+$/, '')}/api/v1/trialstore/${record.store_token}.zip`
      : undefined;

  await trials.update(slug, { began_at: new Date().toISOString() });
  deps.events?.log({
    level: 'info',
    code: 'TRIAL_STARTED',
    message: `Trialling ${record.subject} from ${record.source_url}`,
    detail: { slug, source: record.source_url, subject: record.subject },
  });

  const spec = { slug, subject: record.subject };
  void runner
    .run({
      // The slug is the synthetic origin, so the report path machinery is untouched.
      subject: subjectKey(slug, record.subject),
      try_n: 1,
      // The platform this trial is about. A trial audits bytes rather than a subject the
      // scheduler tracks, so nothing else can infer it — see `TrialRequest.target`.
      ...(record.target ? { target: record.target } : {}),
      // Reserved by the tick that started this trial; the runner releases it when it ends.
      ...(lease ? { lease } : {}),
      trial: {
        repo: record.repo,
        apps_path: record.apps_path,
        root,
        source,
        ...(benchStoreUrl ? { store_url: benchStoreUrl } : {}),
      },
    })
    .then(async (outcome) => {
      const finished = new Date().toISOString();
      if (outcome.kind === 'verdict') {
        await trials.update(spec.slug, {
          finished_at: finished,
          outcome: 'verdict',
          verdict: outcome.verdict,
          risk_score: outcome.risk,
          files: outcome.files,
        });
        deps.events?.log({
          level: 'info',
          code: 'TRIAL_COMPLETED',
          message: `Trial of ${spec.subject} — ${outcome.verdict}`,
          detail: {
            slug: spec.slug,
            subject: spec.subject,
            verdict: outcome.verdict,
            risk: outcome.risk,
            files: outcome.files.length,
          },
        });
        return;
      }
      const reason =
        outcome.kind === 'agent_busy'
          ? 'the agent was busy'
          : outcome.kind === 'agent_auth'
            ? 'the agent is not logged in'
            : outcome.kind === 'agent_unavailable'
              ? 'the agent cannot be reached'
              : outcome.reason;
      // A trial has no retry budget and no schedule row, so `agent_auth` has nothing to be
      // free *of* here — it is recorded as the error it was, like any other failure to finish.
      const kind = outcome.kind === 'agent_auth' || outcome.kind === 'agent_unavailable' ? 'error' : outcome.kind;
      await trials.update(spec.slug, { finished_at: finished, outcome: kind, error: reason });
      deps.events?.log({
        level: 'warn',
        code: 'TRIAL_FAILED',
        message: `Trial of ${spec.subject} did not complete — ${reason}`,
        detail: { slug: spec.slug, subject: spec.subject, reason },
      });
    })
    .catch(async (err) => {
      // A throw past `runner.run` used to reach `onError` and stop there, which logged and
      // left the row for ever with no `finished_at` — `get_trial` answering "ask again
      // shortly" to a trial nothing was doing. Close the row first, then tell the caller.
      const reason = err instanceof Error ? err.message : String(err);
      await trials
        .update(spec.slug, {
          finished_at: new Date().toISOString(),
          outcome: 'error',
          error: reason,
        })
        .catch(() => undefined);
      deps.onError?.(err, spec.slug);
    })
    .finally(() => deps.finished?.(spec.slug));
}

/**
 * A trial's own reports, read on demand.
 *
 * Built per call rather than held, because trials are rare and a warm index of debris is not
 * worth a cache. **`cacheFile: null` is load-bearing**: `defaultCacheFile()` derives
 * `<dirname(root)>/state/index.json`, which for `data/trials` is the *same file* the archive's
 * index uses. Two indexes writing it would clobber each other and cross-serve records — a
 * trial's verdict appearing as a subject's hallmark is exactly what trials exist to prevent.
 */
export function trialIndex(trialsRoot: string, slug: string): Promise<ReportIndex> {
  return buildIndex(path.join(trialsRoot, slug), { cacheFile: null });
}

/**
 * Every trial's reports, in one index — what the list needs to draw a row per section.
 *
 * One walk rather than one per trial. The slug is the synthetic origin, so a record's subject
 * key is already `<slug>~<subject>` and one index separates a hundred trials without knowing
 * anything about them; `subjectHallmark` then composes each row exactly as the Store page's
 * are composed. Denormalising the sections onto `TrialRecord` at write time was the other
 * option and is a second copy of what the files already say.
 *
 * `cacheFile: null` for the reason above, and doubly so here: this root *is* `data/trials`,
 * whose `defaultCacheFile()` collides with the archive's own `state/index.json`.
 */
export function trialsIndex(trialsRoot: string): Promise<ReportIndex> {
  return buildIndex(trialsRoot, { cacheFile: null });
}
