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
import { mapLimit } from '../core/scan.js'
import {
  discoverViewerBmadRepos,
  parseGitHubWorkspace,
  probeRemoteBmadQuick,
} from '../core/github-io.js'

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

function maybeCollectGitHubCandidate(raw, githubOut, keyHint = '') {
  if (typeof raw !== 'string') return
  const s = raw.trim()
  if (!s) return
  // Accept explicit github URLs, github: prefix, git@github.com, or owner/repo under repo/github/resource keys
  const explicit = /^https?:\/\/github\.com\//i.test(s) || /^github:/i.test(s) || /^git@github\.com:/i.test(s)
  const keySuggestsRepo = /repo|github|resource/i.test(keyHint)
  if (!explicit && !keySuggestsRepo) return
  const parsed = parseGitHubWorkspace(s)
  if (parsed) {
    githubOut.set(parsed.id, parsed)
  }
}

/**
 * Recursively extract candidate local directory paths and remote GitHub repo
 * references from an arbitrary JSON object (such as `~/.gemini/config/projects/*.json`).
 */
function extractCandidatesFromJson(value, localOut, githubOut, depth = 0, keyHint = '') {
  if (depth > 8 || value == null) return
  if (typeof value === 'string') {
    const candidate = tryFileUriToPath(value)
    if (candidate && isExistingDir(candidate)) {
      localOut.add(candidate)
    } else if (githubOut) {
      maybeCollectGitHubCandidate(value, githubOut, keyHint)
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) extractCandidatesFromJson(item, localOut, githubOut, depth + 1, keyHint)
    return
  }
  if (typeof value === 'object') {
    // Handle Antigravity project resource shape `{ type: "github/repo", resource: "owner/repo" }`
    if (githubOut && value.type === 'github/repo' && typeof value.resource === 'string') {
      maybeCollectGitHubCandidate(value.resource, githubOut, 'github_repo')
    }
    for (const [k, v] of Object.entries(value)) {
      const fromKey = tryFileUriToPath(k)
      if (fromKey && isExistingDir(fromKey)) localOut.add(fromKey)
      extractCandidatesFromJson(v, localOut, githubOut, depth + 1, k)
    }
  }
}

function discoverFromProjectConfigs(geminiDir, localOut, githubOut) {
  const projectsDir = path.join(geminiDir, 'config', 'projects')
  if (!isExistingDir(projectsDir)) return
  try {
    const entries = fs.readdirSync(projectsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(projectsDir, entry.name), 'utf8'))
        extractCandidatesFromJson(parsed, localOut, githubOut)
      } catch {
        // Skip malformed project JSON
      }
    }
  } catch {
    // Skip unreadable directory
  }
}

function discoverFromCliMetadataCache(geminiDir, localOut, githubOut) {
  const cacheFile = path.join(geminiDir, 'antigravity-cli', 'cache', 'conversation_metadata.json')
  try {
    if (!fs.existsSync(cacheFile)) return
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
    extractCandidatesFromJson(parsed, localOut, githubOut)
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

async function discoverFromAppGlobalStorage(appDirs, localOut) {
  for (const appDir of appDirs) {
    const globalStorage = path.join(appDir, 'User', 'globalStorage')
    if (!isExistingDir(globalStorage)) continue

    // 1. storage.json (opened windows, profileAssociations.workspaces, backupWorkspaces)
    const storageJson = path.join(globalStorage, 'storage.json')
    try {
      if (fs.existsSync(storageJson)) {
        const parsed = JSON.parse(fs.readFileSync(storageJson, 'utf8'))
        extractCandidatesFromJson(parsed, localOut, null)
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
              extractCandidatesFromJson(JSON.parse(row.value), localOut, null)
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

async function discoverFromConversationDb(dbPath, localOut, githubOut) {
  if (!fs.existsSync(dbPath)) return
  try {
    const sqlite = await import('node:sqlite')
    const DatabaseSync = sqlite.DatabaseSync
    if (!DatabaseSync) return
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
        .map((r) => r?.name)
        .filter((n) => typeof n === 'string' && /^[A-Za-z0-9_]+$/.test(n))

      for (const table of tables) {
        if (!/conversation|project|workspace|resource/i.test(table)) continue
        const cols = db.prepare(`PRAGMA table_info("${table}")`).all()
          .map((c) => c?.name)
          .filter((n) => typeof n === 'string' && /workspace|uri|repo|github|project|resource|meta|path|url/i.test(n))
        if (cols.length === 0) continue

        const colSql = cols.map((c) => `"${c}"`).join(', ')
        const rows = db.prepare(`SELECT ${colSql} FROM "${table}" ORDER BY rowid DESC LIMIT 200`).all()
        for (const row of rows) {
          for (const col of cols) {
            const raw = row?.[col]
            if (typeof raw !== 'string' || !raw.trim()) continue
            try {
              const parsed = JSON.parse(raw)
              extractCandidatesFromJson(parsed, localOut, githubOut, 0, col)
            } catch {
              const single = tryFileUriToPath(raw)
              if (single && isExistingDir(single)) localOut.add(single)
              else if (githubOut) maybeCollectGitHubCandidate(raw, githubOut, col)
            }
          }
        }
      }
    } finally {
      db.close()
    }
  } catch {
    // node:sqlite unavailable on older Node or schema differs — safely ignore
  }
}

async function collectAntigravityMetadata(options = {}, { collectGitHub = true } = {}) {
  const geminiDir = options.geminiDir
    ? path.resolve(options.geminiDir)
    : path.join(os.homedir(), '.gemini')

  // When tests pass an isolated geminiDir without appSupportDirs, don't leak host app state
  const appDirs = Array.isArray(options.appSupportDirs)
    ? options.appSupportDirs
    : (options.geminiDir ? [] : defaultAppSupportDirs())

  const localCandidates = new Set()
  const githubCandidates = collectGitHub ? new Map() : null

  discoverFromProjectConfigs(geminiDir, localCandidates, githubCandidates)
  discoverFromCliMetadataCache(geminiDir, localCandidates, githubCandidates)
  await discoverFromConversationDb(
    path.join(geminiDir, 'antigravity', 'conversation_summaries.db'),
    localCandidates,
    githubCandidates,
  )
  await discoverFromConversationDb(
    path.join(geminiDir, 'antigravity-cli', 'conversation_summaries.db'),
    localCandidates,
    githubCandidates,
  )
  await discoverFromAppGlobalStorage(appDirs, localCandidates)

  return { localCandidates, githubCandidates: githubCandidates ?? new Map() }
}

function sortDiscoveredWorkspaces(found) {
  found.sort((a, b) => {
    if (a.bmadVersion !== b.bmadVersion) return a.bmadVersion === 'v7' ? -1 : 1
    if (a.kind !== b.kind) return a.kind === 'local' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  return found
}

/**
 * Fast local-only discovery (zero network, zero `gh` subprocesses).
 * Also returns any GitHub repo candidates referenced in local Antigravity metadata
 * so a background remote discovery pass can probe them without re-reading SQLite.
 */
export async function discoverLocalWorkspaces(options = {}) {
  const { localCandidates, githubCandidates } = await collectAntigravityMetadata(options, {
    collectGitHub: options.includeGitHub !== false,
  })
  const found = []
  for (const dirPath of localCandidates) {
    const bmadVersion = detectBmadQuick(dirPath)
    if (bmadVersion !== 'none') {
      found.push({
        path: dirPath,
        name: path.basename(dirPath),
        kind: 'local',
        bmadVersion,
        source: 'antigravity',
      })
    }
  }
  sortDiscoveredWorkspaces(found)
  return { found, githubCandidates }
}

/**
 * Remote GitHub discovery (GraphQL viewer repos + probing GitHub candidates).
 * Intended to run asynchronously in the background after local projects are rendered,
 * or awaited on explicit user "Auto-Discover" action.
 */
export async function discoverRemoteWorkspaces(options = {}) {
  const discoverViewer = typeof options.discoverViewer === 'boolean'
    ? options.discoverViewer
    : !options.geminiDir

  let githubCandidates = options.githubCandidates
  if (!githubCandidates) {
    const meta = await collectAntigravityMetadata(options, { collectGitHub: true })
    githubCandidates = meta.githubCandidates
  }

  const found = []
  const seenIds = new Set()

  // 1. Single-query GitHub GraphQL discovery across viewer's recent repos (private + public)
  if (discoverViewer) {
    const viewerRepos = await discoverViewerBmadRepos({
      force: Boolean(options.force),
      ...(options.githubProbeOptions ?? {}),
    })
    for (const item of viewerRepos) {
      if (seenIds.has(item.path)) continue
      seenIds.add(item.path)
      found.push(item)
    }
  }

  // 2. Probe any additional GitHub repos referenced in local Antigravity configs/DB
  if (githubCandidates && githubCandidates.size > 0) {
    const remoteTargets = [...githubCandidates.values()]
      .filter((t) => !seenIds.has(t.id))
      .slice(0, 12)
    if (remoteTargets.length > 0) {
      const probed = await mapLimit(remoteTargets, 4, async (target) => {
        const bmadVersion = await probeRemoteBmadQuick(target, options.githubProbeOptions)
        return { target, bmadVersion }
      })
      for (const { target, bmadVersion } of probed) {
        if (bmadVersion !== 'none' && !seenIds.has(target.id)) {
          seenIds.add(target.id)
          found.push({
            path: target.id,
            name: target.displayName,
            kind: 'github',
            bmadVersion,
            source: 'antigravity-github',
          })
        }
      }
    }
  }

  return sortDiscoveredWorkspaces(found)
}

/**
 * Discover local and (optionally) remote GitHub workspaces known to Antigravity
 * Desktop, IDE & CLI, returning BMAD v7+ projects first.
 *
 * @param {{ geminiDir?: string, appSupportDirs?: string[], includeGitHub?: boolean, discoverViewer?: boolean, force?: boolean, githubProbeOptions?: object }} [options]
 * @returns {Promise<Array<{ path: string, name: string, kind: 'local' | 'github', bmadVersion: 'v7' | 'v6' | 'none', source: string }>>}
 */
export async function discoverAntigravityWorkspaces(options = {}) {
  const includeGitHub = options.includeGitHub !== false
  const { found: localFound, githubCandidates } = await discoverLocalWorkspaces({
    ...options,
    includeGitHub,
  })

  if (!includeGitHub) {
    return localFound
  }

  const remoteFound = await discoverRemoteWorkspaces({
    ...options,
    githubCandidates,
  })

  const seenIds = new Set(localFound.map((f) => f.path))
  const combined = [...localFound]
  for (const item of remoteFound) {
    if (seenIds.has(item.path)) continue
    seenIds.add(item.path)
    combined.push(item)
  }
  return sortDiscoveredWorkspaces(combined)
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
