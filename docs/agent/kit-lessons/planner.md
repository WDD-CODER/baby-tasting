# Kit lessons — planner
Lessons true for every project, kept by the kit (node tools/kit-lessons.mjs); read by the planner role. At most 1,600 characters of always-read lines (scope -); a scoped line is read only by plans whose files it meets.
- K1: A plan that edits files under .claude/ (core/.claude/ too) cannot be built unattended: Claude Code refuses those edits to a headless builder. Build it by hand or move those edits into a separate solo plan. — scope - — signal park:claude folder edits refused — added 2026-11-08 — why: run-100 (2026-11-08): two builders were refused every .claude/ edit and no allow rule lifts it; about 29 min and 9.5M tokens lost (issue I58, since v3.4.0)

## Retired
