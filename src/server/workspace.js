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
  discoverAntigravityWorkspaces,
  scanDirectoryForBmad,
} from './discovery.js'

const MAX_PREVIEW_BYTES = 64 * 1024
const DISCOVERY_TTL_MS = 15_000

const lastDiscoveryByDataDir = new Map()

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

/**
 * Run Antigravity Desktop + CLI project discovery (local + remote GitHub when
 * enabled in Settings) and register any BMAD projects found into settings.json.
 */
export async function syncDiscoveredWorkspaces(dataDir, {
  force = false,
  mcpRoots = [],
  geminiDir = undefined,
  githubProbeOptions = undefined,
} = {}) {
  const settings = loadSettings(dataDir)
  const includeGitHub = Boolean(settings.remote?.enableGitHubProjects && settings.remote?.autoDiscoverGitHub)
  const cacheKey = `${dataDir}::${geminiDir ?? ''}::${includeGitHub ? 'gh' : 'local'}`
  const now = Date.now()
  if (!force && now - (lastDiscoveryByDataDir.get(cacheKey) ?? 0) < DISCOVERY_TTL_MS) {
    return { discoveredCount: 0, found: [] }
  }
  lastDiscoveryByDataDir.set(cacheKey, now)

  const found = await discoverAntigravityWorkspaces({
    geminiDir,
    includeGitHub,
    force,
    githubProbeOptions,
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

  for (const item of found) {
    recordWorkspace(dataDir, item.path, {
      bmadVersion: item.bmadVersion,
      selectIfEmpty: item.bmadVersion === 'v7',
    })
  }

  return { discoveredCount: found.length, found }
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
  // Prefer v7 projects first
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

async function scanWorkspaceById(wsId, settings, { forceRefresh = false, githubOptions = undefined } = {}) {
  const gh = parseGitHubWorkspace(wsId)
  if (gh) {
    if (!settings.remote?.enableGitHubProjects) {
      throw new Error('Remote GitHub projects are disabled in Settings. Enable "Remote GitHub projects" in the Settings tab to inspect GitHub repositories.')
    }
    if (forceRefresh) clearGitHubCache(gh.id)
    const io = await createGitHubIo(gh, {
      cacheTtlSec: settings.remote?.cacheTtlSec ?? 30,
      forceRefresh,
      ...(githubOptions ?? {}),
    })
    const scan = await scanProject(io)
    return { scan, resolvedRef: io.resolvedRef, kind: 'github' }
  }

  const io = createNodeIo(wsId)
  const scan = await scanProject(io)
  return { scan, resolvedRef: null, kind: 'local' }
}

/**
 * Scan a local or remote GitHub workspace and attach live Antigravity agent
 * overlay + portfolio + settings + remote auth status.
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
  geminiDir = undefined,
  githubOptions = undefined,
} = {}) {
  await syncDiscoveredWorkspaces(dataDir, {
    force: forceDiscover,
    mcpRoots,
    geminiDir,
    githubProbeOptions: githubOptions,
  })

  let settings = loadSettings(dataDir)
  const resolvedWs = resolveWorkspacePath(workspacePath, settings, mcpRoots)
  const remoteStatus = await detectGitHubAuthStatus({ force: forceRefresh })

  let project = null
  let remoteError = null

  if (resolvedWs) {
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

  const live = computeLiveOverlay(activityState, selectedInit, {
    workspacePath: project.workspaceKind === 'local' ? resolvedWs : null,
    staleTimeoutSec: settings.live.staleAgentTimeoutSec,
  })

  const globalLive = computeLiveOverlay(activityState, null, {
    workspacePath: null,
    staleTimeoutSec: settings.live.staleAgentTimeoutSec,
  })

  const portfolio = includePortfolio
    ? await loadPortfolioSummaries(settings, globalLive, resolvedWs, project, githubOptions)
    : []

  return {
    view: view ?? null,
    project,
    selectedInitiative: selectedInit,
    live,
    portfolio,
    settings,
    remoteStatus,
    remoteError,
  }
}

async function loadPortfolioSummaries(settings, globalLive, currentWs, currentProject, githubOptions) {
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

    try {
      let proj
      if (id === currentWs && currentProject) {
        proj = currentProject
      } else {
        const { scan } = await scanWorkspaceById(id, settings, { githubOptions })
        proj = serializeProject(scan, id)
      }
      const activeInit = proj.initiatives.find((i) => i.slug === proj.selectedInitiative)
        ?? proj.initiatives[0]
        ?? null
      return {
        path: id,
        name: gh ? gh.displayName : ws.name,
        kind,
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
        selected: id === currentWs,
      }
    } catch {
      return {
        path: id,
        name: gh ? gh.displayName : ws.name,
        kind,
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
        selected: id === currentWs,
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
