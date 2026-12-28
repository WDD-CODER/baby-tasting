# Mockups: the look is approved with the plan

A plan that changes what people see brings its mockups, and the Human approves both together. An approval covers only what
was shown: never read an older one as permission for later work.

## When

| The plan | `## Mockups` |
| --- | --- |
| adds a page, a panel or a new kind of piece, or visibly changes a page | one row per item |
| uses a small variant of an existing piece | `- none — <what differs, in plain words>`; the Human may ask for a mockup |
| changes nothing people see | nothing (the check says `skipped`) |

`node scripts/scope-check.mjs --mockups --plan=<path>` decides it from the plan's scope and the project's UI files
(`reuse.componentFiles`, `reuse.componentStylesheets`, `reuse.globalStylesheet`). `ui.mockups: false` switches it off.

## Draw

- One static HTML file per item, `plans/mockups/<NNN>/<id>.html`, that loads the project's real token stylesheet and nothing
  else of the app. Invented data only. It is a picture, not the code to paste: no scripts, frames, remote addresses or
  picture files (draw inline svg), so the approval covers all of it.
- An existing piece looks as it does in the app. A difference by accident is not a request to change it.
- Name every control in `does:`: what a click does, where a link goes, what is not clickable. Pictures hide this.
- For a new look, show three looks of one page before you draw the rest.

## Show and approve

1. `node scripts/mockups.mjs show --plan <path>` writes one sheet with every mockup at every width of `styleqa.widths` and
   prints its address and the reply line. Give the Human both and wait. No browser run is needed.
2. The Human replies `designs ok`, `design ok: <plan number>` or `change: <id> <what>`. The message hook writes
   `Mockups-approved:` into the plan. An agent without message hooks pipes the Human's message, word for word, into
   `node scripts/mockups.mjs hear`. Nobody else writes that line.
3. Commit the plan with its mockup files. An edited mockup, shared stylesheet or `covers:` list needs a new yes.

## While building

- In a session, a page file opens only for an approved mockup that covers it. For a change too small for one, ask for
  `no mockup needed`; it holds until the Human's next message. Never go around it with a shell command: the guard reads plain shell
  writes, but a target it cannot resolve is not checked. The approval line has
  the standing of `Arch-approved:`: it prevents mistakes, it is not a wall against intent. The merge still needs the Human.
- A run never waits for a design (`docs/agent/orchestrator.md`, Designs in a run).
