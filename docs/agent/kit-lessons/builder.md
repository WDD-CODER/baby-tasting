# Kit lessons — builder
Lessons true for every project, kept by the kit (node tools/kit-lessons.mjs); read by the builder role. At most 1,600 characters of always-read lines (scope -); a scoped line is read only by plans whose files it meets.
- K2: When a stale reference the plan itself created sits in a file already in your scope, fix it in the same change. A seen note is only for defects outside the scope or outside the plan's subject. — scope - — signal grade:stale-reference-in-scope — added 2026-11-07 — why: graded wrong in a project on 2026-11-07: a config the plan copied in still listed a folder the plan deleted (issue I70, since v3.4.0)
- K3: A list, menu or dropdown inside a fixed popup, modal or panel gets a max-height and its own scroll (overflow-y: auto); check it with the longest realistic list at 360x640 before you finish. — scope **/*.{html,scss,css,tsx,jsx,vue} — signal park:review stop — added 2026-12-06 — why: a dropdown in a fixed popup with no cap and no scroll was a p0 review stop that cost 467 min (brain issue I103) (issue I103, since v3.13.0)

## Retired
