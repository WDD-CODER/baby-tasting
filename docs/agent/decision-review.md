# Decisions made without the Human

> Load when: an agent makes a choice the plan does not settle, a run or `/ship` shows its decisions, or the Human answers
> cards. Hard rule in `AGENTS.md`.

The checkers judge code against the plan. Nobody judges a product choice nobody asked for (a "save changes?" dialog, an
automatic action), so every such choice is written down with the way back, and shown once. Nothing is graded.

## What an agent logs

A Worker writes `- decision: <entry>` in the plan's `## Execution Notes`; a run's agent returns it in `decisions`.

- `behaviour: <the choice> — reverse: <how>`: a behaviour the plan does not describe (on edit, leave, cancel, error; a new
  dialog, a confirmation, an automatic action) gets the **simplest option**: nothing extra.
- `removes: <what users lose> — reverse: <how>`: removing or narrowing something users have that the plan does not name (a
  key handler, an input mode, a field, a screen, a shortcut). If the plan cannot be done without it: stop and ask (`ESCALATE`).
- `seen: <file:line, or page and steps> — <what is wrong>`: a defect outside the job. **Not fixed.** `/plan` reads these
  back from the run reports and plans for the files a new plan touches.

In a run they get ids `D<n>` in `status.json` (a reworded repeat goes under the first as `also:`), and the report lists
all of them, first those that remove something or touch sign-in, permissions, data shape, money or security.

## What the Human sees

`node scripts/decision-log.mjs list --run <run>` (end of a run) or `list --plan <plan file>` (`/ship`) prints one numbered
list, at most 15: what the run decided on its own (`S<n>`, with its undo line), then the decisions to look at first.

- It is shown **once** and never blocks: the next step goes on at once, and no reply means nothing.
- A number with a few words (`3 use formatMoney`) → make that change now, before the merge, with the item's undo or reverse line.
- An `ok` that covers items marked `[layout:<family>:<breakpoint>]` → `node scripts/decision-log.mjs
  note --layout --run <run> --ids <S…> --dir <merge folder> --status <main folder>/.claude/orchestrator-runs/<run>/status.json`
  writes those lines into the registry on the run branch (never on `main`: refused); commit them there.
- A wrong item marked `[design:<family>]` → also `decision-log.mjs note --design --family <family> --text "<their words>"`.
- A wish meant to hold beyond this spot is a remark (`.claude/skills/product-defaults/SKILL.md`); the second one offers a default.
- A mistake that will come back → a gotcha (`docs/brain/gotchas.md`); true for every project → `/kit-feedback`.

## Card answers

`node scripts/decision-log.mjs cards --plan <plan file> --reply "ok: 1 2 · failed: 3 <what went wrong> · skipped: 4"`
(`--run <run>` in a run, `--slot <folder>` stops the slot that served them) keeps one row per card
(`card-outcomes.jsonl` in `docs/brain/`). The run's scorecard reads it: a `failed:` card is a fault the tester missed.
In a run, add `--dir <merge folder>`, then `orch-state.mjs brain-commit --run <run>`: the rows travel with the run branch,
never as a commit on `main`.
