#!/usr/bin/env node
/**
 * workflow-map — one self-contained, interactive page of this project's agent workflow, built from the files as they
 * are now: commands, skills, agents, hooks, the hard rules and trigger rows of AGENTS.md, scripts, agent documents and
 * the config files that start scripts. Every box is a real file (or a rule, trigger row or hook entry inside one);
 * every link is a place where one file names another, with the line that names it.
 *
 *   node scripts/workflow-map/build.mjs [--open] [--out <file.html>] [--root <project folder>]
 *
 * Writes .claude/workflow-map/index.html (never committed: scripts/local-excludes.mjs) and prints one WORKFLOW_MAP
 * line. --open then opens the page in Chrome, or in the default browser when Chrome is not installed. No model call,
 * no network: run it again after any change. The page holds the text of the workflow files, so it stays local.
 * Never reads .env files or .claude/settings.local.json. Node built-ins only.
 */
import { readFileSync, readdirSync, existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, relative, basename, dirname, resolve, posix } from 'node:path'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const KINDS = ['command', 'skill', 'agent', 'hook', 'rule', 'trigger', 'script', 'doc', 'config']
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const lineCount = (t) => (t === '' ? 0 : t.replace(/\n$/, '').split('\n').length)
function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text)
  if (!m) return { meta: {}, body: text }
  const meta = {}
  for (const l of m[1].split('\n')) { const i = l.indexOf(':'); if (i > 0) meta[l.slice(0, i).trim()] = l.slice(i + 1).trim() }
  return { meta, body: text.slice(m[0].length) }
}
const firstHeading = (t) => (/^#\s+(.+)$/m.exec(t)?.[1] ?? '').trim()
const firstPara = (t) => (t.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#') && !l.startsWith('---') && !l.startsWith('|') && !l.startsWith('```')) ?? '').replace(/^>\s*/, '')
function scriptHeader(t) {
  const block = /^(?:#![^\n]*\n)?\s*\/\*\*?([\s\S]*?)\*\//.exec(t)
  if (block) return block[1].split('\n').map((l) => l.replace(/^\s*\*\s?/, '')).join('\n').trim()
  const lines = []
  for (const l of t.split('\n').slice(0, 40)) {
    if (/^#!/.test(l)) continue
    const m = /^\s*(?:#|\/\/)\s?(.*)$/.exec(l)
    if (m) lines.push(m[1]); else if (lines.length) break; else if (l.trim()) break
  }
  return lines.join('\n').trim()
}

/** { project, generated, commit, nodes, edges } for the project at `root`. */
export function collect(root) {
  const read = (p) => readFileSync(join(root, p), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const has = (p) => existsSync(join(root, p))
  function walk(dir, keep, skip = () => false) {
    const res = []
    if (!has(dir)) return res
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      const p = posix.join(dir, e.name)
      if (skip(p)) continue
      if (e.isDirectory()) res.push(...walk(p, keep, skip))
      else if (keep(p)) res.push(p)
    }
    return res.sort()
  }

  const nodes = []
  const add = (n) => { nodes.push({ desc: '', path: '', lines: 0, text: '', scan: '', ...n }); return n }

  // ---- commands, skills, agents ------------------------------------------------------------------------------------
  for (const p of walk('.claude/commands', (f) => f.endsWith('.md'))) {
    const t = read(p); const { meta, body } = frontmatter(t); const name = basename(p, '.md')
    add({ id: `command:${name}`, kind: 'command', name: `/${name}`, desc: meta.description ?? firstPara(body), path: p, lines: lineCount(t), text: body.trim(), scan: t, extra: meta['allowed-tools'] ? { 'Allowed tools': meta['allowed-tools'] } : {} })
  }
  for (const p of walk('.claude/skills', (f) => basename(f) === 'SKILL.md')) {
    const t = read(p); const { meta, body } = frontmatter(t); const name = basename(dirname(p))
    const others = walk(dirname(p), (f) => f !== p)
    add({ id: `skill:${name}`, kind: 'skill', name, desc: meta.description ?? firstPara(body), path: p, lines: lineCount(t), text: body.trim(), scan: t, extra: { ...(meta.name && meta.name !== name ? { 'Invoked as': meta.name } : {}), ...(others.length ? { 'Other files in the skill folder': String(others.length) } : {}) }, alias: meta.name })
  }
  for (const p of walk('.claude/agents', (f) => f.endsWith('.md'))) {
    const t = read(p); const { meta, body } = frontmatter(t); const name = meta.name ?? basename(p, '.md')
    add({ id: `agent:${name}`, kind: 'agent', name, desc: meta.description ?? firstPara(body), path: p, lines: lineCount(t), text: body.trim(), scan: t, extra: { ...(meta.tools ? { Tools: meta.tools } : {}), ...(meta.model ? { Model: meta.model } : {}), ...(meta.effort ? { Effort: meta.effort } : {}) } })
  }

  // ---- docs ----------------------------------------------------------------------------------------------------
  const docFiles = [
    ...['CLAUDE.md', 'README_WORKFLOW.md'].filter(has),
    ...walk('docs/agent', (f) => f.endsWith('.md')),
    ...walk('.claude/references', (f) => f.endsWith('.md')),
    ...walk('.claude/instructions', (f) => f.endsWith('.md')),
    ...(has('docs/brain') ? readdirSync(join(root, 'docs/brain')).filter((f) => f.endsWith('.md')).map((f) => `docs/brain/${f}`).sort() : []),
  ]
  for (const p of docFiles) {
    const t = read(p)
    add({ id: `doc:${p}`, kind: 'doc', name: basename(p), desc: firstHeading(t) || firstPara(t), path: p, lines: lineCount(t), text: t.trim(), scan: t })
  }

  // ---- scripts ---------------------------------------------------------------------------------------------------
  const scriptExt = /\.(mjs|cjs|js|ts|sh|ps1|py)$/
  const scriptFiles = [
    ...walk('scripts', (f) => scriptExt.test(f) && !/\.(test|spec)\.[a-z]+$/.test(f), (p) => /(^|\/)(test|tests|fixtures|node_modules)$/.test(p)),
    ...walk('.claude/workflows', (f) => scriptExt.test(f)),
  ]
  for (const p of scriptFiles) {
    const t = read(p); const head = scriptHeader(t)
    add({ id: `script:${p}`, kind: 'script', name: p.replace(/^scripts\//, ''), desc: head.split('\n').find((l) => l.trim()) ?? '', path: p, lines: lineCount(t), text: head, scan: t, textNote: 'Header comment only (the code is not copied into this page).' })
  }

  // ---- hooks -------------------------------------------------------------------------------------------------------
  if (has('.claude/settings.json')) {
    const s = JSON.parse(read('.claude/settings.json'))
    for (const [event, arr] of Object.entries(s.hooks ?? {})) {
      for (const group of arr) for (const h of group.hooks ?? []) {
        const cmd = String(h.command ?? '')
        const target = /scripts\/[\w./-]+/.exec(cmd)?.[0] ?? cmd.slice(0, 40)
        const arg = cmd.split(target)[1]?.replace(/^"/, '').trim() ?? ''
        const matcher = group.matcher ?? ''
        add({ id: `hook:${event}:${matcher}:${target}:${arg}`, kind: 'hook', name: `${event}${matcher ? ` [${matcher}]` : ''} → ${basename(target)}${arg ? ` ${arg}` : ''}`, desc: `Runs automatically on the ${event} event${matcher ? `, when the tool is ${matcher.replace(/\|/g, ' or ')}` : ''}. The agent does not choose to run it.`, path: '.claude/settings.json', text: cmd, scan: cmd, extra: { Event: event, ...(matcher ? { Matcher: matcher } : {}) }, textNote: 'The command this hook runs.' })
      }
    }
  }

  // ---- config files that start scripts by themselves -------------------------------------------------------------
  if (has('package.json')) {
    const scripts = JSON.parse(read('package.json')).scripts ?? {}
    const text = Object.entries(scripts).map(([k, v]) => `${k}: ${v}`).join('\n')
    add({ id: 'config:package.json', kind: 'config', name: 'package.json scripts', desc: 'The npm scripts a person, a command or CI runs by name.', path: 'package.json', text, scan: text, textNote: 'The scripts section only.' })
  }
  for (const p of [...walk('.husky', (f) => !f.includes('/_/') && !basename(f).startsWith('.')), ...walk('.github/workflows', (f) => /\.ya?ml$/.test(f))]) {
    const t = read(p)
    add({ id: `config:${p}`, kind: 'config', name: p, desc: p.startsWith('.husky') ? 'A git hook: git runs it by itself on this git action.' : 'A CI workflow: GitHub runs it by itself.', path: p, lines: lineCount(t), text: t.trim(), scan: t })
  }

  // ---- rules and trigger rows from AGENTS.md -------------------------------------------------------------------------
  if (has('AGENTS.md')) {
    const t = read('AGENTS.md')
    add({ id: 'doc:AGENTS.md', kind: 'doc', name: 'AGENTS.md', desc: 'The rules every session reads first: hard rules, the trigger table and the standards index.', path: 'AGENTS.md', lines: lineCount(t), text: t.trim(), scan: '' })
    let section = ''
    let n = 0
    for (const line of t.split('\n')) {
      const h = /^##\s+(.+)$/.exec(line); if (h) { section = h[1].trim(); continue }
      if (/^- /.test(line) && /hard rules/i.test(section)) {
        const body = line.slice(2).trim()
        const bold = /^\*\*(.+?)\*\*/.exec(body)?.[1]
        const title = (bold ?? body.split(/ — |: |\. | \(/)[0]).replace(/[:.]$/, '').replace(/`/g, '').trim()
        n++
        add({ id: `rule:${n}`, kind: 'rule', name: title.length > 70 ? `${title.slice(0, 67)}…` : title, desc: body.replace(/\*\*/g, ''), path: 'AGENTS.md', text: body, scan: body, textNote: 'The rule as written in AGENTS.md.' })
      }
      if (/^\|/.test(line) && !/^\|\s*-+/.test(line) && /skill triggers|standards index/i.test(section)) {
        const cells = line.split('|').slice(1, -1).map((c) => c.trim())
        if (cells.length < 2 || /^(trigger|file)$/i.test(cells[0])) continue
        const standards = /standards index/i.test(section)
        const when = standards ? cells[1] : cells[0]
        const what = standards ? cells[0] : cells[1]
        const clean = when.replace(/`/g, '')
        add({ id: `trigger:${nodes.length}`, kind: 'trigger', name: clean.length > 80 ? `${clean.slice(0, 77)}…` : clean, desc: `When: ${clean}`, path: 'AGENTS.md', text: `When: ${when}\nThen load / run: ${what}`, scan: what, textNote: `A row of the "${section}" table in AGENTS.md.` })
      }
    }
  }

  // ---- references between nodes ---------------------------------------------------------------------------------------
  const baseCount = {}
  for (const n of nodes) if (n.kind === 'script' || n.kind === 'doc') baseCount[basename(n.path)] = (baseCount[basename(n.path)] ?? 0) + 1
  const matchers = []
  for (const n of nodes) {
    const pats = []
    if (n.kind === 'command') {
      const name = n.name.slice(1)
      pats.push(new RegExp(`(?<![\\w/.-])/${esc(name)}(?![\\w/-]|\\.[a-z])`), new RegExp(esc(n.path)), new RegExp(`commands/${esc(name)}\\.md`))
    } else if (n.kind === 'skill') {
      const name = basename(dirname(n.path))
      pats.push(new RegExp(`skills/${esc(name)}(?![\\w-])`), new RegExp(`(?<![\\w/.-])/${esc(name)}(?![\\w/-]|\\.[a-z])`), new RegExp(`\\b${esc(name)} skill\\b`, 'i'))
      if (n.alias && n.alias !== name) pats.push(new RegExp(`(?<![\\w/.-])/${esc(n.alias)}(?![\\w/-]|\\.[a-z])`))
    } else if (n.kind === 'agent') {
      pats.push(new RegExp(`agents/${esc(basename(n.path))}`))
      if (n.name.includes('-')) pats.push(new RegExp(`(?<![\\w/-])${esc(n.name)}(?![\\w-]|\\.(?!md))`))
    } else if (n.kind === 'script' || (n.kind === 'doc' && n.path !== 'AGENTS.md' && n.path !== 'CLAUDE.md')) {
      pats.push(new RegExp(`(?<![\\w-])${esc(n.path)}(?![\\w-])`))
      const sub = n.path.replace(/^scripts\//, '')
      if (n.kind === 'script' && sub.includes('/')) pats.push(new RegExp(`(?<![\\w-])${esc(sub)}(?![\\w-])`))
      if (baseCount[basename(n.path)] === 1 && basename(n.path).length > 8) pats.push(new RegExp(`(?<![\\w/-])${esc(basename(n.path))}(?![\\w-])`))
    } else if (n.kind === 'doc') {
      pats.push(new RegExp(`(?<![\\w/-])${esc(n.path)}(?![\\w-])`))
    }
    if (pats.length) matchers.push({ id: n.id, kind: n.kind, pats })
  }
  const verb = (from, to, line) => {
    if (['doc', 'rule', 'trigger'].includes(from.kind)) return to.kind === 'doc' ? 'points to' : 'names'
    if (to.kind === 'script') return from.kind === 'script' && /\b(import|require|from)\b/.test(line) ? 'imports' : ['doc', 'rule', 'trigger'].includes(from.kind) ? 'names' : 'runs'
    if (to.kind === 'doc') return 'reads'
    if (to.kind === 'agent') return 'uses agent'
    if (to.kind === 'skill') return 'uses skill'
    return ['script', 'doc', 'rule', 'trigger'].includes(from.kind) ? 'names' : 'calls'
  }
  const byId = Object.fromEntries(nodes.map((n) => [n.id, n]))
  const edges = []
  for (const n of nodes) {
    if (!n.scan) continue
    const lines = n.scan.split('\n')
    const seen = new Map()
    // relative imports between scripts
    const relTargets = new Map()
    if (n.kind === 'script') for (const m of n.scan.matchAll(/(?:from\s+|import\s*\(?\s*|require\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const p = posix.normalize(posix.join(dirname(n.path), m[1]))
      if (byId[`script:${p}`]) relTargets.set(m[1], `script:${p}`)
    }
    // a folder a script reads at run time (join(dirname(…), 'lib', 'checks') + readdirSync), and files named from it
    const loaded = new Map()
    if (n.kind === 'script' && /\breaddirSync\(/.test(n.scan)) for (const m of n.scan.matchAll(/join\(\s*dirname\([^\n]*?\)((?:\s*,\s*'[\w.-]+')+)\s*\)/g)) {
      const folder = posix.join(dirname(n.path), ...[...m[1].matchAll(/'([^']+)'/g)].map((s) => s[1]))
      for (const s of nodes) if (s.kind === 'script' && dirname(s.path) === folder) loaded.set(s.id, m[0])
      for (const rel of n.scan.matchAll(/['"](\.\.\/[\w./-]+)['"]/g)) {
        const id = `script:${posix.join(folder, rel[1])}`
        if (byId[id]) loaded.set(id, rel[0])
      }
    }
    lines.forEach((line, i) => {
      if (line.length > 4000) return
      for (const [spec, id] of relTargets) if (line.includes(spec) && id !== n.id && !seen.has(id)) seen.set(id, { line, i })
      for (const [id, spec] of loaded) if (line.includes(spec) && id !== n.id && !seen.has(id)) seen.set(id, { line, i })
      // docs/agent/<folder>/<role>.md names every document of that folder; docs/agent/<name>.md names none
      for (const m of line.matchAll(/((?:[\w.-]+\/){3,})(?:<[\w -]+>|\$\{[\w.]+\}|\*)\.md/g)) {
        for (const d of nodes) if (d.kind === 'doc' && d.id !== n.id && `${dirname(d.path)}/` === m[1] && !seen.has(d.id)) seen.set(d.id, { line, i })
      }
      for (const m of matchers) {
        if (m.id === n.id || seen.has(m.id)) continue
        if (m.pats.some((r) => r.test(line))) seen.set(m.id, { line, i })
      }
    })
    for (const [to, { line, i }] of seen) {
      const why = line.trim().replace(/\s+/g, ' ')
      edges.push({ from: n.id, to, type: verb(n, byId[to], line), why: why.length > 260 ? `${why.slice(0, 257)}…` : why, line: n.kind === 'rule' || n.kind === 'trigger' || n.kind === 'hook' ? 0 : i + 1 })
    }
  }

  let commit = ''
  try { commit = execFileSync('git', ['-C', root, 'log', '-1', '--format=%h %ad', '--date=short'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).toString().trim() } catch { /* not a git folder */ }
  return {
    project: basename(root),
    generated: new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
    commit,
    nodes: nodes.map(({ scan, alias, ...n }) => n),
    edges,
  }
}

/** The page: the template with the data in it. `<` is escaped, so no text of a file can close the script tag. */
export function renderPage(data, template) {
  const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  return template.replace('/*__DATA__*/null', () => json)
}

/**
 * The commands to try, in order, to show `url`: Chrome first, then the default browser. `find(program)` gives the
 * program to start (a full path on Windows) or null when it is not there. Each entry is [program, args]. No entry
 * goes through a shell: a folder name with `&` or `^` in it is an argument, never a command.
 */
export function browserCommands(platform, url, find = () => null) {
  if (platform === 'win32') { const chrome = find('chrome'); return [...(chrome ? [[chrome, [url]]] : []), ['rundll32', ['url.dll,FileProtocolHandler', url]]] }
  if (platform === 'darwin') return [['open', ['-a', 'Google Chrome', url]], ['open', [url]]]
  return ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'xdg-open'].map((b) => find(b)).filter(Boolean).map((b) => [b, [url]])
}

/** Where a program is on this machine, or null. Windows: chrome.exe from the App Paths registry key. */
function findHere(bin) {
  if (process.platform === 'win32') {
    const key = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe'
    for (const hive of ['HKCU', 'HKLM']) {
      const r = spawnSync('reg', ['query', `${hive}\\${key}`, '/ve'], { encoding: 'utf8', windowsHide: true })
      const path = r.status === 0 ? /REG_SZ\s+(.+?)\s*$/m.exec(r.stdout ?? '')?.[1]?.replace(/^"|"$/g, '') : null
      if (path && existsSync(path)) return path
    }
    return null
  }
  return spawnSync('which', [bin], { stdio: 'ignore' }).status === 0 ? bin : null
}

/** Opens the page; returns what opened it ('chrome', 'the default browser') or null. */
export function openPage(file) {
  const url = pathToFileURL(file).href
  for (const [program, args] of browserCommands(process.platform, url, findHere)) {
    const chrome = /chrom/i.test(program + ' ' + args.slice(0, -1).join(' '))
    try {
      if (process.platform === 'darwin') { if (spawnSync(program, args, { stdio: 'ignore' }).status === 0) return chrome ? 'Chrome' : 'the default browser'; continue }
      const child = spawn(program, args, { detached: true, stdio: 'ignore', windowsHide: true })
      child.on('error', () => {})
      child.unref()
      return chrome ? 'Chrome' : 'the default browser'
    } catch { /* try the next one */ }
  }
  return null
}

const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const argv = process.argv.slice(2)
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined }
  const root = resolve(opt('--root') ?? join(here, '..', '..'))
  const out = resolve(opt('--out') ?? join(root, '.claude', 'workflow-map', 'index.html'))
  const data = collect(root)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, renderPage(data, readFileSync(join(here, 'page-template.html'), 'utf8')))
  const count = (k) => data.nodes.filter((n) => n.kind === k).length
  process.stdout.write(`WORKFLOW_MAP: ${data.nodes.length} parts (${KINDS.map((k) => `${count(k)} ${k}s`).join(', ')}), ${data.edges.length} links → ${relative(process.cwd(), out) || out}\n`)
  if (argv.includes('--open')) {
    const by = process.env.WORKFLOW_MAP_NO_OPEN === '1' ? null : openPage(out)
    process.stdout.write(by ? `WORKFLOW_MAP: opened in ${by}\n` : `WORKFLOW_MAP: not opened — open ${out} in a browser\n`)
  }
}
