/**
 * UserPromptSubmit hook: a run's open questions at the top of every turn, so no background wait has to stay alive to
 * show them (Claude Code stops background shells when memory runs low). What it prints is added to the session's
 * context. It calls `orch-state.mjs asks` (files only) and prints nothing when no run is asking.
 *
 * The same message goes to `mockups.mjs hear`: the Human's yes to a plan's mockups is recorded from their own words only.
 *
 * It never fails the prompt: whatever goes wrong, it prints nothing and exits 0.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

try {
  const { hear } = await import('./mockups.mjs')
  const heard = hear(fileURLToPath(new URL('..', import.meta.url)), String(JSON.parse(readFileSync(0, 'utf8') || '{}').prompt ?? ''))
  if (heard) console.log(heard)
} catch { /* the prompt goes on; nothing is approved */ }

try {
  const state = fileURLToPath(new URL('./orch-state.mjs', import.meta.url))
  // Under the hook's own timeout (.claude/settings.json), so a stuck read ends here and not as a hook error.
  const r = spawnSync(process.execPath, [state, 'asks'], { encoding: 'utf8', timeout: 8000, windowsHide: true })
  if (r.status === 0) {
    const cards = r.stdout.split(/\r?\n/).filter((l) => !l.startsWith('SKIPPED ')).join('\n').trim()
    if (/^ASK /m.test(cards)) console.log(`RUN QUESTIONS WAITING: show each card below at the top of your reply, as it is.\n\n${cards}`)
  }
} catch { /* the prompt goes on without the cards */ }
