# Touchstone — Design & Architecture

Status: **built, and driving the conformance loop.** Touchstone was written to replace two
workflows — the store QA loop and the audit executor — and it has. This document is the argument
for its shape, and its first section is the inventory of what those workflows did, because that
inventory *was* the specification: §1.4 is now the record of what the replacement had to cover,
and §1.4 G is still the list of what was deliberately left out.

Sections written while the cutover was ahead of us are kept in that tense rather than rewritten —
the reasoning is the point, and a decision reads differently once you can see what it was
weighing. Where a passage plans for a seam that no longer exists, it is history.

The web UI is designed separately in [../UX.md](../UX.md); capability beyond parity is in
[requirements.md](requirements.md). Facts about the running system were read off `yunderalabs` on
2026-08-07 and are cited so they can be re-checked when they drift.

---

## 1. What we are replacing

### 1.1 Scope

Four workflows are active on `yunderalabs`. Two are in scope.

| Workflow | ID | Nodes | In scope |
| --- | --- | --- | --- |
| AppStore Continuous Store QA Loop | `uEmep2z22i5qv1OF` | 12 | ✅ **the driver** |
| AppStore App Audit | `QjzNu9yWZ5005J7m` | 19 | ✅ **the executor** |
| AppStore PR Review | `tOclUcWTrfQN6j1N` | 17 | ❌ out of scope — stays in n8n |
| AppStore release notes | `XJsURBnt7aIUhQVn` | — | ❌ out of scope — produces no assay |

**31 nodes in scope.** Both in-scope workflows call Claude Code at
`http://beacon-backend:9300/mcp` — and so does the out-of-scope PR Review. That shared endpoint is
load-bearing for §5.3.

### 1.2 The driver — `AppStore Continuous Store QA Loop`

An hourly tick derives a backlog from a Docmost table, picks one app, claims it, calls the audit,
records the result, and re-renders the table. State lives entirely in the wiki page: roll-up
**`Store QA — Results`**, slug `B5ZBicxRSn`, page id `019f373d-c73f-7cdd-b720-3d26da849dbe`,
read and written through Beacon via `docmost-mcp__get_page` / `update_page`.

```
Schedule (hourly) ─┐
Weekly QA webhook ─┼─▶ Pick next target ─┬─▶ Log tick
Run weekly QA form ┘                     └─▶ Audit? ─▶ Mark in-progress ─▶ Execute App Audit
                                                                              │
                          Notify App Audit room ◀─┬─ Errored? ◀─ Record result ┘
                          Notify Agent Logs   ◀───┘
```

Its constants, all in `Pick next target`:

| Constant | Value | Meaning |
| --- | --- | --- |
| `FRESH_DAYS` | 7 | a verdict older than this makes the subject eligible again |
| `STUCK_DAYS` | 7 | how long a subject that exhausted its tries is parked |
| `LEASE_MIN` | 120 | an in-progress claim expires after this |
| `COOLDOWN_MIN` | 55 | minimum gap between finishing one assay and starting the next |
| `MAX_TRIES` | 3 | consecutive errored attempts before parking |

### 1.3 The executor — `AppStore App Audit`

Three entry points converge on one prompt, one agent call, and one published report — with a
single-retry backoff when the agent is busy.

```
Audit an app (form) ─┐
Webhook (programmatic)┼─▶ Build prompt ─▶ Call Claude Code ─▶ Extract LLM response
Called by sweep ─────┘                                              │
                                                          Agent returned error?
                                                          ├─ no ──▶ Publish to Docmost ─▶ Notify room ─▶ run-log ─▶ Return
                                                          └─ yes ─▶ Agent busy? ─┬─ yes ─▶ Wait ─▶ retry ─▶ Retry still failed?
                                                                                 └─ no ──▶ Notify error ─▶ Return error
```

### 1.4 Capability inventory and parity matrix

This is the checklist. **n8n cannot be switched off until every ✅-target row is covered.**

Legend — ✅ covered · ◑ partial · ⬜ not started · ✂ deliberately dropped

#### A. Triggering

| # | Capability | n8n | Touchstone |
| --- | --- | --- | --- |
| A1 | Hourly tick | `Schedule (hourly)` | ✅ `Scheduler.start`, `tick_min` — dry-run until armed |
| A2 | Programmatic kick | webhook `POST /weekly-store-qa` | ✅ `POST /schedule/tick` |
| A3 | Forced run of a named app list, bypassing freshness | form trigger, `apps` CSV | ◑ **superseded 2026-09-01.** `POST /schedule/tick {forced:[…]}` is gone; the **request queue** does this and more. A request bypasses freshness and the cooldown exactly as `forced` did, and additionally: it takes a place in a visible line, it releases a park (`forced` bypassed one without clearing it, so the park was still there afterwards), it resets `try_n`, and it can be withdrawn. `forced` had no UI caller and nothing that could see it once pressed |
| A4 | Audit entry points (form, webhook, sub-workflow) | 3 triggers on the audit | ✅ `POST /assays` — the hand-run path, and the scheduler dispatch |

#### B. Target selection and scheduling policy — `Pick next target`, 9,374 chars

| # | Capability | n8n | Touchstone |
| --- | --- | --- | --- |
| B1 | Subject registry | `api.github` contents on `Apps/`; `DEFAULT_APPS` (55) cold-start fallback | ✅ `SubjectRegistry` — GitHub `Apps/`, `DEFAULT_APPS` cold start |
| B2 | Read current state | `get_page` + a six-capture-group row regex | ✅ superseded — the index reads frontmatter |
| B3 | Lease reclaim | `LEASE_MIN=120`, expired claim releases the row | ✅ burns the try; a claim on a dropped subject is released too |
| B4 | Eligibility / backlog | stale-or-never at `FRESH_DAYS=7`; errored retried; stuck retried after `STUCK_DAYS=7` | ✅ |
| B5 | Cooldown | `COOLDOWN_MIN=55` since the last finish | ✅ anchored on n8n s own finish time during shadow mode |
| B6 | Try accounting | `MAX_TRIES=3` | ✅ in `schedule.json`, not `AssayMeta` — see §5.1 |
| B7 | Parking | `stuck after 3 tries`, released after `STUCK_DAYS` | ✅ |
| B8 | Single-flight | one in-progress app at a time | ✅ one claim, and it is what blocks the next tick |
| B9 | Re-derive the backlog every tick — **no queue** | by construction | ✅ for the backlog, by construction. ➕ since 2026-09-01 there *is* a queue, of what an operator **asked for** — and its audit half is still derived, from `flagged_at` against the last attempt, so the property this row protects is intact. Its trial half is stored, deliberately: a trial has no attempt record to spend a timestamp against |
| B10 | **Re-eligible when the standard moves** | — (n8n has no notion of a rubric revision) | ➕ a subject not *attempted* since the last recorded edit to a scoring rubric is eligible regardless of `FRESH_DAYS`. Like D7, a Touchstone-only rule, and the second place a shadow diff is expected to differ — the tick says `· standard revised <date>` when it fires |
| B11 | **Re-eligible when the app changes** | — (n8n audits on a calendar alone) | ➕ a subject whose `docker-compose.yml` blob sha — or, since 2026-12-16, any file under its `seed/` — differs from what its last attempt recorded is eligible regardless of `FRESH_DAYS`. The tick says `· app changed in the store` |
| B12 | `FRESH_DAYS` | 7 | ⚠️ **14** since 2026-08-25. B10, B11 and B13 catch the changes that matter, so the calendar is the backstop rather than the trigger and does not need to run as hot. Also a runtime control now, so `config.yaml` is only the default |
| B13 | **Re-eligible when an operator asks** | — (n8n's only manual verb is a forced run, which dispatches immediately) | ➕ a subject flagged since its last attempt is eligible regardless of `FRESH_DAYS`. The third of these and the only one that is not about the world changing: it is the answer to an app kept out of the backlog by a *sibling* section's completion while the section that matters keeps blocking, which B10 and B11 cannot see and no automatic rule may fix — one that made `blocked` eligible would re-pick that app every cooldown until the bench came back. A timestamp, spent by the next attempt, so one flag buys one look. The tick says `· flagged for re-audit` |

#### C. Claim — `Mark in-progress`

| # | Capability | n8n | Touchstone |
| --- | --- | --- | --- |
| C1 | Write the claim | `⏳ in progress · try N · since T` | ✅ `openClaim`, only when armed |
| C2 | **Do not** stamp last-run at claim time | commented, deliberate | ✅ asserted by test |

#### D. Execution — the runner

| # | Capability | n8n | Touchstone |
| --- | --- | --- | --- |
| D1 | Prompt assembly from the protocol | `Build prompt` | ✅ `runner/prompt.ts`. Byte-identical to the n8n node **when given the default store** — `repo`, `ref` and `apps_path` became parameters on 2026-08-20 (R10), and `prompt.test.ts` pins the identity. The node's own `Yundera/AppStore`, `main` and `Apps` were wrong for every store but the first, and wrong silently |
| D2 | Call the agent | `POST http://beacon-backend:9300/mcp` | ✅ `callAgent`, direct or through a Beacon aggregator |
| D3 | Parse the agent response | `Extract LLM response` | ✅ `classify` — the four error classes reproduced branch for branch |
| D4 | Agent-busy (409) detection | `Agent busy (retriable)?` | ✅ text-level and HTTP-level reach the same branch |
| D5 | Backoff and one retry | `Wait` → `Call Claude Code (retry)` → `Retry still failed?` | ✅ one retry, then the subject is returned untouched |
| D6 | A browser to drive the functional leg | shared box-wide `browsermcp` — **contended, see §2.4** | ✅ own sidecar, leased with the bench, ephemeral profile — §5.4. **Not yet exercised end to end:** the agent and the sidecar have to share a network, which is the deploy step |
| D7 | Bench preflight before claiming | **absent — this is the defect of record, §2.3** | ✅ the gate is in the policy; `leasable()` feeds it |
| D8 | Only claim an instance with **> 1h** of runway and not mid-cleanup | inside `Build prompt`, so it never reached this matrix | ✅ `BenchProber.leasable()`, §5.4 |

#### E. Recording — `Record result`

| # | Capability | n8n | Touchstone |
| --- | --- | --- | --- |
| E1 | Accept a result | `Record result` code node | ✅ `Scheduler.record`, called by the dispatch and by `POST /assays` |
| E2 | Store the verdict | one wiki row, overwritten | ✅ frontmatter on a file |
| E3 | Store the report | `Publish to Docmost`, one page per app | ✅ markdown on disk |
| E4 | Risk score and severity tier | parsed from the agent's headline | ✅ from the assay's own headline, per principle 3 |
| E5 | Agent-busy restores the row, burns no try, stamps no last-run | commented, deliberate | ✅ |
| E6 | Park after `MAX_TRIES` | `gaveUp` branch | ✅ |
| E7 | Last-run stamped on completion including errors | deliberate — fair round-robin | ✅ |
| E8 | Render the roll-up for humans | rebuild 69 rows + legend + loop status into a page | ✅ the Overview page |

#### F. Notification

| # | Capability | n8n | Touchstone |
| --- | --- | --- | --- |
| F1 | Per-tick log | `Log tick` → `POST notify-hub` | ✅ `TICK_*` / `CLAIM_*`, every tick |
| F2 | Error notification | `Notify Agent Logs and Error`, `Notify error to Hub` | ✅ `ASSAY_FAILED` / `AGENT_UNAUTHENTICATED`, in the log and on push |
| F3 | Success notification | `Notify App Audit room` → Beacon MCP | ✅ `ASSAY_COMPLETED` |
| F4 | Per-run audit log | `Build audit run-log` → `Post run-log to Hub` | ✅ the event log is the run log |
| F5 | An in-app place to read all of the above | **none — you read n8n executions** | ✅ the Activity page — §5.5, the one addition |

**F1–F4 are satisfied in-app, not by re-posting.** Decided 2026-08-19: Touchstone notifies the way
Newsdesk does — the event log and web push — rather than fanning every tick and result back out to
the Telegram room (`-5438454538`) and `notify-hub` the way n8n does. The parity question these rows
ask is *does the operator find out*, and the answer is the Activity page and a push, which is
strictly more than n8n offers. `services/notify.ts` stays in the tree with `outlets: []`, so
restoring the room is a config line rather than a rewrite. **The consequence to accept: that
Telegram room goes quiet when n8n is switched off.**

#### G. Deliberately dropped

These were designed for Touchstone and are **not** capabilities of the workflows being replaced.
They are removed from the plan.

| Dropped | Was |
| --- | --- |
| ✂ Findings as rows, rule codes, `GROUP BY rule` | a findings table and a Findings page |
| ✂ `unverified` finding status, suspected-Critical queue | a standing work queue |
| ✂ Regression detection, `verdict.*` comparison events | the highest-signal event in the old design |
| ✂ History strip | per-subject glyph run |
| ✂ Standards page, rubric drift, `content_hash` | drift detection |
| ✂ PR-scoped assays, check API, `scope: pr-diff` | phase 3, the merge gate |
| ✂ Findings → pull requests — **reversed 2026-10-02 by R17, the workshop** ([auto-app-pr.md](auto-app-pr.md)) | phase 4 |
| ✂ Incident ack / mute / impact accounting | a stateful incident engine |
| ✂ Generic `subject.kind`, pluggable tenants | a generic conformance product |

**Parity is complete as of 2026-08-19** — every row above is ✅. What that does *not* mean is
that everything has been proven against the live system: D6's sidecar is built, probed and
leased, but the agent driving *it* rather than the shared browser needs both on one network,
and that is the deploy the operator has reserved for themselves. Row by row the capability is
there; the last mile is a deployment, not a feature.

The rule is simple and it is why this section exists: **if n8n does not do it, it is not in the
plan.** There are **four sanctioned exceptions**, each asked for by the operator directly:

| # | Exception | Where |
| --- | --- | --- |
| 1 | The in-app notification panel — row F5 | §5.5 |
| 2 | The notification system built to Newsdesk's shape, PWA identity and error assistant included | §5.5 |
| 3 | Touchstone's own embedded browser sidecar, rather than the shared box-wide one | §5.4 |
| 4 | Docmost is exited entirely — reports are local files, nothing published, nothing read back | §5.6 |
| 5 | **Image currency** — how far behind its upstream each service is, and for how long | REQUIREMENTS §14 |

Exceptions 2–4 were confirmed on 2026-08-19; exception 5 on 2026-08-22. Nothing else is added
without the same explicit decision.

**Exception 5 widened one thing worth naming here**, because it changes what a *section* is. A
protocol leaf now declares **who performs it** — `executor: agent` (the default, and every leaf
that existed before) or the name of a `*.sh` file beside it. The record shape is unchanged, so
nothing downstream knows the difference; what changed is that a deterministic check no longer
costs an agent call, and ships as two files on the data volume rather than as a release. A
section may also declare `scores: false`, which makes it **invisible to the hallmark** — its risk
is not summed and its finish time does not age the subject. That flag is what keeps *"this image
is 400 days old"* from being read as *"this app is non-compliant"*: the app has not changed, the
world has. See REQUIREMENTS §14 for the argument and for the four rules that keep a script
directory from being a remote shell.

---

## 2. Why replace it at all

Four defects, all observed on the running system. None of them is "the output is wrong" — the
audits themselves are good. They are all defects of *state management*.

### 2.1 The database is a wiki page

`Pick next target` fetches the roll-up markdown, parses rows with

```
/^\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*$/
```

then recovers structured state by pattern-matching prose *inside* those cells: `⏳` means claimed,
`⚠` means errored, `try (\d+)` is the retry counter, `since (\S+)` is the lease timestamp, `stuck`
is the parked flag. Emoji are load-bearing. It then re-renders all 69 rows and writes the page
back; `Record result` does the same in reverse.

It works. It is also a read-modify-write cycle over a document, with concurrency safety provided by
a 120-minute lease written in emoji, and no way to add a field without touching two regexes.

### 2.2 One assay conflates two independent verdicts

Static and functional are two protocol documents producing two leaf results, collapsed into one
headline. Because a mandatory functional phase that errors can never yield `compliant`, a bench
outage overrides a complete and correct static result. NextcloudMCP's report states its static
answer plainly — the best achievable outcome once the bench returns is `non-compliant · Minor` —
and still displays as `⚠️`.

### 2.3 Infra failure is recorded as subject failure

The demo pool began rejecting all credentials on 2026-08-05:

- `POST /api/firstfactor` → **401** on both `demostaging1.inojob.com` and `demostaging2.inojob.com`
  (Authelia), for the protocol's `demo`/`demodemo` **and** for `demo@yundera.com`/`Demo123!`
- the upstream Firebase IdP returns `auth/invalid-credential` for the same credentials
- the hosts are healthy — static assets and `/api/state` return 200, the login UI renders
- the management board still reports `✅ Ready`, so **the board does not detect this failure mode**

The loop has no preflight (row D7), so it kept claiming targets and burning retry budget. On
2026-08-06 the tally was ✅1 ⛔19 ⚠️49 with 12 apps parked as stuck. **Twenty-four hours later, on
2026-08-07, it was ✅0 ⛔15 ⚠️54 with 13 parked** — the loop audited four more apps into the errored
column that day. The failure is not historical; it compounds hourly.

`agent-busy` is already handled correctly — a 409 from the shared agent restores the row untouched
and burns no try, and the code says so in a comment. **The bench is the same class of condition and
is not handled at all.** Generalising that one rule is most of the value of this project.

### 2.4 The browser is shared, and it is contended

Three consecutive reports independently flag it:

> *"A concurrent `functional-OpenClaw-audit` context was observed sharing the same browser and
> intermittently stealing page selection"* — SegmentPlayer, 2026-08-05
>
> *"the shared CDP browser additionally reset its page set twice mid-run and was recovered each
> time"* — Prowlarr, 2026-08-06
>
> *"The browser/CDP session also restarted once mid-run and was recovered"* — NextcloudMCP,
> 2026-08-06

Two assays stealing page selection from one another is a correctness hazard, not a nuisance: an
assay can act on another assay's page and record the result as its own.

---

## 3. Design principles

1. **Capability parity first.** §1.4 is the specification. Anything not on it is not built.
2. **The report folder is the archive of record; the index is disposable.** Reports are markdown
   files with self-describing frontmatter; the index over them is in memory and cached, and
   deleting the cache is always safe. There is no database. Docmost stops being storage.
3. **The agent's headline is authoritative.** The verdict, tier and risk score come from what the
   assay declared, parsed once. Nothing re-derives them from prose.
4. **Sections are independent, and the set of them is data.** One unavailable resource costs
   exactly the sections that declared they need it; the rest of the run proceeds and each blocked
   section is recorded on its own. A section is a leaf protocol file — `data/protocols/<id>.md` —
   so adding one is an edit to `data/`, not to the code. (Until 2026-08-20 this read "legs are
   independent" and there were exactly two, `static` and `functional`, hard-coded in the type
   system and branched on through a `depth: static | full` parameter. Both are gone: `section` is
   an open string, and a run always attempts everything the protocol declares.)
5. **No infra condition consumes a subject's retry budget or produces a verdict about the
   subject.** Generalised from the existing `agent-busy` handling to benches, browsers and the
   agent alike.
6. **Every assay records which version of the standard judged it.** A verdict without a rubric
   version is not durable.
7. **The app stays diagnosable with every outbound port broken.** The in-app log is authoritative;
   push and Beacon outlets are best-effort. Borrowed from Newsdesk, where it is invariant 7.

### 3.1 What the old design got right and must survive

**There is no queue of work the loop invented for itself.** The backlog is re-derived from
last-run on every tick, so it cannot drift out of sync with reality. A subject is either idle, in
progress, or carrying a verdict. Moving the scheduler in-process makes this *cheaper*, because
eligibility becomes a query over the index rather than a regex over a document — but the property
must be preserved deliberately, not accidentally. Row B9.

**What an operator asks for is a queue, and it obeys the same rule.** Added 2026-09-01, because
one agent with four ways to ask for it meant three of the four answered `409` whenever the loop
held it — which is not an answer, and taught the operator that the one control that always worked
(the flag) was the one that did nothing. The audit half of that queue is *derived*: a subject is
in the line exactly while `flagged_at` is newer than its last attempt, which is the same predicate
the pick uses and the same one the button reads back. So nothing has to remember to remove
anything, a request cannot outlive the audit it asked for, and a run killed mid-flight leaves it
correctly still queued rather than stuck. Only trials carry a stored row, because a trial has no
subject and no attempt record for a timestamp to be spent against. §21.

**Last-run is stamped on completion, not on claim.** Deliberately, so a failing subject goes to the
back of the backlog and every subject gets one attempt before any subject gets a second. Rows C2
and E7.

---

## 4. Domain model

The *shape* of the data, not a database schema. Nothing is relational and there is no database.

```
-- WHAT IS JUDGED ---------------------------------------------------------
subject
  origin, name, source_ref, enabled
  -- identity is `<origin>~<name>`; two stores may both ship a `FileBrowser`
  -- derived from each origin's GitHub contents API; only overrides are authored

origin     -- config.yaml `origins[]`; the store a subject comes from
  id, repo, ref, apps_path, seed
  -- one repo at one ref. NOT a tenant: every origin is judged by the same protocol files at
  --   the same version (§1.4 G still drops `subject.kind` and pluggable tenants)

-- WHAT IT IS JUDGED AGAINST ---------------------------------------------
protocol   -- data/protocols/<id>.md; a `leaf` IS a section definition
  id, name, kind, order, requires, report_headings, requirements
  -- kind      ∈ orchestrator | leaf
  -- order     decides report order and which section carries the run's headline verdict
  -- requires  the capabilities it cannot run without — bench, browser. This replaced `depth`.
  -- requirements  the canonical ids, and — via `phase:` on the ones that are ordered steps —
                   the phase plan too. ONE list: the ledger, the prompt and the UI track all
                   read it. A literal `phases:` block still wins where a rubric carries one.

standard   -- not a separate entity: a section's standard IS its protocol file
  name, sha256
  -- the leaf's name, and the hash of the whole file that is its revision. There was an
  --   integer in the frontmatter until 2026-08-23; it moved only when somebody used the
  --   editor, moved whether or not the content changed, and named text that no longer
  --   existed once it was edited. `store/revisions.ts` keeps a snapshot per revision, so the
  --   hash on an assay resolves to the bytes that judged it.
  -- There was also a `data/standards/*.yaml` override until 2026-08-20; it could only ever
  --   disagree with the rubric it claimed to version, and did.

-- WHAT HAPPENED ---------------------------------------------------------
assay                        -- the frontmatter of a report file IS this record
  subject, origin, section, standard, standard_sha256,
  -- `standard_version` (an integer) on any file written before 2026-08-23; read, never written
  -- `subject` is the bare name; `origin` is filled in on read when the file predates it
  -- `leg` on any file written before 2026-08-20; filled into `section` on read
  status, verdict, top_severity, risk_score,
  try_n, trigger, bench, browser, lease_until,
  subject_ref, commit, images, report body,
  started_at, finished_at, blocked_reason
  -- status  ∈ queued | running | done | blocked
  -- verdict ∈ compliant | non-compliant | errored | deferred  (null unless done)
  -- blocked_reason distinguishes infra from subject; drives retry accounting

-- WHAT IT RUNS ON -------------------------------------------------------
bench      name, url, status, healthy_at, health_detail, lease_assay, lease_until
browser    name, endpoint, status, lease_assay, lease_until

-- WHAT IT TELLS YOU ------------------------------------------------------
event      -- append-only, authoritative, the in-app log
  ts, level, code, category, subject, message, detail
  -- level ∈ debug | info | warn | error

alert      -- a deduplicated environment condition; one outage is ONE row
  key, state, title, detail, opened_at, last_seen_at, resolved_at
  -- key ∈ bench.auth | bench.unreachable | agent.unavailable | browser.unavailable
  -- state ∈ open | resolved

-- DERIVED ---------------------------------------------------------------
hallmark   -- view: the latest done assay per (subject, section)
```

There is no `finding` entity and no `rule` entity. A finding is prose inside the report body, as
it is today. §1.4 G explains why.

### Where each part lives

| Entity | Storage |
| --- | --- |
| `standard` | the protocol file itself — a section's name and version are its own rubric's |
| `protocol` | `protocols/*.md` — the rubric, the definition of the sections, and — as the sha256 of the file — the revision every assay records |
| `revision` | one recorded state of a protocol file: `{seq, at, file, sha256, parent, bytes, source, message}` in `protocols/.history/log.jsonl`, beside a snapshot of the bytes |
| `knowledge base` | `kb/KB.md` + `kb/*.md` — reference material handed to the agent beside the rubric, never part of it (§5.9). Recorded the same way, in `kb/.history/`, and named on each assay by `kb_sha256` |
| `subject` | each origin's GitHub contents API + overrides in `config.yaml` |
| `origin` | `config.yaml` `origins[]` — never discovered, and the default one is re-added if dropped |
| `assay` | **frontmatter of the report file** — the record and the artefact are one thing |
| `bench`, `browser` | `state/benches.json`, `state/browsers.json` — re-probed at boot anyway |
| `event` | `state/events.jsonl` — append-only |
| `alert` | `state/alerts.json` — small, mutable, atomically rewritten |
| `hallmark` | computed from the in-memory index |

Three of these are configuration, one is the report files, two are tiny runtime state, one is a
log. That is the argument for having no database.

### Reports accumulate; nothing reads history

Writing a timestamped file per assay means old reports stay on disk. That is a property of files,
not a feature: **nothing in the product reads more than the latest assay per `(subject, section)`.**
There is no history view and no regression detection — §1.4 G. The old files cost nothing, are
greppable, and are there if a question is ever asked of them.

---

## 5. Components

```
                                Touchstone                          outlets
                          ┌───────────────────────┐          ┌─────────────┐
   GitHub contents ──────▶│  scheduler            │─ MCP ───▶│  Telegram   │
   (subject registry)     │   eligibility         │          │  Discord    │
                          │   cooldown / lease    │          │  Talk room  │
   webhook / form ───────▶│   tries / parking     │          └─────────────┘
   (forced run)           │           ▼           │          ┌─────────────┐
                          │  runner               │─ HTTP ──▶│ Claude Code │
                          │   prompt · agent call │          │ (shared)    │
                          │   busy backoff        │          └─────────────┘
                          │           ▼           │          ┌─────────────┐
                          │  bench + browser      │─ CDP ───▶│ browser ×N  │
                          │   preflight + lease   │          │ (own, §5.4) │
                          │           ▼           │          └─────────────┘
                          │  files + index        │─ HTTPS ─▶┌─────────────┐
                          │  events + alerts      │          │ benches ×2  │
                          └───────────────────────┘          └─────────────┘
```

### 5.1 Scheduler

Owns everything `Pick next target` and `Record result` own today: registry refresh, eligibility by
freshness, cooldown, lease claim and reclaim, try accounting, parking, and the completion stamp.
Runs on a timer in-process. Rows A1–A4, B1–B9, C1–C2, E1–E7.

There is no per-section policy and no per-section backlog: the scheduler picks a *subject*, and
the runner decides which sections that subject's audit can actually run. A subject is as fresh as
its most recently completed section (`ReportIndex.sections()`), which is why a protocol gaining a
section does not silently make every subject look stale.

**Freshness is not the only way in (row B10, 2026-08-25).** A subject whose last *attempt*
predates the last recorded edit to a scoring rubric is eligible too, however recently it was
audited — an assay judged by a rubric nobody uses any more is the one case where the calendar
says the wrong thing. It is the smallest lever that could work: the subject joins the backlog and
gets no other treatment. No priority (it sorts by `lastDoneAt` like everything else, and it is
the freshest thing in the list, so a never-audited app still goes first), no forced run, no bypass
of the cooldown, the park or the bench gate. Because the backlog is rarely empty, what it really
buys is "re-judge it with the spare hour rather than waiting out the week".

Two details carry the design, both in `domain/standards.ts`. It compares against the last
**attempt**, not the last verdict: a permanently blocked section keeps its old `done` record for
ever, and a rule reading verdicts would re-pick that subject every cooldown until somebody fixed
the bench. And a `scores: false` section cannot move it — invariant 12's third clause, without
which a threshold edit in `currency.sh` would spend three days of agent time re-measuring
something that re-measures itself for free on the next run.

**And the subject can move too (row B11, 2026-08-25).** The rubric rule fires when the
*question* changes; this one fires when the *app* does — a verdict about a compose that has since
been rewritten is a verdict about a different app. Identity is the git blob sha of
`Apps/<App>/docker-compose.yml` at the origin's ref — since 2026-12-16 plus a digest over the
blobs under `Apps/<App>/seed/`, the files the bench installs beside it — recorded on every
assay as `subject_sha` and compared against what the store offers now with `sameVersion`
(`domain/subjectversion.ts`). A sha recorded before the seed digest existed is compared
against the compose half only, so widening the identity re-eligibled nobody by itself.

Three things about it are load-bearing:

- **One request, not seventy.** The obvious implementation is `commits?path=…` per app, which is
  69 requests against an unauthenticated ceiling of 60 an hour that `services/storedoc.ts` also
  spends from. It would drive the origin unreachable, and `reachable()` gates dispatch — the
  feature would *stop* auditing rather than sharpen it (invariant 3). `store/registry.ts` instead
  makes one `git/trees/{ref}?recursive=1` call per origin per refresh and reads every app's blob
  sha out of it. A truncated tree is discarded rather than half-believed, and a failed tree call
  keeps the last known versions without touching `reachable()`.
- **The compose, not the directory.** The app directory's tree sha arrives free in the contents
  listing the registry already makes, and is deliberately unused: an app directory is the compose
  plus around 3 MB of icon and screenshots, so a screenshot refresh would re-audit the app.
- **Unknown is never changed.** A missing sha on either side — an assay from before this was
  recorded, an app the store offers no compose for — reads as `unknown` and triggers nothing.
  Without that asymmetry every app in the archive would go eligible the day it shipped and stay
  so until audited, the same flood the `seed` rule avoids for rubrics. It self-heals within one
  `fresh_days` rotation.

### 5.2 Runner

Rows D1–D5. Prompt assembly from the standard, the agent call, response extraction, and the
busy-retry. A worker pool replaces `Execute App Audit`:

- **static workers** need no bench and no browser, so they scale wide
- **functional workers** are bounded by the bench pool — two demo instances means two workers

That bound is a property of the resource, not a constant, and it falls out of leasing.

### 5.3 The agent stays shared — the busy retry must be ported, not deleted

An earlier draft of this document claimed that owning a real queue makes the 409-busy retry dance
disappear. **That is wrong and the correction matters.** `AppStore PR Review` stays in n8n and
calls the *same* `http://beacon-backend:9300/mcp` endpoint. A PR can arrive at any moment and take
the agent. Touchstone therefore faces external contention it does not control, and rows D4/D5 have
to be reimplemented as-is rather than designed away. Principle 5 still covers the correctness half:
a 409 must never burn a try.

### 5.4 Bench and browser leasing

**The app probes the bench before claiming it** (row D7). A login preflight costs one request and
would have prevented every wasted assay since 2026-08-05. If the pool is unhealthy: pause the
functional queue, mark queued functional assays `blocked` with
`blocked_reason='bench_unavailable'` — which by principle 5 consumes no try — and open **one**
alert.

Two corrections were read off the live system on 2026-08-19, and both are now in
`services/bench.ts`.

**Benches are discovered, not configured.** An earlier draft had a hand-written `benches:` list in
`config.yaml`, which is the wrong shape: n8n's own prompt says *"Demo hosts are wiped daily […]
**never hardcode a host** — pick a Ready one off the board at runtime"*. That board
(`app.nasselle.com/demo/admin/manage`) is backed by a JSON API, `/demo/api/demos`, carrying exactly
the facts the rule needs — `isProcessing`, `lastCleanupSuccess`, `hoursUntilCleanup`. Touchstone
reads the API for the roster and probes each instance itself. The static list survives only as an
override for pinning a fixed box in a test. A discovery that comes back empty keeps the previous
roster: the API being unreadable is our blindness, not their outage.

**`POST /api/firstfactor` does not authenticate against these hosts, and the old probe scored it as
healthy.** It answers `302 → /nhl-auth/oidc/login`; the demo instances sit behind OIDC, not
Authelia's first factor. A probe that reads a redirect as a pass is a false green in the one module
that exists to prevent false greens. **The probe is now the login flow itself** — start at
`/nhl-auth/oidc/login?redirect=/`, follow every hop by hand with a scoped cookie jar, and count
only a final `200` as healthy. It needs no password (the demo IdP mints a session without one) but
it does need the jar: without cookies the flow redirects forever, which the probe reports as
`auth · the login never completes` rather than as a timeout.

**Row D8 — more than an hour of runway.** The same prompt requires an instance that is not
mid-cleanup and has *"more than 1 hour, so the daily cleanup cannot wipe the run mid-audit (a full
run includes the Phase G uninstall-then-reinstall)"*. That rule lived only inside the prompt, so it
never reached §1.4. It is `BenchProber.leasable()`, and it is deliberately distinct from
`poolUp`: a bench can be perfectly healthy and still be the wrong bench to start a forty-minute
assay on. An unknown countdown does not qualify while the pool API is the source — "we could not
read the clock" is not "there is time" — while a hand-configured bench, which has no clock to read,
is exempt.

**What both corrections found, the first time they ran.** `demostaging1` answered healthy with 2.6
hours left; `demostaging2` answered **HTTP 500 from the login gate** while the board called it
`✅ Ready · 18.6h remaining`. That is the 2026-08-05 failure mode, live, and it is why the board is
a second opinion displayed beside our own probe rather than a source of truth.

**A lease is `(bench, browser)` together.** One browser per functional worker, taken and released
with the bench. The page-stealing race in §2.4 then cannot occur, because no two assays share a
browser by construction.

#### The browser sidecar, copied from Newsdesk with one divergence

Confirmed in scope on 2026-08-19: Touchstone embeds its own `browser-mcp` in its stack, the way
[Newsdesk](/d/workspace/sandbox/Newsdesk) does in `Apps/Newsdesk/docker-compose.yml`.

Newsdesk runs its own `browser-mcp` container rather than using the shared box-wide `browsermcp`,
for exactly the reason §2.4 describes — *"that browser is busy with other work, and a publish that
got its tab stolen mid-compose would be a post half-typed into someone else's page."* Touchstone
takes the same position and most of the same configuration:

| Setting | Newsdesk | Touchstone |
| --- | --- | --- |
| image | `ghcr.io/worph/browser-mcp:1.1.5` | same floor — the tab registry (`/api/pages`), `hover`, and the per-tab screencast all arrive in 1.1.5 |
| `shm_size` | `2gb` | same — Chrome crashes on the 64M default |
| `MCP_PORT` | `9746` | same |
| `IDLE_TTL_MS` | `900000` | same — reap Chrome between runs |
| `PAGE_COLLECTOR` / `PAGE_TTL_MS` | `on` / `1800000` | same — sweep tabs nobody owns |
| exposure | none; reachable only from the backend on `pcs` | same — this is an unauthenticated browser-control API |
| **profile volume** | **persistent** `/data/chrome-profile` | **none — ephemeral, discarded between assays** |

That last row is the deliberate divergence. A persistent profile is right for Newsdesk: a stringer
reading a source benefits from a warm, logged-in session. For Touchstone it is unsafe. The
functional protocol asks whether the app has an auth gate; a session cookie surviving from a
previous assay makes an unprotected app look protected — a **false pass on the check that catches
auth bypass**. The agents already work around this by hand: the Prowlarr run used "three isolated
browser contexts" to rule out a stale `flow_id`. So: fresh context per assay, profile discarded
between assays, and any state that must survive (bench credentials) comes from configuration.

`N` browser containers for `N` functional workers, named `touchstone-browser-1…N`.

### 5.5 Notification — the one addition beyond parity

n8n posts to `notify-hub` and to a Talk room, and if you want to know what happened you open the
n8n executions list. Rows F1–F4 are parity. **F5 is not:** an in-app panel where a person can see
what the loop did, what failed, and why, without opening n8n at all.

Three layers, in the Newsdesk shape:

1. **The event log is authoritative.** Append-only, in the data dir, shown on the Activity page.
   Every tick, claim, dispatch, result, retry, block and probe writes a row. Newsdesk's two rules
   are worth copying verbatim: `message` is one sentence a human reads — no ids, no interpolated
   error strings, no JSON — and `detail` carries the technical payload, shown only on `warn` and
   `error`. Splicing an upstream error into `message` is the one thing that makes a log unreadable.
2. **Web push** (VAPID, Android and desktop; iOS explicitly out of scope) for the things worth
   interrupting someone over: an alert opening or resolving, and an assay that failed after its
   retry. Best-effort — a push that does not send is still a row in the log.
3. **Beacon MCP outlets** — Telegram, Discord, the Talk room — reached by service name on `pcs`,
   so Touchstone holds no third-party credentials. **Shipped unconfigured, and that is the
   decision** (2026-08-19): layers 1 and 2 are how the operator finds out, exactly as at Newsdesk,
   where MCP outlets carry *published work* and never operator notification. Rows F1–F4 are
   satisfied by the log and the push; this layer exists so that restoring the Telegram room is a
   config line.

Layer 1 must work when layers 2 and 3 are down. That is principle 7, and it is why the log is a
file rather than a notification that was already sent.

#### What is still missing against Newsdesk

The three layers above are built (P2). Measured against `/d/workspace/sandbox/Newsdesk`, which the
operator named as the model on 2026-08-19, three things are not:

- **PWA identity, and it is the load-bearing one.** Newsdesk ships a `manifest.webmanifest` and
  icons *and* gives them an anonymous route through the AppShield sidecar — ordered Caddy `handle`
  blocks send `/manifest.webmanifest` and `/icon*` straight to the backend, first match wins.
  Without that bypass Chrome's WebAPK minting server, which fetches those URLs from the public
  internet carrying no session of ours, gets a 302 to the OIDC login; minting fails and Android
  installs a bookmark shortcut with a Chrome badge instead of an app. Push on a phone is only as
  good as this. Lands with packaging, §8.
- **The error assistant.** Newsdesk marks selected codes `assistable: true` and offers a remedy
  button on those rows only, logging its own work as `REMEDY_APPLIED` / `ASSIST_FAILED` in the log
  it is fixing. Its restraint matters as much as the feature: `PUSH_NO_DEVICES` is a warn with
  nothing to remedy, and a button there teaches people to ignore the button where it counts.
  Touchstone's candidates are `BENCH_AUTH_FAILED`, `NOTIFY_FAILED`, `PUSH_UNCONFIGURED` and, once
  the runner exists, `AGENT_*`.
- **Deep-linked pushes.** Newsdesk's notifications say how many of their kind are waiting and link
  to the one that fired. Touchstone's push targets are already the right narrow set; they need to
  land on the subject rather than the app root.

### 5.8 Requirements are recorded as they are settled

The agent calls back while it works. `POST /api/v1/mcp` exposes three tools and no more:

| tool | what it does |
| --- | --- |
| `list_requirements` | the canonical ids for this run's protocol |
| `record_requirement` | one requirement settled — id, verdict, severity, note |
| `record_phase` | one functional phase — A, C, D, E8, E9, E10, F, G |

**There is deliberately no `record_result`.** The moment an agent can post its own verdict the
gate — *any Critical is non-compliant unconditionally* — becomes advisory, and a run that says
`compliant` walks past the rubric. The agent judges each requirement; Touchstone computes the
outcome.

**Why incremental at all.** The whole result used to ride home in one JSON blob, and on
2026-08-19 that lost three complete audits to parse failures and would have lost everything
from any run that died partway. Recording as you go fixes both: each call is validated where
the agent can still be told what it got wrong, and a run interrupted at requirement 12 of 16
keeps twelve facts instead of none. It happened on the first live test — the blob failed to
parse and `verified: 16 of 16` survived it.

**`list_requirements` solves id drift at the source.** Left to free text an agent writes
`cpu_shares` on one run and `cpu_shares set on all services` on the next, and *which apps fail
this?* quietly stops working. The protocol names the ids; the agent maps to them. An id it does
not know is still recorded, marked `unlisted`, which is how the list gets corrected.

**Authentication is a run-scoped token**, minted at dispatch, passed as an argument on every
call, dead when the run ends. Not a header and not a shared secret: this is the one surface
that points inward, and an unauthenticated "record an audit result" endpoint is a way to forge
audit results. A stale agent still writing after we gave up is rejected and visible.

#### Coverage is not compliance

The assay stores both, and they answer different questions:

```yaml
coverage: { verified: 16, applicable: 16, passed: 14, failed: 2, unverified: 0, risk: 2 }
verdict: non-compliant
top_severity: minor
```

`14/16` is how much of the checklist got checked. The verdict is gated on **severity** — one
Critical outranks fifteen passes, and no count can express that. Merging them would be the
subtle mistake here. `risk` is summed from the declared items using the protocol's own weights,
and when it disagrees with the agent's declared `risk_score` both are kept and the divergence
recorded rather than smoothed away.

### 5.7 The protocol lives here now

`data/protocols/*.md`, one file per document, frontmatter carrying `id`, `name`, `version`,
`kind` and `requires_bench`. `GET /protocols`, `PUT /protocols/:id`, and a screen that edits
them.

Three properties that are not incidental:

- **The whole text is embedded in the prompt**, not fetched. That removes an entire class of
  failure — an audit can no longer error because a wiki was slow — and it is what makes the
  rubric editable at all.
- **The revision is the sha256 of the file** (2026-08-23; it was an integer in the frontmatter
  before that). Every assay records the hash it was judged under, `data/protocols/.history/`
  keeps the bytes, and so the archive's claim about which rubric reached a verdict resolves to
  text. An integer only moved when somebody used the editor, moved whether or not the content
  changed, and named a revision nothing had kept.
- **An edit reaches forward, in two ways** (2026-08-25). Verdicts reached under an older
  revision carry an `older standard` chip wherever a subject is listed — a caveat about the
  question, not a finding about the app — and their subjects stop waiting out `FRESH_DAYS`
  (row B10, §5.1). It moves nothing that has already run: `edit_protocol` and the editor change
  what the *next* audit is judged by and nothing else.
- **The app moving is the other half, and it is a second badge** (row B11). `app changed` says
  the compose was rewritten since the verdict; `older standard` says the rubric was. They are
  never merged into one warning, because to an app author the difference is between "wait for
  us" and "that was you", and a row may honestly carry both.
- **`requires_bench` is where genericity starts.** "Static" and "functional" are currently an
  axis hardcoded through the whole system; expressed as a property of a protocol it is one
  step from being a property of a *requirement*, which is what the generic model needs.

The exported copies carried `imported_from: docmost:<slug>` until 2026-08-20; nothing read it,
the Protocol screen showed it, and it outlived the wiki. `ProtocolStore` still parses the field
for any future import — no protocol on disk sets it.

### 5.9 The knowledge base is beside the rubric, not inside it

`data/kb/*.md`, indexed by a hand-written `KB.md`, appended to the prompt **after** the protocol
under a fence saying the protocol governs on conflict. It carries what an auditor needs in order
to *operate* the platform — routes, what a dialog is doing, where an app documents its first
credentials — and it decides nothing.

It exists because a third of `functional.md` was that kind of knowledge, and inside a document
titled *Functional Review Protocol* it read as a list of things apps were being judged on. Worse:
the rubric's identity is the sha256 of its file, so **writing down a fact about a dialog
re-versioned the standard** — every subject eligible for re-audit, days of agent time, because
somebody documented the Tips menu.

Three rules hold the separation (invariant 13):

- **The KB never judges.** It may not add a requirement, excuse one, or decide a verdict. When a
  page turns out to be deciding something — *credentials in Tips count as documented* — that
  sentence moves into the protocol, as a revision with a reason. The KB says where to look; the
  rubric says what makes it a pass.
- **It is not the standard.** `domain/standards.ts` never reads it: no `older standard` chip, no
  re-eligibility. Invariant 12's argument, applied to the same class of thing.
- **It is still recorded.** `kb_sha256` on every assay the agent produced — a digest over the
  pages it was actually shown — and the bytes in `kb/.history/`, swept the way the protocols are,
  so an edit made over SSH is captured too. The digest says whether the material moved; the
  history, being time-ordered, says what it said when a given assay ran.

Selection is per run: a page's `sections:` frontmatter says which sections it bears on, so a
static-only audit is handed nothing about a dashboard it will not open — and when no page
applies, nothing is sent at all, index included. A box with no `kb/` gets
the prompt it got before any of this existed. R15, [requirements.md §17](requirements.md).

### 5.6 Reports and outlets

An assay writes one markdown file per section under `<data>/reports/<origin>/<subject>/<iso>-<section>.md`, frontmatter
carrying the structured verdict, body carrying the report verbatim. That file is the archive of
record: sortable, greppable, backed up with the rest of the data dir, readable without the app.

**Docmost is gone — done 2026-08-19.** Not "exited at M5", not "optional publisher": there is no
code left in Touchstone that reads or writes a wiki, and no configuration that names one. The
report file *is* the report, and the app renders it.

What went, and what it means:

- **`services/importer.ts`, `tools/import.ts`, `scheduler/adopt.ts` and `parseRollup` are
  deleted.** Nothing reads the roll-up, so nothing inherits n8n's scheduling state, and the
  scheduler's cooldown anchor is its own recorded finishes.
- **The protocol came with it, and that was the part nobody had noticed.** The rubric every
  verdict is measured against was three wiki pages the *agent* fetched at run time —
  `In2NAGjv0h`, `LPwfKYUVig`, `7HxjTwe63H` — while Touchstone held a slug and a version number.
  Freezing the wiki would have stranded it. It is now `data/protocols/*.md`, exported once,
  amended in place to drop its publish-to-wiki instructions, embedded in the prompt, and
  **editable from the app that enforces it** (§5.7).
- **`Store QA — Results` is simply left alone.** There is nothing to freeze: nothing points at
  it any more.

---

## 6. API

Small on purpose. There is no ingest endpoint in the target state, because the runner is
in-process. A temporary one exists only during the transitional milestones in
MVP.md §8 (since retired) — and note that nothing in n8n can call it without an edit to
n8n, which §9 explains.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/v1/subjects` | registry + current hallmark, both legs |
| `GET` | `/api/v1/subjects/:name` | one subject, both legs, latest assay each |
| `GET` | `/api/v1/reports/:subject/:file` | the markdown file, rendered and raw. `:subject` is the key `<origin>~<name>`; a bare name still resolves |
| `POST` | `/api/v1/assays` | ask for an audit of one subject — the `Audit` button. **Enqueues**; the tick decides whether that means now. No depth: a run covers every section. `wait: true` was dropped 2026-09-01 with the direct-run path |
| `GET` | `/api/v1/benches` | pool health, last probe |
| `GET` | `/api/v1/events` | the log feed, filterable by level and category |
| `GET` | `/api/v1/alerts` | open alerts for the Activity page |
| `GET` | `/api/v1/trials` | the trials run so far, newest first |
| `POST` | `/api/v1/trials` | audit an app inside a store zip (`store_url` of a GitHub archive, or an `upload` session) without touching a hallmark — R11, §7 |
| `GET` | `/api/v1/trials/:slug` | one trial, beside what the subject currently carries |
| `POST` | `/api/v1/push/subscribe` | web-push subscription |

### 6.1 The subject registry

Refreshed from the GitHub contents API for `Yundera/AppStore/Apps` on a timer, with the loop's
existing 55-entry `DEFAULT_APPS` list retained only as a cold-start fallback. Row B1.

### 6.2 Risk and severity come from the headline

Assay reports declare their own verdict — `**VERDICT: NON-COMPLIANT · Critical · risk_score 232**`
— and `Record result` in n8n takes it at face value. Touchstone must do the same. The current
importer instead *derives* the tier from prose it extracts, and on eight of twenty non-compliant
subjects it derived something milder than the report's own headline, promoting four Critical apps
to `compliant`. Principle 3 exists because of that bug: parse the headline, trust it, and never let
a derived value override it.

### 6.3 Verdict algebra

Carried over unchanged, because the protocol already specifies it:

| Severity | Meaning |
| --- | --- |
| **Critical** | security or data loss — auth bypass, account takeover, privilege escalation, data erasure |
| **Major** | contract break — missing required asset or `rationale.md`, name-regex violation, `:latest` on the main image |
| **Minor** | one-liner — missing or mis-tiered `cpu_shares`, unpinned helper image, missing descriptions |

`risk_score = 100·Critical + 10·Major + 1·Minor`. The score ranks a backlog; the tier and the gates
decide the verdict. Gate precedence is unchanged: any Critical forces non-compliant; otherwise any
fail sets the tier; an errored mandatory rule outranks both and can never yield `compliant`.

The one change: where today an errored mandatory *functional* rule produces `errored` for the whole
assay, Touchstone scopes that to the functional assay and lets the static assay stand on its own.

---

## 7. What stays in n8n

After phase 2, nothing in the conformance loop. `AppStore PR Review` and `AppStore release notes`
keep their own triggers and are untouched. The hourly tick is **deleted** — it is scheduling
policy, not a source.

### Trials, and the line they do not cross — 2026-08-20

`POST /trials` audits an app inside an arbitrary store zip and files the result under `data/trials/`, where
the report index never looks (R11). It is **not** PR Review, and the distinction is the reason
it survives the scope rule above: PR Review is an *orchestrator* — it decides when to run,
applies GitHub labels, writes the PR comment and publishes. All of that stays in n8n. Touchstone
offers the executor it could call, and **nothing calls it** until somebody deliberately wires
n8n to. The endpoint simply exists.

Two properties keep it from leaking into the conformance loop, both structural rather than
rules to remember:

- **A separate root and a separate index.** The scheduler and the subject registry are never
  handed the trials index, so a trial cannot move a hallmark, cannot age a subject's freshness
  and cannot become a schedulable subject via `archived: () => store.subjects()`.
- **The same `Runner` instance, and the same leases.** Since 2026-10 the runner holds several
  runs at once, one per free (bench, browser) pair (`services/leases.ts`, requirements §23). A
  trial takes a pair of its own platform exactly as an audit does, so the two cannot share a
  bench or a browser; a second runner would bypass that registry and falsify it.

**A trial takes one input: a store zip and an app inside it.** Until 2026-08-22 it took two —
a `repo@ref` the static section fetched with `gh`, and an upload session whose bytes were
inlined — each with its own spec builder, slug, prompt branch and a `kind` discriminator. The
collapse was not only tidiness. **A store zip is both halves of an audit at once**: the files
the static section reads *and* the bytes the bench installs. A ref trial read its bytes from a
place the bench never installed from, which is exactly the disagreement `functional.md` v6 had
to add a hand-written compose assertion to catch. With one archive there is nothing left to
disagree.

Whatever names the store stops mattering past the route. A GitHub branch or tag archive is one;
an upload session — files PUT in, no commit, no push — is another, and it produces a zip in
GitHub's own shape so the two are indistinguishable downstream.

**Every trial serves its own copy**, saved into its directory and re-served at an unguessable
per-trial URL, rather than the bench being pointed at wherever the caller got it. Maison holds
the store zip *in the running process* and re-reads it only on a refresh or a restart, which
cost a day on 2026-08-20 — two audits installed a pre-fix compose from cache and blamed an app
whose source was already fixed. A URL minted per trial has never been fetched, so there is
nothing cached to serve. Pointing the bench straight at a branch archive would have brought that
failure back in a narrower form: a branch's URL is stable across pushes.

So `store_not_installable` is gone, and with it the one place §2.3's wording strained. A trial is
a **full audit**, gated by the same bench and browser probes as any other run. The single
exception is `trials.public_base_url` being unset — Touchstone cannot serve a store it has no
external address for — and that records `store_url_unconfigured`, which is a fact about this
box's configuration and names the setting that fixes it.

**The URL is the one input this process dereferences**, which is a different risk from anything
else here and is handled where it arises (`services/trialstore.ts`): a host allowlist of GitHub
archives plus our own address, re-checked at every redirect hop, and a byte cap enforced on what
arrived rather than on what `content-length` claimed. `run_trial` is reachable from an admin MCP
that authenticates nobody, so without that allowlist "audit this store" would be a general
request-forgery primitive pointed at whatever else this box can reach. §6.2 is about what an
agent may *assert*; this is the same instinct applied to what an agent may make the server
*reach*.

**Nothing a model can call may choose what an assay audits.** The chat's `run_assay` keeps its
single property, constrained to a registry member. §6.2's reasoning about verdicts extends here:
naming the source is the one input that would turn "audit an app" into "read a URL of the
model's choosing", with the result read as data inside an audit prompt. A *trial* does let a
model name a store — that is what a trial is for — which is why it is walled off three ways: the
result is written where the index never looks, the URL must clear the allowlist above, and the
verdict still cannot move a hallmark.

---

## 8. Packaging

Copied from Newsdesk's compose, which is a solved problem. Four services:

- **`touchstone`** — AppShield sidecar terminating OIDC/Authelia SSO, the only exposed surface
- **`touchstone-backend`** — no Caddy labels, reachable only on the internal `pcs` network
- **`touchstone-mcp`** — a stock `beaconify` sidecar announcing the admin surface
  (`/api/v1/mcp/admin`, `routes/mcp-admin.ts`) to this box's Beacon, so an agent can ask
  Touchstone the same eighteen things the operator's chat asks it. Nothing is rebuilt for it: the
  sidecar answers UDP discovery, fetches `tools/list` and proxies `/mcp` through. It points at
  **`touchstone-backend`**, never at the `touchstone` sidecar, for the same reason the run
  callback does — through the gate it would fetch a login page and register a server with no
  tools. Both halves are switched: the surface is off unless `admin_mcp.enabled`, and the
  AppStore compose turns it on because shipping the sidecar without it would announce an empty
  server. §8.2 is the reasoning about what that opens.
- **`touchstone-browser-1…N`** — the browser pool, §5.4, nothing exposed

`name` == `container_name` == `hostname` == **`touchstone`** — all three are load-bearing, since
AppShield builds its redirect URIs from `os.hostname()` and the auth-registrar attests the app name
via the container's PTR record. `user: $PUID:$PGID`, on `pcs` so Beacon is reachable by service name,
a **trusted-gate** env naming the sidecar so users are not asked for a second login, and an
`x-compose-app.folders` entry creating and chowning one data dir — so a backup of one path is the
whole system.

Shipped as an AppStore app, so Touchstone assays the store it lives in.

### 8.1 The one prefix that may be excluded from SSO

The whole process sits behind that sidecar, which is right for every page in UX.md §2.1–2.5: they
start runs, arm the loop and edit the rubric. **`/public` and `/api/v1/public/*` are the exception**
— the read-only conformance board an app author is sent to (UX.md §2.6). Publishing it means
excluding that one prefix from the gate, which is a line of Caddy configuration rather than a
judgement about forty handlers, and that is the entire reason the namespace exists.

### 8.2 The admin surface, and what beaconifying it costs

`routes/mcp-admin.ts` is the second thing that lives outside the gate, and unlike `/public` it
is not read-only. It exists because the operator's own tools are more useful to an agent than
to a person on a box where an agent is already doing the work — asking what the backlog is,
reading a fix brief, starting the audit somebody just asked for in a chat somewhere else.

What that costs is stated plainly rather than mitigated: **Beacon has no identity model.** Its
own documentation says it trusts every announcement and authenticates nobody, so registering
these tools there makes them callable by anything that can reach `:9300/mcp/` on this box. The
answer is not to pretend otherwise but to bound what is reachable:

- The surface is **off by default**, and disabled it registers no route — there is no address
  to find, and no disabled-but-answering state to mistake for a working one.
- The tools are **the chat's, not a second set**. Nothing there writes a verdict, mints a
  section, or takes a repo and ref (§6.2, invariant 6). `run_assay` starts a run of a
  *configured* subject and refuses while `runner.enabled` is false.
- **Since 2026-08-22 the surface also trials uploaded files** (`open_trial`, `run_trial`;
  REQUIREMENTS §13). That keeps the repo-and-ref property literally — there is no repo, no ref
  and no `gh` pointed at a caller's URL — while newly letting a caller choose the *content*
  audited. Stated plainly because it is a real widening: what an upload can ultimately do is
  get an arbitrary compose installed on a demo bench. The operator's judgement is that this
  grants nothing an anonymous visitor lacked, the benches being shared, publicly reachable and
  documented with their credentials. The cost that argument does not cover is local and is
  bounded by `config.uploads`: per-file and per-session byte caps, and sessions that lapse.
- **Five of the eighteen tools act**: `run_assay`, `open_trial`, `run_trial`, `edit_protocol` and
  `set_control`. The last two reach furthest: `edit_protocol` rewrites the rubric every future
  audit is judged by, and `set_control` changes controls, `runner.enabled` among them.
- `admin_mcp.read_only` narrows it to the thirteen that only report, refusing the five that act
  rather than merely hiding them, and `admin_mcp.token` is a bearer the sidecar can inject
  (`BEACONIFY_AUTH`) so nothing calling through Beacon ever holds it.
- Every call leaves an `ADMIN_MCP_CALL` row, at `info` when the tool could act. An audit
  nobody at the keyboard started is otherwise indistinguishable in the log from a scheduled
  one.

Two properties make the exclusion safe to write down:

- **The prefix has no write route, and cannot grow one.** `routes/public.ts` registers an
  `onRoute` hook that throws on anything but GET/HEAD. A `POST /public/…` is a boot failure, not a
  code review that somebody has to catch.
- **The pages under `/public` reach nothing else.** They are in a separate layout tree with their
  own three client calls; a public page that quietly used the operator API would work in dev and
  401 in production, which is the worst way to find out.

What it publishes is what an app author is entitled to about their own app: the hallmark, the
standard revision that judged it, the requirements the audit settled, and the fix brief. It is not
a second composition — `hallmarks()` and `buildFixReport()` are the same functions the operator
pages read, because a published verdict that has drifted from the internal one is the failure mode
a separate public surface invites.

One thing to reconcile first: the running `newsdesk-browser` container is **not present in**
`/DATA/AppData/newsdesk/docker-compose.yml`. Copy from the *running* stack, not the stale file.

---

## 9. Phases

| Phase | Deliverable | Retires |
| --- | --- | --- |
| **0** ✅ | report files, index, read API, Overview + Subject detail | Docmost as a *reader* |
| **1** ✅ | scheduler, registry, lease, tries, parking, bench preflight, events + alerts + push | **`AppStore Continuous Store QA Loop`** |
| **2** ✅ | runner, agent call, busy retry, browser sidecar, `(bench, browser)` leasing | **`AppStore App Audit`** |

**Both retired.** What follows was the plan for the seam between them, written while it mattered;
it is kept because the constraints it found are still true of that webhook, and somebody wiring
anything to it will meet them again.

Phase 1 can ship while the audit workflow still executes assays — Touchstone calls its
`Webhook (programmatic)` trigger. That is the seam that makes phase 2 a change of driver rather
than a big bang.

**The seam is weaker than this document assumed, read off the workflow on 2026-08-19.** It cannot
hand the result back:

- `Webhook (programmatic)` (`POST /webhook/app-audit`) declares **no `responseMode`**, so n8n
  defaults to `onReceived` and answers "workflow got started" the moment it is hit. An external
  caller gets nothing.
- The synchronous path is `Called by sweep`, an `executeWorkflowTrigger` with
  `inputSource: passthrough`. That is how the QA Loop gets its result today, and Touchstone,
  being outside n8n, cannot use it.
- `Return to caller` returns `{app_name, verdict, severity, risk_score, summary, title, url,
  published}` — **no `report_markdown`**. The body lives only in the `Extract LLM response` node
  output and in the page `Publish to Docmost` writes.

So result recovery during phase 1 is one of three, in order of preference:

1. **Keep the Docmost importer for that window and delete it at phase 2.** No n8n edits, code that
   already runs, 15-minute lag. This is the recommendation, and it is why §5.6 calls the importer
   transitional rather than gone.
2. `GET /api/v1/executions/{id}?includeData=true` on n8n's REST API, which *does* carry
   `report_markdown` from `Extract LLM response`. Exits Docmost a milestone earlier at the cost of
   throwaway code. Worth it only if phase 1 runs for months.
3. Changing the webhook's response mode, or having the audit POST to §6's temporary ingest
   endpoint. Both are edits to n8n, and the first holds an HTTP connection open for the length of
   an assay.

If a Docmost-dependent window is unacceptable, the honest alternative is **merging phases 1 and 2**
and skipping the webhook seam. The seam exists to de-risk, and it de-risks less than was thought.

### The bench preflight — done in n8n on 2026-08-19

This was carried for weeks as "twenty lines, worth doing this week". It is now done, and it was
never twenty lines, because the endpoint it was specified against does not authenticate anything:
`POST /api/firstfactor` answers `302 → /nhl-auth/oidc/login`, so the specified probe would have
reported all-clear through the entire outage. §5.4 has the correction.

**What the operator approved and what shipped**, the one sanctioned waiver of the no-n8n-edits
rule:

| Node | Workflow | Change |
| --- | --- | --- |
| `Pick next target` | QA Loop | reads `/demo/api/demos`, runs the real OIDC login flow against each candidate with more than an hour of runway, and emits `demo_host`. No instance passes → `action='idle'`, so the tick claims nothing and burns no try |
| `Mark in-progress` | QA Loop | forwards `demo_host` |
| `Build prompt` | App Audit | uses the supplied host verbatim when given one; the unchanged path now also tells the agent to confirm the login before using an instance |

It fails **open** on its own faults — pool API unreadable, no HTTP helper — because a broken
preflight must leave the loop as it was rather than halt it, and it says so in the tick log. It
fails **closed** on a definite answer: the API listed instances and none let us in.

**What it is worth.** The board reports `✅ Ready` for an instance whose login gate returns 500,
and the prompt's "pick the MOST Time Remaining" rule prefers exactly that instance. The agent has
been recovering by falling back on its own — the 12:00 run on 2026-08-19 recorded *"Host
demostaging1 (demostaging2 auth gateway 500)"* — so this was costing a wasted first attempt per
run rather than a failed audit. The preflight removes the improvisation, makes the fallback an
instruction rather than a hope, and adds the gate for the case where nothing is usable, which is
the 2026-08-05 shape.

It also moves n8n *toward* the D7/D8 gate Touchstone implements, so the shadow-mode diff in phase 1
gets more comparable, not less.

---

## 10. Open questions

1. **Bench provisioning.** Touchstone leases benches it does not control. Should it be able to
   request a fresh one, or is depending on an externally managed pool acceptable?
2. **Who owns the standard?** If the rubric lives in Docmost, Touchstone points at it. If it lives
   in the AppStore repo next to `CONTRIBUTING.md`, it versions with the thing it governs. The
   second is more principled; the first is what exists.
3. **Browser pool size.** Two benches implies two functional workers implies two browser
   containers, at 2 GB each. Is that the right ceiling on a box that also runs the store?
