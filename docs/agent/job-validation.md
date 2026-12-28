# Job validation — when a task is "done"

> Load when: finishing any requested job, marking todos `[x]`, or the Human says `done` / `mark done` / `/done`.
> The hard rule is in `AGENTS.md`; this file is the procedure.

## Core rule

A job is **done** when every Done-when item is validated. Only the plan author tags an item; an agent never promotes one to `[auto]` or `[ui]` (tag syntax: `.claude/skills/save-plan/SKILL.md`, Plan Rules). No tag means `[human]`. A product default's card (`check: card`) comes from the contract's wording through the plan's `[human]` item; the Human never writes or requests it.

| Tag | Checked by | Evidence |
| --- | --- | --- |
| `[auto]` | the agent, one exact command | the command and its raw output / exit code |
| `[ui]` | one short end-to-end test per item (`commands.e2e`), then a browser agent only if that test fails or none can be written | the test's pass and its screenshot path |
| `[human]` | the Human: look and feel, product judgement, anything a script cannot decide | a validation word after the card |

**The one exception, in an unattended run (`/orchestrate`):** the run's tester tries `[human]` items itself. One it found working is closed by the evidence beside it in the run report and is no card. Every item it did not try, found broken or left to the owner stays the Human's; so do all of them when the tester could not run.

**What counts as the Human's validation:** `done`, `mark done`, `mark it`, `verified`, `approved`, `LGTM for this job`, `ok: <numbers>` (those cards only), `/done` with the list confirmed — given after the card was shown. **What does not:** `thanks`, `ok`, `cool`, an emoji, silence, another topic, green CI, the agent's own "I think we're finished", and `/ship` **Y** or `--yes` alone (consent to commit and push). `done Y` answers both.

---

## HOW TO VALIDATE checklist — the hand-off at the end of the work

- **Cards only when a human is needed.** Every item `[auto]` → the `VERIFIED BY AGENT` block; no cards, no servers. Skip both for planning, architecture or docs-only turns.
- **Cards when the work is finished**, never at plan start or at claim time, and never a question like "verify, or will you check?". Show them and wait for the reply **before** `/ship`, a PR or a merge.
- A brief of this session: its Done-when items are the first cards.

### When that moment is

| Situation | Where the cards appear | What `/ship` Phase 4 shows |
| --- | --- | --- |
| A Worker finishes a plan in a slot (also the last of several plans in one session) | The close-out (`/take-plan` step 5, Path B), **before** `/ship`, a PR or a merge | `VALIDATED BY HUMAN`, one line per card with the Human's reply word |
| Chat job, no ship | The `/done` close-out (Path B) | — |
| `/ship` right after the work, no close-out | The Phase 4 approval tree; the agent stops there | the cards, then wait for a validation word |
| The Human said "merges pre-approved" for this run | **After** the merge, in the final message | — the `[human]` items stay `[ ]` until the Human replies |

The Human checks while the app runs and the work is fresh, **not** while approving a commit. When the agent cannot point to the reply in this session, the cards are still open and `/ship` shows them first.

### Servers first (hard step)

Every page URL in the cards answers before the cards are shown. The agent starts the servers itself; the Human never asks for the ports:

1. In a `wt-N` slot: `node scripts/slot-serve.mjs` (off by default). Elsewhere: the project's own dev command.
2. Open each page URL. One does not answer → read the log tail, fix the start (missing packages, env file, port held), check again.
3. No check needs the app → no servers.

Slot servers stop at the merge. At most one validating test server stays up: `slot-serve.mjs --ref <branch>` stops the other idle ones first, and asks when one still has unanswered cards (served with `--cards`). `decision-log.mjs cards … --slot <slot folder>` stops the slot whose cards the Human just answered.

**Prepare the data the cards need.** The agent creates any record a check needs (the seed command, a script, the dev API) in the slot's own dev database and puts the real id in the URL. Never in shared or production data, never with real customer data.

### Format

Plain text for a terminal: no colors, emoji, tables, circled digits or box drawing. Places come in click order (a page that creates data another needs is first), numbers run on across places, checks outside the app go last under the name of their window.

- **Copy-ready.** Anything the Human must type, paste or run sits alone on its own line with nothing before or after it, so one triple-click selects exactly the value. Commands, paths, flags and numbers are English.
- **App-language text only as app data** (a name, a label, an on-screen message the app really holds), exactly as the app has it and alone on its own line: a terminal scrambles right-to-left text mixed with English.

```text
HOW TO VALIDATE - {N} checks on {P} places
Reply any time, page by page: ok: <numbers> | failed: <numbers> <what you saw> | done | not yet | verify
Open all pages (paste in PowerShell):
Start-Process "{url 1}"; Start-Process "{url 2}"
==========================================================

PAGE: Saved records
URL:  http://localhost:4200/records

[1] A new record shows up without a reload
    Before: {only when the check needs data the agent cannot prepare}
    Do:
      a) At the top right, click "New record"
      b) In the name field, paste:
         Test record 1
      c) Click "Save"
    Expect: "Test record 1" is the first row of the list
    Fail:   the list stays the same until you reload the page

[2] {plain title}                        (needs [1] done first)
    ...

==========================================================

PLACE: {exact window, e.g. the Claude window of Worker slot 2}

[3] A finished branch is not reused    (squash merge = GitHub folds the branch into one commit on main)
    Do:
      Paste:
         take plan 42
    Expect: a line ending
         was merged - starting fresh
```

The "Open all pages" lines hold every page URL of the PAGE blocks, real ids included, whenever the cards name a page. The Human is not on Windows → name the other shell in the label line (`open "<url>"` on macOS, `xdg-open "<url>"` on Linux).

### Card rules

- Written for someone who is not an engineer. The title says what is checked and proved in the user's words, never the commit subject or the plan's wording; a term of art is glossed once in brackets
- One check per card, under a minute; the happy path, and a card for each edge or failure rule the job introduced. A bug fix: the card triggers the broken scenario
- Do: steps a), b), c), one action each, naming the spot on the page and what to click. Never DevTools, source files or a command the Human must work out ("run the script")
- Expect is required and quotes on-screen text exactly. Fail only when failure is more than "Expect did not happen"
- Never ask the Human to stop slot servers: they stop by themselves at the merge
- Nothing to click (config, refactor, backend): one line instead of cards — what changed and why no check is needed

### Faster hand-off: answered page by page

The Human may answer in several messages, in any order. `done` validates every card still unanswered; `not yet` validates nothing more, and the agent asks what remains. After each reply the agent:

1. Records exactly the cards named: `ok:` for some never validates the others.
2. On `failed: 3 <what you saw>`, starts the fix at once, without waiting for the other pages; the words are the first clue. It runs its own `[auto]` / `[ui]` checks, then re-shows only that card, marked `(re-check: fixed)`.
3. Re-shows the same way any card already answered `ok:` on a page the fix touched, and names the pages a shared fix may affect.
4. Queues replies that arrive during a fix.

`verify` (only when the Human asks): the agent walks each card itself and prints `✓ [item] — [what was confirmed]` or `⚠ [item] — needs your check: [reason]` (real login, production, a physical action: never faked), then waits for `done`. The hand-off ends when every card is validated; only then `/ship`, a PR or a merge.

---

## Tier 1 — auto-verified

For `[auto]` items: an exact string, an exit code, a byte-identical diff, a build or test suite passing. While working, run only build, lint and the plan's own tests; run each `[auto]` command once, when the work is finished, and a failing one again only after its fix — never just to watch a slow suite again. Evidence is raw: the command, then its output or exit code, no paraphrase. An item that fails or cannot be verified falls back to `[human]` with a ⚠ and a reason.

```text
VERIFIED BY AGENT
- ✓ [auto] {item} — `{command}` → {output / exit code}
- ✓ [ui] {item} — `{test command}` → pass; screenshot `{path}`
- ⚠ [auto→human] {item} — {reason it could not be verified}
- ⚠ [ui→human] {item} — {why no script or browser could check it}
```

Mark the matching todos with `node scripts/todo-query.mjs mark --line N[,N…] --auto-verified`.

## Tier 1b — `[ui]`, checked by a script first, a browser only for failures

A `[ui]` item: **navigate** to one page, do **one action**, **assert** a quoted text or element, **save a screenshot**.

- **The builder writes one short end-to-end test per item** with `commands.e2e` (Playwright when the project has none), named after the item, and reports the card title, page URL, test command and screenshot path. **The gate runs those tests**; a pass is the evidence and never reaches a browser agent.
- **A browser agent looks only at the rest** (a failed test, an item no test can check). It gets the "pre-checked — skip" list and the known findings, and returns `pass`, `fail` or `plan-drift` per item.
- **Plan drift is not a bug.** "The plan says X, the app has Y" is reported apart, with no severity and no fix round; the Human updates the card or the plan.
- **Environment first.** The page's server answers, the QA login works, the backend answers from the page's origin; a blocked environment stops before the browser agent and costs no fix round.
- An item that stays unchecked falls back to `[human]`: the Human still gets its card.

---

## Path A — Formal ship (commit / push)

Order is hard (`.claude/commands/ship.md` Phase 4):

1. The approval tree shows one validation block: `VALIDATED BY HUMAN` with the unanswered cards beneath it, the cards when no close-out happened, or `VERIFIED BY AGENT` when every item is `[auto]`. Then the Human's **Y**.

   ```text
   VALIDATED BY HUMAN
     - ✓ [1] {card title} — "{reply word}" (this chat, {time or turn})
     - ⚠ [3] {card title} — not answered yet → its card is repeated below
   ```
2. Mark the matching todos and plan Atomic Sub-tasks `[x]`:
   - **Inside a `wt-N` slot:** the plan file's own sub-tasks only. `.claude/todo.md` is Planner-owned; `todo-query.mjs sync --merged` picks up the plan's checkboxes after the merge.
   - **Outside a slot:** `node scripts/todo-query.mjs open` (`--plan NNN` when known; never read `.claude/todo.md` in full), `mark --line N[,N…]` on the matches, the plan's sub-tasks the same way, then `node scripts/todo-archive.mjs`.
   - Only items that clearly match **this** job. Never skip with "Contractor does not mark." No match → `Todo: no matching open items — skipped`.
3. Stage them with the job (and the brain entry, if any): one commit, no second push just for checkboxes. Then push if asked.

**Validated after the merge (slot):** the Worker opens no branch or PR to tick boxes. It says "Tell the Planner: plan NNN validated (items …)"; the Planner marks them in `plans/NNN-*.plan.md` on `main` and runs `node scripts/todo-query.mjs sync --merged`.

## Path B — Chat / small job, and `/done`

| Case | What the agent does |
| --- | --- |
| **All `[auto]`, all pass** | Prints `VERIFIED BY AGENT`, marks the matching todos with `--auto-verified`, and finishes without a wait. |
| **Any `[human]` or untagged item, or no plan** | "Servers first", then one block that ends the turn: `VERIFIED BY AGENT` (the `[auto]` items), HOW TO VALIDATE with cards for **only** the rest, then JOB DONE. Waits. |

```text
JOB DONE — awaiting your validation
Matched todos (still [ ]):
  - {plan / id / short text}, or: (none in .claude/todo.md / plan — chat-only job)
Reply: ok: <numbers>  |  failed: <numbers>  |  done  |  not yet  |  verify  |  edit list
```

Never JOB DONE without HOW TO VALIDATE above it (the one-line form when nothing is user-visible). On a validation word: mark as in Path A step 2; with a commit in this turn, stage the marks in it, else say `Todo: marked [x] (uncommitted — include in next commit)`. `edit list` → revise the matches and show the block again. The other replies: "Faster hand-off".

---

## Plan file sync (mid-flight)

Work the parent plan does not have (review fallout, an extra stage, scope the Human added): **before** doing it, append a `[ ]` item to the plan's Atomic Sub-tasks — never only in chat or a brief. A Worker writes the plan file **only**; the Planner on `main` mirrors it into `.claude/todo.md` under that plan. On validation mark `[x]` in the same places.

## Todo archive volumes

`node scripts/todo-archive.mjs` (`/ship` and `/done` run it; never by hand) moves fully-`[x]` plan sections out of `.claude/todo.md` into `.claude/todo-archive/NNN.md` (max 300 lines per volume) and skips sections with `(deferred)`, `(skipped)` or `[~]`. Keep `.claude/todo.md` open work only, with no Plan Index table. Name checks scan the last two volumes; never load the full archive.
