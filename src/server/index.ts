import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import registerRoutes from './routes/index.js';
import { readStandards } from './domain/standards.js';
import { buildIndex } from './store/index.js';
import { logArchiveMigration, migrateArchiveLayout } from './store/migrate.js';
import { splitSubjectKey } from '../shared/subject.js';
import { TrialStore } from './store/trials.js';
import { UsageLog } from './store/usage.js';
import { startTrial, type TrialRunDeps } from './services/trialrun.js';
import { UploadStore } from './store/uploads.js';
import {
  targets as resolveTargets,
  builtinConfig,
  ensureConfigFile,
  loadConfig,
  resolveDataDir,
} from './store/config.js';
import { ConfigFile } from './store/configfile.js';
import { AlertStore } from './services/alerts.js';
import { BenchProber, Targets } from './services/bench.js';
import { EventLog } from './services/events.js';
import { Notifier } from './services/notify.js';
import { PushService } from './services/push.js';
import { SubjectRegistry } from './store/registry.js';
import { Scheduler } from './scheduler/index.js';
import { Runner } from './runner/index.js';
import { Leases } from './services/leases.js';
import { closeRunTabs } from './services/browsertabs.js';
import { PortProber } from './services/ports.js';
import { ProtocolStore, sectionsOf } from './store/protocols.js';
import { lineOf } from '../shared/schedule.js';
import { ensureKbFiles, KbStore } from './store/kb.js';
import { RevisionStore } from './store/revisions.js';
import { StoreDocReader } from './services/storedoc.js';
import { RunLedger } from './services/ledger.js';
import { outcomeClause, type RunOutcome } from '../shared/activity.js';
import { subjectName, type SubjectKey } from '../shared/subject.js';
import { ChatThreads } from './chat/thread.js';
import { ContextStore } from './store/context.js';
import { migrateStoredControls, type MigratedControl, type SkippedControl } from './store/controls.js';
import { controlValueProblem, type ControlPorts } from './domain/controls.js';
import { CHAT_TOOLS } from './chat/registry.js';
import { GitHubClient, isValidDirectBranch } from './services/github.js';
import { GitHubProbe } from './services/githubprobe.js';
import { Workshop } from './services/workshop.js';
import { WorkshopStore } from './store/workshop.js';
import { GitHubTokenStore } from './store/githubtoken.js';
import { WishlistStore, WISHLIST_SEED_DIR, WORKSHOP_SEED_DIR } from './store/wishlist.js';

const PORT = Number(process.env.TOUCHSTONE_PORT ?? 8080);
const HOST = process.env.TOUCHSTONE_HOST ?? '0.0.0.0';

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });

// Configuration first: from P2 the prober needs credentials, and an operator who has to
// guess the file's shape has no way to supply them. Seeding is inert — every value in the
// seeded file equals the default — so this changes nothing about how the app then runs.
const dataDir = resolveDataDir(process.env.TOUCHSTONE_DATA_DIR);
let seededConfig: string | null = null;
try {
  seededConfig = await ensureConfigFile(dataDir);
} catch (err) {
  app.log.warn({ err }, 'could not seed config.yaml; running on defaults');
}
// Runtime settings live in `config.yaml` since 2026-10-27. Before the file is read for real,
// move any override an older build left in `state/` into it, so the instance comes back up
// running exactly as it was — and the file says so.
const configPath = join(dataDir, 'config.yaml');
const bootCfg = await loadConfig(dataDir);
let migratedControls: MigratedControl[] = [];
let skippedControls: SkippedControl[] = [];
try {
  ({ moved: migratedControls, skipped: skippedControls } = await migrateStoredControls({
    stateDir: bootCfg.stateDir,
    config: new ConfigFile({ file: configPath }),
    problem: controlValueProblem,
  }));
} catch (err) {
  app.log.error({ err }, 'could not move stored settings into config.yaml; they stay in state/ for the next boot');
}
const cfg = migratedControls.length > 0 ? await loadConfig(dataDir) : bootCfg;
/** The one writer of `config.yaml` at runtime — every control and both `armed` switches. */
const configFile = new ConfigFile({
  file: configPath,
  live: cfg as unknown as Record<string, unknown>,
  builtin: builtinConfig(dataDir) as unknown as Record<string, unknown>,
});

// The rubric and the knowledge base are **not** seeded (2026-10-19). The box holds the only
// copy of each: `data/protocols/` and `data/kb/` are written by the editor, the chat or by hand
// on the volume, and the repo carries no default that could read like the live standard and
// drift from it. A volume without a rubric boots fine and says so (below); every run is then
// turned away `no_protocol`, which writes nothing and charges nobody.

// The workshop's standing authoring instructions and the wishlist's example, on the same
// never-overwrite terms: `ensureKbFiles` is a plain "copy *.md that is not there yet".
// It never throws: whatever it could not copy comes back as `failed`, and is said here.
for (const [dir, seedDir] of [
  [cfg.workshopDir, WORKSHOP_SEED_DIR],
  [cfg.wishlistDir, WISHLIST_SEED_DIR],
] as const) {
  const seed = await ensureKbFiles(dir, seedDir);
  if (seed.failed) app.log.warn({ dir, error: seed.failed }, 'could not seed standing files; running without them');
}

// Reports moved under a store folder when the store became a configured value:
// `reports/<Subject>/` → `reports/<origin>/<Subject>/`. This runs before the index, or the
// index and its cache would hold paths that are about to move. It is tidying and nothing more —
// `coerceMeta` defaults a missing `origin`, so an archive this fails to move still reads
// correctly — which is why it cannot throw and why its event is emitted later, once there is an
// event log to emit it to.
const migration = await migrateArchiveLayout(cfg.reportsRoot);

// The index is the entire data layer: scan the archive, parse frontmatter, hold it in
// memory. `state/index.json` only makes a restart cheaper — deleting it is always safe.
const store = await buildIndex(cfg.reportsRoot, {
  onError: (file, err) => app.log.warn({ file, err }, 'unreadable report, skipped'),
});
app.log.info(
  { subjects: store.subjects().length, assays: store.all().length, broken: store.broken.length },
  'index built',
);

// ── services ───────────────────────────────────────────────────────────────────────────
// Constructed in dependency order and wired by callback rather than by an event bus: there
// are four of them, and a bus would be indirection standing in for two function references.

const events = new EventLog(cfg.stateDir, {
  onWriteError: (err, event) => app.log.error({ err, code: event.code }, 'event not written'),
});
await events.load();

/**
 * What each agent call cost, as the agent reported it — `state/usage.jsonl`, for the Status
 * page's chart. Every agent options object below carries `onUsage`; the caller tags the call.
 */
const usageLog = new UsageLog(cfg.stateDir);
const onUsage = usageLog.record.bind(usageLog);
// Deferred from before the index was built, because that is when the move had to happen and
// this is the first moment there is anywhere to say so.
logArchiveMigration(migration, events);
for (const m of migratedControls) {
  events.log({
    level: 'info',
    code: 'CONTROL_MIGRATED',
    message: `${m.key} moved from state/${m.from} into config.yaml`,
    detail: { key: m.key, value: m.value, from: m.from },
  });
}
for (const s of skippedControls) {
  events.log({
    level: 'warn',
    code: 'CONTROL_IGNORED',
    message: `A stored setting for ${s.key} was not moved into config.yaml`,
    detail: { key: s.key, value: s.value, reason: s.reason },
  });
}

const push = new PushService({ stateDir: cfg.stateDir, events, subject: cfg.notify.push_subject });
await push.load();

const notifier = new Notifier({
  outlets: cfg.notify.outlets,
  events,
  push,
  beaconUrl: cfg.notify.beacon_url,
});

const alerts = new AlertStore(cfg.stateDir, {
  events,
  onTransition: (alert, kind) => notifier.handleAlert(alert, kind),
});
await alerts.load();

// Attached after `alerts.load()` so restoring a two-day-old outage from disk does not
// notify about it again.
events.subscribe((event) => notifier.handleEvent(event));

// One prober per target — see `targets()` for what an installation with no `targets:` key
// resolves to, which is exactly the single demo platform this was before.
const targetList = resolveTargets(cfg);
const targets = new Targets(
  targetList.map((target) => ({
    id: target.id,
    ...(target.board_url ? { boardUrl: target.board_url } : {}),
    prober: new BenchProber({
      benches: target.benches,
      stateDir: cfg.stateDir,
      events,
      alerts,
      target: target.id,
      label: target.label,
      stateFile: target.state_file,
      poolUrl: target.pool_url,
      minRemainingMin: target.min_remaining_min,
      probeTimeoutMs: cfg.bench.probe_timeout_ms,
    }),
  })),
);
await targets.load();
// The default target specifically, for the readers whose question is about the demo platform
// rather than about "a bench" — the runway control.
const prober = targets.primary;

// The driver. Ships dry-run: with `scheduler.armed: false` it decides and logs and claims
// nothing, which is what lets its pick be diffed against the live n8n loop's before it is
// ever allowed to drive.
// Every configured store. `cfg.origins[0]` is always the default one — `resolveOrigins` puts
// it there — and each store's list is fetched and cached independently, so one store's GitHub
// outage cannot empty another's.
const registry = new SubjectRegistry({
  stateDir: cfg.stateDir,
  events,
  origins: cfg.origins,
  archived: () => store.subjects(),
});
await registry.load();

/**
 * The runner. Ships disabled — `runner.enabled: false` — so an armed scheduler would claim
 * and be told the runner is off, which is a legitimate and visible state. Validation is a
 * single hand-run assay through `POST /assays`, never a loop: `AppStore PR Review` is still
 * in n8n on the same agent endpoint.
 */
/**
 * The ports — the agent and the browser sidecars.
 *
 * They were configuration and nothing else until now: an audit needs both, and a dependency
 * whose state you cannot see is one you learn about from a failed run. The bench pool has had
 * a prober since P2; these two get the same treatment.
 */
const ports = new PortProber({
  ports: [
    {
      name: 'agent',
      kind: 'agent',
      url: cfg.runner.agent_url,
      // Through an aggregator the namespaced tool is not in `tools/list` — the aggregator's
      // own `call` is — so the probe asks the aggregator's `tool_doc` for it instead.
      expectTool: cfg.runner.agent_tool,
      expectVia: cfg.runner.agent_via === 'beacon' ? 'beacon' : 'direct',
    },
    ...cfg.browsers.map((b) => ({ name: b.name, kind: 'browser' as const, url: b.url, enabled: b.enabled })),
  ],
  stateDir: cfg.stateDir,
  events,
  alerts,
});
await ports.load();

/**
 * The rubric. Local markdown, read per run — see `store/protocols.ts` for why it stopped
 * being three wiki pages fetched by the agent.
 */
const protocols = new ProtocolStore(cfg.protocolsDir);

/**
 * What the rubric used to say, and when it stopped saying it.
 *
 * Swept here rather than lazily: the log has to be recording *before* anything reads a
 * protocol, so the bytes an audit was judged against are already captured when it starts. On
 * a box that predates this file, the first sweep records whatever is on the volume — changelog
 * sections and stale `version:` keys and all — which is how the pre-cutover text survives.
 */
const revisions = new RevisionStore(cfg.protocolsDir, {
  onWarn: (message) =>
    events.log({
      level: 'warn',
      code: 'PROTOCOL_HISTORY_FAILED',
      message: `The protocol history is not being recorded — ${message}`,
      detail: { dir: cfg.protocolsDir },
    }),
  onRecorded: (rev) => {
    // Only the ones nobody announced. A `save` already has PROTOCOL_EDITED and a `seed`
    // already has PROTOCOL_SEEDED; an `observed` row is the one that says the standard
    // changed on the volume while the app was not looking.
    if (rev.source !== 'observed') return;
    events.log({
      level: 'info',
      code: 'PROTOCOL_REVISED',
      message: `${rev.file} changed on disk outside the app, and was recorded as revision ${rev.seq}`,
      detail: { file: rev.file, sha256: rev.sha256, seq: rev.seq },
    });
  },
});
await revisions.sweep();

/**
 * The knowledge base, and its own history.
 *
 * A second `RevisionStore` rather than a second directory inside the first: the protocol
 * history's file names are bare (`functional.md`), so one log over two directories could not
 * say which `maison.md` it meant. Two logs, two `.history/` folders, one class.
 *
 * The KB is **not** the standard — `domain/standards.ts` never reads it, an edit here puts no
 * chip on a row and re-eligibles nobody — but it is still recorded, because a page can change
 * what an audit concludes and a hash on an assay that resolves to nothing is the problem this
 * class exists to end. See `store/kb.ts`.
 */
const kb = new KbStore(cfg.kbDir);
const kbRevisions = new RevisionStore(cfg.kbDir, {
  onWarn: (message) =>
    events.log({
      level: 'warn',
      code: 'KB_HISTORY_FAILED',
      message: `The knowledge base history is not being recorded — ${message}`,
      detail: { dir: cfg.kbDir },
    }),
  onRecorded: (rev) => {
    if (rev.source !== 'observed') return;
    events.log({
      level: 'info',
      code: 'KB_REVISED',
      message: `${rev.file} changed on disk outside the app, and was recorded as revision ${rev.seq}`,
      detail: { file: rev.file, sha256: rev.sha256, seq: rev.seq },
    });
  },
});
await kbRevisions.sweep();

/**
 * Reading the store's own documents — the contribution guide the rubric is meant to track.
 *
 * Constructed here rather than per request because the cache is the point: GitHub is read
 * unauthenticated and the 60-an-hour budget is shared with the registry refresh, so a
 * conversation re-reading CONTRIBUTING.md must not be able to make an origin unreachable and
 * stop the runner dispatching. See `services/storedoc.ts`.
 */
const storedoc = new StoreDocReader();

/**
 * Where the agent records requirements while it works. See `services/ledger.ts` — the point
 * is that a run which dies two-thirds through keeps what it established.
 */
const ledger = new RunLedger({ events });

/**
 * Who holds which bench and which browser. One run per free (bench, browser) pair, across every
 * platform — so capacity is whatever the pools and `config.browsers` add up to, and adding a
 * sidecar or a bench raises it with no code change. See `services/leases.ts`.
 */
const leases = new Leases({
  benches: (target) => targets.leasable(target),
  browsers: () => ports.healthy('browser'),
  // A run's tabs go with its lease, rather than waiting out browser-mcp's idle collector.
  onRelease: (lease) =>
    lease.browser
      ? closeRunTabs({ url: lease.browser.url, since: lease.since, holder: lease.holder, events }).then(() => undefined)
      : undefined,
  onFreed: () => void scheduler.tick().catch((err) => app.log.error({ err }, 'post-release tick failed')),
  // The transition gap between any two jobs on one bench (requirements §26). Read through the
  // scheduler so a change on Settings → Automation applies at the next release.
  gapMin: (): number => (scheduler as Scheduler).constants.cooldown_min,
});

const runner = new Runner({
  enabled: cfg.runner.enabled,
  reportsRoot: cfg.reportsRoot,
  origins: cfg.origins,
  // For `agent.auth` only. The runner is the one place that can observe a dead agent session:
  // `services/ports.ts` probes with `tools/list`, which answers fine when it is.
  alerts,
  storeReachable: (id) => registry.reachable(id),
  storeFailure: (id) => registry.failureOf(id),
  // Recorded onto every assay this run writes, so the archive can later say whether a verdict
  // is about the app as it currently stands.
  subjectVersion: (key) => registry.versionOf(key),
  events,
  index: store,
  targets,
  ports,
  leases,
  protocols,
  revisions,
  kb,
  kbRevisions,
  ledger,
  callbackUrl: cfg.runner.callback_url,
  busyBackoffMs: cfg.runner.busy_backoff_min * 60_000,
  agent: { url: cfg.runner.agent_url, tool: cfg.runner.agent_tool, via: cfg.runner.agent_via, onUsage },
  dumpDir: cfg.stateDir,
});

/**
 * The administrator chat.
 *
 * It runs on the same agent the runner audits with, so there is no second credential and
 * nothing new pointing out of the box. The tools it holds are thin wrappers over the API —
 * and none of them writes a verdict, for the reason `routes/mcp.ts` gives at length.
 */
/**
 * Trials — auditing a ref without touching what a subject carries.
 *
 * The store is separate and the index over it is built per request, so the scheduler and the
 * subject registry are never handed it. That is what makes "a trial cannot move a hallmark"
 * true by construction rather than by a rule somebody has to keep remembering.
 */
const trials = new TrialStore(cfg.stateDir, cfg.trialsRoot);
await trials.load();
// Report directories with no row — the orphans a crash between the two writes can strand,
// and the ones the old row-only eviction left behind before trials owned their own files.
/**
 * Trials that were running when the process last stopped.
 *
 * Nothing re-attaches to an in-flight run across a restart, so before this such a row kept its
 * start time, no finish, and answered "it has not finished; ask again shortly" for ever. A
 * *queued* trial is deliberately untouched — it was never started, so it is simply still in
 * the line when the scheduler looks.
 */
const strandedTrials = await trials.reconcile();
for (const slug of strandedTrials) {
  events.log({
    level: 'warn',
    code: 'TRIAL_FAILED',
    message: 'A trial was still running when Touchstone last stopped, and has been closed',
    detail: { slug, subject: trials.get(slug)?.subject ?? slug, reason: 'the process restarted' },
  });
}
const sweptTrials = await trials.sweepOrphans();
if (sweptTrials.length > 0) {
  events.log({
    level: 'info',
    code: 'TRIAL_SWEPT',
    message: `Removed ${sweptTrials.length} trial report folder(s) with no record`,
    detail: { slugs: sweptTrials },
  });
}

/**
 * Upload sessions — the files a trial audits when there is no ref to fetch them from.
 *
 * Swept at boot rather than on a timer: a session's whole life is one debug loop, and a timer
 * is a thing a restart forgets. Anything that lapsed while the process was down goes now.
 */
const uploads = new UploadStore(cfg.stateDir, cfg.uploadsRoot, cfg.uploads);
await uploads.load();
const sweptUploads = await uploads.sweepExpired();
if (sweptUploads.length > 0) {
  events.log({
    level: 'info',
    code: 'TRIAL_SWEPT',
    message: `Removed ${sweptUploads.length} lapsed upload session(s)`,
    detail: { slugs: sweptUploads },
  });
}

const chatThreads = new ChatThreads(cfg.stateDir);
await chatThreads.load();

/**
 * Everything a trial needs, in one place, because there are now three callers.
 *
 * `POST /trials` and the chat's `run_trial` **queue** one; the scheduler **starts** one. A
 * second copy of this bundle would be a second chance for the three to disagree about where a
 * trial's reports go or which store it is judged against.
 *
 * Built lazily rather than held, because `kick` closes over the scheduler and the scheduler is
 * constructed below — a trial queued anywhere asks the loop to look now rather than at the top
 * of the hour.
 */
const trialDeps = (): TrialRunDeps => ({
  runner,
  trials,
  uploads,
  trialsRoot: cfg.trialsRoot,
  events,
  known: () => registry.list(),
  origins: cfg.origins,
  publicBaseUrl: cfg.trials.public_base_url,
  onError: (err: unknown, slug: string) => app.log.error({ err, slug }, 'trial failed'),
  kick: () => void scheduler.tick().catch((err) => app.log.error({ err }, 'trial kick failed')),
  leases,
  finished: (slug: string) => {
    scheduler.nudge();
    // A proposal's validation is a pair of trials; the workshop judges the round when the
    // last of them ends.
    void workshop.onTrialFinished(slug).catch((err) => app.log.error({ err, slug }, 'workshop could not judge a trial'));
  },
});

/**
 * The workshop — proposals authored against a bench, validated by trials, opened as pull
 * requests (docs/auto-app-pr.md). The GitHub client exists only when a token is configured;
 * without one the page says so and nothing can reach GitHub's write API.
 */
const workshopStore = new WorkshopStore(cfg.stateDir, cfg.workshopDir, {
  maxFileBytes: cfg.uploads.max_file_bytes,
  maxTotalBytes: 16 * 1024 * 1024,
});
await workshopStore.load();
const interruptedProposals = await workshopStore.reconcile();
for (const id of interruptedProposals) {
  events.log({
    level: 'warn',
    code: 'PROPOSAL_INFRA',
    message: 'An authoring session was running when Touchstone last stopped; it goes back in the queue at no cost',
    detail: { proposal: id, app: workshopStore.get(id)?.app ?? id, reason: 'the process restarted' },
  });
}
const workshopOrigin = cfg.origins.find((o) => o.id === cfg.workshop.origin);
// A token set on the Settings page outranks config.yaml / the environment; clearing it falls
// back to the boot value.
const githubTokens = new GitHubTokenStore(cfg.dataDir);
const storedToken = await githubTokens.read();
const githubToken = storedToken?.token || cfg.github.token;
// Push delivery (D16) is the only thing that gives the client a branch it may move; with PR
// delivery, or a push_branch that is not a usable name, it has none and cannot move one.
const directBranch =
  cfg.workshop.delivery === 'push' && isValidDirectBranch(cfg.workshop.push_branch) ? cfg.workshop.push_branch : undefined;
const github =
  githubToken && workshopOrigin
    ? new GitHubClient({ token: githubToken, repo: workshopOrigin.repo, ...(directBranch ? { directBranch } : {}) })
    : undefined;
const githubProbe = new GitHubProbe({ ...(github ? { client: github } : {}), expectedLogin: cfg.github.login, alerts });
const workshop: Workshop = new Workshop({
  store: workshopStore,
  saveArmed: async (armed) => {
    await configFile.set('workshop.armed', armed);
    return cfg.workshop.armed;
  },
  settings: {
    origin: cfg.workshop.origin,
    delivery: cfg.workshop.delivery,
    push_branch: cfg.workshop.push_branch,
    armed: cfg.workshop.armed,
    auto_submit: cfg.workshop.auto_submit,
    prs_per_day: cfg.workshop.prs_per_day,
    max_rounds: cfg.workshop.max_rounds,
    session_minutes: cfg.workshop.session_minutes,
    currency_section: cfg.workshop.currency_section,
    login: cfg.github.login,
    commit_name: cfg.github.commit_name,
    commit_email: cfg.github.commit_email,
  },
  origins: cfg.origins,
  ...(github ? { github } : {}),
  probe: githubProbe,
  tokens: githubTokens,
  tokenSource: storedToken ? 'page' : 'boot',
  bootToken: cfg.github.token,
  publicBaseUrl: cfg.trials.public_base_url,
  // The authoring surface sits beside the ledger's: `/api/v1/mcp` → `/api/v1/mcp/workshop`.
  callbackUrl: cfg.runner.callback_url.replace(/\/mcp\/?$/, '/mcp/workshop'),
  agent: { url: cfg.runner.agent_url, tool: cfg.runner.agent_tool, via: cfg.runner.agent_via, onUsage },
  runner: {
    get enabled() {
      return runner.enabled;
    },
    get busyBackoffMin() {
      return runner.busyBackoffMin;
    },
  },
  index: store,
  registry,
  protocols,
  targets: targetList.map((t) => t.id),
  kb,
  storedoc,
  wishlist: new WishlistStore(cfg.wishlistDir),
  trialDeps,
  trialsRoot: cfg.trialsRoot,
  leases,
  alerts,
  events,
  kick: () => void scheduler.tick().catch((err) => app.log.error({ err }, 'workshop kick failed')),
});
if (storedToken) workshop.noteStoredToken(storedToken.set_at);

/**
 * The operator's standing instructions for the administrator chat — `data/context.md`.
 *
 * Not loaded here: the store reads per call, so an edit on the Settings page governs the
 * next thing the operator says rather than the next restart.
 */
const chatContext = new ContextStore(cfg.dataDir);

const chatPrompt = await fs
  .readFile(fileURLToPath(new URL('./chat/prompt.md', import.meta.url)), 'utf8')
  .catch(() => null);
if (!chatPrompt) {
  app.log.warn('the chat prompt could not be read; the administrator chat will refuse to run');
}

/**
 * Threads waiting to hear what became of an audit they asked for.
 *
 * The chat's `run_assay` no longer dispatches — it queues, and the run may start minutes later
 * from a tick, so the promise the turn used to hang a note off does not exist any more. This
 * carries the thread across that gap.
 *
 * **In memory, deliberately.** Persisting it would mean a second record of "who is waiting"
 * living beside the request itself, and the only thing it buys is a note delivered after a
 * restart — which cannot happen, because a restart kills the run the note would be about.
 * `Set`, because two turns in two threads may ask for the same app before either runs.
 */
const pendingThreads = new Map<string, Set<string>>();

/**
 * Tell every conversation that asked for this audit what became of it.
 *
 * Best-effort on purpose: a thread file that cannot be appended to must not turn a completed
 * audit into a logged failure.
 */
async function noteFinished(subject: SubjectKey, outcome: RunOutcome, target?: string): Promise<void> {
  const threads = pendingThreads.get(subject);
  if (!threads) return;
  // One press asks for every platform, and each line answers it with its own run. Every run
  // writes its note; the thread is forgotten only once nothing more of this request is
  // running or waiting, or the second platform's answer would go nowhere.
  const stillGoing =
    runner.status().runs.some((r) => r.subject === subject) ||
    (await scheduler.previewRequests()).some((r) => r.kind === 'audit' && r.id === subject);
  if (!stillGoing) pendingThreads.delete(subject);
  for (const threadId of threads) {
    await chatThreads
      .append({
        threadId,
        role: 'note',
        content: `The audit of ${subjectName(subject)}${target ? ` on ${target}` : ''} you asked for has finished: ${outcomeClause(outcome)}.`,
      })
      .catch((err) => app.log.warn({ err }, 'could not note a finished audit in its thread'));
  }
}

const scheduler = new Scheduler({
  constants: cfg.scheduler,
  armed: cfg.scheduler.armed,
  saveArmed: (armed) => configFile.set('scheduler.armed', armed),
  tickMin: cfg.scheduler.tick_min,
  stateDir: cfg.stateDir,
  index: store,
  registry,
  events,
  targets,
  // Read per tick, not captured at boot: `data/protocols/` is a volume somebody edits over
  // SSH, and the sweep that records such an edit runs before the answer is asked for.
  standardMovedAt: async () => (await readStandards(protocols, revisions)).moved_at_by_line,
  // The sections and the platform each is audited on. Read per tick for the same reason the
  // standard is: `data/protocols/` is a volume somebody edits over SSH.
  sections: async () =>
    sectionsOf(await protocols.list()).map((section) => ({
      id: section.id,
      line: lineOf(section),
      scores: section.scores,
      requires: section.requires,
    })),
  // What makes the scheduler concurrent: each tick reserves a pair per run it starts.
  leases,
  // The registry's own cached map — the tree fetch rides its refresh, so a tick costs no
  // GitHub request of its own. That matters: the budget is 60 an hour and an origin driven
  // unreachable stops the runner dispatching (invariant 3).
  subjectVersions: () => registry.versions(),
  // The seam between the two halves: the scheduler claims, the runner audits, and the
  // outcome comes back through `record` — which is where E5's "a busy agent costs nothing"
  // is actually applied.
  dispatch: async (job) => {
    // `job` carries the line's scope. Passed through rather than unpacked: the runner is the
    // thing that knows what a section is, and a composition root that reassembled the job
    // would be a second place for the scope to be got wrong.
    const outcome = await runner.run(job);
    try {
      await scheduler.record(
        job.subject,
        outcome.kind === 'verdict'
          ? { kind: 'verdict' }
          : outcome.kind === 'agent_busy'
            ? { kind: 'agent_busy' }
            : outcome.kind === 'agent_auth' || outcome.kind === 'agent_unavailable'
              ? { kind: outcome.kind }
              : outcome.kind === 'blocked'
                ? { kind: 'blocked', reason: outcome.reason }
                : { kind: 'error', reason: outcome.reason },
        new Date(),
        // The line this run was on. Several lines of one subject can be claimed at once, so
        // "whichever line holds a claim" is no longer an answer.
        job.target,
      );
    } finally {
      // `finally`, so a schedule that could not be written does not also cost the operator
      // the answer. The two are independent: one is bookkeeping, the other is the reply to a
      // question somebody actually asked.
      await noteFinished(job.subject, outcome, job.target);
    }
  },
  // Charging a try implies writing an attempt record (invariant 14). `dispatchFailed` charges
  // one; this is what makes it record one, and therefore what lets a failed dispatch spend the
  // request that asked for it instead of leaving it at the head of the queue for ever.
  recordFailedDispatch: (subject, reason, scope, target) =>
    runner.recordFailedDispatch(subject, reason, scope, target),
  // The trial half of the request queue. Narrow on purpose: the scheduler learns that a trial
  // exists, when it was asked for, and how to start one — never how to record anything about a
  // subject, which is what keeps "a trial says nothing about a subject's schedule" true.
  trials: {
    queued: () =>
      trials.queued().map((t) => ({
        slug: t.slug,
        subject: t.subject,
        queued_at: t.started_at,
        ...(t.target ? { target: t.target } : {}),
      })),
    running: () =>
      trials.runningAll().map((t) => ({
        slug: t.slug,
        subject: t.subject,
        queued_at: t.started_at,
        ...(t.target ? { target: t.target } : {}),
      })),
    dispatch: (slug, lease) => startTrial(trialDeps(), slug, lease),
    failed: (slug, reason) =>
      trials.update(slug, {
        finished_at: new Date().toISOString(),
        outcome: 'error',
        error: reason,
      }) as unknown as Promise<void>,
  },
  // Last in the queue: the scheduler asks whether there is something to author and starts it
  // only when everything somebody asked for is done.
  workshop: {
    slot: () => workshop.slot(),
    running: () => workshop.running(),
    dispatch: (id, lease) => workshop.dispatch(id, lease),
    failed: (id, reason) => workshop.failed(id, reason),
  },
});
await scheduler.load();

/**
 * The configuration that can be changed while this is running — `domain/controls.ts`.
 *
 * Nothing to restore: a change is written into `config.yaml` as it is made, so the values
 * every object above was built from are already the ones it should run on. `defaults` is the
 * live config slice, which `configFile` keeps in step with the file.
 */
const controlPorts: ControlPorts = {
  config: configFile,
  defaults: { scheduler: cfg.scheduler, runner: cfg.runner, bench: cfg.bench, workshop: cfg.workshop },
  scheduler,
  runner,
  prober,
  events,
  workshop,
};
await workshop.noteSubmitSplit();

/**
 * Liveness, for the container healthcheck and nothing else.
 *
 * Outside `/api/v1` and deliberately trivial: it answers whether the process is up, not
 * whether the environment is well — the agent, the browser and the bench pool all being
 * unreachable is a legitimate running state (invariant 7, the app must stay diagnosable with
 * every outbound port broken), and a healthcheck that failed on it would have Docker restart
 * a process that is working correctly and reporting the outage.
 */
app.get('/healthz', async () => ({ ok: true, subjects: store.subjects().length }));

await app.register(registerRoutes, {
  prefix: '/api/v1',
  store,
  events,
  workshop,
  alerts,
  targets,
  push,
  scheduler,
  runner,
  registry,
  ports,
  protocols,
  revisions,
  ledger,
  leases,
  usage: usageLog,
  browser: {
    browsers: cfg.browsers.map((b) => ({ name: b.name, url: b.url })),
    // Only while a run holds that sidecar; the panel narrows the tab list to that audit's own
    // isolated context, so it answers "what is THIS audit looking at" rather than "what is
    // on the box".
    runningSubject: (browserUrl) => {
      const live = runner.status().runs.find((r) => r.browser === browserUrl);
      return live ? splitSubjectKey(live.subject).name : workshop.runningOn(browserUrl);
    },
  },
  trials: {
    runner,
    trials,
    trialsRoot: cfg.trialsRoot,
    events,
    store,
    known: () => registry.list(),
    uploads,
    origins: cfg.origins,
    protocols,
    publicBaseUrl: cfg.trials.public_base_url,
  },
  uploads: { uploads, maxFileBytes: cfg.uploads.max_file_bytes, events },
  boardUrls: Object.fromEntries(
    targetList.filter((t) => t.board_url).map((t) => [t.id, t.board_url]),
  ),
  // Only the ids and labels: the Protocol page names a platform, it does not probe one.
  targetLabels: targetList.map((t) => ({ id: t.id, label: t.label })),
  // This instance about itself: the context prompt the chat is handed, and the config this
  // process booted with — redacted on the way out, `routes/settings.ts`.
  settings: { context: chatContext, config: cfg },
  /** The same bundle the chat's `set_control` is given, so both surfaces move one instance. */
  controls: controlPorts,
  /**
   * The chat's tools over MCP, for an agent rather than for a person. Off unless the operator
   * said otherwise; it takes the `chat.ctx` below rather than a context of its own.
   */
  adminMcp: {
    enabled: cfg.admin_mcp.enabled,
    ...(cfg.admin_mcp.token ? { token: cfg.admin_mcp.token } : {}),
    readOnly: cfg.admin_mcp.read_only,
  },
  chat: {
    threads: chatThreads,
    ...(chatPrompt ? { template: chatPrompt } : {}),
    context: async () => (await chatContext.read()).text,
    ask: {
      agent: {
        url: cfg.runner.agent_url,
        tool: cfg.runner.agent_tool,
        via: cfg.runner.agent_via,
        onUsage,
        usageTag: { kind: 'chat' },
      },
    },
    ctx: {
      runner,
      registry,
      ledger,
      alerts,
      ports,
      targets,
      // The archive, the log and the backlog: what the chat's read tools answer from. All
      // three are durable, which is the point — the live runner state they used to be limited
      // to is empty after a restart, and an audit that ended is exactly what gets asked about.
      store,
      events,
      scheduler,
      /**
       * The rubric, its history, and the store repo it is supposed to track.
       *
       * The same three objects the Protocols page is served from, so an edit made by
       * conversation is written, recorded and logged exactly as one made in the editor —
       * `domain/protocoledit.ts` is the single path both take. `storedoc` is what makes
       * "is this still current?" answerable rather than inferable: it reads the store's own
       * CONTRIBUTING.md at the ref this instance audits against.
       */
      protocols,
      revisions,
      storedoc,
      /**
       * The instance's own settings — the cadence, the two safety switches, the bench guard.
       *
       * The same `ControlPorts` the routes take, so "change the re-audit window to 14 days"
       * asked in the chat and typed on the Automation page are the same write, logged the
       * same way. What it cannot reach is anything read once at boot: the set is
       * `domain/controls.ts`'s, and a value with no live reader is deliberately not in it.
       */
      controls: controlPorts,
      workshop,
      /**
       * The same bundle `POST /trials` uses, so a trial started by conversation is written,
       * logged and dispatched identically to one started over HTTP. `onError` is the only
       * difference, and only because there is no request to attribute the failure to.
       */
      trials: {
        ...trialDeps(),
      },
      /**
       * Which repo an origin's apps belong to, so `open_trial` can inherit it. Nothing is
       * fetched from it — it is what the asset rule and CONTRIBUTING.md resolve against.
       */
      originRepo: (origin: string) => cfg.origins.find((o) => o.id === origin)?.repo,
      /**
       * Exactly what the Audit button does — the same two calls in the same order, because
       * this used to be a third independent copy of "run it and record it" and three copies
       * of one seam is how they come to disagree. There is now one place a run is dispatched
       * from, the scheduler's own `dispatch`, and every way of asking reaches it by writing a
       * request and asking the loop to look.
       *
       * The thread is remembered here rather than carried through the queue: the run may start
       * minutes from now, from a tick, and the request itself is one timestamp with nowhere to
       * put a conversation id. See `pendingThreads`.
       */
      startAssay: async (job, opts) => {
        if (opts?.threadId) {
          const waiting = pendingThreads.get(job.subject) ?? new Set<string>();
          waiting.add(opts.threadId);
          pendingThreads.set(job.subject, waiting);
        }
        await scheduler.setFlagged(job.subject, true, 'chat');
        await scheduler.tick();
        const started = Object.values(scheduler.snapshot().subjects[job.subject]?.lines ?? {}).some(
          (cell) => cell.claim,
        );
        const queue = await scheduler.previewRequests();
        const at = queue.findIndex((r) => r.kind === 'audit' && r.id === job.subject);
        return { started, ...(at >= 0 ? { position: at + 1 } : {}) };
      },
    },
    status: async () => {
      const tool = CHAT_TOOLS.find((t) => t.name === 'get_status');
      if (!tool) return 'unavailable';
      const result = await tool.handler({}, { runner, registry, ledger, alerts, ports, targets });
      return result.text;
    },
  },
});

// In production the built SPA sits next to the compiled server. In dev, Vite serves it
// instead and proxies /api here, so a missing dist/web is expected and not an error.
const webRoot = fileURLToPath(new URL('../web', import.meta.url));
if (existsSync(webRoot)) {
  // @fastify/static 11 defaults dotfiles to 'ignore'; keep serving them as before.
  await app.register(fastifyStatic, { root: webRoot, dotfiles: 'allow' });
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'not found' });
    return reply.sendFile('index.html');
  });
}

app.listen({ port: PORT, host: HOST }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});

// ── timers ─────────────────────────────────────────────────────────────────────────────

if (seededConfig) {
  events.log({
    level: 'info',
    code: 'CONFIG_SEEDED',
    message: 'A starter configuration file was written into the data directory',
  });
}

if (sectionsOf(await protocols.list().catch(() => [])).length === 0) {
  // Nothing seeds a rubric any more, so a fresh volume lands here. Say it once at boot rather
  // than leaving the first blocked run to be the only clue.
  events.log({
    level: 'warn',
    code: 'PROTOCOL_MISSING',
    message: `No rubric in ${cfg.protocolsDir} — no audit can run until the protocol files are put there`,
    detail: { dir: cfg.protocolsDir },
  });
}

events.log({
  level: 'info',
  code: 'SERVER_STARTED',
  message: 'Touchstone started and read the archive',
  detail: {
    subjects: store.subjects().length,
    assays: store.all().length,
    benches: cfg.benches.length,
    outlets: cfg.notify.outlets.length,
    // On the boot row because it is a surface, not a setting: an operator wondering how an
    // audit they did not start got started should be able to see, from the log alone, that
    // something outside the browser could ask for one.
    admin_mcp: cfg.admin_mcp.enabled ? (cfg.admin_mcp.read_only ? 'read-only' : 'on') : 'off',
  },
});

// `benches:` is the *override* for pinning a fixed box and is empty in every normal install;
// the pool is discovered from `bench.pool_url`. Gating the prober on the override alone meant
// the discovered case never probed at all — the app logged "no benches configured", never
// asked the pool anything again, and the scheduler's D7/D8 gate read whatever was last
// written to disk. An open bench alert could then never resolve on its own.
// Across every pool: one of them having nothing to probe is not a reason to stop probing the
// others, and it is the whole-installation case that is worth a warning.
if (targetList.every((t) => t.benches.length === 0 && !t.pool_url)) {
  app.log.warn('no benches configured and no pool to discover — sections needing one stay blocked');
} else {
  // Probe once at boot rather than waiting out the first interval: a restart during an
  // outage should not show a stale ✅ for five minutes.
  void targets.probeAll().catch((err) => app.log.error({ err }, 'first bench probe failed'));
  targets.start(cfg.bench.probe_interval_min * 60_000);
}

// The ports are probed on the same cadence as the benches, and at boot for the same reason:
// a restart during an outage should not show a stale green for five minutes.
void ports.probeAll().catch((err) => app.log.error({ err }, 'first port probe failed'));
ports.start(cfg.bench.probe_interval_min * 60_000);

// The workshop's GitHub identity, and the pull requests it opened. The probe is silent with
// no token; the PR poll is hourly, on the registry's cadence, and also lets an armed workshop
// submit a proposal that became ready while the quota was spent.
void githubProbe.probe().catch((err) => app.log.error({ err }, 'first GitHub probe failed'));
githubProbe.start(cfg.bench.probe_interval_min * 60_000);
const workshopTimer = setInterval(() => {
  void workshop
    .pollPrs()
    .then(() => workshop.maybeSubmit())
    .catch((err) => app.log.error({ err }, 'workshop poll failed'));
}, 60 * 60_000);
workshopTimer.unref?.();
void workshop.reconcile().catch((err) => app.log.error({ err }, 'workshop reconcile failed'));

/**
 * The tick.
 *
 * Runs whether or not the scheduler is armed, because a dry-run tick is the entire point of
 * shadow mode: it writes its decision to the event log every hour and claims nothing, so the
 * two systems' picks accumulate side by side. The registry refresh is hourly for the same
 * reason n8n re-reads it every tick — the store is what is being audited, and a new app
 * should not wait a day to be seen.
 */
void registry.refresh().catch((err) => app.log.error({ err }, 'first registry refresh failed'));
registry.start(60 * 60_000);

/**
 * The boot sequence, and the order is the point.
 *
 * The first tick has to come *after* the first import, because the import is what carries
 * n8n's cooldown anchor and its try counts and parks. A tick before it decides on an archive
 * with no scheduling state at all and reports a backlog of every app in the store — which,
 * on a dry run being compared against n8n, is a divergence we manufactured ourselves rather
 * than one worth reading. Found by running it: 69 against n8n's 32.
 *
 * Both steps are async and neither blocks the server, which is already listening.
 */
setTimeout(() => {
  void scheduler.tick().catch((err) => app.log.error({ err }, 'first tick failed'));
}, 15_000).unref?.();
// No argument: the cadence is the scheduler's, and a restored `tick_min` control has
// already changed it.
scheduler.start();
app.log.info(
  { armed: scheduler.armed, tick_min: scheduler.tickMinutes, runner: runner.enabled },
  scheduler.armed ? 'scheduler ARMED' : 'scheduler in dry-run',
);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    targets.stop();
    ports.stop();
    githubProbe.stop();
    clearInterval(workshopTimer);
    registry.stop();
    scheduler.stop();
    void events.flush().finally(() => process.exit(0));
  });
}
