/**
 * Node filesystem workspace adapter for the pure BMAD v7 scanner.
 *
 * Enforces strict root containment and read-only access: every path is
 * resolved relative to `rootDir` and rejected if it escapes outside it.
 */

import fs from 'node:fs/promises'
import path from 'node:path'

function resolveInside(rootDir, relPath) {
  const root = path.resolve(rootDir)
  const cleaned = String(relPath ?? '').replace(/^[/\\]+/, '')
  const target = path.resolve(root, cleaned)
  const rel = path.relative(root, target)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path escapes workspace root: ${relPath}`)
  }
  return target
}

/**
 * Create a read-only `{ read, list, stat }` IO face bound to `rootDir`.
 *
 * @param {string} rootDir - absolute path to the project workspace root.
 * @returns {{ rootDir: string, read: Function, list: Function, stat: Function, absPath: Function }}
 */
export function createNodeIo(rootDir) {
  const root = path.resolve(rootDir)
  return {
    rootDir: root,
    absPath(relPath) {
      return resolveInside(root, relPath)
    },
    async read(relPath, signal) {
      const target = resolveInside(root, relPath)
      return fs.readFile(target, { encoding: 'utf8', signal })
    },
    async list(relPath, signal) {
      if (signal?.aborted) throw new Error('Aborted')
      const target = resolveInside(root, relPath)
      const entries = await fs.readdir(target, { withFileTypes: true })
      return entries.map((entry) => ({
        name: entry.name,
        type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
      }))
    },
    async stat(relPath, signal) {
      if (signal?.aborted) return { ok: false, code: 'ABORTED' }
      try {
        const target = resolveInside(root, relPath)
        const info = await fs.stat(target)
        return { ok: true, isDirectory: info.isDirectory(), isFile: info.isFile(), mtimeMs: info.mtimeMs }
      } catch (err) {
        return { ok: false, code: err?.code ?? 'ENOENT' }
      }
    },
  }
}
