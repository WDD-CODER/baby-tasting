# Plan XXX — [Feature Name]

Status: draft | active | done
Depends-on: none | NNN, MMM — the plans that must be merged before this one starts (`scope-check --deps` flags a plan without this line; `take-plan` refuses while one is not merged; `plan-order` computes the run order from it)
Caused-by: NNN | unknown — only on a plan that fixes a bug, QA finding, failure or regression: the plan whose merge caused it (`scope-check --caused-by`; the run that merged it gets a Checker miss)
Snapshot: [origin/main SHA the plan was verified against — leave filled in if the author already set it; save-plan only fills this when empty, never overwrites]

## Problem Statement
[What problem does this solve for the user?]

## Goals & Success Criteria
**Primary:** [measurable outcome]

[The Done-when items: one bullet each, each starting with its tag — `scope-check --tags` checks them]
- [auto] [an exact check: a command and its expected output]
- [ui] [one page, one action, one quoted text or element a script asserts — the builder writes one short e2e test
  that saves a screenshot; a browser agent looks only if the test fails or none can be written]
- [human] [what only a person can judge: look and feel, a product decision]

## Execution Mode
- Parallel: yes | no — will this run alongside other active plans?
- Concurrent plans: [list, if parallel: yes]
- Isolated DB: no | yes — yes only when this plan migrates or reshapes data

## Read-Write Scope

Always allowed regardless of the list below: this plan file itself, its own
`.claude/sessions/**`, `.worktree-*`, and the append-only
hotspots (`src/styles.scss, src/app/app.routes.ts` — add to them, never rewrite or remove an existing entry without escalating).

```scope
[one glob per line, each a path from the repo root, prefer folder globs for code]
[and, when a step changes code that has tests elsewhere, one line that must name the test location itself — a tests
folder glob or a single test file; a test beside a scoped file (same folder or its __tests__/) needs no line, but
beyond that a code-folder glob does not cover the tests under it]
```

## Read Scope

Entire repo. Analysis and architectural suggestions are expected.

## Escalation Protocol

Thinking outside the box is expected; writing outside it requires explicit consent. If a
Worker needs a file outside the `## Read-Write Scope` above: STOP, tell the Human the file,
the exact change, and why it can't be done in-scope; offer `approved: <path>`; then
append the path to the scope block above and retry.

## Architecture Impact

One line per invariant in `docs/brain/invariants.md` whose `Touches` globs this plan's scope
reaches (`node scripts/scope-check.mjs --arch --plan=<this file>` lists what's missing). Pick
one form per line; a deviation or change needs the Human's explicit `approve arch change INV-n`
in chat first — never write `Arch-approved:` without it.

- INV-n: preserves — [how the rule still holds]
- INV-n: deviation until [plan/phase] — users lose: [plain words] — Arch-approved: Human YYYY-MM-DD
- INV-n: changes — ADR docs/brain/decisions/NNNN-[slug].md — Arch-approved: Human YYYY-MM-DD
- INV-none: preserves — [why no invariant is touched]

## Step 0 — Reality Check

Runs only when `scope-check.mjs --drift` reports `REALITY: drift`. Check the listed commits
by symbol (do not re-run the whole reality check from scratch) and print one line per commit:
`ok` or `conflict: <what>`. All `ok` → continue. STOP for a go only on a `conflict` (a symbol,
line or file this plan names was removed, renamed or rewritten).

## User Stories
- As a [user], I want [goal] so that [benefit]

## Functional Requirements

### Must Have (P0)
- [ ] [Specific, testable requirement]

### Should Have (P1)
- [ ] [Requirement]

### Nice to Have (P2)
- [ ] [Requirement]

## Reuse Check
<!-- One line per new shared piece (component, class, token, helper) the plan creates; read docs/brain/inventory.md first.
     Rungs: 1 use as is · 2 use with existing inputs · 3 extend the family · 4 new family (why: required).
     family: a ### heading of docs/brain/component-families.md, or none (rung 4 only).
     Nothing new: one line "- none — <why>". Checked by node scripts/scope-check.mjs --reuse --plan=<path>.
     Scope touches a component stylesheet or template: every row also ends "— uses: .c-input, --space-md" (the engine
     classes and tokens the UI uses), or "uses: none (<why>)". -->
- [new piece] — family: [family-id | none] — rung: [1-4] — why: [one line; required for rung 4] — uses: [.class, --token — UI plans only]

## Adopt Check
<!-- Only when the Reuse Check has a rung-4 row or the scope writes a package.json: one line per such capability,
     facts from node scripts/adopt-facts.mjs --pkg=<name>; procedure in docs/agent/adopt-check.md.
     verdict: adopt | wrap | build | skip (skip = domain logic, no search). At most 3 candidates (candidate + 2 considered).
     A GPL / AGPL / unknown licence on adopt or wrap also needs "license-ok: Human YYYY-MM-DD".
     Nothing triggers: one line "- none — why: <one line>". Checked by node scripts/scope-check.mjs --adopt --plan=<path>. -->
- [capability] — candidate: [package] — considered: [package, package] — verdict: [adopt | wrap | build] — license: [spdx] — why: [one line]
- [capability] — verdict: skip — why: [one line]

## Defaults
<!-- One line per `on` product default the plan triggers (docs/project/product-defaults.md); none triggered: leave empty.
     A `check: card` default also needs a [human] Done-when item with the contract's card text.
     Checked by node scripts/scope-check.mjs --defaults --plan=<path>. -->
- [default-id] — applies — how: [the piece the contract names]
- [default-id] — exception — why: [one line]

## UI/UX Notes
- [Layout expectations, Hebrew RTL text considerations]
- [Which keys are needed in `(not set)`]

## Mockups
<!-- When the scope changes a page, template or stylesheet: one row per new or changed page (docs/agent/mockups.md). A small
     variant of an existing piece, or no visible change: "- none — <what differs, in plain words>". Every control is named in
     "does:". Never write a "Mockups-approved:" line. Checked by node scripts/scope-check.mjs --mockups --plan=<path>. -->
- [id] — page: [page] — [new | change] — file: plans/mockups/[NNN]/[id].html — covers: [the files the builder may change for it] — does: [what each click does]

## Atomic Sub-tasks

These are the plan's milestones: a Worker does them in order and ticks each one after it is checked.

- [ ] A1: [plain title: what changes and why] — [details] — [target file(s)]
- [ ] A2: [plain title: what changes and why] — [details] — [target file(s)]

## Technical Considerations
- Dependencies: [existing services/components affected]
- New files needed: [list]
- Model changes: [any interface/type updates]
- Backend / API: [new or changed endpoints, server logic — or "none"]
- Auth and validation: [who may call it, what input is checked — or "none"]
- Security surface: [new inputs, secrets, permissions — or "none"]
- Data / migration: [schema or stored-data changes — or "none"]
- Project checks: [each check in `docs/project/plan-checks.md` that applies, when that file exists]

Every Atomic Sub-task names its files and is concrete enough for a Worker to run without asking (no "TBD",
"handle errors appropriately", "same as the other screen"). `/plan`'s Architect + PM review checks this.

## Out of Scope
[Explicitly list what is NOT included]

## Critical Questions
[One line per question the Human answers before work starts: `- Q: … A: …`. Offer choices, never an open
question. An unanswered one is `A: open`. `- none` when there are none.]

## Execution Notes
[Written while the plan runs: decisions, evidence (exact output lines), and review gaps the Human kept as is.]
