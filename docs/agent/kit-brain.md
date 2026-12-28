# The kit brain

Every run sends its facts to a private document store (a hosted database cluster) that only the kit owner reads. No model is called, no step is asked
of the Human, and the project needs no access to the kit repository. A machine that is offline or not set up loses
nothing: the documents wait in a local queue and go out with the next send.

## What goes where

| Where | What | Who can see it |
| --- | --- | --- |
| The project's own files (`docs/brain/` and each run's `status.json`) | The project's rules, run log, card answers | The project |
| The kit brain (one dedicated free cluster at a hosted database provider) | Run facts of every project: runs, plans, events, the Planner's by-hand toil, lessons on their way to the kit | The kit owner only |
| The kit repository (public) | Decisions: plans, kit-owned lessons, fixtures | Everyone |

Evidence with product detail never goes to the kit repository. Projects insert into the brain; they receive the kit through
`kit-sync` as before.

## Commands

All are `node scripts/brain.mjs <command>`; `send` always exits 0 (a failure queues the documents).

| Command | What it does |
| --- | --- |
| `digest --run <name>` | Prints the documents of a run as JSON lines; sends nothing |
| `send --run <name>` | Runs, plans and events of a run. `finish` runs it after the report is written |
| `send --toil --run <name>` | The Planner's by-hand lines of `.claude/sessions/toil-<run>.json` (at most 8) |
| `send --lesson-file <file>` | One lesson `{ role, title, text, why }` for the kit. `kit-feedback.mjs` runs it when `KIT_BRAIN_URI` is set |
| `send --ship <record.json>` | A solo `/ship`'s record (`ship-prep.mjs --record solo` runs it): lane, wall minutes, gate seconds, review minutes, tokens (`null` without a transcript, never 0) |
| `backfill [--root <project>] [--dry-run]` | Every past run of the project once (its `calls.csv` costs too, as `planStages`). Prints `BACKFILL: <runs> runs, <rows> plan rows` first; idempotent by `_id` |
| `setup [--dry-run]` | Installs the driver into `<home>/.kit-brain` (no project folder is touched) |
| `check` | Connects with `KIT_BRAIN_URI`, inserts one `setup-check` event, tries one read |
| `queue` | Lists the documents still waiting |

One line per send: `BRAIN: sent 14, queue drained 0` or `BRAIN: queued 14 (<first line of the error>)`. Without
`KIT_BRAIN_URI` the line is `BRAIN: queued <n> (KIT_BRAIN_URI not set)`. A send that has not finished after 10 s is queued;
`finish` kills it after 15 s. Nothing here can change a run's exit code or its report.

The kit side reads with `node tools/brain-query.mjs runs | events | trend --by kitVersion|project` (kit repository only,
never rendered into a project; it needs `KIT_BRAIN_READER_URI`).

## Schema

Database `kitbrain`. Every document has `schema: 1`, `project` (`brain.projectId`, default `project.repoName`), `run`,
`machine` (first 8 hex of the host name's SHA-256), `kitVersion` and `kitCommit` (from `.kit/install.json`). The `_id` is
`<project>:<run>:<kind>:<key>`, built from the run's own facts and never from the clock, so a second send of the same run
changes nothing (`E11000` = already there, counted as sent).

| Collection | One document per | Key fields |
| --- | --- | --- |
| `runs` | run | `startedAt`, `finishedAt`, `minutes`, `finalGate`, `counts` (plans, merged, parked, skipped, fixRounds, flakes, decisions, notes), `tokens`, `tokensNote` |
| `plans` | plan in the run | `state`, `round`, `tier`, `reason`, `signature`, `models` per role, `attempts`, `flakes`, `minutes` per phase |
| `events` | problem | `kind`, `plan`, `signature`, `text` (redacted, 300 characters), `at` |
| `toil` | by-hand line | `step`, `minutes`, `script` (yes/no: could a script do it) |
| `lessonsIn` | lesson | `role`, `title`, `text`, `why` |
| `planStages` | plan in the run, plus one run row (`kind` `plan` or `run`; `_id` `…:planStages:<NNN>` or `…:planStages:run`) | `stages` (builder, builder fix, judgment builder, tester, gates, final gate, merge check: calls, seconds, input, output), `tokensIn`, `tokensOut`, `seconds`, `fixRounds`, `escalated`, `parkedReason`, `parkClass` (`plan` or `infra`), `firstPass`, `selfDecided`, `models`; the run row: the final gate, `stops` with their class, `wallMinutes` |
| `solo` | `/ship` of a branch (`_id` `<project>:ship-<NNN>:solo:-`) | `lane`, `wallMinutes`, `gateSeconds`, `reviewMinutes`, `tokens` (`null` when not measured) |

`minutes` per phase come from `plans[].history[].at`: readiness (`queued`), building (`building`, `fixing`), gate, checks
(`checking`), merge (`merging`); `envPaused` is `env-paused`. The workflow records no state for the `[ui]` check or the final
gate, so `ui` and `finalGate` are `null`, as is any phase with no timestamps.

**Per-plan stage costs (planStages).** `scripts/lib/run-measure.mjs` reads a run folder's `calls.csv` and `status.json`
(`measureRun`) with no model call; `finish` sends the rows with the run's other facts and `backfill` sends them for every
past run. Input tokens are logged with the cache reads and cache creation included (`inputField: input_tokens_incl_cache`).
A park or stop is `infra` when the PC caused it (a folder locked by `EPERM` or `EBUSY`, git that could not start, a folder
that is no longer a worktree, low memory, a rate limit, a program not found) and `plan` otherwise; the trend leaves `infra`
parks out of fix rounds and the first-round pass rate. Kit side: `node tools/kit-learn.mjs trend --per-plan` prints one line
per kit version (tokens per merged plan, minutes per merged plan, gate minutes per plan, fix rounds per plan, stops per plan,
first-round pass rate, infra parks; solo `/ship` records on their own `solo` line) and `node tools/kit-learn.mjs scorecard`
writes the kit repository's scorecard (`scorecard.md`) from the same rows.

**Event kinds:** `park`, `timeout`, `env-fail`, `flake`, `runner-retry`, `model-fallback`, `main-check-dropped`, `stuck`,
`final-gate-fail`.

**Signature.** The text of a problem with what changes between runs taken out, so the same failure in two runs or two
projects matches: secrets and code cut first, then lower-case; quoted strings, ISO times, dates, hex ids of 7+ characters,
`wt-<n>`, absolute paths (and the project root) and numbers become `<s> <t> <d> <h> <slot> <p> <n>`; spaces collapse; at
most 120 characters. A path is `<p>` whether it is absolute or relative (two slashes or a file extension); the script a command runs
(`node` followed by a script path) stays, because it names what failed.

**Tokens.** Read from the transcripts Claude Code keeps of a Workflow's agents
(`~/.claude/projects/<project>/<session>/subagents/workflows/wf_<id>/agent-*.jsonl` and `.meta.json`): the assistant lines carry
`message.usage` and `message.id` (a message id counts once). A workflow folder belongs to the run when its newest agent file
was written between `startedAt` and a minute after `finishedAt`. The totals are kept twice:

- `byPhase`: per `workflowPhase` (`Start`, `Readiness`, `Build`, `Report` in a run of the old workflow runtime, whose
  transcripts can still be read; `run-plans.mjs` records its calls in `calls.csv` instead).
- `byRole`: per role. The role is the meta file's `agentType` (`orch-builder`, the finders, `orch-verify`, …); an agent with no `agentType`, or the generic `workflow-subagent`, falls back to
  `phase:<Phase>`. The free-text `description` is never read.

**Phases that mix roles.** Every phase of that runtime held more than one role (`Build` held the builder, the gate, the
three finders, the verifier, security, `[ui]` and the merge agents). A phase total with `mixedRoles: true` is the sum of those roles and is never split by a guess; read
`byRole` for the split. The transcript format is not an official contract: any shape the reader does not know gives
`tokens: null` and a `tokensNote`, and never fails `finish`.

## Kit side — `/kit-learn`

Kit repository only: `tools/kit-learn.mjs`, `tools/kit-lessons.mjs` and the `/kit-learn` command file are never
installed into a project. In a kit session the Human types `/kit-learn`; no explaining by text.

**The ledger.** `collect` (a script, no model) reads the evidence of runs it has not counted yet and keeps one **issue** per
problem in the collection `issues` of the same database, upserted by `signature`: `kind`, `seenRuns`, `seenProjects`,
`firstSeen`, `lastSeen`, `lastKitVersion`, `minutesLost`, `status`, `history`, `linkedPlan`, `fixCommit`. A run counts once per
issue. `minutesLost` is the minutes of each plan the problem parked (building, gate, checks, merge), once per run, plus the
waiting time of plans skipped because of it, plus by-hand minutes the Planner linked to the signature. By-hand work a script
could do (`toil.script: yes`) seen in 2+ runs, and `lessonsIn` from several projects (one issue per cause key a lesson
travelled with — `kit-feedback.mjs --cause-key`, offered as a card once 2 projects sent it; without a key, the same words
grouped at 0.6 overlap), become issues of kind `toil` and `lesson`. No document carries a send time (ids come from the run's facts), so the
cursor (collection `cursor`, id `collect`) is the set of run keys already counted; it moves only after every other write
succeeded.

| Status | Meaning | Becomes |
| --- | --- | --- |
| `open` | seen, no decision yet (`new` in the table on the collect that created it) | `planned`, `dismissed` |
| `planned` | a plan, an amendment, a lesson or an enforcement is in progress | `fixed`, `regressed` |
| `fixed` | the linked plan merged (`fixCommit` = its merge commit on `origin/main`) and 5 runs on kits containing it brought no event with the signature | `regressed` |
| `regressed` | an event came from a run whose `kitCommit` has `fixCommit` as an ancestor (`git merge-base --is-ancestor`); a run on an older kit does not count | `planned` |
| `dismissed` | the Human said no; hidden until `seenRuns` grew by 2 since the dismissal, then `open` again with `reopened:` | `open` |

**Ranking.** `priority = minutesLost × (1 + ln(runs)) × (projects ≥ 2 ? 1.5 : 1)`. The table lists regressed issues first, then
open ones by priority (an issue the Human answered `later` goes below them for 14 days), then planned and fixed. The `CARDS:`
line names at most 5 open or regressed ones. A card shown and not answered in 14 days is recorded `expired` and is a card
again only after new evidence.

**Cards and the reply.** The session reads the kit code the evidence points at and writes one card per id (`file:symbol`
cause, what should have caught it, options, one recommendation, the guard test). The Human answers once:

| Token | Does |
| --- | --- |
| `ok` | accepts every card's recommendation (`.kit-learn/cards.json`); a named card overrides: `ok · I3 dismiss …` |
| `I<n> plan` | `/plan` with `Source: brain issue I<n>`; the next `collect` links the plan by that line |
| `I<n> amend <NNN>` | the open plan gets the sub-tasks and the `Source:` line |
| `I<n> lesson <role>` | one kit lesson via `tools/kit-lessons.mjs add` (on a `retire` card: retire that lesson) |
| `I<n> enforce` | `/plan` for the check that makes a lesson unnecessary |
| `I<n> dismiss <why>` | status `dismissed`, the reason kept; a rejected idea stays rejected |
| `I<n> later` | stays `open`, ranked below new items for 14 days |

`apply` writes a `proposals` row per card (`issue, action, text, createdAt, decision, decidedAt, autonomyLevel: 0`) and refuses
an unknown token with this list. A plan from a brain issue carries a test that reproduces the problem:
`node tools/kit-learn.mjs plan-check <plan>` exits 1 without a sub-task naming a path under `tools/test/` or
`tools/fixtures/` (the `/plan` review runs it in the kit), and `apply` refuses `planned` for an amended plan that carries the issue and fails it.

**Kit lessons.** Lessons true for every project live in the kit: `docs/agent/kit-lessons/<role>.md`
(managed, installed into every project), one file per role, lines
`- K<n>: <lesson> — scope <globs | stage X | -> — signal <cause key> — added <date> — why: <reason> (issue <id>, since v<x.y.z>)`,
at most 1,600 characters of always-read lines (scope `-`; `LESSON_CAP` past it), and a `## Retired` section (rules: `scripts/lib/lesson-rules.mjs`). `tools/kit-lessons.mjs add | update | retire | restore | check` applies every change by id and never rewrites another line; a model
only proposes the text. A line is retired only for a positive reason (`enforced:<path>` or `gone:<why>`), and a line whose text
or reason names auth, security, secrets or data loss (`safety`) only with `--human`. A role gets as `LESSONS`
only the always-read ones and the scoped ones whose globs meet the plan's Read-Write Scope (`orch-state.mjs context`
answers `kitLessons`); `/plan`'s review reads `planner.md`.
`kit-learn.mjs lessons` prints per kit lesson its exposures (runs where the role ran on a kit that had it) and the recurrences of
its issue's signature, then lesson proposals (`propose …`: a cause key seen 3 times in at least 2 runs;
an infra park never) and `retire? <id> exposures 20 signal before x/20 after y/20` lines; both become cards. 2+ recurrences is `drift → enforce` (a card next time: a repeat of a covered error means the rule does
not work, so it is enforced in code); a lesson whose issue is `fixed` with a fixture and did not recur in 20 exposures is
`retire? enforced by <fixture>`. It never retires by itself.

**Protected paths.** A card's recommendation may name these only as `human-only` (the proposal gets `protected: true`, and no
later automation touches it): `tools/agent-eval.mjs`, `tools/lib/agent-eval/**`, `tools/test/**` assertions on existing
behaviour, `core/scripts/lib/brain-doc.mjs` (signatures, minutes), `tools/lib/kit-learn/**`, `tools/leak-check.mjs`,
`core/scripts/pre-commit-secret-scan.mjs`. A learning loop that can edit its own graders learns to pass them.

**Never automated here:** drafting or merging a plan without the Human's reply, retiring a lesson, an edit to a protected path,
the database role below. `kit-learn.mjs trend [--line]` shows whether the kit gets better per kit version: minutes lost to kit
problems per run, parked per run, fix rounds per plan, decisions per plan, and (when known) round trips
per run and tokens per plan.

### Scheduled loop

Kit repository only. Three Windows scheduled tasks run the loop with no command typed; `kit-learn.config.json` (kit root,
committed) holds the switch and the limits, and `.kit-learn/local.json` (gitignored) names the project folders on this PC
(`{ "projects": ["<folder>", …] }`) whose runs count as active.

| Task | When | What | Model call |
| --- | --- | --- | --- |
| `node tools/kit-learn.mjs nightly` | daily 03:10 | collect, the per-plan rows, lesson proposals and retire counts, the brain queue drain, expired cards | none |
| `node tools/kit-learn.mjs weekly` | Sunday 04:10 | only on new evidence: one session turns at most 5 ranked issues into cards, then one phone message | one capped session |
| `node tools/kit-learn.mjs monthly` | day 1 05:10 | retire proposals and the six per-plan numbers, the month just ended against the one before | none |

- **Never in the way.** `nightly` and `weekly` skip (exit 0, one status line) when free memory is under `minFreeGb`, when
  a run is active (a `supervisor.json` in phase `supervising` with a live pid, a `status.json` in phase `running`, in the
  kit or a `local.json` project) or when the PC-wide heavy lock is held. They only read: nothing signals, stops or restarts
  a session or a run. Each task runs hidden (S4U logon), only on AC power, with a time limit; a missed time is skipped,
  never caught up.
- **Pause:** `"paused": true` in `kit-learn.config.json` — every mode then writes `KIT_LEARN: paused` and does nothing else.
- **Secrets:** a task starts with an empty environment, so the modes read `KIT_BRAIN_READER_URI`, `KIT_BRAIN_URI` and
  `ORCH_PUSH_URL` from the kit's `.env` by name (`tools/lib/kit-learn/env.mjs`); a value is never printed. No reader →
  `KIT_LEARN: failed no brain reader`, exit 1.
- **The weekly session:** `claude -p` with the config's `model` (Sonnet), read-only tools (`Read Grep Glob`), a
  `budgetTokens` budget (300,000) and a `weeklyMinutes` time limit; past either it is stopped and the status says
  `KIT_LEARN: weekly stopped at budget` or `… at time limit` (exit 3). Issues seen only in test projects (`ignoreProjects`:
  the validation and e2e scratch apps) are dropped before ranking. Each card has a problem with its numbers, a ready
  draft, the signal it should move, the cost of doing nothing and a recommendation; `.kit-learn/cards.json` numbers them.
- **One message, one reply.** The phone message (≤ 600 characters): `Kit week 49: tok/plan 3.1M (-8%) · min/plan 24 ·
  fix/plan 0.35 · 4 cards: 1 … — reply in a kit session: kit-learn apply`. The next kit session's first message shows the
  same line from `.kit-learn/status.txt`. Reply in `/kit-learn` with `1 yes · 2 later · 3 no <why>` (`yes` = the card's
  recommendation, `no` = dismiss with those words); `apply` records decisions only, it never merges or pushes. A card
  unanswered for 14 days is expired (`expired: <n>` on the night's line) and never shown again without new evidence.
- **Register** (the Human, on the PC — it changes the machine): `powershell -File kit-learn-schedule.ps1 -PrintOnly`
  shows the three tasks; `-Register` registers them, `-Status` shows their state and the status lines, `-Unregister`
  removes them. `node tools/kit-learn.mjs schedule --print` prints the same definitions.

## Setup

Done once by the Human (the kit never does it, and never writes an environment variable on a machine).

1. **Cluster.** At the hosted database provider create one dedicated free cluster (the document database the driver
   speaks to; the kit's own choice is a free-tier cluster, one per provider project).
2. **Role.** Create a custom database role `brainInsert` with the `INSERT` privilege on the collections `runs`, `plans`,
   `events`, `toil`, `lessonsIn`, `planStages` and `solo` of database `kitbrain`. (Custom roles
   are created in the provider's web UI; a free cluster has no `createRole`.) A kit version that adds a collection says so in
   its CHANGELOG; until the role has it, `send` keeps those documents queued and names the collection.
3. **Users.** One writer user per machine, `kit-brain-writer-<pc>`, with only the `brainInsert` role and a long random
   password (a leaked writer password can add documents, not read or delete them; one machine's user can be revoked alone).
   One reader user, `kit-brain-reader`, with `read` on `kitbrain`.
4. **Network.** Add the IP access entry `0.0.0.0/0` (machine addresses change); least privilege is what protects the store.
5. **Indexes.** With a temporary admin user, once: `events` on `{ signature: 1 }` and `{ kind: 1, at: 1 }`, `runs` on
   `{ kitVersion: 1 }`, `plans` on `{ run: 1 }`. An insert-only user cannot create indexes,
   and the ids are deterministic, so nothing else is needed. Delete the temporary user afterwards.
6. **Environment variables**, in PowerShell, on each machine (the reader string only on machines that run kit sessions):

   ```powershell
   [Environment]::SetEnvironmentVariable("KIT_BRAIN_URI", "<writer connection string>", "User")
   [Environment]::SetEnvironmentVariable("KIT_BRAIN_READER_URI", "<reader connection string>", "User")
   ```

7. **Driver and check**, in a project: `node scripts/brain.mjs setup`, then `node scripts/brain.mjs check`. `BRAIN: ok —
   reachable, insert allowed, read denied` is the answer you want; `BRAIN: WARN — this user can read` means the writer has
   more rights than it should. Then `node scripts/brain.mjs backfill` sends the past runs.
8. **The kit's own collections** (for `/kit-learn`; the kit side only, and the agents never do this step). In the provider's web
   UI create a custom role `brainKit` with `FIND` on all collections of database `kitbrain` and `INSERT` and `UPDATE` on
   `issues`, `proposals`, `autonomy` and `cursor`, and grant it to `kit-brain-reader` (no writer user gets it, and nobody gets
   `REMOVE`). Until then `node tools/kit-learn.mjs collect` reads but its first write fails and the cursor stays where it was.

The connection string is never a config value: `brain.*` in `kit.config.json` takes only `projectId` and `enabled`, and
install and sync refuse a value that looks like a connection string.

## Limits

- The free cluster holds 0.5 GB and throttles at about 100 operations per second. A run is ~2–4 KB, a plan ~1 KB: a
  thousand runs of five plans is under 10 MB. A run writes one `insertMany` per collection.
- A cluster with no connection for 30 days is paused. A run or the nightly job keeps it awake.
- The provider's HTTP data API is gone; a driver is required. It lives per machine in `<home>/.kit-brain/node_modules`, not in a
  project, so `brain.mjs` stays Node built-ins only when the brain is off.

## Privacy

- Every string field is redacted before it is queued or sent: the pre-commit secret patterns (API keys, bearer tokens,
  private keys, database strings with a password) become `[redacted:<pattern>]`, and a code fence or diff hunk in a note is
  cut to its first line plus `[code cut]`. Signatures are computed from the redacted text.
- No code, no file contents and no transcript text leave the machine: only the run's facts and the token counts.
- The kit repository stays public; this store is the only place run evidence lives outside the project.
- Under `node --test`, `brain.mjs send` does nothing unless the test names its own `KIT_BRAIN_HOME` or a stub driver.
  Even then nothing reaches a real store: without a stub driver the send never loads the driver from a brain home outside
  the OS temp folder, and the documents wait in the test's temporary queue with `BRAIN: queued <n> (test run: not sent)`
  (a `KIT_BRAIN_URI` in the developer's environment included).
