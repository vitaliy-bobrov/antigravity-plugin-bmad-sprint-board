/**
 * Automatic BMAD v7+ workspace discovery from Antigravity Desktop & CLI metadata.
 *
 * Strictly read-only. Inspects Antigravity's local project & conversation
 * metadata so installed plugins find existing BMAD projects immediately on
 * first launch — without waiting for a new SessionStart hook to fire:
 *
 *   1. `~/.gemini/config/projects/*.json` (Antigravity Desktop registered projects)
 *   2. `~/.gemini/antigravity/conversation_summaries.db` (read-only SQLite via node:sqlite)
 *   3. `~/.gemini/antigravity-cli/conversation_summaries.db` (CLI SQLite, read-only)
 *   4. `~/.gemini/antigravity-cli/cache/conversation_metadata.json` (CLI cache)
 *
 * Also provides an explicit bounded directory scanner (`scanDirectoryForBmad`)
 * when the user asks to scan a parent folder like `~/Projects` or `~/dev`.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.nuxt',
  '.cache',
  'Library',
  'Applications',
])

function tryFileUriToPath(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('file://')) {
    try {
      return path.resolve(fileURLToPath(trimmed))
    } catch {
      return null
    }
  }
  if (path.isAbsolute(trimmed)) {
    return path.resolve(trimmed)
  }
  return null
}

function isExistingDir(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

/**
 * Detect BMAD version in a directory quickly without scanning all tickets.
 *
 * @param {string} dirPath
 * @returns {'v7' | 'v6' | 'none'}
 */
export function detectBmadQuick(dirPath) {
  try {
    const configPath = path.join(dirPath, '_bmad', 'config.toml')
    if (fs.existsSync(configPath) && fs.statSync(configPath).isFile()) {
      const text = fs.readFileSync(configPath, 'utf8')
      if (/output_folder\s*=/.test(text)) return 'v7'
      // Check team/user override layers too
      for (const rel of ['_bmad/custom/config.toml', '_bmad/custom/config.user.toml']) {
        const p = path.join(dirPath, rel)
        if (fs.existsSync(p) && /output_folder\s*=/.test(fs.readFileSync(p, 'utf8'))) {
          return 'v7'
        }
      }
      return 'v6'
    }
    const v6Sprint = path.join(dirPath, '_bmad-output', 'implementation-artifacts', 'sprint-status.yaml')
    if (fs.existsSync(v6Sprint)) return 'v6'
  } catch {
    // Unreadable directory
  }
  return 'none'
}

/**
 * Recursively extract candidate directory paths from an arbitrary JSON object
 * (such as `~/.gemini/config/projects/*.json` or `storage.json`).
 */
function extractPathsFromJson(value, out, depth = 0) {
  if (depth > 8 || value == null) return
  if (typeof value === 'string') {
    const candidate = tryFileUriToPath(value)
    if (candidate && isExistingDir(candidate)) {
      out.add(candidate)
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) extractPathsFromJson(item, out, depth + 1)
    return
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const fromKey = tryFileUriToPath(k)
      if (fromKey && isExistingDir(fromKey)) out.add(fromKey)
      extractPathsFromJson(v, out, depth + 1)
    }
  }
}

function discoverFromProjectConfigs(geminiDir, out) {
  const projectsDir = path.join(geminiDir, 'config', 'projects')
  if (!isExistingDir(projectsDir)) return
  try {
    const entries = fs.readdirSync(projectsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(projectsDir, entry.name), 'utf8'))
        extractPathsFromJson(parsed, out)
      } catch {
        // Skip malformed project JSON
      }
    }
  } catch {
    // Skip unreadable directory
  }
}

function discoverFromCliMetadataCache(geminiDir, out) {
  const cacheFile = path.join(geminiDir, 'antigravity-cli', 'cache', 'conversation_metadata.json')
  try {
    if (!fs.existsSync(cacheFile)) return
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
    extractPathsFromJson(parsed, out)
  } catch {
    // Ignore missing or unreadable cache
  }
}

function defaultAppSupportDirs() {
  const home = os.homedir()
  const dirs = []
  if (process.platform === 'darwin') {
    dirs.push(path.join(home, 'Library', 'Application Support', 'Antigravity'))
  } else if (process.platform === 'win32') {
    if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'Antigravity'))
  } else {
    dirs.push(path.join(home, '.config', 'Antigravity'))
  }
  return dirs
}

async function discoverFromAppGlobalStorage(appDirs, out) {
  for (const appDir of appDirs) {
    const globalStorage = path.join(appDir, 'User', 'globalStorage')
    if (!isExistingDir(globalStorage)) continue

    // 1. storage.json (opened windows, profileAssociations.workspaces, backupWorkspaces)
    const storageJson = path.join(globalStorage, 'storage.json')
    try {
      if (fs.existsSync(storageJson)) {
        const parsed = JSON.parse(fs.readFileSync(storageJson, 'utf8'))
        extractPathsFromJson(parsed, out)
      }
    } catch {
      // Skip malformed or locked storage.json
    }

    // 2. state.vscdb (history.recentlyOpenedPathsList) — strictly read-only
    const stateDb = path.join(globalStorage, 'state.vscdb')
    if (fs.existsSync(stateDb)) {
      try {
        const sqlite = await import('node:sqlite')
        const DatabaseSync = sqlite.DatabaseSync
        if (DatabaseSync) {
          const db = new DatabaseSync(stateDb, { readOnly: true })
          try {
            const row = db.prepare(
              "SELECT value FROM ItemTable WHERE key = 'history.recentlyOpenedPathsList' LIMIT 1",
            ).get()
            if (typeof row?.value === 'string' && row.value.trim()) {
              extractPathsFromJson(JSON.parse(row.value), out)
            }
          } finally {
            db.close()
          }
        }
      } catch {
        // Safely ignore if SQLite DB is locked or schema differs
      }
    }
  }
}

async function discoverFromConversationDb(dbPath, out) {
  if (!fs.existsSync(dbPath)) return
  try {
    const sqlite = await import('node:sqlite')
    const DatabaseSync = sqlite.DatabaseSync
    if (!DatabaseSync) return
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const rows = db.prepare(
        'SELECT workspace_uris FROM conversation_summaries WHERE workspace_uris IS NOT NULL ORDER BY rowid DESC LIMIT 200',
      ).all()
      for (const row of rows) {
        const raw = row?.workspace_uris
        if (typeof raw !== 'string' || !raw.trim()) continue
        try {
          const parsed = JSON.parse(raw)
          extractPathsFromJson(parsed, out)
        } catch {
          const single = tryFileUriToPath(raw)
          if (single && isExistingDir(single)) out.add(single)
        }
      }
    } finally {
      db.close()
    }
  } catch {
    // node:sqlite unavailable on older Node or schema differs — safely ignore
  }
}

/**
 * Discover local workspaces known to Antigravity Desktop, IDE & CLI, returning
 * BMAD v7+ projects first (and any v6 projects flagged clearly).
 *
 * @param {{ geminiDir?: string, appSupportDirs?: string[] }} [options]
 * @returns {Promise<Array<{ path: string, name: string, bmadVersion: 'v7' | 'v6' | 'none', source: string }>>}
 */
export async function discoverAntigravityWorkspaces(options = {}) {
  const geminiDir = options.geminiDir
    ? path.resolve(options.geminiDir)
    : path.join(os.homedir(), '.gemini')

  // When tests pass an isolated geminiDir without appSupportDirs, don't leak host app state
  const appDirs = Array.isArray(options.appSupportDirs)
    ? options.appSupportDirs
    : (options.geminiDir ? [] : defaultAppSupportDirs())

  const candidates = new Set()
  discoverFromProjectConfigs(geminiDir, candidates)
  discoverFromCliMetadataCache(geminiDir, candidates)
  await discoverFromConversationDb(path.join(geminiDir, 'antigravity', 'conversation_summaries.db'), candidates)
  await discoverFromConversationDb(path.join(geminiDir, 'antigravity-cli', 'conversation_summaries.db'), candidates)
  await discoverFromAppGlobalStorage(appDirs, candidates)

  const found = []
  for (const dirPath of candidates) {
    const bmadVersion = detectBmadQuick(dirPath)
    if (bmadVersion !== 'none') {
      found.push({
        path: dirPath,
        name: path.basename(dirPath),
        bmadVersion,
        source: 'antigravity',
      })
    }
  }

  // Prefer v7 projects over v6
  found.sort((a, b) => {
    if (a.bmadVersion !== b.bmadVersion) return a.bmadVersion === 'v7' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  return found
}

/**
 * Bounded directory scan for BMAD v7+ projects inside a user-specified parent
 * folder (e.g. `~/dev` or `~/Projects`). Scans at most `maxDepth` levels and
 * stops descending once a BMAD project root is found.
 */
export function scanDirectoryForBmad(rootDir, { maxDepth = 3, maxResults = 30 } = {}) {
  const start = path.resolve(rootDir)
  if (!isExistingDir(start)) {
    throw new Error(`Directory not found: ${start}`)
  }

  const found = []
  const queue = [{ dir: start, depth: 0 }]
  const visited = new Set()

  while (queue.length > 0 && found.length < maxResults) {
    const { dir, depth } = queue.shift()
    if (visited.has(dir)) continue
    visited.add(dir)

    const version = detectBmadQuick(dir)
    if (version !== 'none') {
      found.push({
        path: dir,
        name: path.basename(dir),
        bmadVersion: version,
        source: 'scan',
      })
      // Don't descend inside an already-found BMAD project
      if (depth > 0) continue
    }

    if (depth >= maxDepth) continue

    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
      queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 })
    }
  }

  found.sort((a, b) => {
    if (a.bmadVersion !== b.bmadVersion) return a.bmadVersion === 'v7' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  return found
}
