/**
 * Workspace resolution, Antigravity project auto-discovery, BMAD v7 scanning,
 * portfolio aggregation, and safe read-only file preview for the MCP server.
 */

import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import { createNodeIo, scanProject, serializeProject } from '../core/index.js'
import {
  expandUserPath,
  listKnownWorkspaces,
  loadSettings,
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

/**
 * Run Antigravity Desktop + CLI project discovery and register any BMAD
 * projects found into `${PLUGIN_DATA}/settings.json`.
 */
export async function syncDiscoveredWorkspaces(dataDir, {
  force = false,
  mcpRoots = [],
  geminiDir = undefined,
} = {}) {
  const cacheKey = `${dataDir}::${geminiDir ?? ''}`
  const now = Date.now()
  if (!force && now - (lastDiscoveryByDataDir.get(cacheKey) ?? 0) < DISCOVERY_TTL_MS) {
    return { discoveredCount: 0, found: [] }
  }
  lastDiscoveryByDataDir.set(cacheKey, now)

  const found = await discoverAntigravityWorkspaces({ geminiDir })

  // Also check MCP client roots and process.cwd()
  const extraCandidates = [...(mcpRoots ?? [])]
  if (existsDirSync(process.cwd())) extraCandidates.push(process.cwd())

  const seen = new Set(found.map((f) => path.resolve(f.path)))
  for (const raw of extraCandidates) {
    const abs = expandUserPath(raw)
    if (!abs || seen.has(abs) || !existsDirSync(abs)) continue
    const ver = detectBmadQuick(abs)
    if (ver !== 'none') {
      seen.add(abs)
      found.push({ path: abs, name: path.basename(abs), bmadVersion: ver, source: 'root' })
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
 * Resolve the target workspace path using explicit args, persisted selection,
 * discovered workspaces, optional MCP roots, or cwd fallback.
 */
export function resolveWorkspacePath(explicitPath, settings, mcpRoots = []) {
  if (explicitPath && typeof explicitPath === 'string' && explicitPath.trim()) {
    const abs = expandUserPath(explicitPath)
    if (abs && existsDirSync(abs)) return abs
  }

  if (settings.workspaces.selectedWorkspace && existsDirSync(settings.workspaces.selectedWorkspace)) {
    return settings.workspaces.selectedWorkspace
  }

  const known = listKnownWorkspaces(settings)
  // Prefer v7 projects first
  const preferred = known.find((ws) => ws.bmadVersion === 'v7' && existsDirSync(ws.path))
  if (preferred) return preferred.path

  for (const ws of known) {
    if (existsDirSync(ws.path)) return ws.path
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

/**
 * Scan a workspace and attach live Antigravity agent overlay + portfolio + settings.
 */
export async function loadBoardSnapshot({
  dataDir,
  workspacePath = null,
  initiativeSlug = null,
  view = null,
  mcpRoots = [],
  includePortfolio = true,
  forceDiscover = false,
  geminiDir = undefined,
} = {}) {
  // Always attempt lightweight Antigravity project discovery so existing BMAD
  // projects appear immediately without waiting for a new SessionStart hook.
  await syncDiscoveredWorkspaces(dataDir, {
    force: forceDiscover,
    mcpRoots,
    geminiDir,
  })

  let settings = loadSettings(dataDir)
  const resolvedWs = resolveWorkspacePath(workspacePath, settings, mcpRoots)

  let project = null
  if (resolvedWs) {
    const io = createNodeIo(resolvedWs)
    const scan = await scanProject(io)
    const rememberedSlug = initiativeSlug
      ?? settings.workspaces.selectedInitiativeByWorkspace[resolvedWs]
      ?? null
    project = serializeProject(scan, resolvedWs, rememberedSlug)

    // Record discovered workspace metadata quietly
    if (scan.version !== 'none') {
      settings = recordWorkspace(dataDir, resolvedWs, {
        bmadVersion: scan.version,
        selectIfEmpty: true,
      })
    }
    const expandedExplicit = workspacePath ? expandUserPath(workspacePath) : null
    if (expandedExplicit && expandedExplicit === resolvedWs) {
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
  } else {
    project = {
      scannedAt: new Date().toISOString(),
      workspacePath: null,
      workspaceName: null,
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
    workspacePath: resolvedWs,
    staleTimeoutSec: settings.live.staleAgentTimeoutSec,
  })

  // Also compute global active agents across ALL workspaces for portfolio badges
  const globalLive = computeLiveOverlay(activityState, null, {
    workspacePath: null,
    staleTimeoutSec: settings.live.staleAgentTimeoutSec,
  })

  const portfolio = includePortfolio
    ? await loadPortfolioSummaries(settings, globalLive, resolvedWs, project)
    : []

  return {
    view: view ?? null,
    project,
    selectedInitiative: selectedInit,
    live,
    portfolio,
    settings,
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
    const abs = path.resolve(ws.path)
    const exists = existsDirSync(abs)
    const activeAgents = activeByWs.get(abs) ?? 0
    if (!exists) {
      return {
        path: abs,
        name: ws.name,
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
        selected: abs === currentWs,
      }
    }

    try {
      const proj = abs === currentWs && currentProject
        ? currentProject
        : serializeProject(await scanProject(createNodeIo(abs)), abs)
      const activeInit = proj.initiatives.find((i) => i.slug === proj.selectedInitiative)
        ?? proj.initiatives[0]
        ?? null
      return {
        path: abs,
        name: ws.name,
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
        selected: abs === currentWs,
      }
    } catch {
      return {
        path: abs,
        name: ws.name,
        pinned: ws.pinned,
        exists: true,
        version: 'none',
        activeAgents,
        initiativesCount: 0,
        unfinished: 0,
        contradictions: 0,
        settled: 0,
        tickets: 0,
        activeInitiative: null,
        selected: abs === currentWs,
      }
    }
  }))

  return results
}

/**
 * Safely read a workspace-contained file for the built-in read-only preview drawer.
 */
export async function readSafeFilePreview(workspacePath, relOrAbsPath) {
  if (!workspacePath) throw new Error('No workspace selected.')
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
