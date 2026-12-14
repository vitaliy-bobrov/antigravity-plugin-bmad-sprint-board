/**
 * Read-only GitHub workspace adapter for remote BMAD v7+ Antigravity projects.
 *
 * Implements the exact `{ read, list, stat }` IO interface used by `scanProject`
 * in `src/core/scan.js`, enabling the BMAD Sprint Board to inspect remote
 * GitHub-backed Antigravity cloud projects without needing a local clone.
 *
 * Transport priority (zero-config when `gh` is signed in, resilient when absent):
 *   1. `gh api` CLI (supports private & public repos automatically via user's gh login)
 *   2. Native `fetch` to GitHub REST API (uses `GITHUB_TOKEN` / `GH_TOKEN` if set,
 *      or unauthenticated access for public repositories + `raw.githubusercontent.com`)
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const TREE_CACHE_MAX = 40
const treeCache = new Map()
const blobCache = new Map()
let cachedAuthStatus = null
let cachedAuthAt = 0
let authCheckInFlight = null
const AUTH_CACHE_TTL_MS = 60_000

const OWNER_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/

/**
 * Parse a remote GitHub workspace identifier.
 *
 * Accepts:
 * - `github:owner/repo` or `github:owner/repo@branch`
 * - `https://github.com/owner/repo` or `https://github.com/owner/repo/tree/branch`
 * - `git@github.com:owner/repo.git`
 * - `owner/repo` or `owner/repo@branch` (when not starting with `/`, `.`, `~`, or drive letter)
 *
 * @param {string} raw
 * @returns {{ owner: string, repo: string, ref: string | null, id: string, displayName: string, webUrl: string } | null}
 */
export function parseGitHubWorkspace(raw) {
  if (typeof raw !== 'string') return null
  let s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim()
  }
  if (!s) return null

  // Reject obvious local paths immediately
  if (s.startsWith('/') || s.startsWith('~') || s.startsWith('.') || s.startsWith('file://') || /^[A-Za-z]:[\\/]/.test(s)) {
    return null
  }

  let owner = null
  let repo = null
  let ref = null

  if (s.startsWith('github:')) {
    const rest = s.slice('github:'.length).trim()
    const atIdx = rest.indexOf('@')
    const slug = (atIdx >= 0 ? rest.slice(0, atIdx) : rest).replace(/\.git$/i, '').replace(/\/+$/, '')
    ref = atIdx >= 0 ? rest.slice(atIdx + 1).trim() || null : null
    if (OWNER_REPO_RE.test(slug)) {
      ;[owner, repo] = slug.split('/')
    }
  } else if (/^https?:\/\/github\.com\//i.test(s)) {
    try {
      const u = new URL(s)
      const segs = u.pathname.split('/').filter(Boolean)
      if (segs.length >= 2) {
        owner = segs[0]
        repo = segs[1].replace(/\.git$/i, '')
        if (segs[2] === 'tree' && segs[3]) {
          ref = segs.slice(3).join('/')
        }
      }
    } catch {
      return null
    }
  } else if (/^git@github\.com:/i.test(s)) {
    const slug = s.slice('git@github.com:'.length).replace(/\.git$/i, '').replace(/\/+$/, '')
    if (OWNER_REPO_RE.test(slug)) {
      ;[owner, repo] = slug.split('/')
    }
  } else {
    // Plain `owner/repo` or `owner/repo@ref`
    const atIdx = s.indexOf('@')
    const slug = (atIdx >= 0 ? s.slice(0, atIdx) : s).replace(/\.git$/i, '')
    ref = atIdx >= 0 ? s.slice(atIdx + 1).trim() || null : null
    if (OWNER_REPO_RE.test(slug)) {
      ;[owner, repo] = slug.split('/')
    }
  }

  if (!owner || !repo || !OWNER_REPO_RE.test(`${owner}/${repo}`)) return null
  const id = `github:${owner}/${repo}${ref ? `@${ref}` : ''}`
  return {
    owner,
    repo,
    ref,
    id,
    displayName: `${owner}/${repo}${ref ? `@${ref}` : ''}`,
    webUrl: `https://github.com/${owner}/${repo}${ref ? `/tree/${encodeURIComponent(ref)}` : ''}`,
  }
}

export function isGitHubWorkspaceId(raw) {
  return Boolean(parseGitHubWorkspace(raw))
}

/**
 * Return the cached GitHub auth status synchronously without spawning `gh`,
 * or null if auth has not been probed yet.
 */
export function getCachedGitHubAuthStatus() {
  if (cachedAuthStatus && Date.now() - cachedAuthAt < AUTH_CACHE_TTL_MS) {
    return cachedAuthStatus
  }
  return null
}

/**
 * Detect whether `gh` CLI (authenticated) or `GITHUB_TOKEN`/`GH_TOKEN` is available.
 * Cached and deduplicated so UI polling never spawns overlapping subprocesses.
 */
export async function detectGitHubAuthStatus({ force = false } = {}) {
  const now = Date.now()
  if (!force && cachedAuthStatus && now - cachedAuthAt < AUTH_CACHE_TTL_MS) {
    return cachedAuthStatus
  }
  if (!force && authCheckInFlight) {
    return authCheckInFlight
  }

  const run = (async () => {
    const hasEnvToken = Boolean((process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim())
    let ghAvailable = false
    let ghAuthenticated = false

    try {
      await execFileAsync('gh', ['--version'], { timeout: 3000 })
      ghAvailable = true
      try {
        await execFileAsync('gh', ['auth', 'status'], { timeout: 4000 })
        ghAuthenticated = true
      } catch {
        ghAuthenticated = false
      }
    } catch {
      ghAvailable = false
      ghAuthenticated = false
    }

    const mode = ghAuthenticated
      ? 'gh-cli'
      : hasEnvToken
        ? 'env-token'
        : 'public-rest'

    cachedAuthStatus = {
      mode,
      ghAvailable,
      ghAuthenticated,
      hasEnvToken,
      canAccessPrivate: ghAuthenticated || hasEnvToken,
    }
    cachedAuthAt = Date.now()
    return cachedAuthStatus
  })()

  authCheckInFlight = run
  try {
    return await run
  } finally {
    if (authCheckInFlight === run) authCheckInFlight = null
  }
}

function getEnvToken() {
  return (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim() || null
}

async function ghApiJson(endpoint, { signal } = {}) {
  const { stdout } = await execFileAsync(
    'gh',
    ['api', '-H', 'Accept: application/vnd.github+json', endpoint],
    { maxBuffer: 16 * 1024 * 1024, timeout: 15_000, signal },
  )
  return JSON.parse(stdout)
}

async function fetchApiJson(endpoint, { signal, fetchImpl = fetch } = {}) {
  const url = endpoint.startsWith('http')
    ? endpoint
    : `https://api.github.com/${endpoint.replace(/^\/+/, '')}`
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'antigravity-plugin-bmad-sprint-board',
  }
  const token = getEnvToken()
  if (token) headers.Authorization = `Bearer ${token}`

  const res = await fetchImpl(url, { headers, signal })
  if (!res.ok) {
    const err = new Error(`GitHub API ${res.status} for ${endpoint}`)
    err.status = res.status
    throw err
  }
  return res.json()
}

async function requestGitHubJson(endpoint, { signal, transport = null, fetchImpl = fetch } = {}) {
  const auth = transport ? { mode: transport } : await detectGitHubAuthStatus()
  if (auth.mode === 'gh-cli') {
    try {
      return await ghApiJson(endpoint, { signal })
    } catch (err) {
      // If gh fails transiently or isn't logged in for a public repo, fall back to REST API
      if (err?.code === 'ENOENT' || /not logged into/i.test(String(err?.stderr || err?.message))) {
        return fetchApiJson(endpoint, { signal, fetchImpl })
      }
      throw err
    }
  }
  return fetchApiJson(endpoint, { signal, fetchImpl })
}

function normalizeRel(relPath) {
  return String(relPath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
}

function buildErrorHint(target, auth, err) {
  const msg = String(err?.stderr || err?.message || err)
  if (/404|Not Found|401|403|Bad credentials/i.test(msg)) {
    if (!auth.canAccessPrivate) {
      return `Cannot access ${target.displayName}. If this is a private repository, install & sign in with GitHub CLI ("gh auth login") or set GITHUB_TOKEN.`
    }
    return `Cannot access ${target.displayName} (${msg.slice(0, 140)}). Verify the repo name, branch, and GitHub permissions.`
  }
  if (/429|rate limit/i.test(msg)) {
    return `GitHub API rate limit reached for ${target.displayName}. Sign in with "gh auth login" or set GITHUB_TOKEN for higher limits.`
  }
  return `Failed to read ${target.displayName} from GitHub: ${msg.slice(0, 180)}`
}

/**
 * Synchronously check whether a remote GitHub repo's git tree is already warm
 * in the in-memory cache (so `bmad_open_board` can return instantly without
 * blocking Antigravity's host UI on GitHub network I/O).
 */
export function hasWarmGitHubTree(rawTarget, cacheTtlSec = 30) {
  const target = typeof rawTarget === 'string' ? parseGitHubWorkspace(rawTarget) : rawTarget
  if (!target) return false
  const cached = treeCache.get(target.id)
  if (!cached) return false
  const ttlMs = Math.max(5, cacheTtlSec) * 1000
  return Date.now() - cached.fetchedAt < ttlMs
}

/**
 * Load and index the repository's Git tree once (cached for `cacheTtlSec`).
 */
async function loadRepoTree(target, { cacheTtlSec = 30, forceRefresh = false, signal, fetchImpl = fetch, transport = null } = {}) {
  const cacheKey = target.id
  const ttlMs = Math.max(5, cacheTtlSec) * 1000
  const now = Date.now()

  if (!forceRefresh) {
    const cached = treeCache.get(cacheKey)
    if (cached && now - cached.fetchedAt < ttlMs) {
      return cached
    }
  }

  const auth = transport ? { mode: transport, canAccessPrivate: transport !== 'public-rest' } : await detectGitHubAuthStatus()

  try {
    let resolvedRef = target.ref
    if (!resolvedRef) {
      const repoInfo = await requestGitHubJson(`repos/${target.owner}/${target.repo}`, { signal, transport: auth.mode, fetchImpl })
      resolvedRef = repoInfo?.default_branch || 'main'
    }

    const treeData = await requestGitHubJson(
      `repos/${target.owner}/${target.repo}/git/trees/${encodeURIComponent(resolvedRef)}?recursive=1`,
      { signal, transport: auth.mode, fetchImpl },
    )

    const files = new Map() // relPath -> { sha, size }
    const dirs = new Set(['']) // relPath of directories
    const childrenByDir = new Map() // dirRel -> Map(name -> { name, type })

    const ensureDir = (dirRel) => {
      if (!childrenByDir.has(dirRel)) childrenByDir.set(dirRel, new Map())
      dirs.add(dirRel)
    }
    ensureDir('')

    for (const item of treeData?.tree ?? []) {
      if (!item || typeof item.path !== 'string') continue
      const rel = normalizeRel(item.path)
      if (!rel) continue

      // Register all ancestor directories
      const parts = rel.split('/')
      let cur = ''
      for (let i = 0; i < parts.length - 1; i += 1) {
        const parent = cur
        const seg = parts[i]
        cur = cur ? `${cur}/${seg}` : seg
        ensureDir(parent)
        ensureDir(cur)
        childrenByDir.get(parent).set(seg, { name: seg, type: 'directory' })
      }

      const parent = parts.slice(0, -1).join('/')
      const base = parts[parts.length - 1]
      ensureDir(parent)

      if (item.type === 'tree') {
        ensureDir(rel)
        childrenByDir.get(parent).set(base, { name: base, type: 'directory' })
      } else if (item.type === 'blob') {
        files.set(rel, { sha: item.sha, size: Number(item.size ?? 0) })
        childrenByDir.get(parent).set(base, { name: base, type: 'file' })
      }
    }

    const entry = {
      target,
      resolvedRef,
      fetchedAt: Date.now(),
      files,
      dirs,
      childrenByDir,
      authMode: auth.mode,
    }
    if (treeCache.size >= TREE_CACHE_MAX) {
      const oldestKey = treeCache.keys().next().value
      treeCache.delete(oldestKey)
    }
    treeCache.set(cacheKey, entry)
    return entry
  } catch (err) {
    throw new Error(buildErrorHint(target, auth, err))
  }
}

const VIEWER_BMAD_QUERY = `
query {
  viewer {
    repositories(first: 40, orderBy: { field: PUSHED_AT, direction: DESC }, affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]) {
      nodes {
        nameWithOwner
        isArchived
        defaultBranchRef { name }
        bmadConfig: object(expression: "HEAD:_bmad/config.toml") {
          ... on Blob { text }
        }
        bmadCustom: object(expression: "HEAD:_bmad/custom/config.toml") {
          ... on Blob { text }
        }
        bmadUser: object(expression: "HEAD:_bmad/custom/config.user.toml") {
          ... on Blob { text }
        }
      }
    }
  }
}
`.trim()

let viewerDiscoveryCache = null
let viewerDiscoveryAt = 0
const VIEWER_DISCOVERY_TTL_MS = 300_000

async function requestGitHubGraphql(query, { signal, transport = null, fetchImpl = fetch } = {}) {
  const auth = transport ? { mode: transport } : await detectGitHubAuthStatus()
  if (auth.mode === 'gh-cli') {
    const { stdout } = await execFileAsync(
      'gh',
      ['api', 'graphql', '-f', `query=${query}`],
      { maxBuffer: 8 * 1024 * 1024, timeout: 15_000, signal },
    )
    return JSON.parse(stdout)
  }
  const token = getEnvToken()
  if (!token) return null
  const res = await fetchImpl('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'antigravity-plugin-bmad-sprint-board',
    },
    body: JSON.stringify({ query }),
    signal,
  })
  if (!res.ok) return null
  return res.json()
}

/**
 * Discover BMAD v7+ repositories across the signed-in GitHub user's recent
 * personal, collaborator, and organization repos in ONE GraphQL request.
 * Safely returns `[]` when neither `gh` CLI nor `GITHUB_TOKEN` is available.
 */
export async function discoverViewerBmadRepos({ force = false, signal, fetchImpl = fetch, transport = null } = {}) {
  const now = Date.now()
  if (!force && viewerDiscoveryCache && now - viewerDiscoveryAt < VIEWER_DISCOVERY_TTL_MS) {
    return viewerDiscoveryCache
  }
  try {
    const auth = transport ? { mode: transport, canAccessPrivate: transport !== 'public-rest' } : await detectGitHubAuthStatus({ force })
    if (!auth.canAccessPrivate) {
      return []
    }
    const resp = await requestGitHubGraphql(VIEWER_BMAD_QUERY, { signal, transport: auth.mode, fetchImpl })
    const nodes = resp?.data?.viewer?.repositories?.nodes
    if (!Array.isArray(nodes)) return []

    const found = []
    for (const node of nodes) {
      if (!node || node.isArchived || !node.nameWithOwner) continue
      const cfg = node.bmadConfig?.text ?? ''
      const custom = node.bmadCustom?.text ?? ''
      const user = node.bmadUser?.text ?? ''
      if (!cfg && !custom && !user) continue

      const hasOutputFolder = /output_folder\s*=/.test(cfg)
        || /output_folder\s*=/.test(custom)
        || /output_folder\s*=/.test(user)
      const bmadVersion = hasOutputFolder ? 'v7' : (cfg ? 'v6' : 'none')
      if (bmadVersion === 'none') continue

      const parsed = parseGitHubWorkspace(node.nameWithOwner)
      if (!parsed) continue
      found.push({
        path: parsed.id,
        name: parsed.displayName,
        kind: 'github',
        bmadVersion,
        defaultBranch: node.defaultBranchRef?.name ?? null,
        source: 'github-viewer',
      })
    }

    viewerDiscoveryCache = found
    viewerDiscoveryAt = now
    return found
  } catch {
    return []
  }
}

export function clearGitHubCache(workspaceId = null) {
  if (!workspaceId) {
    treeCache.clear()
    blobCache.clear()
    viewerDiscoveryCache = null
    viewerDiscoveryAt = 0
    return
  }
  treeCache.delete(workspaceId)
}

/**
 * Quick check whether a remote GitHub repository has BMAD v7+ (`_bmad/config.toml`).
 * Returns `'v7' | 'v6' | 'none'`. Never throws (returns `'none'` on inaccessible repos).
 */
export async function probeRemoteBmadQuick(rawTarget, options = {}) {
  const target = typeof rawTarget === 'string' ? parseGitHubWorkspace(rawTarget) : rawTarget
  if (!target) return 'none'
  try {
    const io = await createGitHubIo(target, { cacheTtlSec: 300, ...options })
    const cfgStat = await io.stat('_bmad/config.toml')
    if (cfgStat.ok && cfgStat.isFile) {
      const text = await io.read('_bmad/config.toml')
      if (/output_folder\s*=/.test(text)) return 'v7'
      for (const rel of ['_bmad/custom/config.toml', '_bmad/custom/config.user.toml']) {
        const s = await io.stat(rel)
        if (s.ok && s.isFile && /output_folder\s*=/.test(await io.read(rel))) return 'v7'
      }
      return 'v6'
    }
    const v6 = await io.stat('_bmad-output/implementation-artifacts/sprint-status.yaml')
    if (v6.ok && v6.isFile) return 'v6'
  } catch {
    // Inaccessible or non-BMAD repo
  }
  return 'none'
}

/**
 * Create a read-only `{ read, list, stat }` IO adapter backed by a remote GitHub repo.
 */
export async function createGitHubIo(rawTarget, {
  cacheTtlSec = 30,
  forceRefresh = false,
  signal,
  fetchImpl = fetch,
  transport = null,
} = {}) {
  const target = typeof rawTarget === 'string' ? parseGitHubWorkspace(rawTarget) : rawTarget
  if (!target) throw new Error(`Invalid GitHub workspace: ${rawTarget}`)

  const tree = await loadRepoTree(target, { cacheTtlSec, forceRefresh, signal, fetchImpl, transport })
  const authMode = tree.authMode

  return {
    rootDir: target.id,
    kind: 'github',
    target,
    resolvedRef: tree.resolvedRef,
    authMode,

    absPath(relPath) {
      const rel = normalizeRel(relPath)
      return `https://github.com/${target.owner}/${target.repo}/blob/${encodeURIComponent(tree.resolvedRef)}/${rel}`
    },

    async stat(relPath, sig) {
      if (sig?.aborted) return { ok: false, code: 'ABORTED' }
      const rel = normalizeRel(relPath)
      if (tree.dirs.has(rel)) {
        return { ok: true, isDirectory: true, isFile: false, mtimeMs: tree.fetchedAt }
      }
      if (tree.files.has(rel)) {
        return { ok: true, isDirectory: false, isFile: true, mtimeMs: tree.fetchedAt }
      }
      return { ok: false, code: 'ENOENT' }
    },

    async list(relPath, sig) {
      if (sig?.aborted) throw new Error('Aborted')
      const rel = normalizeRel(relPath)
      const map = tree.childrenByDir.get(rel)
      if (!map) {
        const err = new Error(`ENOENT: ${rel}`)
        err.code = 'ENOENT'
        throw err
      }
      return [...map.values()]
    },

    async read(relPath, sig) {
      if (sig?.aborted) throw new Error('Aborted')
      const rel = normalizeRel(relPath)
      const fileMeta = tree.files.get(rel)
      if (!fileMeta) {
        const err = new Error(`ENOENT: ${rel}`)
        err.code = 'ENOENT'
        throw err
      }
      const blobKey = `${target.owner}/${target.repo}:${fileMeta.sha}`
      if (blobCache.has(blobKey)) {
        return blobCache.get(blobKey)
      }

      let text = null
      // For unauthenticated public repos, raw.githubusercontent.com avoids GitHub's 60 req/hr API cap
      if (authMode === 'public-rest') {
        const rawUrl = `https://raw.githubusercontent.com/${target.owner}/${target.repo}/${encodeURIComponent(tree.resolvedRef)}/${rel.split('/').map(encodeURIComponent).join('/')}`
        const res = await fetchImpl(rawUrl, { signal: sig })
        if (res.ok) {
          text = await res.text()
        }
      }

      if (text == null) {
        const blob = await requestGitHubJson(
          `repos/${target.owner}/${target.repo}/git/blobs/${fileMeta.sha}`,
          { signal: sig, transport: authMode, fetchImpl },
        )
        if (blob?.encoding === 'base64' && typeof blob.content === 'string') {
          text = Buffer.from(blob.content.replace(/\n/g, ''), 'base64').toString('utf8')
        } else if (typeof blob?.content === 'string') {
          text = blob.content
        } else {
          throw new Error(`Unsupported GitHub blob encoding for ${rel}`)
        }
      }

      if (blobCache.size > 400) {
        const firstKey = blobCache.keys().next().value
        blobCache.delete(firstKey)
      }
      blobCache.set(blobKey, text)
      return text
    },
  }
}
