---
description: Review a Worker's branch against its plan with the checker pipeline — three finders, a verifier that drops only refuted findings, and the plan's checks. Report only — never silently fix.
---

# /review-it — Reviewer Protocol (baby-tasting)

You are the Reviewer. Follow CLAUDE.md. Report findings; never silently fix; never commit. The pipeline and the
result schema are in `docs/agent/agent-roles.md`.

## Steps

1. **Target** — The branch under review (`<branch>` below) is the one the Human names (`/review-it feat/NNN-<slug>`),
   else the current branch. `git fetch origin`, then `<ref>` is `origin/<branch>` when that exists, else the local
   `<branch>`; neither exists → tell the Human the branch is not found and STOP. Its plan is `plans/NNN-*.plan.md`
   from the branch name (`feat/NNN-<slug>`, `fix/NNN-<slug>`); no plan number → ask the Human for the plan path and
   STOP. Read the plan. The diff under review is `git diff origin/main...<ref>` — never `...HEAD` when
   the Human named a branch other than the current one; when it is empty, STOP and tell the Human there is nothing
   to review.
   **Review folder:** `<branch>` is the current branch → this folder. Otherwise the commands below must see that
   branch, not this folder's: check it out read-only in a temporary folder,
   `node scripts/worktree-clean.mjs add review-<NNN> --detach <ref>` (prints `WORKTREE_ADD: <folder>`), run every
   command of steps 2–3 there (finders get that folder and `<ref>` as the branch), and as the last step — after the
   verdict, and also when you STOP after the folder exists — `node scripts/worktree-clean.mjs remove <folder>`. Never
   delete the folder any other way, and never switch this folder's branch for a review.

2. **Commands (by code, no runner agent):** run `node scripts/ship-prep.mjs --gate --lane REGULAR` (build, lint, tests,
   ledger and override check, one `GATE: <cmd> → exit <n>` line each; at `/ship` Phase 1 already ran it — reuse its
   output), then inline the checks below: the architecture check and the log query (when set) — both exit 0 while
   printing what the review needs, so read their whole output — and the plan's own check commands (its `[auto]`
   Done-when commands; none named → the gate's lint line). Their output and exit codes are the evidence; the judgment
   on it stays here.
   - **Architecture**: `node scripts/scope-check.mjs --arch --diff=origin/main` — copy every
     `ARCH: warn …` line into Findings (an invariant from `docs/brain/invariants.md` touched with no
     `## Architecture Impact` entry, or a "Human decision" note naming no INV-n / ADR). Any warn → ESCALATE TO
     ARCHITECT (the Planner, in the main folder).
   - **Checks**: each plan check command with its exit code. A failure is reported as it is; the finders do not
     look for what these commands catch.

   **Lessons** — `node "<main folder>/scripts/orch-state.mjs" context` (the main folder is the parent of
   `git rev-parse --path-format=absolute --git-common-dir`; its copy, so a branch under review cannot edit what its
   checkers read). A role with lines in `kitLessons` gets them as `LESSONS`; most have none.

3. **Finders, in parallel** — start `orch-check-plan`, `orch-check-bugs` and `orch-check-rules`
   (`.claude/agents/`) in one message, each with `PLAN:` the plan's review copy, the branch `<ref>`, the review folder, the base
   `origin/main`, and its `LESSONS` (above). They run on the `review` tier (`sonnet`, never Haiku — their agent files
   pin it); never pass a cheaper `model` to these calls.
   **The review copy** — the checkers never read the builder's own account of its work: run
   `node "<main folder>/scripts/orch-state.mjs" plan-info --run review --plan <NNN> --no-notes` and pass its
   `reviewPath` (the plan without its `## Execution Notes`, under the main folder) as `PLAN:` to every finder and to the
   verifier — never the plan file itself.
   When the diff touches auth, guards, interceptors, secrets handling or `server/middleware`, start
   `orch-security` too, with the changed files on those paths. Without sub-agents, read
   the diff once per lens (plan, bugs, rules) inline, and write the candidates in the same shape.

4. **Verifier** — only when a finder reported a `blocker` or `major`; without one, skip it, list the minor candidates as `not verified`
   and go on. Hand every candidate (with its `id`), and the same `PLAN:` review copy, to `orch-verify`. It drops a candidate only with a concrete
   refutation (`file:line` or a command result) and gives each kept one a confidence 0–100.

5. **Filter** — report a finding only when it is kept with confidence ≥ 80 (a `not verified` minor never blocks), cites a line the diff changed, and is not
   on the do-not-report list (pre-existing issues, unchanged lines, what lint / typecheck / build catch, pedantic
   nits, changes the plan names as intended). The pass/fail comes from that list — no kept `blocker` or `major` —
   never from an agent's own `pass` flag. Check that each agent result names its `model` and `effort`; a result
   without them is treated as missing and that lens is run again inline.

6. **Verdict** — Output:

```
## Review — [plan] / [branch]

| Check | Result | Notes |
|---|---|---|
| Plan-match | PASS/FAIL | kept findings of orch-check-plan |
| Bugs | PASS/FAIL | kept findings of orch-check-bugs |
| Rules | PASS/FAIL | kept findings of orch-check-rules (secrets, dead code, conventions) |
| Security | PASS/FAIL/SKIPPED | orch-security, sensitive paths only |
| Architecture | PASS/WARN | ARCH lines |
| Checks | PASS/FAIL | command → exit code |

### Decision
APPROVE | RETURN TO WORKER | ESCALATE TO ARCHITECT

### Findings (kept, confidence ≥ 80)
| # | file:line | Severity | Lens | Finding | Verifier | Confidence |
|---|---|---|---|---|---|---|
| 1 | src/a.ts:12 | major | bugs | ... | keep — reproduced with ... | 90 |

### Dropped
| id | Verdict | Why |
|---|---|---|
| plan-2 | refuted | src/a.ts:14 already handles it |

### Agents
role → model / effort, as each result names them
```

7. STOP. Do **not** tick the plan's tasks in this review pass (review ≠ validation of the delivered job). Do not
   commit. After validation per `docs/agent/job-validation.md` (`/ship` Approve **Y**, explicit mark-done, or Tier 1
   evidence for `[auto]` items), the shipping agent marks matching todos — see `AGENTS.md`.

## The light review

One read of the diff in this session, no agents: `/ship` uses it off a plan branch, with `fast`, and when `review.ship`
is `light`. Read `git diff origin/main...HEAD` plus the uncommitted changes (leave out lockfiles and
`.claude/` reports and archives, but name them when they changed), `docs/agent/standards-security.md` and
`docs/agent/conventions.md`.
Look only for what no check catches: security in context (is this `innerHTML` safe given what fills it; auth and stored
data), conventions that need judgment (structure, interface shape, right-to-left and translation), and each Done-when item
of the brief or plan. Not formatting, lint, types, secret-shaped strings or `npm audit`: CI has them. Output:
`REVIEW: PASS | ISSUES FOUND`, `Brief-match: PASS | FAIL | SKIPPED (no Done-when in context)`, then one line per issue,
`- [spec-mismatch | security | convention] <file:line> — <what>`.
