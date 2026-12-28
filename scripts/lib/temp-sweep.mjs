/**
 * temp-sweep — deletes what killed checks leave in the OS temp folder, and a freed slot's build caches, by the
 * project's own cleanup.* settings. Called from free-merged-slots.mjs.
 *   cleanup.tempPatterns     names (with * and ?) of top-level temp folders or files the project's builds and tests make;
 *                            "<name>:<entry>" matches a folder whose only entry is <entry> ("*:ssr": a frontend build's
 *                            random-named folder holding only ssr/); [] = nothing
 *   cleanup.tempMaxAgeHours  an entry last written longer ago than this goes (a long process may still use a newer one)
 *   cleanup.slotCaches       repo-relative folders deleted in a slot when it is freed, and in an idle slot once nothing
 *                            was written in them for cleanup.tempMaxAgeHours
 * A link (symlink, Windows junction) is never followed: not a matching temp entry that is one, not one inside a deleted
 * folder (removed as a link, its target keeps its files), and not one on the way to a slot cache.
 */
import { readdirSync, lstatSync, rmSync, unlinkSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

export const TEMP_PATTERNS = []
export const TEMP_MAX_AGE_HOURS = Number(24) || 24
export const SLOT_CACHES = [".angular/cache"]

const asList = (v) => (Array.isArray(v) ? v : [])
const firstLine = (e) => String(e?.message ?? e).split('\n')[0]
const statOf = (p) => {
  try { return lstatSync(p) } catch { return null }
}
const globRe = (pattern) => new RegExp(`^${String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, process.platform === 'win32' ? 'i' : '')

/** A pattern's test of one temp entry: its name, and for "<name>:<entry>" a folder whose only entry is <entry>. */
const matcher = (pattern) => {
  const [name, only] = String(pattern).split(':')
  const re = globRe(name)
  if (!only) return (entry) => re.test(entry)
  return (entry, path, st) => {
    if (!re.test(entry) || !st?.isDirectory()) return false
    try {
      const inside = readdirSync(path)
      return inside.length === 1 && inside[0] === only
    } catch { return false }
  }
}
/** Bytes under `path`, links not followed. */
function sizeOf(path) {
  const st = statOf(path)
  if (!st || st.isSymbolicLink()) return 0
  if (!st.isDirectory()) return st.size
  let names = []
  try { names = readdirSync(path) } catch { return 0 }
  return names.reduce((sum, name) => sum + sizeOf(join(path, name)), 0)
}
const sizeText = (bytes) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : bytes >= 1024 ** 2 ? `${Math.round(bytes / 1024 ** 2)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`)

/** Deletes `path` without following any link in it. Throws when something cannot be deleted. */
export function removeTree(path) {
  const st = lstatSync(path)
  if (st.isSymbolicLink()) {
    try { unlinkSync(path) } catch { rmdirSync(path) }
    return
  }
  if (st.isDirectory()) for (const name of readdirSync(path)) removeTree(join(path, name))
  rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}

// The newest write of a folder or of what lies directly in it: a running database writes its files, not the folder.
function lastWrite(path, st) {
  let names = []
  try { names = readdirSync(path) } catch { return st.mtimeMs }
  return names.reduce((newest, name) => Math.max(newest, statOf(join(path, name))?.mtimeMs ?? 0), st.mtimeMs)
}

/**
 * The temp sweep: one line per folder that could not be deleted, and one summary line when something was. With no
 * pattern nothing is read.
 */
export function sweepTemp({ dir = tmpdir(), patterns = TEMP_PATTERNS, maxAgeHours = TEMP_MAX_AGE_HOURS, now = Date.now(), remove = removeTree } = {}) {
  const names = asList(patterns).filter((p) => typeof p === 'string' && p && !/[\\/]|\.\./.test(p))
  if (!names.length) return []
  const wanted = names.map(matcher)
  let entries
  try { entries = readdirSync(dir) } catch (e) { return [`temp folder ${dir}: cannot be read — ${firstLine(e)}`] }
  const lines = []
  let removed = 0
  let bytes = 0
  for (const entry of entries) {
    const path = join(dir, entry)
    const st = statOf(path)
    if (!st || st.isSymbolicLink() || !wanted.some((test) => test(entry, path, st))) continue
    if (now - (st.isDirectory() ? lastWrite(path, st) : st.mtimeMs) <= maxAgeHours * 3_600_000) continue
    const size = sizeOf(path)
    try {
      remove(path)
      removed++
      bytes += size
    } catch (e) {
      lines.push(`temp ${path}: left — ${firstLine(e)}`)
    }
  }
  if (removed) lines.push(`temp folder ${dir}: removed ${removed} leftover(s) older than ${maxAgeHours} h, ${sizeText(bytes)} (${names.join(', ')})`)
  return lines
}

/** Deletes the cache folders of one freed slot: one line per folder deleted or left. */
export function clearSlotCaches(slotPath, { caches = SLOT_CACHES, remove = removeTree, olderThanHours = null, now = Date.now() } = {}) {
  const lines = []
  for (const rel of asList(caches)) {
    const parts = String(rel).split(/[\\/]+/).filter((p) => p && p !== '.')
    if (!parts.length || parts.includes('..') || /^([A-Za-z]:|[\\/])/.test(rel)) continue
    // Every step must be a real folder: a link on the way (a shared cache) is never followed.
    let path = slotPath
    const real = parts.every((part) => {
      path = join(path, part)
      return statOf(path)?.isDirectory() === true
    })
    if (!real) continue
    // An idle slot keeps a cache that was written recently (a person may be building there).
    if (olderThanHours !== null && now - lastWrite(path, statOf(path)) <= olderThanHours * 3_600_000) continue
    try {
      remove(path)
      lines.push(`cache ${rel} deleted`)
    } catch (e) {
      lines.push(`cache ${rel} left — ${firstLine(e)}`)
    }
  }
  return lines
}
