# Orchestrator — run saved plans unattended into one run branch

An opt-in second workflow beside the Planner/Worker flow. Nothing changes unless the Human starts a run. A run checks
everything first and refuses to start while a plan has an open question, then runs without anyone: per plan a builder,
a gate and a merge into one run branch `orch/<run>` — never into `main` — and at
the end one tester that uses the finished work. The Human gets one report and approves the merge of the run branch (`merge it`); the session opens the PR, gets CI green and merges it.

The loop is code (the kit's ADR 0017, "the orchestrator loop is a script"): `scripts/run-plans.mjs` runs it in a
terminal, and only the builder and the tester are model calls. `/orchestrate` prints the line to run, starts it on
`start` and reads the result from `status.json`.

## Pieces

| Piece | File | Does |
| --- | --- | --- |
| Loop | `scripts/run-plans.mjs` | The run as one script: readiness lint, preflight, order, per plan builder → gate → merge, the fix round and the escalation, the park, the final gate, the test of the finished run, the report. `--dry-run` prints all of it and calls no model |
| Headless calls | `scripts/lib/claude-run.mjs` | One agent file run once with `claude -p` (the four context-saving flags, the tier's model, the agent's tools); rate-limit detection. The kit's agent eval uses the same code |
| Gate | `scripts/lib/plan-gate.mjs` | The check commands by script in the plan's folder, with the gate time limit; the receipt (`gate-receipt.json` under the folder's `.claude/`, kept out of git) |
| Test | `scripts/lib/run-test.mjs` | The tester's prompt, what of its answer counts, the proof of each fault (its script run again in the cleaned folder), which plan a fault goes to, when a plan is tested early, the report's tester part |
| Merge | `scripts/lib/plan-merge.mjs` | `git merge --no-ff` in the merge folder, `merge-verify` (the pin), the merge checks, one push |
| Order | `scripts/lib/run-order.mjs` | Waves and edges from `plan-order.mjs --json`, what a park blocks (`onPark`) |
| Supervisor | `scripts/run-supervisor.mjs` | Starts the run detached from the session, sweeps what dead runs left, relaunches after a death (3 times) or a rate limit, waits for free memory |
| Command | `.claude/commands/orchestrate.md` | The dry run first, the supervisor line, the watch line, the result from `status.json` |
| State | `scripts/orch-state.mjs` | Every file, git and time step: run branch, merge folder, builder folders, `status.json`, hand-off files, the merge pin, the park, the report |
| Preflight | `scripts/orch-preflight.mjs` | Environment checks before the run and before a retry: disk, database, packages, dev server and backend (started when missing), git identity, remote, main folder, settings, a live run; per plan the code a commit guard would refuse, `[ui]` roles with no login recipe, leftovers of earlier runs |
| Agents | `.claude/agents/orch-builder.md`, `.claude/agents/run-tester.md` | One job each; shared contract in `docs/agent/agent-roles.md` |

## Settings (`kit.config.json` → `orchestrator`)

Keys an older loop read and nothing reads now are ignored by install and sync with a
`NOTE orchestrator: <key> removed` line.

**Builders at once.** Without `--concurrency`, a wave's plans start one by one while they may run together and the PC
has room, at most `concurrency` at once. Two plans may run together only when each one's `## Execution Mode` names the
other under `Concurrent plans`, neither says `Parallel: no`, and neither depends on the other or shares its files. While
a plan runs, the next one starts only with `builderMemGb` GB of free memory and the CPU (sampled over 5 s) under
`maxCpuPct` %; otherwise it is checked again every 30 s and when a plan ends. With nothing running a plan always starts.
`--concurrency 1|2|3` forces that number and skips the room check; a plan whose `Execution Mode` names no partner
is not refused: it builds alone and a run note says so. A plan an answer resumes still starts at once. A plan never
starts while a plan it `Depends-on` in the same run is not `merged`: one that asks or is held holds it, one still
building is waited for, a parked one skips it (`depends on parked <NNN>`). The
run notes (in `status.json` and the report) say `builders at once: at most <n>` and, once per plan that waited,
`waited for room: <why>`. Gates, merge checks and the final gate still take turns (`scripts/lib/heavy-lock.mjs`).

| Key | This project | Meaning |
| --- | --- | --- |
| `runBranchPrefix` | `orch/` | Prefix of the run branch every plan of a run merges into |
| `maxFixRounds` | `2` | How many times problems go back to a build-tier builder before the plan escalates or parks |
| `minFreeDiskGb` | `5` | Free disk the environment check asks for, before the run and before a retry |
| `onPark` | `dependents` | What a parked plan stops: `dependents` = only the later plans that depend on it or share its files (each is `skipped` with the reason), `depends-on` = only the plans that name it under `Depends-on` (a shared file does not stop a plan), `all` = every later plan |
| `gateTimeoutMin` | `15` | Minutes one gate command (and one `prepare` script) may run |
| `concurrency` | `2` | The most plans a run has in flight at once without `--concurrency` (1–3). See "Builders at once" above |
| `builderMemGb` | `3` | Free memory (GB, 1–32) one more builder needs while another runs |
| `maxCpuPct` | `70` | CPU busy share (%, 10–100) one more builder must find the PC under |
| `staleMin` | `10` | Minutes without a `status.json` update after which `orch-state.mjs watch` prints `STUCK` |
| `mergeChecks` | `build` | What the merge step runs on the merged tree: `build` = the project build plus the plan's scope check, `full` = the plan's whole check list on every merge |
| `ciMirror` | `["node scripts/override-check.mjs"]` | CI commands (`npm run <script>`, `pnpm run <script>`, `node scripts/…` or `node tools/…`, no write flag) the final gate runs after the project checks and the kit manifest check. Install and sync print a `NOTE ci-mirror:` line for each CI command the final gate does not run; they never write the list |
| `finalGate` | `full` | `full` (default) = the final gate runs every `ciMirror` command again; `ci` = it runs the project checks and only the suites the run changed and that have not passed on the run branch's files; CI runs the full set on the pull request. Install and sync print `NOTE final-gate: ci — <command> is not run by any CI workflow` for a `ciMirror` command no workflow runs. See "What a gate runs" |
| `builderTests` | `focused` | Optional, not in the scaffold. `focused` (default) = the builder runs the cheap checks (build, the `node …` checks) and only the tests its change needs (`node scripts/lib/builder-tests.mjs --base origin/<run branch>` lists them: the test files it changed plus the tests that name a changed file); every whole suite, lint and the plan's own whole-suite `[auto]` commands go to the gate, whose list never changes, and the builder's shell hook refuses them bare (see "Limits" below); `full` = the builder runs every gate check before it reports |
| `registries`, `broadFiles` | `{{orchestrator.registries\|json}}`, `{{orchestrator.broadFiles\|json}}` | Optional lists of globs, default `[]`. `registries`: more append-only files (a list of collections, a schema index): both sides' additions are kept in a merge, sharing one never orders or holds two plans, and `gateTests: focused` leaves a diff to one out when it picks the tests; a diff that touches a `broadFiles` file (a shared config, a base class) runs the whole suite |
| `limits` | `sameFailure 3`, `shellTimeouts 2`, `builderCalls 5`, `builderMinutes 120` | Optional object, not in the scaffold; numbers from 49 runs. The builder's shell hook refuses a command whose same form failed `sameFailure` times in a row in the plan (the builder reports `blocked` with the output) and every test run after `shellTimeouts` commands were cut at the shell limit. The run parks a plan before its `builderCalls`-th builder call, or after `builderMinutes` builder minutes, with an ask (`continue` = one more round, `park`); the run goes on with the other plans. Every stop is a run note and a `limit` row (`plans[NNN].limits[]`) |
| `suiteTouches` | `[]` | Optional `[{ "command", "touches": [globs] }]` for the test script (skipped when no changed file matches, reused from the cache) and a plan's own `[auto]` commands (reused only). Unset: both always run. See "What a gate runs" |
| `prepare` | `[]` | Files the gate generates before the tests: `{ "missing": "<path>", "script": "<npm script>", "in": "<folder, default .>" }`, run as `node scripts/orch-state.mjs prepare …` first in every plan gate and the final gate, only when the path is absent |
| `useSlots` | `false` | Whether a builder takes an idle `wt-N` slot before making its own folder. The scaffold says `false`: builders get folders of their own (one per plan in flight, at most `concurrency`), and the Human's slots stay free |
| `testerModel` | `sonnet` | The model `.claude/agents/run-tester.md` runs on (`--model`). Never Haiku: install and sync refuse it |
| `restarter` | `on` | `on` (default) = `scripts/run-restarter.mjs --once` (a scheduled task, `--print-schedule`) relaunches a run whose supervisor died (heartbeat older than `staleMin`); `off` = it leaves every run alone. It never kills a process |
| `gateTests` | `full` | `full` (default) = a plan's gate runs the whole test script; `affected` = only the tests beside the changed files and those that import them (a `node --test` test script; no affected test = the full suite); `focused` = each `suiteTouches` entry with `"focused": true` runs only the test files the diff needs (local CI's focused pick, `json` left out; a diff touching `broadFiles` runs the suite whole). A plan gate's release-only tests are the changed tests, the tests beside a changed file, the tests that import it and the tests that run it as a program (`spawn`/`execFile`/`node <path>`); a test that only names the file waits for the final gate. A gate step that times out is not run again and costs no fix round: its tests move to the final gate. The final gate always runs every whole suite |
| `rateLimitWaitMin` | `30` | Minutes to wait after a rate or usage limit before that call runs once more; a second limit stops the run (`stopped: rate-limit`) |

## The run

`node scripts/run-plans.mjs --run <run> --plans <NNN,NNN>`: `/orchestrate` starts it through
`node scripts/run-supervisor.mjs --run <run> --plans <NNN,NNN>` as soon as the dry run says `WOULD START: yes` (no reply
asked for); the supervisor runs it outside the session and brings it back (The supervisor, below). The Human follows it with
`cd "<main folder>"; node scripts/orch-state.mjs watch --run <run>`: one line for the run, then one per plan (state,
round, tier and the model of its latest call, minutes in that state, its last `calls.csv` row). `status.json` holds
`plans.<NNN>.models.<stage>` (model, tier, start time) from the moment each call starts, and a real run appends every
line it prints to `.claude/orchestrator-runs/<run>.console.log` (a relaunch adds to it). Every step is code except the
two marked **model**.

1. **Readiness lint.** `plan-order.mjs --json` gives the waves (plans already merged into the run branch are left
   out). Per plan: `scope-check.mjs --deps`, `--arch` and `--tags`; the branch name; an open `Q:` in `## Critical
   Questions` refuses the run; the backticked commands of the open `[auto]` items, held to the check allowlist and to
   `orch-state.mjs check-files`: a check the runner cannot run, or whose file neither exists nor is created by the plan,
   makes the plan not ready (never a dropped note). The gate's own test-file check runs on the check files the plan
   creates and on what an existing `feat/<NNN>` changed. A `feat/<NNN>` an earlier run left that is not built on
   the run branch (or `main` before the run branch exists) is not a refusal: the dry run prints `WILL RENAME`
   (the rename at the plan's start, below). Then `orch-preflight.mjs`. A plan that is not ready, or a failed preflight, refuses the whole run before
   anything is created (exit 1). `--dry-run` stops here and prints the waves, the lint, the preflight, the gate
   commands and the exact `claude -p` lines — the builder's from the same `builderCall()` the run uses, with its
   start tier and why (`tier: build (INV-1 preserves)`).
2. **Start.** `orch-state.mjs init` (run branch, merge folder, `status.json`). A heartbeat (`touch`) keeps
   `status.json` fresh while a builder works, so `watch` prints `RUNNING`.
3. **Per plan, wave by wave** (plans that share files run one after the other):
   - `plan-info --with-worktree`: the plan's own folder on `feat/<NNN>-<slug>`. The run branch is merged into the plan
     branch first, so the builder reads the current plan (the plan's own file keeps the run branch's text and the builder's
     ticks). **Rename at start:** a `feat/<NNN>` that is stale (neither it nor the run branch holds the other, and this
     run's `status.json` does not hold the plan) is renamed to `park/stale-<NNN>` here and on origin, a fresh
     `feat/<NNN>` is cut from the run branch, and a run note names both branches. A branch based on the run branch is
     reused as before (its work is kept).
   - **Resume rule:** a relaunch of the same run continues a plan from its saved work when its last stop was not its own
     code — `process died`, `timed out`, `environment`, `rate-limit` or an answered question. With a
     `park/<run>-<NNN>` branch, `feat/<NNN>` is cut from it; the round counter and the tier continue, and the builder's
     prompt carries the hand-off (`.claude/sessions/orch-<run>/handoff-<NNN>.md`, written when none exists). A
     `feat/<NNN>` that holds commits the run branch does not (the run died after the build) is reused with the next step
     the gate on those commits, not a new builder. A plan parked for its own code (`same reason twice`, fix rounds used,
     `replan needed`) is not resumed this way: it starts again from the run branch, as before.
   - **model — builder** (`orch-builder.md` on `models.build`, or `models.judgment` when the plan's Architecture
     Impact `changes` or `deviation`s an invariant — INV-1; `preserves` stays on `models.build`). Its `decisions` and `notDone` are recorded; its `pass` is never read. The script checks the folder is
     committed and ahead of the run branch, and pushes it.
   - **gate**: `plan-gate.mjs` runs `prepare`, build, lint and test, the kit manifest check, the scope check (the
     script's own copy, on the scope as the run branch holds it), the diff checks and debt ratchet
     (`scripts/kit-checks.mjs`, the main folder's copy; a failure is a fix round with its `KIT_CHECK:` lines, never a
     card) and the plan's `[auto]` commands. An environment
     error reruns once (a pass on that rerun is recorded with `orch-state.mjs flake`), then the environment check
     probes the failed command's own precondition, then the gate runs once more without a fix round.
   - `orch-state.mjs diff`: the changed files and the test-file gate (a changed test file no scope line names
     is a blocker). A test file next to a file the scope covers (its path
     minus `.spec.`/`.test.`/`_spec.`/`_test.`, same folder or a `__tests__/` directly under it) needs no line, its
     assertions included — a test made weaker is listed under Decided without you; any other test
     location needs a scope line, and the dry run flags a test path the plan names that has none and a scope line
     that is only a test's file name.
   - **model — tester, early**: only for a plan others lean on (The tester, below).
   - **merge** (one at a time): `git merge --no-ff` in the merge folder with the anchored subject, `merge-verify`
     (the merge commit's second parent must be the checked head, else the folder goes back to `HEAD^` and the plan
     parks), the `mergeChecks`, one push of the run branch. **Plan-file rule:** when the only conflicts of the merge
     are in `plans/**` files, the merge is completed with the run branch's copy of those files (a plan file is the
     Planner's and the Human's, never the builder's) and a run note names the file; a conflict in any other file fails
     as before. When the run branch's copy of the plan file differs from the one the builder started from, the script
     (not an agent) records it: a run note `plan <NNN> changed during the run: <commit> <author> — <subject>`, a
     `## Plans changed during the run` section in the report (the diff, 40 lines), one line under the plan's
     `## Execution Notes` committed by the merge step, and a run warning for a `plan(NNN):` commit whose subject has
     under 10 characters of reason.
   - **A failure**: one fix round on the same tier with the findings; a second failure with a new reason gets
     `handoff --reset-base` and one fresh judgment-tier builder; the same reason twice, or a failure after that,
     asks (below). A park or an ask runs `orch-state.mjs park`: the work saved on `park/<run>-<NNN>`, the folder
     removed, and `feat/<NNN>` renamed to `park/<run>-<NNN>` here and on origin.
     A Done-when item the builder reports as not done whose every command is a whole suite is no failure: the gate
     decides. An undone item's reason is the item, not the builder's words, and its escalation keeps the commits.
   - **Parked at once, no further model call:** a builder stopped idle — no wall clock; 15 minutes with no file changed
     in its folder, `node_modules` and `.git` left out, and no live child process of its own (a check it runs keeps it
     busy: the 15 minutes start over) (its work is kept on `park/<run>-<NNN>`, never reset), a pin
     failure, an environment failure, a worktree that cannot be made. A park skips only what `onPark`
     names; the run goes on.
   - **An environment park runs once more.** A park for the PC's reason (`parkClass` `infra`: a locked folder,
     EPERM/EBUSY, git that could not start; also an environment failure, a worktree that cannot be made, a git lock file,
     a killed child) relaunches the plan once, from its saved work, before the plans that depend on it or share its files
     are held or skipped; a second park of the same plan skips them as before. A plan reason (a failing check, a proved
     fault, an ask) and a stopped run never relaunch.
   - **Append-only files never hold a plan.** The hotspots (`project.i18nFile`, `paths.hotspots`) and the registries
     (`paths.reuseRegistry`, `paths.inventory`) are append-only: a scope overlap that lies wholly inside them leaves the
     order (no lock group, no `shares files with parked` skip). A broad glob that only contains one (`docs/**`) is still
     an overlap. When a plan would park (not ready, or a preflight park), the dry run prints `WOULD RUN: <NNN>` or
     `WOULD SKIP: <NNN> — <why>` for each other plan.
   - **A failed unit-test gate runs once more**, alone, under the heavy lock (the test command only); the plan fails the
     gate only when it fails twice. One `GATE:` line names both exit codes; a pass the second time is recorded as a flake.
   - **Append-only conflicts are union-resolved**, in the merge step and when the run branch is merged into a leftover
     plan branch: a JSON file keeps what each side added, changed or removed (a value both changed differently
     stays a conflict), a registry or other text file both sides' new lines (`git merge-file --union`). Any other
     conflict still parks.
   - **Questions up front.** The readiness lint (`lib/readiness-asks.mjs`, no model call) asks once, in the dry run, what
     a mid-run ask would otherwise raise: the tests outside the sibling rule that import a scoped file, the manifest
     (the manifest.json under docs/workflow-kit) when the plan adds a script, agent, doc or test file, and, for a `[ui]` plan that signs in, the
     QA login (`ORCH_QA_USER` / `ORCH_QA_PASSWORD` in the main folder's `.env`; missing → `NOT READY`, and the plan's
     worktree `.env` gets the two keys at install). A card signs in when it says so ("log in", "signed in", "as the
     admin user", "role: admin"), or every card does when `.env` sets `ORCH_UI_LOGIN_URL` (an app whose pages all need
     a signed-in user); a card on a page anyone can open needs no login. `--approve-asks` is the Human's `approve`: the paths are written into
     the plan's scope block on the run branch before the run starts. Without it the advisor answers the tests-and-manifest
     question itself when the paths pass its scope rule (named files, none sensitive, at most 5) — the dry run says
     `readiness asks: answered by the advisor` and the report lists it under "Questions up front"; a missing QA login
     still makes only that plan `NOT READY`. `node tools/replay-asks.mjs <project>` (kit repo)
     measures it on the recorded asks.
   - **Asks.** Every question a run raises is one file, `.claude/orchestrator-runs/<run>/asks/<NNN>-<n>.json`:
     `{ id, plan, kind, question, options[], recommendation, humanOnly, context }` (the recommended option is stored
     first; `context` holds the stop's reason, the goal line, the files, the failing check's tail and the builder's
     proposal). The asks: a builder `ESCALATE` about the scope (no judgment-tier builder: it cannot widen a scope), a
     `db-write`, a judgment-tier `planChange` or `ESCALATE`, any `ESCALATE` that names its kind, the same reason twice,
     the fix rounds used up (kind `technical`, the park recommended), and a sensitive plan the
     tester could not try twice (kind `review`). A build-tier `ESCALATE` with no kind still gets the judgment builder. `humanOnly` is
     true for `data`, `privacy`, `product`, `production`, `spend` (the two hard limits), `decision-stale`,
     `db-write` and for a question with no kind; false for `scope`, `technical`, `environment`, `review` and `design` (the run answers that one itself: Designs in a run). The plan's
     state is `asking`; it blocks exactly what a park would, but those plans are held, not skipped, and the rest of
     the run goes on. `watch` prints each open ask as a card with its answer command. While other plans still build or
     gate, the run polls the answers every 30 s too, and an answer resumes its plan beside them (no wait for the wave
     to end); a plan its merge frees that still depends on a plan not ended yet runs in the wave after that plan's. When every other plan has ended, the run polls the answers every 30 s while `watch` still says `RUNNING`. An ask still open after `ASK_WAIT_MIN`
     (180, fixed in `run-plans.mjs`) gets a run note `ask <id> still open after <n> min — still waiting` (again at most
     once an hour) and stays open: parking costs a relaunch, waiting costs nothing. `node scripts/orch-state.mjs answer --run <run> --id <id> --choice <n>` (or
     `--text "<answer>"`) writes `<id>.answer.json` with `by: human` (`--replace` swaps an answer the run has not
     consumed yet, while the plan still asks; the first is kept as `<id>.replaced-<time>.json`); a `park:` option parks; a `scope` answer that
     names paths adds them to the plan's scope on the run branch first; any other answer resumes the plan in the same
     run through the resume rule above (its saved work, its round and tier, the hand-off), with the answer as
     `ANSWER` in the builder's prompt, and then the plans it held. An answer file with `by: advisor` on a `humanOnly`
     ask is refused with a run note and the ask stays open. An ask unanswered after `ASK_PARK_MIN` (24 h) parks its
     plan with its question in the run notes; a plan asks at most 3 times in one run.
   - **The advisor** (`lib/ask-advisor.mjs`, rules in code, no model call) answers a low-risk ask the moment it is
     written (`by: advisor`), and the plan goes on at the end of its wave through the same path a Human's answer takes
     (an answer already on disk is never replaced): a `scope` ask whose paths — taken only from its `approved:` option
     or the question's backticked paths — are all inside the repo, named files (no glob), not sensitive (`isSensitive`; a `*.test.*` / `*.spec.*` file only its own name makes sensitive may be granted, one in a sensitive folder may not), not `.env*`,
     `package.json`, a lockfile, `.github/`, `.husky/`, any `.claude/` folder, `.kit/`, a migration, `plans/`, the invariants or the Human's decisions,
     and at most 5 granted paths per plan per run → `approved: <paths>`; a `technical` ask → one `retry:` on the
     judgment tier, the next one `park:` — and `park:` at once when the judgment-tier builder already failed (INV-1:
     no third builder); a `review` ask → one `review again:`, the next `park:`; an `environment` ask (after the run's own
     repair) → one `retry:` when it offers one, the next `park:`, and `park:` at once when it has nothing to retry (a
     login only the Human can add) — parking stops only that plan. `unstated` and every `humanOnly` kind wait for the
     Human. The advisor answers only with an option the ask lists (an ask that lists no retry gets no retry), and an
     `approved:` option is kept whole, never cut mid-path. A scope ask naming `.kit/staged-claude/<path>` copies is
     answered when each copy's target (`_claude` → `.claude`) is already in the plan's scope. When it declines an ask that
     is not `humanOnly`, the run note and the notice say why in one line (`advisor declined: the kit configuration (.kit/)`).
     Only an ask the advisor did not answer goes to the desktop and the phone (`lib/notify.mjs`); so does the end
     of a run (finished or stopped; not a rate-limit stop, which the supervisor relaunches). Off for one run with
     `--no-advisor`, for one plan with an `Advisor: off` line. `node tools/replay-asks.mjs --advisor <project>` (kit repo) replays the recorded asks.
   - **Decided without you.** Every advisor answer, a plan file copied from `main` (saved after the run branch was cut:
     copied in one commit, no ask), a staged `.claude/` file put in place, and an existing test the plan made weaker
     (fewer `assert`/`expect` calls, or an added skip/only/todo) is recorded with `orch-state.mjs self-decided` and
     written as the report's `## Decided without you`, right after the summary, each with why and how to undo it,
     grouped: questions up front, scope, retry or park, environment, written a different way, tests that check less.
   - **Staged `.claude/` files.** Claude Code refuses a headless builder any edit under a `.claude/` path. The builder
     writes the whole file to `.kit/staged-claude/<path, each .claude as _claude>`; after the builder, the run writes it
     to its target when the plan's scope allows it (else a `scope` ask only the Human answers), refuses a link in the
     staged entry or on the way to its target, removes the stage, runs `tools/sync.mjs` in the
     kit repo for a `core/` source, and commits on the plan branch. The report names it "written a different way —
     permanent fix still open".
4. **Final gate** on the run branch (`prepare`, the project checks, the manifest check, `ciMirror`). Every one of
   those commands is also in each plan's own gate (the manifest check reads the plan's folder), so the final gate finds
   nothing a plan's gate did not. When it still fails on a command whose output names a file that exactly one merged
   plan changed, that plan gets **one fix round** in its folder (its own tier, counted against `maxFixRounds`), a
   re-merge and a second final gate; `finalGate.blamed` in the run's JSON names the plan. A second failure, a failure
   that names no single plan or a plan with no round left stops the run as before.

   **The tester** (`run-tester.md` on `testerModel`; `scripts/lib/run-test.mjs`). When the final gate is green, one call
   per run uses the work of all merged plans the way the Human would, in a throwaway folder with its packages.
   - **Only a proved fault counts.** For each fault it leaves a script; the run cleans the folder and repeats the script,
     and what does not fail again is dropped. A proved `major` goes to the plan it belongs to as a fix round (the same
     one a blamed final gate gives, counted against `maxFixRounds`), then the final gate runs again and then the scripts,
     never a second model call. Faults left with no round left stop the run (`tester: …`).
   - **Early, for one plan alone**, only while other plans of the run are unfinished and the plan touches a sensitive
     path, the data (migrations, schema, seeds, models, `*.sql`), a `shared/` or `common/` folder, or another plan of
     the run depends on it. A proved fault there is an ordinary failure of that plan. A run that merged only that plan,
     on the same files, is not tested a second time.
   - **The hand checks.** It gets every `[human]` and untagged Done-when item of the merged plans with a number and tries
     each. One it found working is closed with what it ran and saw (`docs/agent/job-validation.md`); the others stay cards.
   - **When it cannot run** (no usable answer twice, a refusal, the 40 minutes over): on the finished run every plan stays
     merged, but the run ends with exit 2, `untested` in `RUN_PLANS_JSON`, the notice and the report's first lines say
     nobody tried the work, and every card stays; a relaunch does the final gate and the test only. Early: a branch that
     brings its own `.claude/settings.local.json` is parked, a sensitive plan becomes a `review` ask, any other plan goes on
     and the last test covers it.
   - **Who judges a fix.** The run keeps the scripts under its own folder and gives the builder a copy; the copy is never
     read back.
   - **Is it worth its tokens?** The report's `## The tester` and the scorecard name its tokens, minutes and proved
     faults beside the faults the Human found (`failed:` cards). After three runs one line says whether it finds at least
     one real mistake per run, or `remove it`.

**ensure-env, retries and undone items** (code, no model):

- **ensure-env** (`lib/orch-folders.mjs`): before the builder, the gate, the merge checks, the final gate and a park, the
  folder gets its packages: an install with the lockfile in the root, in the backend folder (`paths.serverRoot`) and in
  `scripts/`. A tree whose lockfile hash equals its `.claude/.last-npm-install-hash*` marker and that has `node_modules` is
  skipped. A gate or merge check that ends with an environment failure (a busy file, a port, a network error, `'ng' is not
  recognized`) runs ensure-env with a clean reinstall of the failing tree (at most once per folder and tree) before its one
  retry, instead of the same command again; the run note says the folder was installed or reinstalled.
- **State and git calls:** an `orch-state` call with no readable `ORCH_JSON` is asked again up to 3 times, 2 s apart, for a
  read command and for `set`, `touch`, `diff`, `plan-info`, `merge-ready` and `note` with an id; any other command fails as
  before. `git fetch` and `git push` in the run's helpers retry up to 3 times, 5 s apart, on `incorrect old value`,
  `cannot lock ref` or a network error; a failed park still saves the work to `park/<run>-<NNN>`.
- **Long Windows paths:** the preflight's `git longpaths` check sets `core.longpaths true` in the repository config when it
  is not (`OK git longpaths (set to true)`), or prints the exact command when that fails.
- **Undone items:** a builder result whose `notDone` names an open `[auto]` Done-when item fails the gate with
  `Done-when item left undone: <item>` and takes a fix round. When the reason names a backend, database or dev server,
  the main folder's servers are started (`scripts/slot-serve.mjs --main`) first. An open `[ui]` item in `notDone` is a
  spec written but not run (the builder's folder has no app and no QA login): a run note and an unchecked card for the
  Human, never a failure.
5. **Report.** The builders' `behaviour:` / `seen:` / `removes:` decisions go in one `decisions` call; `finish`
   writes the report. Exit 0 = every plan merged and the finished run tried, 2 = some parked or skipped, or nobody tried it. `calls.csv` in the run's folder has one
   row per model call and gate command; its `model` is the value passed after `--model` on that call.

## What a gate runs

A plan's gate always runs: `prepare`, build, lint, the test script, the manifest, scope and kit checks, and the plan's own
`[auto]` commands. A `ciMirror` command is a string (always runs) or `{ "command", "touches": [globs] }` and runs only when
the plan's diff (against the run branch) matches a glob. A diff that touches `kit.config.json`, `.kit/config.json`,
`package.json` or a lockfile selects every suite. Each decision is one `GATE:` line in the console log and the run notes:

- `GATE: skip <command> — no change under <globs>`
- `GATE: once <command> — runs inside npm run test` (the project's test script already runs it)
- `GATE: cached <command> — passed on the same files in plan <NNN>` (same command, same content of every file its
  `touches` match, earlier in this run: `.claude/orchestrator-runs/<run>/gate-cache.json`)

The test script and the plan's own `[auto]` commands get globs through the optional `orchestrator.suiteTouches`, a list of
`{ "command", "touches": [globs] }` (unset: they always run). The test script named there is skipped like a `ciMirror`
entry and reused from the cache; a plan's own command named there is never skipped by its globs (its Done-when must pass
once on the plan's code), only reused when it passed on the same files. The project's build and lint commands (`npm run build`, `npm run lint`) work like a plan's own command: named there,
they are never skipped by their globs but reused (`GATE: cached`) when they passed on the same files earlier in this
run; a change to a settings or dependency file runs them. Unnamed, they run every gate. A glob list that is too narrow is the only way
to miss a failure, and CI runs everything on the pull request. Example for a project with a browser and a server suite:

```json
"suiteTouches": [
  { "command": "pnpm run test:ci", "touches": ["src/**", "public/**", "shared/**", "tsconfig*.json"] },
  { "command": "pnpm run test:server", "touches": ["server/**", "shared/**"] },
  { "command": "pnpm run build", "touches": ["src/**", "public/**", "shared/**", "tsconfig*.json", "vite.config.*"] },
  { "command": "pnpm run lint", "touches": ["src/**", "shared/**", "eslint.config.*"] }
]
```

Nothing is skipped without a line. With `finalGate: ci` the final gate on the run branch runs the project checks and the
suites the run's diff selects that are not cached for the run branch's files (`suiteTouches` applies there too; `full`
runs the test script and every suite), prints `FINAL: ci — the full set runs in CI
on the pull request`, and a failure blames and fixes a plan as with `full`. CI runs the full set on Linux; the short
final pass is the Windows run. Default: `full`, plain strings: today's behaviour. `/ship` is unchanged.

**Release-only tests the plan touches.** When `ci.releaseOnly` names a `node --test <glob>` command (left out of a
PR's local CI), a plan's gate also runs the files of that glob that `local-ci --pr` would pick for the plan's change (a
changed test, or a test that names a changed file): `GATE: release-only tests — <n> file(s) the change touches: node
--test <files>`, and a failing one fails the gate. None touched: `GATE: release-only tests — none touched by the
change`. An empty `ci.releaseOnly` changes nothing.

**Slow checks stay with the gate.** The builder's task lists in `CHECKS` the checks it runs, and in `LEFT_TO_GATE` the
slow ones it must not run (the gate runs them after it): a check in `ci.releaseOnly`, or one a plan or final gate on
this PC took over 120 s (`calls.csv` of every run). The plan's own `[auto]` commands always stay with the builder.

**Cheap checks first.** A plan's gate runs the seconds-long checks first: every `node …` command (the manifest check,
`kit-checks`, a node-script `ciMirror` entry, a plan's `node --test` item) and the scope check, never a `prepare` step.
When one fails, the slow ones wait (`GATE: not run — <check> failed first; runs after the fix: <command>`) and the plan
goes back to its builder at once: a **bounce**, one per round, not counted in `round` or `maxFixRounds`. The gate after a
bounce runs every check (cheap first, no stop), so a second failure is a normal fix round with every failure in it.

**Same tree.** Every passing plan-gate command is recorded with the tree (content) it ran on
(`.claude/orchestrator-runs/<run>/gate-trees.json`). When the run branch's tree is one a plan's gate passed on (a
1-plan run, nothing merged after it), the final gate leaves out the commands that passed there:
`FINAL: same tree as plan NNN's gate — <commands> skipped`; the rest run, and CI runs the full set on the pull request.

**Alerts and the scorecard.** When a plan asks, a Windows desktop notice shows the run, the plan, the question and the
reply line (`ORCH_NOTIFY=off` turns it off; never in CI or under `node --test`). With `ORCH_PUSH_URL` set in `.env` (an ntfy topic
URL such as `https://ntfy.sh/<private-topic>`; a secret, never printed), the same text goes to the phone as one POST with
a 5-second timeout; a failed push is ignored; unset, nothing is sent. The report's `## Scorecard` gives the
wall minutes, minutes per state, gate passes, the checks left out with the seconds they saved, and the asks;
`node scripts/orch-state.mjs scorecard --run <name> [--from <project>]` prints it for any run, read-only, with one row per
plan (seconds and tokens per stage from `calls.csv`, fix rounds, escalation, park class: `scripts/lib/run-measure.mjs`,
the same rows `finish` sends to the kit brain as `planStages`).

**The visual check and new designs** (`scripts/lib/visual-check.mjs`, `scripts/lib/new-design-notice.mjs`). **The
per-plan visual check is off** (the Human, 2026-12-20: a plan's gate has no served app and a look per plan costs memory
and minutes); the style check runs once per run after the final gate (`/orchestrate` step 5). What follows describes the
check as it ran when on (`PER_PLAN_VISUAL` in `scripts/run-plans.mjs`). A plan that
changed a page or component template, in a project with a `docs/qa/styleqa-pages.json`, gets one bounded look after its gate
pass. It shoots only the plan's pages (the routes its changed files map to) at every width of `styleqa.widths`,
runs the measured layer at every width (overflow, off-token values, and at the phone width a tap target under 44 px or more
than 2 action buttons in one row) and has `styleqa-reviewer` look at up to 2 pages in one call; further pages get the measured
layer only, and the report says so. Breakpoints (tokens named `bp` or `breakpoint` in `styleqa.tokenFiles`) that no configured
width falls in are named in the report. Only a `clear mismatch` (wrong family, unstyled control, a colour or spacing off the
theme, `wrong layout at <breakpoint>`) sends the plan to one visual fix round, then the check runs once more; what is left is
`visual notes` in the plan's report, never a park and never a second round. Its tokens and minutes are the `visual check` rows of
`calls.csv`. The app must answer at the styleqa origin; when it does not, the check is skipped with the reason. When the diff
adds a registry family, an engine class or a token, the piece is shown on `ui.catalogRoute` (else the plan's own page): one
screenshot under `<run folder>/new-design/`, one notice (desktop, phone with `ORCH_PUSH_URL`), the plan does not wait, and the
item is on the end-of-run list of decisions as `design`; a correction there is a design remark. A family on a changed page with no `layout:`
line for a breakpoint is shown the same way, with a proposed line the Human's `ok` writes. With no page map or no
`ui.catalogRoute`, each step says once in the report what it skipped.

## Where checks run

One rule, two run sizes. Run size is the number of plans in the run's own plan list (no setting). A whole suite is the
test script and every other `suiteTouches` command a gate runs as it stands (not narrowed to files).

| Step | One plan (a lite run, a one-plan run, by hand) | Several plans (a run) |
|---|---|---|
| Builder | own tests + build | same |
| Plan gate | lint, build, focused tests, then the whole suites once | lint, build, focused tests; a whole suite only when the plan touches its `broadFiles` |
| Merge into the run branch | none | no check after a clean merge; the merge checks only after a resolved conflict or union-resolve |
| Final gate | reuses the plan gate's passes on the same tree | every whole suite once; a failure is blamed on one plan, which gets a fix round |
| PR CI / release | reuses passes on the same commit; release check once per release | same |

In a run of 2+ plans a plan gate prints `GATE: whole suites — left to the final gate (N plans in this run)`; a diff that
touches a `broadFiles` glob, `kit.config.json`, `package.json` or a lockfile keeps them in that plan's gate. A clean merge
leaves the run note `merge check: skipped — clean merge`. A suite that fails in the final gate on a test that names a file
exactly one plan changed gives that plan one fix round; a failure no plan's files explain stops the run as `final gate failed`.

## The lite lane

`/orchestrate lite NNN` (`run-plans.mjs --lite`) runs small plans for a fraction of the full lane's cost, so a
session never builds a small task with its own helper agents. Code: `scripts/lib/lite-lane.mjs`.

- **The plan** says `Lane: lite` in its header (`.claude/references/lite-plan-template.md`: Goal, Done when, Read-Write
  Scope, Architecture Impact, Cards). `--lite` and `Lane: lite` must agree: either one alone is a readiness problem.
- **Limits** (readiness problems `lite limit: …`): at most 8 scope lines, each one file (no glob, no folder), none under
  `security.sensitivePaths`, and the Architecture Impact only `INV-none` — so the builder starts on `models.build`.
- **The gate**: the plan gate without `commands.test` / `commands.testCi` and without the `ciMirror` suites, plus the
  related-tests line `related tests (<commands.testRelated>)` after build and lint: `<pm> run <commands.testRelated> --
  <changed source files>` (the test runner's related-files mode, e.g. `vitest related --run`). No `testRelated` set: the
  line passes with a note and the plan gate runs no tests. The final gate is unchanged (`orchestrator.finalGate`), so
  the full suites run once per run.
- **Failures**: one fix round on the same tier, then a park `promote: full lane — …`. A builder question of any kind (a
  file outside the scope, a database write, a plan change) parks the same way. No judgment-tier builder ever starts
  (INV-1 holds: no fresh builder runs below `models.judgment`, because none runs). The tester is unchanged.

## Live view

For fleet's run panel (`mods/README.md`), the run also writes, in the run's folder (local and git-ignored; nothing
reads them back into a run):

- `live-<NNN>.json` per plan (`live-final.json` for the final gate), by `scripts/lib/run-live.mjs`, in-process:
  `step` and `stepAt` on each state change; `gate: { index, total, command, startedAt }` before each gate check;
  `builder: { tools, lastTool, lastTarget, tokensIn, tokensOut, at }` from the builder's stream. A new step clears the
  last one's lines. Writes are best-effort (temp file and rename; at most one every 2 s, a step change at once).
- `builder-<NNN>.events.jsonl`: every event of the builder's streamed call, one per line, for evidence.

## The supervisor

`scripts/run-supervisor.mjs` makes a run survive its session (a Claude Code session's clean-up of background shells
can kill a run mid-build). It calls no model and decides nothing a plan's tiers decide (INV-1).

- **Start.** It starts itself detached (its own process group, `windowsHide`, stdout and stderr appended to
  `.claude/orchestrator-runs/<run>.console.log`), prints `SUPERVISOR_STARTED <pid>` and the launcher exits at once.
  Checked on Windows 11: after the launcher exits, `taskkill /T /F` of the shell that ran it leaves
  the supervisor alive, so `child_process.spawn` with `detached` + `unref()` is the launch (no `Start-Process`
  needed); a launcher that stayed alive would take the child down with its tree. run-plans.mjs is started detached
  too (a dead supervisor leaves the run alive) and, under the supervisor, does not append the console log itself
  (one writer).
- **Sweep.** At start and again when the run ends: `orphan-sweep.mjs`, `free-merged-slots.mjs --no-fetch --no-sweep`,
  then `worktree-clean.mjs`'s sweep of every kit-made worktree git lists (builders, merge and test folders, agent
  folders `-review-*`, `-fix-*`, `-scratch-*`, `-kit-*`, `-sync-*`, `.claude/worktrees/*`; never a slot or another
  folder). Removed when clean, its run not live, not in a hand-off, not on `park/…`, not locked, and its work is safe
  elsewhere: a branch merged into `origin/main` or (a builder) the run branch, or with its upstream gone;
  a detached folder whose commit is on an origin branch. A merge folder stays until its run branch is merged into
  `origin/main` or into another run branch on origin (its report and card answers still go there). `git worktree remove`
  without `--force` (3 tries), then a scripted delete for a Windows folder git cannot empty; the branch is kept. One
  `SUPERVISOR_SWEEP:` line per folder; a folder that cannot be removed is a kept line, never a stop.
- **After each launch** (from `status.json`): `finished`, `stopped` for any reason but a rate limit, or a refusal
  before `init`: done. Still `running` — the process died: the death is written with
  `orch-state.mjs stop --reason "process died (exit <code>)"` (slots go back) and the same command is launched again
  (merged plans are left out), at most `MAX_RELAUNCHES` (3) times; the next death stops the run with
  `supervisor gave up after 3 relaunches: <cause>`. `rate-limit`: relaunched after the reset time the error names
  (plus one minute), else after `rateLimitWaitMin`; these do not count against the 3, and their waits stop at 6 hours.
- **A refused start is never silent (B8).** Every launch the supervisor classifies as `refused` sends the Human the notice
  an ask sends (desktop, and the phone with `ORCH_PUSH_URL`) with the refusal line from the console log. When the run
  branch is open in another folder, `init` names that folder and prints the exact `git worktree remove "<folder>"` line.
- **One supervisor per run, and it ends with the run (B10).** A launch (`run-supervisor.mjs`) is refused while
  `supervisor.json` holds a live pid of phase `supervising` for the same run, and prints that pid; a dead pid does not
  block. The supervisor also ends when `status.json` says `finished`, even if the run-plans process lingers (after 60 s).
- **A relaunch finds a clean start (B5, B6, B9).** An `approved:` scope line is written to the plan on main as well as on
  the run branch (one commit by plumbing, a lost push race tried again), because the readiness check of the next launch
  reads main. A plan saved on main after the run branch was cut is copied onto the run branch before the readiness
  lines are written. `init` commits and pushes a merge folder that holds only the previous run's report files
  (`docs/orchestrator/runs/**`, the run log) and goes on; any other uncommitted file still refuses.
- **Memory.** Before a relaunch, free memory (`os.freemem()`, `freeMemGb` in `lib/orch-run.mjs`; `--free-mem` prints
  it) below `MIN_FREE_MEM_GB` (4) waits, re-checked every 2 minutes up to 60, then stops with `low memory: <n> GB free`.
- **How the session learns of a question.** No background shell waits for the run: Claude Code stops one when the
  machine runs low on memory ("stopped because the system is running low on memory … Do not start it again on your
  own"), and a run's question then waited unseen. No recurring session check replaces it either: every tick is a
  model turn that costs tokens while nothing happens (the Human, 2026-11-30). The run itself tells the Human when it
  asks or ends (the desktop notice; the phone with `ORCH_PUSH_URL`), and the `UserPromptSubmit` hook
  (`scripts/run-asks-hook.mjs`) puts `RUN QUESTIONS WAITING:` and the cards in front of the session at every message
  of the Human, in any session of the main folder. `asks` prints one card per open ask of every run whose phase is
  `running`, nothing when there is none, and reads files only (no git, no network); a run it cannot read is one
  `SKIPPED` line, which the hook leaves out. The hook never fails a prompt.
- **A run that dies without a session (C11).** The supervisor writes `heartbeat.json` (time + pid) beside `status.json` every
  minute. `node scripts/run-restarter.mjs --once` (run every 10 minutes by a hidden scheduled task: `--print-schedule`
  prints it and the cron line) relaunches, through the supervisor's own launch, a run whose `supervisor.json` still says
  `supervising`, whose status is not `finished`, whose heartbeat is older than `staleMin` (10) and whose pid is dead, when
  the free-memory rule allows it. A live pid with a stale heartbeat is reported (`STALE-LIVE`), never killed;
  `orchestrator.restarter: "off"` pauses it. The memory rule counts live runs: one per 8 GB of memory (two on 16 GB), and
  `--free-mem` prints `0` at that cap.
- **Chaining (C12).** `--then "<run> --plans <NNN,…>"` starts the next run (its own supervisor) when this one is `finished`,
  its branch cut from this run's branch tip on origin; a plan this launch parked is left behind (`SUPERVISOR: --then goes on
  without parked plan(s) …`; the next run skips a plan that depends on it); a stopped or refused run starts
  nothing and the supervisor says why (`SUPERVISOR: --then not started — …`). Several steps are separated by `;`, and a
  step of just `<NNN,…> [flags]` continues the same run on the same branch (no cut); the later steps ride on the next
  supervisor's own `--then`. A run marked `finished` that is launched again (new plans, or the ones it left) is relaunched
  and supervised like any other start (the old `finished` phase never ends that launch).
- **`orch-state.mjs stop` ends the run:** its supervisor, its runner and everything they started (builders, checks), then the
  status; a builder's uncommitted work stays in its folder. Only the run's own calls pass `--keep-processes`. A folder a
  killed run left never blocks the next run: its plan branch is freed when that run is not running.
- **A stopped run (stop by hand, `orch-state.mjs stop`, a death the supervisor gives up on, or a `running` status nothing
  carries that `watch` or the next supervisor start finds) is closed as `stopped`:** its evidence goes to the brain as a
  finished run's does, each clean builder folder is detached (its plan branch is free for a slot), a folder with
  uncommitted work is kept and named, and the stop summary and the run notes list every unanswered ask with its answer
  command. `node tools/kit-learn.mjs` reads a plan whose builder or gate took over twice the project's median as an issue
  of kind `slow`.
- **Lighter per-plan gate (C13).** `orchestrator.gateTests: "affected"` runs, in a plan's gate, only the tests of the files the
  plan changed; the run's final gate runs the full suite.
- The two limits are fixed in code, the way `BUILDER_IDLE_MIN` is; no setting. `supervisor.json` beside `status.json`
  holds its pid, every launch, the relaunches and the waits. Every stop stays in `status.json` `stops[]`
  (`{ at, reason, attempt }`); `stopReason` is the latest, and the report lists every stop under `## Stops`.

## Model calls

| Stage | Agent | Model | Folder | When |
| --- | --- | --- | --- | --- |
| `builder` | `orch-builder.md` | `models.build` (`models.judgment` when the plan changes or deviates from an invariant) | the plan's own folder | once per plan |
| `builder fix` | `orch-builder.md` | the same tier | the plan's own folder | after the first failure, with the findings |
| `judgment builder` | `orch-builder.md` | `models.judgment` | the plan's folder, reset to the base | after a second failure with a new reason |
| `tester` | `run-tester.md` | `orchestrator.testerModel` | a throwaway folder at the checked head | once, on the finished run; early for a plan others lean on (The run, step 4) |

One call per plan normally, plus one test per run. Every call is `claude -p --output-format json --system-prompt-file <agent
body> --setting-sources local --strict-mcp-config --disable-slash-commands --no-session-persistence --model <model>
--tools <agent tools> --allowedTools <…>`. The builder streams instead (`--output-format stream-json --verbose`, for
the live view): its last `result` event is read exactly as the JSON answer, and a rate limit is read only from that
result, stderr, `api_error_status` or a `rejected` rate_limit_event, never from tool output. The builder also gets `--settings` with only the main folder's `PreToolUse`
guard hooks; a hook's deny wins over `--allowedTools`. With no such hooks the run refuses to start: a builder never runs
unguarded. The tester gets the same hooks, its read tools and Bash, and is refused when its folder holds a
`.claude/settings.local.json`; its proof scripts run without the variables that hold keys or tokens.
`RUN_PLANS_CLAUDE` replaces `claude` (tests pass a fake).

A gate, a merge check and the final gate wait for a place in the PC-wide heavy-job lock when every place is held or the
PC has no room for one more (`HEAVY_LOCK: waiting — …` in the console log; `docs/agent/local-ci.md` → Heavy jobs on
this PC: counted places; 2 by default, `KIT_HEAVY_JOBS` to change).
The waiting plan stays in `gate`; builders and the tester never wait for it.

## Running beside a Planner session

- Start a run from the main folder on `main`, clean — never from a `wt-N` slot. Never edit a plan
  that is in a run.
- One run at a time per plan and per file: the preflight refuses a plan of a live run (status `running`, updated in
  the last two hours) or one whose scope overlaps it. After a crash, `orch-state.mjs stop --run <run> --reason "<why>"`.
- `free-merged-slots` leaves every slot a live run holds alone, and removes a merged run's merge folder
  (`<repo>-orch-merge-<run>`) once it is clean and its branch is merged (What cleans the disk, below); then it runs
  `worktree-clean.mjs`'s sweep.
- A plan that built in its own folder: when it merges, `orch-state.mjs release` removes that folder at once
  (`worktree-clean.mjs` rules; its branch must be in `origin/<run branch>`), so a long run holds only the folders of
  plans still building. The branch is kept; a folder it cannot remove is a line, never a stop.
- No agent deletes a folder itself: `node scripts/worktree-clean.mjs --path <folder>` (or `--sweep`) does, by the
  rules above, and prints why it kept one.
- **Cleanup: the script for each job.** Raw deletes and kills (`rm -r`, `Remove-Item -Recurse`, `taskkill`, `kill`,
  `git reset --hard`, `git worktree remove --force`) are refused by the deny list and the auto-mode classifier by
  design. Plain `git worktree remove` is no better on a run folder: on Windows with pnpm it unregisters the worktree
  and leaves `node_modules` and the rest on disk. Never retry one in another shell or another form; use the script.
  Probe specs and screenshots made while checking a run go to `e2e/tmp/` and `screens/`: the scripts treat untracked
  files there (and `e2e/screens/`, `e2e/.results/`, `test-results/`, `playwright-report/`, `dist/`) as scratch, not work:
  - a kit-made worktree folder: `node scripts/worktree-clean.mjs --path <folder>`; all of them:
    `node scripts/worktree-clean.mjs --sweep` (`--dry-run` first to see what it would do);
  - a slot's dev servers: `node scripts/slot-stop.mjs` in the slot; the main folder's servers that
    `slot-serve.mjs --main` started: `node scripts/slot-stop.mjs --main`;
  - orphaned dev watchers of this folder: `node scripts/orphan-sweep.mjs`;
  - slots whose branch merged, and a merged run's merge folder: `node scripts/free-merged-slots.mjs`;
  - a crashed or dead run (its slots go back): `node scripts/orch-state.mjs stop --run <run> --reason "<why>"`;
  - a half-done merge in the merge folder: `git merge --abort`, then `node scripts/orch-state.mjs clean --run <run>`
    says whether the folder is clean.
  A cleanup no script covers is the Human's: say what is left and where.
- To validate a run branch in an idle slot: `node scripts/slot-serve.mjs --ref <branch> --cards` there. `/orchestrate` does it
  itself at a run's end when a card needs the app, checks every card URL answers, and prints the cards unasked. It stops the
  other idle validating slots first (one with unanswered cards is asked about, never stopped); the Human's answer recorded
  with `decision-log.mjs cards … --slot <slot folder>` stops that slot, and `free-merged-slots.mjs` stops one whose branch merged.
- Folders of finished plans (`<repo>-orch-<run>-<NNN>`) that git no longer lists go with the sweep once their plan is merged
  on the run branch and no tracked file of the folder differs from the merged plan; a link inside a folder is removed as a link.
- A `merge it` the Human gave before the run branch's PR existed counts for that PR (it names no other branch and no merge ran
  since); the merge guard still needs green checks.
- The plan gate runs the plan's `[ui]` specs (`<NNN>-<n>.spec.*`) after seeding when `ui.seedCommand` and `ui.specCommand` are
  both set in the project config; a failing spec is a fix round. With either empty the gate is unchanged.
- With `ui.specCommand` set, the builder's task has a `UI_SPECS` line: serve an idle slot on the branch and run the plan's
  `[ui]` specs once before `built`. A new spec with no passing run in `checksRun` goes back to the same builder once
  (`[ui] spec not run`, not counted in maxFixRounds); after that the gate and the Human check it. `kit-checks` reports an
  added wait for network idle in a `[ui]` spec (`ui-spec-networkidle`).
- A second run beside a running one starts only with at least 4 GB of free memory (`node scripts/run-supervisor.mjs --free-mem`).

## What cleans the disk

`node scripts/free-merged-slots.mjs` (the Planner's pull, and the supervisor at a run's start and end) deletes, with no
question:

- **Merge folders of finished runs.** Not live, not locked, no uncommitted file, and the run branch is in
  `origin/main` or in another run branch on origin (a program's runs merge into the program's branch days
  before `main`). The local branch is kept; `git worktree add` rebuilds a folder.
- **Old build and test leftovers in the OS temp folder.** Only top-level folders or files whose name matches
  `cleanup.tempPatterns` (default `[]`: nothing; e.g. `["mongo-mem-*", "karma-*", "*.tmp", "*:ssr"]`, where
  `<name>:<entry>` matches a folder whose only entry is `<entry>`, such as a frontend build's random-named folder
  holding only `ssr/`) and in which nothing was written directly for `cleanup.tempMaxAgeHours` (default 24, 1–720).
  The summary line gives the count and the size; an entry a program holds is one `TEMP_SWEEP:` line.
- **Build caches of a slot.** The folders in `cleanup.slotCaches` (the default is in `kit.config.json`; `[]` = none):
  when the slot is detached after its branch merged, and in an idle slot once nothing was written in them for
  `cleanup.tempMaxAgeHours`; a held, validating or unmerged slot keeps its cache.

A link (junction, symlink) is never followed. The session-start call (`--no-fetch` alone) skips the temp folder: it
runs under a 10-second limit. Package stores and finished run branches are not cleaned.

## State rules

- **Git is the ledger.** A plan counts as merged only by the anchored subject
  `^Merge \S+ into orch/<run> \(plan NNN\)$` on the run branch; a relaunch rebuilds the done
  set from those subjects and never redoes a merged plan.
- `status.json` (`.claude/orchestrator-runs/<run>/status.json`) is written only by `orch-state.mjs`: per plan its state,
  round, tier, sha, reason, `checkedHead`, `calls[]`, flakes and the facts of the run (fix-round
  causes, escalations, the final gate's result) — they reach the run-log row and the brain.
- Every count in a message comes from `status.json` or an anchored git command run in the same turn.
- A database write the plan does not list is answered in the builder's worktree with `ESCALATE: db-write <command>`;
  the run asks the Human (kind `db-write`, Human-only) and only that plan waits.

## Merges

- Merging a plan into `orch/<run>` is the run's own step and is never asked, including a
  dependent plan that starts after the plan it depends on is merged into `orch/<run>`. The
  run calls git from the script, never through the Bash tool, so no permission rule touches it.
- The merge of `orch/<run>` into `main` is the Human's: the merge guard
  (`node scripts/lib/guard.mjs merge`, a Bash hook) lets `gh pr merge` run only when the Human's own latest
  chat message says `merge it` (or `merge <n>`, or the session said "merges pre-approved") and every check on the PR
  passed. Otherwise it refuses with one `MERGE_GUARD:` line and no dialog; what it cannot read (the transcript, gh, a
  PR with no checks) falls back to Claude Code's permission dialog. A push to `main` is not asked (the Planner pushes plan files there); `branch-guard.sh`
  and the pre-push hook limit what a push may carry.
- No plan's Execution Mode may pre-approve that merge.
- When the run branch needs `main` merged in (its pull request conflicts), after the run ended:
  `node scripts/orch-state.mjs merge-main --run <run>`. It merges in the merge folder with a named subject
  (`Merge origin/main into orch/<run>`, no `(plan NNN)`, so the merged-plan
  ledger does not count it) and pushes. The run writes a scope answer into both copies of a plan file, so plan files
  conflict: each takes `main`'s text with the run's ticks and Execution Notes lines put back; an
  append-only file keeps both sides' additions. Any other conflict aborts, names the files and leaves the run branch
  as it was: resolve those by hand in the merge folder, with the same subject.

## Never

- Merge into, push to or check out `main` from a run; the run branch reaches `main` only by a PR the session merges on the Human's `merge it`.
- Use a command on the deny list (`docs/agent/agent-roles.md`); the merge folder is kept clean with `git merge --abort`.
- Write the Human's uncommitted files, run unbounded background commands, or state a count it did not compute.

**Designs in a run** (`scripts/lib/mockups.mjs`, `docs/agent/mockups.md`). The Human approves the look with the plan, so a run
never waits for one:

- **Before the start:** the dry run lists every plan whose mockups are missing or not approved in one `MOCKUPS WAITING`
  question. The Human replies `designs ok`, or `run without mockups` (start with `--no-mockups`). Neither makes a plan `NOT READY`.
- **On the way:** the builder gets the approved mockups. A `design` question gets a fixed answer at once (the closest existing
  piece) and never counts toward a park. A plan added or relaunched after the start is not asked about.
- **At the merge of each plan** a script lists every page, template or stylesheet the plan changed that no approved mockup
  covers, one card per page (`[no-mockup]`), whatever the builder said about it.
- **At the end** each one is a card. `node scripts/orch-state.mjs designs --run <run>` lists them and records the answers;
  the merge guard holds the run's pull request while one has no `ok`, unless the Human replies `merge it without the cards`.

## The report

Merged, parked and why; the builders' decisions numbered `D1…Dn` under `## Decisions` (the ones to look at
first on top, `docs/agent/decision-review.md`); `## Run notes`; the
models each call ran on; `## Flaky checks` when there are any; one validation list of what only the Human can do —
the `[ui]` cards per page with their screenshots, plan drift, every `[human]` item of the merged plans the tester did not close and a decision
per parked plan; and the PowerShell lines that open the pull request of the run branch.

Product defaults in a run: before the first builder, the dry run and the start print for each plan
`defaults: proposed <id> triggered — answer: default yes <id> | default no <id>` for a `proposed` default the plan
triggers and its `## Defaults` does not answer (shown, not a refusal: a proposed default changes no check), so every
question comes before the build and none mid-run. After the run, two or more builder `behaviour:` decisions that match
the same trigger give one `make this a default? <rule> (trigger: <word>) — reply: default yes run-<word>` line in the
run notes, for later plans only; `/orchestrate` step 4 shows it and the reply goes through
`.claude/skills/product-defaults/SKILL.md`.
