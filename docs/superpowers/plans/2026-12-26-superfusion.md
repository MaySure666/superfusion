# SuperFusion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `local-superfusion`, a DSH Go native plugin that puts a Lead/Sidekick model pair behind a Router/Worker workflow with manual and scheduled triggers, durable tasks, explicit authorization, and a native panel/capsule.

**Architecture:** Independent lightweight implementation. Router calls Lead through `ctx.llm.stream()` with no tools; Worker runs in a DSH session created by `sessionController` with a Sidekick model; tasks/schedules live in a JSON state file; native UI is declared through `ctx.dshGo`. DeepSeek Super-agent concepts are used as the domain model, not as a runtime dependency.

**Tech Stack:** Node.js ESM, no runtime dependencies, `node:test`, DSH 0.3.0-rc.2 public services (`llm`, `sessionController`, `agents`), dsh-go native plugin protocol v1/v2 views.

**Spec:** `docs/superpowers/specs/2026-12-26-superfusion-design.md`

## Global Constraints

- Package name `local-superfusion`; display title `超融` / `SuperFusion`; icon `robot`.
- Native surfaces: one composer action `delegate` (wants `draft`), one panel `superfusion` (`placement: ["chat.panel", "features"]`, `presentation: "page"`), one `settings.items` panel entry `open-panel` in group `ai`.
- Target DSH `0.3.0-rc.2`, DSH Go `2.3.3`, bridge `0.5.0`; `minApp: "2.3.3"`; `engines.dsh` must include `0.3.0-rc.2`.
- State file `$DSH_HOME/plugins/local-superfusion/state.json`, mode `0600`, written atomically; no API keys or tokens in state.
- Router has no tools and never reads/writes files or runs commands.
- Worker runs in a session created through public `sessionController` APIs; do not change permission presets.
- Manual tasks require a user tap; scheduled `record` tasks enter `needs_approval`; only `execute` or an explicit approval starts a Worker.
- One Worker runs at a time; queue cap 5; same schedule coalesces while it has an open task; `needs_human` and `needs_approval` do not occupy the execution lane.
- Worker sessions stay in the session list; the plugin never deletes user sessions or files.
- Every model-visible Router prompt/output is stored (bounded) in the task record for audit.
- All user-facing copy is short Chinese with full-width punctuation; errors are plain language.

## Review Focus

- Draft text is empty, whitespace-only, or very long when the capsule is tapped; it must not create a task or crash.
- A form arrives with its values wrapped in `data`, `values`, or direct fields; saves and task creation must still work and reject empty required fields.
- A schedule fires while another task is running or while the same schedule has a pending human decision; it must coalesce/skip, not pile up duplicate paid work.
- The engine restarts with `evaluating`/`running` tasks and queued scheduled tasks; tasks must become resumable `interrupted` tasks, not silently re-run.
- A Worker asks for approval and the user is away; the task must show waiting, not time out or lose its session, and a later approval must let it continue.

---

### Task 1: Package skeleton, manifest, and test host

**Files:**
- Create: `package.json`, `cordis.patch.yml`, `.gitignore`, `README.md` (skeleton)
- Test: `test/manifest.test.js`

**Interfaces:**
- Produces: loadable ESM package `local-superfusion` with `lib/index.js` exporting `name` and `apply`.
- Produces: `dshGo` manifest shape consumed by the plugin checker.

- [ ] **Step 1:** Write `test/manifest.test.js` using `createTestHost` from `$DSH_HOME/skills/dsh-go-plugin/kit/lib/testing.js`; assert the package parses, has one `composer.actions` item `delegate`, one `panels` item `superfusion`, one `settings.items` item `open-panel`, and `minApp` is `2.3.3`.
- [ ] **Step 2:** Run `node --test test/manifest.test.js`; expect failure because files are missing.
- [ ] **Step 3:** Create `package.json`, `cordis.patch.yml`, minimal `lib/index.js` (just `name`/`apply` with no surfaces), `.gitignore`, and README skeleton.
- [ ] **Step 4:** Run the test; expect failure only for missing surfaces. Add the manifest surfaces; rerun; expect pass.
- [ ] **Step 5:** Run the dsh-go checker `--load` against the directory; expect no errors. Commit.

### Task 2: Pure utilities and Router JSON contract

**Files:**
- Create: `lib/util.js`, `test/util.test.js`
- Test: `lib/util.js` exports `truncate`, `encodeRoute`, `parseRoute`, `extractJson`, `extractAssistantText`, `lastAssistantText`, `collectToolEvidence`, `formValues`, `formatTitle`.

**Interfaces:**
- `encodeRoute({provider, model}): string` (`provider::model`); `parseRoute(string): {provider, model} | null`.
- `extractJson(text): unknown` throws `Error` when no JSON object is present.
- `extractAssistantText(message): string` joins text content blocks; `lastAssistantText(events, fromSeq?): string`.
- `collectToolEvidence(events, fromSeq?, limit=12, maxChars=500): Array<{name, isError, text}>`.
- `formValues(value): Record<string, unknown>` accepts direct fields, `{data:{...}}`, or `{values:{...}}`.
- `formatTitle(text, max=60): string` uses the first non-empty line and `truncate`.

- [ ] **Step 1:** Write tests for plain/fenced/prose JSON, missing JSON throws, route round-trip and malformed routes, assistant text from `assistant/message` events, tool evidence pairing `callId` with `tool/call` names and `isError`, and all three form shapes.
- [ ] **Step 2:** Run `node --test test/util.test.js`; expect failures.
- [ ] **Step 3:** Implement minimal `lib/util.js`; run tests; expect pass. Commit.

### Task 3: Durable state store

**Files:**
- Create: `lib/store.js`, `test/store.test.js`

**Interfaces:**
- `DEFAULT_STATE` is deep-cloned by `normalizeState(raw)`; version 1.
- `class StateStore` with `constructor(filePath)`, `state`, `load()`, `save()`, `update(fn)`.
- `update(fn)` mutates the current state (or replaces it with the returned value), prunes tasks to 30 and events to 100, and writes atomically with mode `0600`.
- `load()` on a corrupt file renames it to `state.json.bad-<timestamp>` and starts from defaults.
- State includes `settings`, `schedulesPaused`, `schedules`, `tasks`, `ui`, `events`.

- [ ] **Step 1:** Write tests in a temp directory: missing file yields defaults; saving sets `0600`; reload round-trips; `update` prunes tasks/events; corrupt file is backed up and state resets; nested defaults are filled.
- [ ] **Step 2:** Run tests; expect failure.
- [ ] **Step 3:** Implement `lib/store.js`; run tests; expect pass. Commit.

### Task 4: Scheduler math and LLM helpers

**Files:**
- Create: `lib/scheduler.js`, `lib/llm.js`, `test/scheduler.test.js`, `test/llm.test.js`

**Interfaces:**
- `scheduler.js`: `nextRunAt(nowMs, intervalMinutes): number`, `advanceOverdue(nextRunAtMs, nowMs, intervalMinutes): number`, `dueSchedules(schedules, nowMs, paused): Schedule[]`.
- `llm.js`: `formatModelOptions(providers, modelsByProvider): Array<{label, value}>`, `buildModelOptions(llm): Promise<Array<{label, value}>>`, `collectText(stream): Promise<string>` (throws on `finish` error/aborted), `resolveRoute(llm, route): Promise<{provider, model}>`.

- [ ] **Step 1:** Write scheduler tests for first run, intervals, overdue catch-up advancing to the next future slot, paused schedules, disabled schedules.
- [ ] **Step 2:** Write LLM tests with fake providers/models and fake async streams: labels include provider and model, values round-trip through `parseRoute`, image-ish models excluded, text chunks joined, terminal error throws.
- [ ] **Step 3:** Run tests; expect failure. Implement both modules; run tests; expect pass. Commit.

### Task 5: Router prompts and JSON validation

**Files:**
- Create: `lib/prompts.js`, `test/prompts.test.js`

**Interfaces:**
- `buildEvalPrompt({task, settings, notes, workspace}): string` includes original text, source/mode, workspace, notes, and the exact JSON keys `decision/title/brief/answer/question/reason`.
- `buildReviewPrompt({task, notes, report, evidence, reworkCount, maxRework}): string` includes original text, brief, report, evidence, rework count, and keys `decision/summary/feedback/question`; states Lead has no tools and must not claim unverified checks.
- `buildWorkerBrief({task, brief, workspace, mode, instruction}): string` includes workspace, brief, original task, and rules: stay in workspace unless needed, run verification, end with what changed/verified/unresolved, no background jobs.
- `parseEvalDecision(raw): {decision, title?, brief?, answer?, question?, reason?}` and `parseReviewDecision(raw)` validate enums and truncate fields; throw a plain Error on malformed content.

- [ ] **Step 1:** Write tests asserting the required phrases/keys, record-mode wording, review warning, and parse behavior for valid/fenced/invalid JSON and unknown decisions.
- [ ] **Step 2:** Run tests; expect failure. Implement `lib/prompts.js`; run tests; expect pass. Commit.

### Task 6: Orchestrator state machine

**Files:**
- Create: `lib/orchestrator.js`, `test/orchestrator.test.js`

**Interfaces:**
- `class Orchestrator` constructed with `{store, getLlm, getSessions, getAgents, onChange, now, idFactory, workerTimeoutMs}`.
- Public methods: `recover()`, `pump()`, `enqueueManual({text, workspace})`, `tickSchedules()`, `saveSettings({lead, worker, maxRework})`, `addSchedule(input)`, `toggleSchedule(id)`, `runScheduleNow(id)`, `deleteSchedule(id)`, `toggleSchedulesPaused()`, `approve(taskId)`, `ignore(taskId)`, `stop(taskId)`, `submitHumanNote(taskId, mode, note)`, `acceptResult(taskId)`, `retry(taskId)`, `onSessionEvent(sessionId, event)`, `selectTask(id)`, `selectSchedule(id)`, `requestDeleteSchedule(id)`.
- Task fields: `id`, `title`, `text`, `source`, `workspace`, `status`, `stage`, `decision`, `reason`, `brief`, `answer`, `question`, `report`, `evidence`, `review`, `error`, `workerSessionId`, `reworkCount`, `userNotes`, `userOverrides`, `outcome`, `resultSummary`, `waitingApproval`, `nextAction`, `workerInstruction`.
- `record` mode: `accept` -> `needs_approval`; `approve` -> queued with `nextAction: "worker"`; `ignore` -> done/ignored.
- `needs_human` modes: `eval`, `review`, `rework`, `worker`, plus `acceptResult`.
- Queue rules from the spec; recovery rules from the spec; approval events update `waitingApproval` and pause timeout.

- [ ] **Step 1:** Write tests with a fake `llm` stream and fake `sessionController`/`agent` (or extract a `createFakeWorker` test double): manual `answer`, manual `accept` then review accept, rework then pass, max rework -> needs_human, record accept -> needs_approval then approve -> worker, replay review, user accept marks `outcome: "user_accepted"`, stop during run, timeout -> needs_human, restart recovery, schedule coalescing and queue cap, approval event pauses timeout.
- [ ] **Step 2:** Run tests; expect failure.
- [ ] **Step 3:** Implement orchestrator in small increments: settings/queue, eval, worker loop, review/rework, human/approval actions, scheduler/recovery. Run tests after each; expect pass. Commit.

### Task 7: Worker session adapter

**Files:**
- Create: `lib/sessions.js`, `test/sessions.test.js`

**Interfaces:**
- `ensureWorkerSession({sessions, task, settings, cwd}): Promise<{agent, sessionId, created}>`; uses existing `task.workerSessionId` when resolvable, otherwise creates `superfusion-<taskId>-<suffix>`, selects the Sidekick model, and does not change permissions.
- `sendWorkerPrompt(agent, text): Promise<void>`.
- `readWorkerResult(agent, fromSeq): {report, evidence, nextSeq}`.
- `workerPendingApprovals(events, fromSeq): Set<string>`.

- [ ] **Step 1:** Write tests with a fake session controller/agent for create, reuse, missing-session recreate, model selection, report/evidence extraction, and approval-set calculation.
- [ ] **Step 2:** Run tests; expect failure. Implement `lib/sessions.js`; run tests; expect pass. Commit.

### Task 8: Native view, snapshot, and action handlers

**Files:**
- Create: `lib/view.js`, `lib/index.js` (replace skeleton), `test/view.test.js`, `test/plugin.test.js`
- Modify: `README.md`

**Interfaces:**
- `buildPanelView(): object` v2 view with tabs 任务/定时/设置, forms, lists, steps, actions, callouts.
- `buildSnapshot({state, cwd, models, engineReady, now}): object` contains all `data.*` fields used by the view, truncates text, keeps JSON under 32 KiB.
- `apply(ctx)` registers the surfaces, resolves state path, wires `Orchestrator`, scheduler timer, session event listener, model-option refresh, and all panel/capsule actions.

- [ ] **Step 1:** Write view tests for required component types, binding paths present in snapshots, status/outcome labels, `needs_approval` actions, `needs_human` mode options, and snapshot size under limits.
- [ ] **Step 2:** Write plugin tests with `createTestHost` plus fake `llm`/`sessionController`/`agents` services injected into the host context: manifest parses, view loads, capsule with empty draft opens the panel and does not enqueue, capsule with draft enqueues, form value wrappers work, actions map has every referenced action, settings save rejects missing model fields.
- [ ] **Step 3:** Run tests; expect failure. Implement `lib/view.js` and `lib/index.js`; run tests; expect pass. Run the dsh-go checker `--load --lang zh --app 2.3.3 --budget panel`; expect no errors. Commit.

### Task 9: Install, verify on device, package

**Files:**
- Create: `test/README.md`? no; update `README.md`; create zip under `/sdcard/Download/DSH-Go/`.

- [ ] **Step 1:** Run full `node --test`; run checker; fix any failures.
- [ ] **Step 2:** `dsh plugin --profile web add /root/.dsh/dsh-go/plugins/local-superfusion`; verify the plugin loads (logs/plugin list/panel surfaces).
- [ ] **Step 3:** Open the native panel in DSH Go; configure free/cheap models; run a minimal manual task through the panel; verify task status, Worker session, report, review, and result. Test a `record` schedule -> `needs_approval` -> approve; test the queue/approval path if possible.
- [ ] **Step 4:** Verify state file permissions, no secrets, restart behavior if engine restart is safe.
- [ ] **Step 5:** Zip the plugin (exclude `.git`, `node_modules`, `test` optional) to `/sdcard/Download/DSH-Go/local-superfusion-0.1.0.zip` plus a Chinese install note. Commit.
