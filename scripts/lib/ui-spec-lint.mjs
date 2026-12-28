// A [ui] spec (`<NNN>-<n>.spec.*`) that waits for network idle never finishes on a page that polls: an added
// `waitForLoadState('networkidle')` (or `waitUntil: 'networkidle'`) → `ui-spec-networkidle <file>:<line>`.
// Only added lines are read: an old spec never blocks. Run by kit-checks.mjs beside the checks in lib/checks/.
export const id = 'ui-spec-networkidle'

const UI_SPEC = /(^|\/)\d{3}-[^/]*\.spec\.[cm]?[jt]sx?$/
const WAITS_IDLE = /(waitForLoadState\s*\(\s*|waitUntil\s*:\s*)['"`]networkidle['"`]/
const COMMENT = /^\s*(\/\/|\/\*|\*)/

export function run(ctx) {
  return (ctx.items?.lines ?? [])
    .filter((l) => UI_SPEC.test(l.file) && !COMMENT.test(l.text) && WAITS_IDLE.test(l.text))
    .map((l) => ({ rule: id, file: l.file, line: l.line, hint: "wait for the page's content element instead" }))
}
