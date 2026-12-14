/**
 * Persistent plugin settings and workspace registry stored under `${PLUGIN_DATA}`.
 *
 * Shared between the MCP server and lifecycle hooks (`hooks.json`). Uses atomic
 * temp-file + rename writes so concurrent hook invocations never corrupt JSON.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseGitHubWorkspace } from '../core/github-io.js'

export const DEFAULT_SETTINGS = Object.freeze({
  hooks: {
    trackWorkspaceOnSessionStart: true,
    liveAgentTelemetry: true,
    sessionStartBanner: 'gaps-only', // 'off' | 'gaps-only' | 'summary'
    stopGuardrail: 'off', // 'off' | 'warn' | 'enforce'
    stopGuardrailChecks: ['B3', 'C1', 'C2', 'L3'],
  },
  live: {
    pollIntervalMs: 2000, // 1000 | 2000 | 5000 | 0
    staleAgentTimeoutSec: 120,
    autoSyncModelContext: true,
  },
  remote: {
    enableGitHubProjects: true,
    autoDiscoverGitHub: true,
    cacheTtlSec: 30,
  },
  ui: {
    defaultAskMode: 'current', // 'current' | 'new' | 'copy'
    showIgnoredNotes: true,
    defaultGraphFilter: 'all', // 'all' | 'active' | 'open'
  },
  workspaces: {
    pinned: [],
    discovered: [],
    selectedWorkspace: null,
    selectedInitiativeByWorkspace: {},
  },
})

const VALID_BANNERS = new Set(['off', 'gaps-only', 'summary'])
const VALID_GUARDRAILS = new Set(['off', 'warn', 'enforce'])
const VALID_ASK_MODES = new Set(['current', 'new', 'copy'])
const VALID_GRAPH_FILTERS = new Set(['all', 'active', 'open'])
const VALID_CHECKS = new Set(['REQ', 'B1', 'B3', 'U1', 'U2', 'E2', 'C1', 'C2', 'L2', 'L3', 'L4'])

/**
 * Clean and expand user-entered local paths: strips surrounding quotes, converts
 * `file://` URIs, and expands leading `~` to the user's home directory.
 */
export function expandUserPath(rawPath) {
  if (typeof rawPath !== 'string') return ''
  let s = rawPath.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim()
  }
  if (!s) return ''
  if (s.startsWith('file://')) {
    try {
      return path.resolve(fileURLToPath(s))
    } catch {
      return s
    }
  }
  if (s === '~') return os.homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.resolve(path.join(os.homedir(), s.slice(2)))
  }
  return path.resolve(s)
}

/**
 * Normalize either a remote GitHub workspace (`github:owner/repo[@ref]`,
 * `https://github.com/owner/repo`, `owner/repo`) or a local directory path.
 */
export function normalizeWorkspaceId(rawPath) {
  if (typeof rawPath !== 'string') return ''
  const gh = parseGitHubWorkspace(rawPath)
  if (gh) return gh.id
  return expandUserPath(rawPath)
}

export function workspaceDisplayName(workspaceId) {
  const gh = parseGitHubWorkspace(workspaceId)
  if (gh) return gh.displayName
  return path.basename(path.resolve(workspaceId))
}

function isUnexpandedPlaceholder(value) {
  return !value || value.includes('${')
}

export function resolveDataDir(explicitDir = null) {
  const cleanedExplicit = typeof explicitDir === 'string' ? explicitDir.trim() : ''
  if (cleanedExplicit && !isUnexpandedPlaceholder(cleanedExplicit)) {
    return expandUserPath(cleanedExplicit)
  }
  const envDir = typeof process.env.PLUGIN_DATA === 'string' ? process.env.PLUGIN_DATA.trim() : ''
  if (envDir && !isUnexpandedPlaceholder(envDir)) {
    return expandUserPath(envDir)
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'bmad-sprint-board')
}

export function ensureDirSync(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

export function atomicWriteJsonSync(filePath, value) {
  ensureDirSync(path.dirname(filePath))
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, filePath)
}

export function readJsonSafeSync(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const hooksIn = input.hooks && typeof input.hooks === 'object' ? input.hooks : {}
  const liveIn = input.live && typeof input.live === 'object' ? input.live : {}
  const remoteIn = input.remote && typeof input.remote === 'object' ? input.remote : {}
  const uiIn = input.ui && typeof input.ui === 'object' ? input.ui : {}
  const wsIn = input.workspaces && typeof input.workspaces === 'object' ? input.workspaces : {}

  const pollRaw = Number(liveIn.pollIntervalMs)
  const pollIntervalMs = Number.isFinite(pollRaw) && pollRaw >= 0 && pollRaw <= 60000
    ? Math.round(pollRaw)
    : DEFAULT_SETTINGS.live.pollIntervalMs

  const staleRaw = Number(liveIn.staleAgentTimeoutSec)
  const staleAgentTimeoutSec = Number.isFinite(staleRaw) && staleRaw >= 15 && staleRaw <= 3600
    ? Math.round(staleRaw)
    : DEFAULT_SETTINGS.live.staleAgentTimeoutSec

  const cacheTtlRaw = Number(remoteIn.cacheTtlSec)
  const cacheTtlSec = Number.isFinite(cacheTtlRaw) && cacheTtlRaw >= 10 && cacheTtlRaw <= 600
    ? Math.round(cacheTtlRaw)
    : DEFAULT_SETTINGS.remote.cacheTtlSec

  const checks = Array.isArray(hooksIn.stopGuardrailChecks)
    ? hooksIn.stopGuardrailChecks.filter((c) => typeof c === 'string' && VALID_CHECKS.has(c))
    : [...DEFAULT_SETTINGS.hooks.stopGuardrailChecks]

  const pinned = Array.isArray(wsIn.pinned)
    ? [...new Set(wsIn.pinned.filter((p) => typeof p === 'string' && p.trim()).map((p) => normalizeWorkspaceId(p)).filter(Boolean))]
    : []

  const discovered = Array.isArray(wsIn.discovered)
    ? wsIn.discovered
        .filter((d) => d && typeof d.path === 'string' && d.path.trim())
        .map((d) => {
          const normId = normalizeWorkspaceId(d.path)
          return {
            path: normId,
            name: typeof d.name === 'string' && d.name.trim() ? d.name.trim() : workspaceDisplayName(normId),
            kind: parseGitHubWorkspace(normId) ? 'github' : 'local',
            lastSeenAt: typeof d.lastSeenAt === 'string' ? d.lastSeenAt : new Date().toISOString(),
            bmadVersion: typeof d.bmadVersion === 'string' ? d.bmadVersion : null,
          }
        })
        .filter((d) => Boolean(d.path))
        .slice(0, 30)
    : []

  const selectedInitMap = {}
  if (wsIn.selectedInitiativeByWorkspace && typeof wsIn.selectedInitiativeByWorkspace === 'object') {
    for (const [k, v] of Object.entries(wsIn.selectedInitiativeByWorkspace)) {
      if (typeof k === 'string' && typeof v === 'string' && v.trim()) {
        const normKey = normalizeWorkspaceId(k)
        if (normKey) selectedInitMap[normKey] = v.trim()
      }
    }
  }

  return {
    hooks: {
      trackWorkspaceOnSessionStart: typeof hooksIn.trackWorkspaceOnSessionStart === 'boolean'
        ? hooksIn.trackWorkspaceOnSessionStart
        : DEFAULT_SETTINGS.hooks.trackWorkspaceOnSessionStart,
      liveAgentTelemetry: typeof hooksIn.liveAgentTelemetry === 'boolean'
        ? hooksIn.liveAgentTelemetry
        : DEFAULT_SETTINGS.hooks.liveAgentTelemetry,
      sessionStartBanner: VALID_BANNERS.has(hooksIn.sessionStartBanner)
        ? hooksIn.sessionStartBanner
        : DEFAULT_SETTINGS.hooks.sessionStartBanner,
      stopGuardrail: VALID_GUARDRAILS.has(hooksIn.stopGuardrail)
        ? hooksIn.stopGuardrail
        : DEFAULT_SETTINGS.hooks.stopGuardrail,
      stopGuardrailChecks: checks.length > 0 ? checks : [...DEFAULT_SETTINGS.hooks.stopGuardrailChecks],
    },
    live: {
      pollIntervalMs,
      staleAgentTimeoutSec,
      autoSyncModelContext: typeof liveIn.autoSyncModelContext === 'boolean'
        ? liveIn.autoSyncModelContext
        : DEFAULT_SETTINGS.live.autoSyncModelContext,
    },
    remote: {
      enableGitHubProjects: typeof remoteIn.enableGitHubProjects === 'boolean'
        ? remoteIn.enableGitHubProjects
        : DEFAULT_SETTINGS.remote.enableGitHubProjects,
      autoDiscoverGitHub: typeof remoteIn.autoDiscoverGitHub === 'boolean'
        ? remoteIn.autoDiscoverGitHub
        : DEFAULT_SETTINGS.remote.autoDiscoverGitHub,
      cacheTtlSec,
    },
    ui: {
      defaultAskMode: VALID_ASK_MODES.has(uiIn.defaultAskMode)
        ? uiIn.defaultAskMode
        : DEFAULT_SETTINGS.ui.defaultAskMode,
      showIgnoredNotes: typeof uiIn.showIgnoredNotes === 'boolean'
        ? uiIn.showIgnoredNotes
        : DEFAULT_SETTINGS.ui.showIgnoredNotes,
      defaultGraphFilter: VALID_GRAPH_FILTERS.has(uiIn.defaultGraphFilter)
        ? uiIn.defaultGraphFilter
        : DEFAULT_SETTINGS.ui.defaultGraphFilter,
    },
    workspaces: {
      pinned,
      discovered,
      selectedWorkspace: typeof wsIn.selectedWorkspace === 'string' && wsIn.selectedWorkspace.trim()
        ? normalizeWorkspaceId(wsIn.selectedWorkspace)
        : null,
      selectedInitiativeByWorkspace: selectedInitMap,
    },
  }
}

export function settingsPath(dataDir) {
  return path.join(resolveDataDir(dataDir), 'settings.json')
}

export function loadSettings(dataDir) {
  return normalizeSettings(readJsonSafeSync(settingsPath(dataDir)))
}

export function saveSettings(dataDir, settings) {
  const normalized = normalizeSettings(settings)
  atomicWriteJsonSync(settingsPath(dataDir), normalized)
  return normalized
}

export function updateSettings(dataDir, patch) {
  const current = loadSettings(dataDir)
  const p = patch && typeof patch === 'object' ? patch : {}
  const merged = {
    hooks: { ...current.hooks, ...(p.hooks ?? {}) },
    live: { ...current.live, ...(p.live ?? {}) },
    remote: { ...current.remote, ...(p.remote ?? {}) },
    ui: { ...current.ui, ...(p.ui ?? {}) },
    workspaces: {
      ...current.workspaces,
      ...(p.workspaces ?? {}),
      selectedInitiativeByWorkspace: {
        ...current.workspaces.selectedInitiativeByWorkspace,
        ...(p.workspaces?.selectedInitiativeByWorkspace ?? {}),
      },
    },
  }
  return saveSettings(dataDir, merged)
}

export function recordWorkspace(dataDir, workspacePath, { bmadVersion = null, selectIfEmpty = false, pin = false } = {}) {
  if (!workspacePath || typeof workspacePath !== 'string') return loadSettings(dataDir)
  const resolved = normalizeWorkspaceId(workspacePath)
  if (!resolved) return loadSettings(dataDir)
  const current = loadSettings(dataDir)
  const now = new Date().toISOString()

  const existing = current.workspaces.discovered.find((w) => w.path === resolved)
  const rest = current.workspaces.discovered.filter((w) => w.path !== resolved)
  const updatedEntry = {
    path: resolved,
    name: workspaceDisplayName(resolved),
    kind: parseGitHubWorkspace(resolved) ? 'github' : 'local',
    lastSeenAt: now,
    bmadVersion: bmadVersion ?? existing?.bmadVersion ?? null,
  }
  current.workspaces.discovered = [updatedEntry, ...rest].slice(0, 30)

  if (pin && !current.workspaces.pinned.includes(resolved)) {
    current.workspaces.pinned = [resolved, ...current.workspaces.pinned]
  }
  if (selectIfEmpty && !current.workspaces.selectedWorkspace) {
    current.workspaces.selectedWorkspace = resolved
  }

  return saveSettings(dataDir, current)
}

export function removeWorkspace(dataDir, workspacePath) {
  const resolved = normalizeWorkspaceId(workspacePath)
  const current = loadSettings(dataDir)
  current.workspaces.pinned = current.workspaces.pinned.filter((p) => p !== resolved)
  current.workspaces.discovered = current.workspaces.discovered.filter((d) => d.path !== resolved)
  if (current.workspaces.selectedWorkspace === resolved) {
    current.workspaces.selectedWorkspace = current.workspaces.pinned[0] ?? current.workspaces.discovered[0]?.path ?? null
  }
  return saveSettings(dataDir, current)
}

export function listKnownWorkspaces(settings) {
  const seen = new Map()
  for (const p of settings.workspaces.pinned) {
    seen.set(p, {
      path: p,
      name: workspaceDisplayName(p),
      kind: parseGitHubWorkspace(p) ? 'github' : 'local',
      pinned: true,
      lastSeenAt: null,
      bmadVersion: null,
    })
  }
  for (const d of settings.workspaces.discovered) {
    const prev = seen.get(d.path)
    seen.set(d.path, {
      path: d.path,
      name: d.name || workspaceDisplayName(d.path),
      kind: d.kind ?? (parseGitHubWorkspace(d.path) ? 'github' : 'local'),
      pinned: prev?.pinned ?? false,
      lastSeenAt: d.lastSeenAt,
      bmadVersion: d.bmadVersion ?? prev?.bmadVersion ?? null,
    })
  }
  return [...seen.values()].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    return String(b.lastSeenAt ?? '').localeCompare(String(a.lastSeenAt ?? ''))
  })
}
