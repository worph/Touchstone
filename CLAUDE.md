# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Touchstone is a **conformance agent**: it holds a versioned standard, runs *assays* against
*subjects* (apps in the Yundera AppStore), and issues a *hallmark* — the verdict a subject carries
until the next assay contradicts it. It absorbed two workflows — the store QA loop and the audit
executor — and runs them now. `AppStore PR Review` and release notes are out of scope.

**Before adding a capability, read the parity matrix in [docs/architecture.md §1.4](docs/architecture.md).**
§1.4 G lists what was **deliberately dropped** (findings-as-rows, rule codes, cross-subject
aggregation, regression detection, history views); re-adding one is a decision, not a fix. New
capability beyond parity goes in `docs/requirements.md`, numbered, with what it cost. The *why*
behind most rules below lives there — this file states the rule and points.

## Vocabulary

The code uses these words precisely. Mixing them up is the commonest mistake.

- **subject** — an app. Identity is `<origin>~<name>` (`yundera~FileBrowser`); `~` survives
  `encodeURIComponent`, so routes keep one path segment. `src/shared/subject.ts` owns the key;
  `SubjectKey` is a branded type.
- **origin** — an app store, `{repo, ref, apps_path}`, labelled "Store" in the UI. Not `store/`
  (the filesystem layer) and not `AssayStore` (the read interface routes take).
- **standard** — a versioned rubric. **Standard in force** (`domain/standards.ts`) = the revision
  of each rubric that would judge a subject today; a verdict reached under an older one gets an
  `older standard` chip and stops waiting out `fresh_days`.
- **section** — one leaf of the protocol: one rubric, one assay file. The set is whatever
  `data/protocols/*.md` declares (`static`, `functional` today). `leg` is the old name and
  survives only in pre-2026-08-20 reports, the two-column Overview and `Leg`/`LEGS` in
  `domain/hallmark.ts`; new code says `section`.
- **assay** — one run of one standard's section against one subject. **hallmark** — the composed
  verdict.
- **target** — a *platform* a verdict is about (`yundera`, `foss`; `config.targets[]`). Not a
  *capability* (what a section needs: `bench`, `browser`) and not a *pool* (where instances come
  from). A rubric declares `targets:` and `sectionsOf()` expands it: the default target keeps the
  bare id (`functional`), others get `functional@foss`. Every assay records `target`, so nothing
  parses an id. A section is target-scoped iff its verdict is about a platform — `static` judges
  repo bytes and has no target. A **line** is a target; a target-less section rides the default
  target's run.
- **bench** — a leasable demo instance of one target. **lease** — a *(bench, browser)* pair one
  run holds (`services/leases.ts`); capacity is whatever pairs are free, never a configured
  number. All held ⇒ pool is `full`, not `gated` (only `gated` feeds the bench alert).
  **rest** — after any job a bench rests `scheduler.cooldown_min` minutes (default 5); a pool
  whose free benches are all resting is `resting`. (requirements §23, §26)
- **executor** — who performs a section: `agent`, or a `*.sh` beside the protocol that declared it.
- **reading** — what a measuring section produces (`scores: false`): a badge and a table,
  invisible to the hallmark. `currency` is the first.
- **trial** — a one-shot audit of one store zip and one app inside it (a GitHub branch archive,
  or files uploaded into a session), written under `data/trials/` and never read by the report
  index, so it cannot move a hallmark. Its subject need not be a subject. **`run_assay` audits an
  app a store offers; a trial audits bytes** — callers get this wrong, so it is repeated in the
  admin MCP `instructions`, `run_assay`'s refusal and the chat prompt.
- **board** — the read-only public view at `/public`, for app authors.
- **alert** — a deduplicated environment condition.
- **control** — a config value changeable while running (`domain/controls.ts`). The bar is
  mechanical: something live must re-read it. A change is applied to the live object, then written
  into `config.yaml` (`store/configfile.ts`, comments kept); reset removes the key.
- **knowledge base** — `data/kb/*.md`: how to *operate* the platform, not what an app is judged
  on. Never judges; still recorded (`kb_sha256`).
- **delisted** — archived subject that a *readable* store no longer offers
  (`SubjectRegistry.delisted()`). Keeps its reports and rows; leaves `registry.list()` (the
  scheduler's candidate set). Gated on `reachable()`.
- **request** — an operator asking for one more audit: `SubjectSchedule.flagged_at` (on-disk
  name and `SUBJECT_FLAGGED` events kept). Spent by the next attempt whatever it concluded;
  releases a park; goes to the front of the queue.
- **queue** — everything that can take a bench, in serving order (requirements §26).
  **Foreground** first: what a person asked for (audits, trials, operator workshop proposals and
  their validation), FIFO regardless of kind. Then **background** by tier: app changed or never
  audited → retry → workshop's own work → stale → only the standard moved (filler).
  `policy.requests()`, `GET /schedule` (`background: true` rows), `QueueRow.tier`.
- **workshop** — the part that *makes* rather than judges: authors a change to one app's listing
  against a leased bench, validates it with trials, submits it under the configured GitHub account
  as a PR, or with `workshop.delivery: push` as a fast-forward (`services/workshop.ts`,
  docs/auto-app-pr.md, requirements §24). **proposal** — one change to one app, kind `fix`,
  `currency` or `wish`; never judges its own work, and may not make any requirement worse than the
  app it was built on (D7′). **wish** — one operator-authored file in `data/wishlist/` naming an
  existing image to integrate (integration only). **task memory** — what the workshop last tried
  per task key and against which input; a given-up task waits for its input to change. Infra
  outcomes are never remembered.

**One verb: `Audit`** (`AuditControl`, `POST /assays`). It writes a request and asks the
scheduler to look; whether it starts now or waits is the line's answer, not the caller's. Every
live Store row, the subject page and the Automation queue carry it. Do not reintroduce a second
"run now" verb (`assay now`, `flag_reaudit`, `Run first assay` are all gone — requirements §21).

**There is no `depth`.** A run's section scope is derived by the scheduler from what is due on
one line, never supplied by a caller; `POST /assays` takes only a subject. A section whose
`requires:` cannot be satisfied is recorded blocked rather than narrowing the run.

## Commands

```bash
yarn dev            # concurrently: API (tsx watch, :8081) + Vite (:5173)
yarn dev:api        # API only
yarn dev:web        # Vite only
yarn build          # vite build → dist/web, then tsc -p tsconfig.server.json → dist/server
yarn start          # node dist/server/index.js  (serves API + SPA on one port)
yarn typecheck      # tsc --noEmit over src, test, vite.config.ts
yarn tsc --noEmit -p tsconfig.server.json   # server build typecheck — CI runs this too
yarn test           # vitest run
yarn test src/server/scheduler/policy.test.ts        # one file
yarn test -t 'reclaims one older than lease_min'     # one test by name
```

CI (`.github/workflows/test.yml`, every push and PR) runs `yarn typecheck`, the server-build
typecheck above, and `yarn test` on Node 22. `yarn typecheck` passing is not enough.

Tests live next to the code (`src/**/*.test.ts`) and in `test/` over the committed fixture corpus
(`test/fixtures/reports/`). `vitest.config.ts` exists only to override `vite.config.ts`'s
`root` (`src/web`) back to the repo root — do not delete it.

`build:api` copies `src/server/chat/prompt.md` into `dist/`; any new non-TS asset under
`src/server/` needs the same treatment.

### Dev stack

`dev:api` sets its port with POSIX syntax (`TOUCHSTONE_PORT=8081 tsx …`), so it fails where yarn
runs scripts through `cmd` (this Windows host). And `yarn dev` inside the claude-code container
binds ports the host browser cannot see (`network_mode: host` = the Docker VM's network). So
develop in the published-port container:

```bash
docker compose -f docker-compose.dev.yml up -d
docker compose -f docker-compose.dev.yml logs -f
```

- **Vite 5173, API 8081** (8080 is taken by ttyd here; Vite proxies `/api` → 8081).
- It runs Touchstone's **own** `browser-mcp` sidecars (not the shared box-wide `browsermcp`) — `browser` on 9746, `browser-2` on 9747 —
  **without a profile volume** (invariant 5). Two sidecars let two audits run at once.
  `browser-2` is on its own network, not `service:dev`: the image hard-codes Xvfb `:99`, VNC 5900,
  websockify 6080 and CDP 9222, which would collide.

### Release and packaging

- `deploy/Dockerfile` is the production image. `.github/workflows/docker-publish.yml` builds
  `ghcr.io/worph/touchstone`: `latest` from `main`, `X.Y.Z` and `X.Y` from a `vX.Y.Z` tag, and
  every build by commit sha.
- `Apps/Touchstone/` is the AppStore listing (compose, icon, screenshots); the compose pins an
  **exact** image version and runs the app behind an AppShield sidecar. Cutting a release = push a
  `v*` tag, then bump the image in `Apps/Touchstone/docker-compose.yml`.

## Architecture

One Fastify process. **`src/server/index.ts` is the composition root — read it first.** It seeds
and loads config, builds the index, constructs every service in dependency order, wires them **by
callback, not an event bus**, registers routes under `/api/v1`, serves the SPA, starts the timers.

```
scheduler (timer) ──dispatch──▶ runner ──MCP──▶ Claude Code agent
      │                            │      ──MCP──▶ browser-mcp sidecars
      │                            │      ──HTTPS─▶ demo benches
      └──▶ store (files + index) ◀─┘
           events → alerts → notify (push, best-effort outlets)
```

### Storage: files, no database

No DB, Redis or SQLite (the AppStore requires `amd64` + `arm64`, so no native deps). Everything is
files under `data/` (`TOUCHSTONE_DATA_DIR`, default `<repo>/data`).
**Rule: nothing outside `src/server/store/` touches the filesystem** — routes, scheduler and
runner get the index or a store object, never a path.

| Path | What |
| --- | --- |
| `config.yaml` | hand-edited, seeded inert on first boot (`ensureConfigFile`). Loaded once at boot, except controls. Shown redacted (by **key name**, `redactConfig`) and read-only on Settings |
| `context.md` | the administrator's standing instructions, prepended to every chat turn. Operator-authored, no other copy |
| `github-token` | workshop GitHub token set on Settings (`0600`, `store/githubtoken.ts`); overrides `github.token` / `TOUCHSTONE_GITHUB_TOKEN`. Write-only over HTTP, deliberately **not** a control or chat tool |
| `protocols/*.md` | **the rubric** — section definitions. Its sha256 (frontmatter included) is the revision every assay records. Frontmatter (`order`, `requires`, `report_headings`, `requirements`, `targets`, `executor`, `scores`) is interpreted **only** in `store/protocols.ts`. Phases derive from requirements carrying `phase:` (`phasesOf`). A save replaces prose and carries frontmatter over as bytes |
| `protocols/*.sh` | an executor, beside the rubric that names it. **No route can write one** |
| `protocols/.history/` | append-only `log.jsonl` + snapshot per revision, so a recorded sha resolves to bytes. Swept at boot, after a save, and before a run reads a protocol (an SSH edit shows as `observed`). Not restorable through any route — restoring is a forward save |
| `kb/KB.md`, `kb/*.md`, `kb/.history/` | the knowledge base and its history. A page with `sections:` goes only to runs auditing them; no applicable page ⇒ nothing (not even the index) |
| `reports/<origin>/<Subject>/<ISO>-<section>.md` | **the assay record is the report's frontmatter**. Filenames use ISO-8601 with `:`→`-` |
| `trials/<slug>/<Subject>/…`, `trials/<slug>/store.zip` | trials, and each trial's own copy of the archive it audited, re-served at `/api/v1/trialstore/<store_token>.zip` for the bench |
| `uploads/<id>/` | an upload session — a sibling of `trials/`, never inside it |
| `workshop/proposals/<id>/` | content-addressed working copy (`objects/<sha256>`, `base.json`, `work.json`; deletion = missing key), `evidence/`, `feedback.md`. `workshop/author.md` = standing authoring instructions |
| `wishlist/*.md` | one file per app to integrate; no route or tool writes one; `_`-prefixed = examples |
| `state/*.json`, `events.jsonl` | mutable runtime state and the append-only log. `state/workshop.json` = proposals + task memory; `state/usage.jsonl` = token usage (requirements §25); `state/controls.json.migrated` = pre-2026-10-27 overrides, read by nothing |
| `state/index.json` | cache only — deleting it must always be safe |

**`data/` is gitignored, and the rubric and KB are not in the repo at all.** The box holds the only
copy of `protocols/*.{md,sh}` and `kb/*.md`. A fresh volume or checkout boots with **no rubric**:
logs `PROTOCOL_MISSING` and turns every run away `no_protocol` until someone copies the files in
(`GET /api/v1/protocols/:id` on a running box, or the volume). **Do not re-add them to the repo,
and do not write a test that reads them** — tests write their own small rubric. `seed/` holds
only `workshop/author.md` and the wishlist example (copied on first boot, never overwritten).

### The pieces

Server (`src/server/`):

- **`store/index.ts`** — in-memory `ReportIndex` over `reports/**`, built at boot from frontmatter
  only; bodies read lazily. `state/index.json` is a (size, mtime)-keyed cache.
- **`scheduler/`** — `policy.ts` is the **pure** pick (port of n8n's `Pick next target`:
  busy → forced → cooldown → backlog empty → stalest, bench gate after). `record.ts` is the pure
  port of `Record result`. `index.ts` reads the world, owns `state/schedule.json` and the timer.
  Two picks: `decideConcurrent` (lease registry wired, i.e. production) walks the queue starting
  one run per free pair, each line held at its own head with its own cooldown
  (`last_finished_by_line`); `decideSingle` is
  single-flight for rigs without a lease registry. The tick **reserves** each pair synchronously
  before dispatch; `Runner.run()` releases it on every exit path. One subject may hold claims on
  two lines at once.
- **`runner/`** — `prompt.ts` (prompt from the sections being run), `agent.ts` (MCP call + failure
  classes `agent-auth` / `agent-busy` / `agent-error` / `parse-failed`), `index.ts` (one job in,
  one assay file per section out). `execute()` resolves sections → capabilities → what runs and
  what is recorded blocked. `exec.ts` + `domain/scripted.ts` are the script executor: input on
  **stdin** (never argv), one JSON object on stdout, timeout, own process group, stdout cap,
  minimal env. A script never declares a verdict, and a failure to look is `blocked`.
- **`services/ledger.ts` + `routes/mcp.ts`** — the callback surface the agent records each
  requirement on as it settles it (a run dying at 12 of 16 keeps twelve), and where each record's
  section is resolved from the canonical list.
- **`store/protocols.ts`** (`sectionsOf()`), **`store/revisions.ts`** (history; identity = file
  sha256), **`domain/protocoledit.ts`** — the **one** save path: replace prose + sweep history
  with the reason + log `PROTOCOL_EDITED`. Both `PUT /protocols/:id` and the chat's
  `edit_protocol` call it; `via` is a label, never a permission.
- **`domain/standards.ts`** — the standard in force; the only reader of recorded
  `standard_sha256`. Two answers kept apart: `sections` (current hashes, vs the last **verdict**
  → the chip) and `moved_at` (vs the last **attempt** → re-eligibility). They cannot merge: a
  permanently blocked section would re-pick its subject every cooldown. `scores: false` sections
  and `seed` revisions never move `moved_at`.
- **`store/kb.ts`** — the KB, a sibling of `protocols/` (never inside it). `forSections()`
  returns **null** with no KB, leaving the prompt byte-identical to before KBs existed.
- **`store/registry.ts`** — one list per origin (one store's outage can't empty another's).
  `reachable()` = last fetch succeeded; the runner checks it before dispatching. An app's version
  is the git blob sha of its `docker-compose.yml` plus a digest over the blobs under its `seed/`
  (`domain/subjectversion.ts`), via **one** `git/trees/{ref}?recursive=1` per origin per refresh —
  not per-app `commits?path=` (60/h unauthenticated budget, shared with `storedoc.ts`) and not the
  directory sha (icon, screenshots and `rationale.md` must move nothing). **Compare versions with
  `sameVersion`, never `===`**: assays before 2026-12-16 recorded the bare compose sha and are
  compared on that half only. The tree fetch can never fail the refresh. Also `delisted()`.
- **`services/storedoc.ts`** — reads a file from a *configured* origin at its pinned ref; caller
  supplies only a path (no SSRF primitive). Public repos, unauthenticated, 5-minute cache.
- **Trials** — `store/trials.ts`, `routes/trials.ts`, `services/trialrun.ts`,
  `services/trialstore.ts`. One input: a store zip + an app. An upload session only *produces*
  that zip: `buildSpec` fetches `Apps/<Subject>/` from the subject's origin and `zipStore` lays the
  session over it — **one map** feeds both the prompt's file list and the served zip.
  Inheritance is best-effort, falling back to the session's own bytes. The trial index is built
  per request with `cacheFile: null` (`defaultCacheFile()` would collide with reports).
  **`trialstore.ts` is the only place a caller-chosen URL is dereferenced**: host allowlist (GitHub
  archives + `trials.public_base_url`), re-check every redirect hop, byte cap on what arrived.
  Do not widen the allowlist — `run_trial` is reachable from an unauthenticated admin MCP.
- **Workshop** — `services/workshop.ts`, `store/workshop.ts`, `services/github.ts`,
  `routes/mcp-workshop.ts`, `workshop/prompt.ts`; pure rules (`judgeValidation`, `regressionsOf`,
  `assertAppScope`, `quota`, `refFor`, `candidates`) in `domain/workshop.ts`.
  **`github.ts` is the only code that writes to GitHub, and the store's `main` is unprotected, so
  its guard is the guard.** Exactly two ref writes: own `touchstone/<kind>/<App>-…` refs
  (`assertOwnRef`), and — only with `delivery: push` — `advanceBranch`, which takes **no branch
  parameter** and sends `force: false` literally. Every commit passes `assertAppScope`
  (`Apps/<App>/` only); the token is scrubbed from every error. Submission: `submitProposal` →
  `buildCommit` → `deliverPr` / `deliverPush`, serialised; a push has a Revert that is refused if
  the app changed since (auto-app-pr.md §14). `mcp-workshop.ts` is a **separate route** from
  `/mcp` so the auditor never sees `write_file` and the author never sees `record_requirement`;
  the author edits the working copy, `stage`s it for the bench, and ends with `submit` or
  `cannot`. The workshop's slot is `PolicyInput.workshop` in the scheduler's one walk: an operator
  proposal is foreground, an idle one background tier 3; validation trials take their proposal's
  class (`TrialRecord.background` / `asked_at`). Validation = one trial per scoring target. A round is spent only on an attempt — no-tool
  sessions, agent failures and trials that settled nothing are free behind a backoff; a task with
  no submission across its rounds cools off seven days (`retry_after`).
- **`domain/controls.ts` + `store/controls.ts` + `routes/controls.ts`** — the one array the
  routes, the chat's two tools and the Settings page all render. Write to the live object first,
  the file second. Every change logs `CONTROL_CHANGED`. `runner.agent_url` is **not** a control
  (captured at construction). `ControlDef.operatorOnly` makes `set_control` refuse.
- **`domain/fixreport.ts`** — the fix brief (`GET /subjects/:name/fix.md`). It **quotes** the
  frontmatter; where the agent proposed no remedy it says so rather than inventing one.
- **`services/ports.ts`** — probes agent and browser by MCP `tools/list`; for a browser also reads
  the sidecar's `/api/status` + `/api/health` and downgrades only on a **positive** wedge signal.
  `running: false` is normal (idle reaper); anything unreadable is "cannot tell". `services/bench.ts`
  has its own prober because benches are discovered from the pool API.
- **`services/events.ts` → `alerts.ts` → `notify.ts` / `push.ts`** — local log authoritative;
  outlets best-effort. An alert and its event must not both route to an outlet (hence
  `AGENT_UNAUTHENTICATED` is `{ beacon: false, push: false }`). `agent.auth` is opened by the
  **runner**, not a prober: a dead Claude Code session still answers `tools/list`.
- **`routes/public.ts`** — `/public/subjects`, one subject, its `fix.md`. Read-only enforced by an
  `onRoute` hook that throws at boot on any verb but GET/HEAD. Composes only `hallmarks()` and
  `buildFixReport()`, and the archive alone (no backlog). No public report-file endpoint.
- **`DELETE /subjects/:name`** (`routes/index.ts` → `ReportIndex.purgeSubject`) — the only thing
  that removes reports; refuses anything `isDelisted()` does not name.
- **`src/server/chat/`** — the administrator chat: bounded turn loop (`loop.ts`, 8 calls / 120 s),
  threads in `state/chat/*.jsonl`, `driver.ts` reusing the runner's `postToAgent`.
  **`registry.ts` defines 18 tools (`CHAT_TOOLS`)**: 13 read — mostly what is *written down*,
  since a `tsx watch` restart empties live state; `get_board` / `get_subject` / `get_fix_brief` /
  `get_report` are one question at four depths — and 5 act (`run_assay`, `open_trial`,
  `run_trial`, `edit_protocol`, `set_control`). Workshop verbs are deliberately not tools.
  `get_store_file` is not a URL fetcher. `edit_protocol` prefers anchored `find`/`replace` over a
  whole body. A run started in a turn appends a `note` back into the thread (thread held in an
  in-memory map in the composition root). `prompt.md` has a `{{CONTEXT}}` placeholder filled from
  `data/context.md` once per turn and substituted **last**; no tool reads or writes it.
- **`routes/mcp-admin.ts`** — the same `CHAT_TOOLS`, served as MCP at `POST /api/v1/mcp/admin`
  with the chat's own `ChatToolContext`; `routes/rpc.ts` is the shared envelope (`initialize`,
  `tools/list`, `tools/call`, `202` for notifications). Its `instructions` cover only which tool a
  question belongs to (audit vs trial) — don't grow it into a tool summary. **Off unless
  `admin_mcp.enabled`** (then no route at all); `read_only` drops and refuses every tool marked
  `writes` — the filter reads the mark, not a name list; `token` is an injectable bearer.

Web (`src/web/`) — React + Vite SPA in **two frames**, split by two layout routes in `main.tsx`
(so a public page cannot render operator chrome):

- Operator frame `Shell`: Administrator chat at `/` (the brand links back; `/chat` redirects),
  Store `/store` (`/overview` redirects), Subject detail, Automation, Status (present tense: run
  in flight, agent, browsers, benches), Activity (alerts, notifications, log), Trials, Workshop
  `/workshop`, Protocols, Settings `/settings/:tab` (Assistant, Automation, Workshop, config.yaml;
  `/config` redirects). Arm switches stay on Automation and Workshop.
- Public frame `PublicFrame`: board and one app under `/public`.
- `components/SubjectTable.tsx` is shared by both tables on purpose. Its per-row control is an
  `action` render prop the caller supplies (`AuditControl`, or delete on a delisted row); the
  board passes nothing, so the column is absent from its DOM. The control's state comes from a
  `GET /schedule` join, **not** `SubjectState` — a field there would leak onto `/public/subjects`.
- `GET /subjects` is the union of registry and archive (never-audited apps get a row);
  `/public/subjects` is the archive alone.
- `data/client.ts` is the only API caller; `data/runStatus.ts` is the **single poller** for the
  run in flight — subscribe to it, don't poll `/assays/current`.
- `@shared/*` aliases `src/shared/` in Vite and Vitest; the server imports it with `.js` specifiers.
- Hand-written CSS, no framework. **Every colour is a token in `styles/base.css`** (light palette
  plus a `prefers-color-scheme: dark` block redefining the same names). A hard-coded hex anywhere
  else is a bug.

## Invariants — do not "fix" these

Rationale for each is in docs/requirements.md / docs/architecture.md.

1. **The agent's declaration is authoritative.** Verdict, tier and risk are parsed once from the
   agent's headline / JSON contract; nothing re-derives them from prose (an importer that did
   promoted four Critical apps to `compliant`).
2. **Sections are independent and nothing enumerates them in code.** A missing capability costs
   only the sections that `requires:` it, each written `blocked`; adding
   `data/protocols/security.md` adds a section with no code change.
3. **No infra condition consumes a retry or produces a verdict.** `agent_busy`, an unclaimable
   bench and `agent_auth` restore the subject untouched. Every other completion — including an
   errored one — stamps the finish time. `agent_auth` is the hybrid: free, but stamps the finish
   (it spent a full agent call; without the anchor a dead endpoint would be marched through the
   registry).
4. **`blocked` is never a statement about the subject** — infra prevented the assay, or the
   answer was unusable (`agent_error`, `parse_failed`).
5. **The browser profile is ephemeral.** No volume on the browser sidecar: a surviving session
   cookie makes an unprotected app look protected.
6. **Nothing an agent or model can call may write a verdict or mint a section** — not the assay
   MCP (no `record_result`) and not the chat tools. An invented section is recorded against the
   run's primary section and marked `unlisted`. Touchstone computes the gate (any Critical ⇒
   non-compliant). `edit_protocol` may edit **prose** only; frontmatter is carried over as bytes,
   so no caller can mint a section, name an `executor:` or flip `scores:`. Edits affect only the
   next audit and are dropped from the admin MCP under `read_only`.
7. **The app stays diagnosable with every outbound port broken** — Activity renders with Beacon
   unreachable and push unconfigured.
8. **No queue of work the loop invented for itself.** The backlog is re-derived every tick. The
   audit half of the request queue is derived too: a subject is queued exactly while `flagged_at`
   is newer than its last attempt (compared against the attempt's **start**; `record.ts` never
   clears it). **Trials are the deliberate exception** — no subject row to compare against, so
   their place is a fact on disk (`began_at` unset).
9. **Every assay records the standard revision that judged it, retrievably** — the sha256 of the
   protocol file (and of the executor script), resolvable via `.history/`. Not a version number.
10. **`/public` is read-only, checked at boot.** Anything the board needs is a GET or it doesn't ship.
11. **An executor is a `*.sh` beside the protocol that names it, and nothing else** — no path,
    inline script or interpreter choice, and **no route may write one**. A name that fails the
    check is recorded `blocked`, never downgraded to the agent.
12. **`scores: false` is invisible to the hallmark in all three senses**: not summed into risk,
    cannot set `age_days`, cannot move the backlog (an edit to its rubric or script re-eligibles
    nobody).
13. **The knowledge base never judges** — no requirement added or excused, no verdict. It is not
    the standard (no chip, no re-eligibility) and is still recorded (`kb_sha256`, `.history/`).
    A KB sentence that turns out to decide something belongs in the protocol, as a revision.
14. **Only a delisted subject may be deleted, and no model may delete one.** Guard:
    `SubjectRegistry.isDelisted()` (so during a store outage nothing is deletable). HTTP only —
    no chat tool, hence no admin MCP verb. Logs `SUBJECT_PURGED` at `warn`.
15. **Charging a try implies writing an attempt record, and vice versa.** `try_n`/`parked_at`
    and the archive-derived `lastAttemptAt` must move together; `Runner.recordAttempt` writes one
    `blocked` assay per section for a charged failure. `agent_auth` charges nothing, so records
    nothing.

## Safety switches (all four default off)

**Do not arm or disarm any of them without the user's say-so** — and never raise
`workshop.prs_per_day`, press Open PR / Push / Revert, or set `workshop.delivery: push` on a live
box without it. Touchstone drives the real audits; a flipped switch is not a dry run.

- `scheduler.armed` — gates the **backlog's** audits and nothing else. The tick still runs and
  logs. Requested audits and trials still drain (and workshop validation answers to
  `workshop.armed`), so to stop everything: disarm *and* clear the queue. Stopping leaves the
  audit in flight alone.
- `runner.enabled` — refuses every job; the one condition `POST /assays` and `POST /trials`
  **refuse rather than queue**. Validate with a single hand-run `POST /api/v1/assays`, never a
  loop (other work shares the agent endpoint). Read per job, so the run in flight continues.
- `workshop.armed` — off: authors only what a person proposes; on: picks its own work when the
  queue is quiet. Submits nothing by itself.
- `workshop.auto_submit` — on: submits a proposal once validated, within `workshop.prs_per_day`.

The first two are controls reachable from Settings, the chat (`set_control`) and the admin MCP
unless `read_only`. The workshop's controls are `operatorOnly` — pages only, never a model.
`workshop.delivery` (default `pr`) is `config.yaml` only. All switches are written into
`config.yaml`.

## Gotchas

- **`src/server/domain/extract.ts` defeats grep** — a byte makes grep treat it as binary and print
  nothing. Use `grep -a`.
- **Restarting `dev` orphans the `browser` sidecar** (it shares dev's network namespace): it stays
  "healthy" while `/benches` shows `browser-1` `unreachable` / `fetch failed`. Restart `browser`
  too, then `POST /api/v1/benches/probe`.
- **The index is built at boot** — report files changed by another process need an API restart.
- **`tsx watch` restarts the API on any `src/server/` edit and kills every audit in flight** (no
  report, no event, the agent keeps writing to a dead ledger token). Finish server edits before
  dispatching a run.
- `noUncheckedIndexedAccess` is on: indexed reads are `T | undefined`.
- Old docs and source comments mention `IMPLEMENTATION.md` (and its file layout: `scheduler/tick.ts`,
  `eligibility.ts`, `lease.ts`, `services/browser.ts`, `tools/import.ts`), `MVP.md`, `HANDOFF.md`
  — all gone; the tree on disk is the truth. `ARCHITECTURE.md` means `docs/architecture.md`.

## Documents

| File | What it is for |
| --- | --- |
| `README.md` | what Touchstone is, what it replaces, why |
| `docs/architecture.md` | **parity matrix (§1.4)**, domain model, principles, decisions, packaging, phases |
| `docs/requirements.md` | operator requirements beyond parity, their status and rationale (§21 one verb, §23 leases, §24 workshop, §25 usage, §26 queue) |
| `docs/auto-app-pr.md` | the workshop's design: proposals, validation, delivery, Revert |
| `UX.md` | the pages and their degraded states |

When a design decision changes, update the doc that owns it.
