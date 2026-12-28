---
description: Build the workflow map page from the files as they are now and open it in Chrome — every command, skill, agent, hook, rule and script, and what uses what
allowed-tools: Bash(node scripts/workflow-map/build.mjs *)
---

# /map — the workflow map

One page that shows every part of this project's agent workflow and how the parts use each other. A script builds
it from the files as they are now; no model reads them.

1. Run it:

   ```bash
   node scripts/workflow-map/build.mjs --open
   ```

2. Report its output lines and stop. Do not read the page, and do not read the workflow files to describe them.

- The page is `.claude/workflow-map/index.html`. It is never committed, and it holds the text of the workflow
  files, so it stays on this machine.
- `--open` opens it in Chrome, or in the default browser when Chrome is not installed. `WORKFLOW_MAP: not opened`
  means no browser was found: give the Human the path.
- The Human can run the same line in a terminal; that costs no tokens.
- A part under "Parts nothing points to" is a candidate to look at, never a reason to delete: a person may run it
  by hand, or a file outside the scan may start it.
