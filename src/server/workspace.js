/**
 * Workspace resolution, local + remote GitHub Antigravity project discovery,
 * BMAD v7 scanning, portfolio aggregation, and safe read-only file preview.
 */

import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import {
  clearGitHubCache,
  createGitHubIo,
  createNodeIo,
  detectGitHubAuthStatus,
  getCachedGitHubAuthStatus,
  hasWarmGitHubTree,
  parseGitHubWorkspace,
  scanProject,
  serializeProject,
} from '../core/index.js'
import {
  expandUserPath,
  listKnownWorkspaces,
  loadSettings,
  normalizeWorkspaceId,
  recordWorkspace,
  updateSettings,
} from '../state/settings.js'
import { computeLiveOverlay, loadActivity } from '../state/activity.js'
import {
  detectBmadQuick,
  discoverLocalWorkspaces,
  discoverRemoteWorkspaces,
  scanDirectoryForBmad,
} from './discovery.js'

const MAX_PREVIEW_BYTES = 64 * 1024
const LOCAL_DISCOVERY_TTL_MS = 15_000
const REMOTE_DISCOVERY_TTL_MS = 60_000
const REMOTE_PORTFOLIO_CACHE_TTL_MS = 5 * 60_000

const lastLocalDiscoveryByKey = new Map()
const remoteDiscoveryStateByKey = new Map()
const remotePortfolioSummaryCache = new Map()

function existsDirSync(p) {
  try {
    return fsSync.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function isWorkspaceReachableSync(wsId, settings) {
  if (!wsId) return false
  if (parseGitHubWorkspace(wsId)) {
    return Boolean(settings.remote?.enableGitHubProjects)
  }
  return existsDirSync(wsId)
}

function registerDiscoveredItems(dataDir, items) {
  for (const item of items) {
    recordWorkspace(dataDir, item.path, {
      bmadVersion: item.bmadVersion,
      selectIfEmpty: item.bmadVersion === 'v7',
    })
  }
}

/**
 * Fast local-only workspace discovery (zero network / zero subprocesses).
 */
export async function syncLocalWorkspaces(dataDir, {
  force = false,
  mcpRoots = [],
  geminiDir = undefined,
} = {}) {
  const settings = loadSettings(dataDir)
  const includeGitHub = Boolean(settings.remote?.enableGitHubProjects && settings.remote?.autoDiscoverGitHub)
  const cacheKey = `${dataDir}::${geminiDir ?? ''}`
  const now = Date.now()
  if (!force && now - (lastLocalDiscoveryByKey.get(cacheKey) ?? 0) < LOCAL_DISCOVERY_TTL_MS) {
    return { discoveredCount: 0, found: [], githubCandidates: null }
  }
  lastLocalDiscoveryByKey.set(cacheKey, now)

  const { found, githubCandidates } = await discoverLocalWorkspaces({
    geminiDir,
    includeGitHub,
  })

  // Also check MCP client roots and process.cwd()
  const extraCandidates = [...(mcpRoots ?? [])]
  if (existsDirSync(process.cwd())) extraCandidates.push(process.cwd())

  const seen = new Set(found.map((f) => normalizeWorkspaceId(f.path)))
  for (const raw of extraCandidates) {
    const abs = expandUserPath(raw)
    if (!abs || seen.has(abs) || !existsDirSync(abs)) continue
    const ver = detectBmadQuick(abs)
    if (ver !== 'none') {
      seen.add(abs)
      found.push({ path: abs, name: path.basename(abs), kind: 'local', bmadVersion: ver, source: 'root' })
    }
  }

  registerDiscoveredItems(dataDir, found)
  return { discoveredCount: found.length, found, githubCandidates }
}

/**
 * Kick off remote GitHub BMAD project discovery in the background (non-blocking),
 * deduplicated per dataDir with a 60s TTL.
 */
export function triggerBackgroundRemoteDiscovery(dataDir, {
  force = false,
  geminiDir = undefined,
  githubCandidates = undefined,
  githubProbeOptions = undefined,
} = {}) {
  const settings = loadSettings(dataDir)
  if (!settings.remote?.enableGitHubProjects || !settings.remote?.autoDiscoverGitHub) {
    return { running: false, lastCompletedAt: null, foundCount: 0 }
  }

  const cacheKey = `${dataDir}::${geminiDir ?? ''}`
  const existing = remoteDiscoveryStateByKey.get(cacheKey) ?? {
    running: false,
    promise: null,
    lastCompletedAt: null,
    foundCount: 0,
  }

  if (existing.running && existing.promise) {
    return {
      running: true,
      lastCompletedAt: existing.lastCompletedAt,
      foundCount: existing.foundCount,
    }
  }

  const now = Date.now()
  if (!force && existing.lastCompletedAt && now - existing.lastCompletedAt < REMOTE_DISCOVERY_TTL_MS) {
    return {
      running: false,
      lastCompletedAt: existing.lastCompletedAt,
      foundCount: existing.foundCount,
    }
  }

  const entry = {
    running: true,
    promise: null,
    lastCompletedAt: existing.lastCompletedAt,
    foundCount: existing.foundCount,
  }

  const task = (async () => {
    try {
      if (!githubProbeOptions?.transport) {
        await detectGitHubAuthStatus({ force }).catch(() => null)
      }
      const remoteFound = await discoverRemoteWorkspaces({
        geminiDir,
        githubCandidates: githubCandidates ?? undefined,
        force,
        githubProbeOptions,
      })
      registerDiscoveredItems(dataDir, remoteFound)
      entry.foundCount = remoteFound.length
      return remoteFound
    } catch {
      return []
    } finally {
      entry.running = false
      entry.lastCompletedAt = Date.now()
      entry.promise = null
    }
  })()

  entry.promise = task
  remoteDiscoveryStateByKey.set(cacheKey, entry)

  return {
    running: true,
    lastCompletedAt: entry.lastCompletedAt,
    foundCount: entry.foundCount,
  }
}

/**
 * Run full Antigravity Desktop + CLI project discovery (local + remote GitHub when
 * enabled in Settings) and await both phases. Used by explicit "Auto-Discover" action.
 */
export async function syncDiscoveredWorkspaces(dataDir, {
  force = false,
  mcpRoots = [],
  geminiDir = undefined,
  githubProbeOptions = undefined,
} = {}) {
  const localRes = await syncLocalWorkspaces(dataDir, { force, mcpRoots, geminiDir })
  const settings = loadSettings(dataDir)
  const includeGitHub = Boolean(settings.remote?.enableGitHubProjects && settings.remote?.autoDiscoverGitHub)

  let remoteFound = []
  if (includeGitHub) {
    triggerBackgroundRemoteDiscovery(dataDir, {
      force,
      geminiDir,
      githubCandidates: localRes.githubCandidates,
      githubProbeOptions,
    })
    const cacheKey = `${dataDir}::${geminiDir ?? ''}`
    const st = remoteDiscoveryStateByKey.get(cacheKey)
    if (st?.promise) {
      remoteFound = await st.promise
    }
  }

  const seen = new Set(localRes.found.map((f) => normalizeWorkspaceId(f.path)))
  const combined = [...localRes.found]
  for (const item of remoteFound) {
    const id = normalizeWorkspaceId(item.path)
    if (seen.has(id)) continue
    seen.add(id)
    combined.push(item)
  }

  return { discoveredCount: combined.length, found: combined }
}

/**
 * Scan a user-specified parent directory (e.g. `~/Projects`) for BMAD v7+
 * repositories, register all discovered projects, and select the first v7 hit.
 */
export function scanAndRegisterFolder(dataDir, rawFolderPath, { maxDepth = 3 } = {}) {
  if (parseGitHubWorkspace(rawFolderPath)) {
    throw new Error('Scan Folder is for local parent directories (like ~/projects). To open a GitHub repo, click "Open Workspace".')
  }
  const expanded = expandUserPath(rawFolderPath)
  if (!expanded) throw new Error('Please enter a folder path to scan.')
  const found = scanDirectoryForBmad(expanded, { maxDepth })
  for (const item of found) {
    recordWorkspace(dataDir, item.path, {
      bmadVersion: item.bmadVersion,
      selectIfEmpty: false,
    })
  }
  const firstV7 = found.find((f) => f.bmadVersion === 'v7') ?? found[0] ?? null
  if (firstV7) {
    updateSettings(dataDir, { workspaces: { selectedWorkspace: firstV7.path } })
  }
  return { scannedDir: expanded, found, selected: firstV7?.path ?? null }
}

/**
 * Resolve the target workspace identifier (local path or `github:owner/repo[@ref]`).
 */
export function resolveWorkspacePath(explicitPath, settings, mcpRoots = []) {
  if (explicitPath && typeof explicitPath === 'string' && explicitPath.trim()) {
    const norm = normalizeWorkspaceId(explicitPath)
    if (norm && isWorkspaceReachableSync(norm, settings)) return norm
  }

  if (settings.workspaces.selectedWorkspace && isWorkspaceReachableSync(settings.workspaces.selectedWorkspace, settings)) {
    return settings.workspaces.selectedWorkspace
  }

  const known = listKnownWorkspaces(settings)
  // Prefer local v7 projects first for instant startup, then remote v7
  const preferredLocal = known.find((ws) => ws.bmadVersion === 'v7' && !parseGitHubWorkspace(ws.path) && isWorkspaceReachableSync(ws.path, settings))
  if (preferredLocal) return preferredLocal.path

  const preferred = known.find((ws) => ws.bmadVersion === 'v7' && isWorkspaceReachableSync(ws.path, settings))
  if (preferred) return preferred.path

  for (const ws of known) {
    if (isWorkspaceReachableSync(ws.path, settings)) return ws.path
  }

  for (const root of mcpRoots ?? []) {
    const abs = expandUserPath(root)
    if (abs && existsDirSync(abs) && detectBmadQuick(abs) !== 'none') return abs
  }

  const cwd = process.cwd()
  if (detectBmadQuick(cwd) !== 'none') {
    return cwd
  }

  return null
}

const remoteScanInFlight = new Map()

async function scanWorkspaceById(wsId, settings, { forceRefresh = false, githubOptions = undefined } = {}) {
  const gh = parseGitHubWorkspace(wsId)
  if (gh) {
    if (!settings.remote?.enableGitHubProjects) {
      throw new Error('Remote GitHub projects are disabled in Settings. Enable "Remote GitHub projects" in the Settings tab to inspect GitHub repositories.')
    }
    if (!forceRefresh && remoteScanInFlight.has(gh.id)) {
      return remoteScanInFlight.get(gh.id)
    }
    if (forceRefresh) clearGitHubCache(gh.id)
    const task = (async () => {
      const io = await createGitHubIo(gh, {
        cacheTtlSec: settings.remote?.cacheTtlSec ?? 30,
        forceRefresh,
        ...(githubOptions ?? {}),
      })
      const scan = await scanProject(io)
      return { scan, resolvedRef: io.resolvedRef, kind: 'github' }
    })()
    remoteScanInFlight.set(gh.id, task)
    try {
      return await task
    } finally {
      if (remoteScanInFlight.get(gh.id) === task) {
        remoteScanInFlight.delete(gh.id)
      }
    }
  }

  const io = createNodeIo(wsId)
  const scan = await scanProject(io)
  return { scan, resolvedRef: null, kind: 'local' }
}

/**
 * Scan a local or remote GitHub workspace and attach live Antigravity agent
 * overlay + portfolio + settings + remote auth/discovery status.
 *
 * Local discovery runs immediately (< 20ms). Remote GitHub discovery is launched
 * in the background so initial board load is never blocked by GitHub API calls.
 * When `deferRemoteScan` is true (interactive MCP App launch) and the target
 * workspace is an uncached remote GitHub repo, this kicks off the remote scan
 * in the background and returns immediately with `remoteLoading: true` so
 * Antigravity mounts our skeleton iframe instead of waiting on a host text loader.
 */
export async function loadBoardSnapshot({
  dataDir,
  workspacePath = null,
  initiativeSlug = null,
  view = null,
  mcpRoots = [],
  includePortfolio = true,
  forceDiscover = false,
  forceRefresh = false,
  deferRemoteScan = false,
  geminiDir = undefined,
  githubOptions = undefined,
} = {}) {
  // 1. Instant local discovery first (zero network / zero subprocesses)
  const localDiscovery = await syncLocalWorkspaces(dataDir, {
    force: forceDiscover,
    mcpRoots,
    geminiDir,
  })

  // 2. Kick off remote GitHub discovery in the background without blocking initial render
  const remoteDiscovery = triggerBackgroundRemoteDiscovery(dataDir, {
    force: forceDiscover,
    geminiDir,
    githubCandidates: localDiscovery.githubCandidates,
    githubProbeOptions: githubOptions,
  })

  let settings = loadSettings(dataDir)
  const resolvedWs = resolveWorkspacePath(workspacePath, settings, mcpRoots)
  const resolvedGh = resolvedWs ? parseGitHubWorkspace(resolvedWs) : null
  const shouldDeferRemote = Boolean(
    deferRemoteScan
    && resolvedGh
    && settings.remote?.enableGitHubProjects
    && !forceRefresh
    && !hasWarmGitHubTree(resolvedGh, settings.remote?.cacheTtlSec ?? 30),
  )

  // Non-blocking remote auth status: use cached status immediately; warm in background if uncached
  let remoteStatus = getCachedGitHubAuthStatus()
  if (!remoteStatus) {
    const hasEnvToken = Boolean((process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim())
    if (resolvedGh && !shouldDeferRemote) {
      remoteStatus = await detectGitHubAuthStatus({ force: forceRefresh })
    } else {
      void detectGitHubAuthStatus({ force: forceRefresh }).catch(() => null)
      remoteStatus = {
        mode: hasEnvToken ? 'env-token' : 'checking',
        pending: !hasEnvToken,
        ghAvailable: false,
        ghAuthenticated: false,
        hasEnvToken,
        canAccessPrivate: hasEnvToken,
      }
    }
  } else if (forceRefresh) {
    void detectGitHubAuthStatus({ force: true }).catch(() => null)
  }

  let project = null
  let remoteError = null
  let remoteLoading = false

  if (shouldDeferRemote && resolvedGh) {
    // Warm remote workspace scan asynchronously; return immediately so UI mounts skeleton
    remoteLoading = true
    void scanWorkspaceById(resolvedWs, settings, { forceRefresh: false, githubOptions }).catch(() => null)
    project = {
      scannedAt: new Date().toISOString(),
      workspacePath: resolvedWs,
      workspaceName: resolvedGh.displayName,
      workspaceKind: 'github',
      remoteRef: resolvedGh.ref ?? null,
      remoteWebUrl: resolvedGh.webUrl ?? null,
      version: 'v7',
      config: { outputFolder: null, activeInitiative: null },
      programs: [],
      selectedInitiative: null,
      summaries: [],
      initiatives: [],
      unreadable: [],
      statusOrder: [],
      knownStatus: [],
      buckets: {},
    }
  } else if (resolvedWs) {
    try {
      const { scan, resolvedRef, kind } = await scanWorkspaceById(resolvedWs, settings, {
        forceRefresh,
        githubOptions,
      })
      const rememberedSlug = initiativeSlug
        ?? settings.workspaces.selectedInitiativeByWorkspace[resolvedWs]
        ?? null
      project = serializeProject(scan, resolvedWs, rememberedSlug)
      if (kind === 'github' && resolvedRef) {
        project.remoteRef = resolvedRef
      }

      if (scan.version !== 'none') {
        settings = recordWorkspace(dataDir, resolvedWs, {
          bmadVersion: scan.version,
          selectIfEmpty: true,
        })
      }

      const normExplicit = workspacePath ? normalizeWorkspaceId(workspacePath) : null
      if (normExplicit && normExplicit === resolvedWs) {
        settings = updateSettings(dataDir, {
          workspaces: {
            selectedWorkspace: resolvedWs,
            ...(initiativeSlug ? { selectedInitiativeByWorkspace: { [resolvedWs]: initiativeSlug } } : {}),
          },
        })
      } else if (initiativeSlug && resolvedWs) {
        settings = updateSettings(dataDir, {
          workspaces: {
            selectedInitiativeByWorkspace: { [resolvedWs]: initiativeSlug },
          },
        })
      }
    } catch (err) {
      // If an explicit remote select failed, propagate so the UI shows the exact error
      if (workspacePath && parseGitHubWorkspace(workspacePath)) {
        throw err
      }
      remoteError = err instanceof Error ? err.message : String(err)
      const gh = parseGitHubWorkspace(resolvedWs)
      project = {
        scannedAt: new Date().toISOString(),
        workspacePath: resolvedWs,
        workspaceName: gh ? gh.displayName : path.basename(resolvedWs),
        workspaceKind: gh ? 'github' : 'local',
        remoteRef: gh?.ref ?? null,
        remoteWebUrl: gh?.webUrl ?? null,
        version: 'none',
        config: { outputFolder: null, activeInitiative: null },
        programs: [],
        selectedInitiative: null,
        summaries: [],
        initiatives: [],
        unreadable: [],
        statusOrder: [],
        knownStatus: [],
        buckets: {},
      }
    }
  } else {
    project = {
      scannedAt: new Date().toISOString(),
      workspacePath: null,
      workspaceName: null,
      workspaceKind: 'local',
      remoteRef: null,
      remoteWebUrl: null,
      version: 'none',
      config: { outputFolder: null, activeInitiative: null },
      programs: [],
      selectedInitiative: null,
      summaries: [],
      initiatives: [],
      unreadable: [],
      statusOrder: [],
      knownStatus: [],
      buckets: {},
    }
  }

  const activityState = loadActivity(dataDir)
  const selectedInit = project.initiatives.find((i) => i.slug === project.selectedInitiative)
    ?? project.initiatives[0]
    ?? null

  const live = resolvedWs
    ? computeLiveOverlay(activityState, selectedInit, {
        workspacePath: resolvedWs,
        staleTimeoutSec: settings.live.staleAgentTimeoutSec,
      })
    : {
        now: Date.now(),
        activeCount: 0,
        parallelCount: 0,
        totalTracked: 0,
        agents: [],
        activeByTicket: {},
        warnings: [],
        events: [],
      }

  const globalLive = computeLiveOverlay(activityState, null, {
    workspacePath: null,
    staleTimeoutSec: settings.live.staleAgentTimeoutSec,
  })

  const portfolio = includePortfolio
    ? await loadPortfolioSummaries(settings, globalLive, resolvedWs, remoteLoading ? null : project)
    : []

  return {
    view: view ?? null,
    project,
    selectedInitiative: selectedInit,
    live,
    portfolio,
    settings,
    remoteStatus,
    remoteDiscovery,
    remoteLoading,
    remoteError,
  }
}

async function loadPortfolioSummaries(settings, globalLive, currentWs, currentProject) {
  const known = listKnownWorkspaces(settings).slice(0, 20)
  const activeByWs = new Map()
  for (const ag of globalLive.agents) {
    if (!ag.active || !ag.workspacePath) continue
    const key = path.resolve(ag.workspacePath)
    activeByWs.set(key, (activeByWs.get(key) ?? 0) + 1)
  }

  const results = await Promise.all(known.map(async (ws) => {
    const gh = parseGitHubWorkspace(ws.path)
    const id = gh ? gh.id : path.resolve(ws.path)
    const kind = gh ? 'github' : 'local'
    const exists = gh ? Boolean(settings.remote?.enableGitHubProjects) : existsDirSync(id)
    const activeAgents = gh ? 0 : (activeByWs.get(id) ?? 0)

    if (!exists) {
      return {
        path: id,
        name: ws.name,
        kind,
        pinned: ws.pinned,
        exists: false,
        version: ws.bmadVersion ?? 'none',
        activeAgents,
        initiativesCount: 0,
        unfinished: 0,
        contradictions: 0,
        settled: 0,
        tickets: 0,
        activeInitiative: null,
        selected: id === currentWs,
      }
    }

    // Selected workspace: reuse the already-scanned project (and cache if GitHub)
    if (id === currentWs && currentProject) {
      const activeInit = currentProject.initiatives.find((i) => i.slug === currentProject.selectedInitiative)
        ?? currentProject.initiatives[0]
        ?? null
      const summary = {
        path: id,
        name: gh ? gh.displayName : ws.name,
        kind,
        pinned: ws.pinned,
        exists: true,
        version: currentProject.version,
        activeAgents,
        initiativesCount: currentProject.initiatives.length,
        unfinished: activeInit?.health.unfinished ?? 0,
        contradictions: activeInit?.health.contradictions ?? 0,
        settled: activeInit?.counts.settled ?? 0,
        tickets: activeInit?.counts.tickets ?? 0,
        activeInitiative: activeInit?.slug ?? null,
        selected: true,
      }
      if (gh) {
        remotePortfolioSummaryCache.set(id, { summary, fetchedAt: Date.now() })
      }
      return summary
    }

    // Non-selected remote GitHub repos: NEVER block initial render on remote API scans.
    // Return cached stats when warm, or a lightweight metadata entry immediately.
    if (gh) {
      const cached = remotePortfolioSummaryCache.get(id)
      if (cached && Date.now() - cached.fetchedAt < REMOTE_PORTFOLIO_CACHE_TTL_MS) {
        return { ...cached.summary, pinned: ws.pinned, selected: false }
      }
      return {
        path: id,
        name: gh.displayName,
        kind: 'github',
        pinned: ws.pinned,
        exists: true,
        version: ws.bmadVersion ?? 'v7',
        activeAgents: 0,
        initiativesCount: 0,
        unfinished: 0,
        contradictions: 0,
        settled: 0,
        tickets: 0,
        activeInitiative: null,
        selected: false,
        remoteStatsDeferred: true,
      }
    }

    // Local workspace: fast disk scan
    try {
      const { scan } = await scanWorkspaceById(id, settings)
      const proj = serializeProject(scan, id)
      const activeInit = proj.initiatives.find((i) => i.slug === proj.selectedInitiative)
        ?? proj.initiatives[0]
        ?? null
      return {
        path: id,
        name: ws.name,
        kind: 'local',
        pinned: ws.pinned,
        exists: true,
        version: proj.version,
        activeAgents,
        initiativesCount: proj.initiatives.length,
        unfinished: activeInit?.health.unfinished ?? 0,
        contradictions: activeInit?.health.contradictions ?? 0,
        settled: activeInit?.counts.settled ?? 0,
        tickets: activeInit?.counts.tickets ?? 0,
        activeInitiative: activeInit?.slug ?? null,
        selected: false,
      }
    } catch {
      return {
        path: id,
        name: ws.name,
        kind: 'local',
        pinned: ws.pinned,
        exists: true,
        version: ws.bmadVersion ?? 'none',
        activeAgents,
        initiativesCount: 0,
        unfinished: 0,
        contradictions: 0,
        settled: 0,
        tickets: 0,
        activeInitiative: null,
        selected: false,
      }
    }
  }))

  return results
}

/**
 * Safely read a workspace-contained file (local or remote GitHub) for the
 * built-in read-only preview drawer.
 */
export async function readSafeFilePreview(workspacePath, relOrAbsPath, { settings = null, githubOptions = undefined } = {}) {
  if (!workspacePath) throw new Error('No workspace selected.')

  const gh = parseGitHubWorkspace(workspacePath)
  if (gh) {
    const cleanRel = String(relOrAbsPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
    if (!cleanRel || cleanRel.includes('..')) {
      throw new Error('Invalid relative path for remote file preview.')
    }
    const io = await createGitHubIo(gh, {
      cacheTtlSec: settings?.remote?.cacheTtlSec ?? 30,
      ...(githubOptions ?? {}),
    })
    const rawText = await io.read(cleanRel)
    const buf = Buffer.from(rawText, 'utf8')
    const truncated = buf.length > MAX_PREVIEW_BYTES
    return {
      path: cleanRel,
      absPath: cleanRel,
      fileUri: null,
      webUrl: io.absPath(cleanRel),
      sizeBytes: buf.length,
      truncated,
      content: truncated ? buf.subarray(0, MAX_PREVIEW_BYTES).toString('utf8') : rawText,
    }
  }

  const root = await fs.realpath(expandUserPath(workspacePath))
  const candidate = path.isAbsolute(relOrAbsPath)
    ? path.resolve(relOrAbsPath)
    : path.resolve(root, relOrAbsPath)
  const resolved = await fs.realpath(candidate)
  const rel = path.relative(root, resolved)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Access denied: file is outside the selected workspace.')
  }
  const stat = await fs.stat(resolved)
  if (!stat.isFile()) throw new Error('Target is not a file.')

  const fh = await fs.open(resolved, 'r')
  try {
    const buf = Buffer.alloc(Math.min(stat.size, MAX_PREVIEW_BYTES))
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    return {
      path: rel.replace(/\\/g, '/'),
      absPath: resolved,
      fileUri: `file://${encodeURI(resolved.replace(/\\/g, '/'))}`,
      sizeBytes: stat.size,
      truncated: stat.size > MAX_PREVIEW_BYTES,
      content: buf.subarray(0, bytesRead).toString('utf8'),
    }
  } finally {
    await fh.close()
  }
}
