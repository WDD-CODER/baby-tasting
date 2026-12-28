/**
 * One screenshot of one route — the picture of a new design piece (lib/new-design-notice.mjs):
 *
 *   node scripts/styleqa/shot.mjs --route=/catalog --out=<file.png> [--width=1366] [--height=900] [--selector=<css>]
 *                                 [--root=<folder>] [--app=<origin>] [--api=<origin>] [--settings=<file>]
 *
 * Read-only like the sweep: the same request guard aborts every non-GET request, and the project's own sign-in module
 * (styleqa.signIn) is used when set. With --selector the shot is that element's box, else the full page. Prints
 * `SHOT: <file>` (exit 0), or `SHOT: <reason>` (exit 1; exit 2 when the browser packages are not installed).
 * Node built-ins only besides the project's @playwright/test.
 */
import { resolve, join, dirname } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { mkdirSync } from 'node:fs'
import { loadSettings, origins } from './config.mjs'
import { loadDeps, installGuard, signInPath, INSTALL_LINE } from './sweep.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

export async function main(argv) {
  const a = {}
  for (const x of argv) {
    const m = /^--([a-z]+)=(.*)$/.exec(x)
    if (!m || !['route', 'out', 'width', 'height', 'selector', 'root', 'app', 'api', 'settings'].includes(m[1])) return { code: 1, line: `SHOT: unknown argument ${x}` }
    a[m[1]] = m[2]
  }
  if (!a.route?.startsWith('/') || !a.out) return { code: 1, line: 'SHOT: --route=/path and --out=<file.png> are required' }
  const root = resolve(a.root ?? join(HERE, '..', '..'))
  const settings = loadSettings(a.settings ? resolve(a.settings) : null)
  const o = origins(settings)
  const app = a.app || o.app
  const api = a.api || o.api
  const deps = await loadDeps(root)
  if (deps.missing) return { code: 2, line: `SHOT: ${deps.missing.join(' and ')} not installed — ${INSTALL_LINE}` }
  let browser
  try {
    browser = await deps.chromium.launch()
  } catch (e) {
    return { code: 1, line: `SHOT: the browser cannot start (${String(e.message).split('\n')[0]})` }
  }
  try {
    const width = Number(a.width) || 1366
    const context = await browser.newContext({ viewport: { width, height: Number(a.height) || 900 } })
    const signInFile = signInPath(root, settings.signIn)
    if (signInFile) {
      const mod = await import(pathToFileURL(signInFile).href)
      if (typeof mod.signIn === 'function') await mod.signIn(context, { appOrigin: app, apiOrigin: api })
    }
    await installGuard(context, { empty: false }, api)
    const page = await context.newPage()
    await page.goto(new URL(a.route, app).href, { waitUntil: 'load', timeout: 15000 })
    await page.waitForTimeout(400)
    mkdirSync(dirname(resolve(a.out)), { recursive: true })
    if (a.selector) await page.locator(a.selector).first().screenshot({ path: resolve(a.out) })
    else await page.screenshot({ path: resolve(a.out), fullPage: true })
    return { code: 0, line: `SHOT: ${resolve(a.out).replace(/\\/g, '/')}` }
  } catch (e) {
    return { code: 1, line: `SHOT: ${String(e.message).split('\n')[0]}` }
  } finally {
    await browser.close().catch(() => {})
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, line } = await main(process.argv.slice(2))
  ;(code ? console.error : console.log)(line)
  process.exit(code)
}
