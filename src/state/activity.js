/**
 * Real-time Antigravity agent / subagent / swarm activity tracker.
 *
 * Lifecycle hooks write tiny structured snapshots into `${PLUGIN_DATA}/activity.json`.
 * The MCP server reads that state (zero LLM tokens) and overlays active agents
 * onto the BMAD v7 ticket dependency DAG so users can see in real time which
 * agents are working on which tickets, including parallel subagents and swarms.
 */

import fs from 'node:fs'
import path from 'node:path'
import { parseGitHubWorkspace } from '../core/github-io.js'
import { atomicWriteJsonSync, expandUserPath, readJsonSafeSync, resolveDataDir } from './settings.js'

const MAX_EVENTS = 80
const MAX_FILES_PER_AGENT = 12
const PRUNE_IDLE_AFTER_MS = 30 * 60 * 1000 // 30 minutes
const ACTIVE_STATUSES = new Set(['starting', 'thinking', 'working'])

export function activityPath(dataDir) {
  return path.join(resolveDataDir(dataDir), 'activity.json')
}

export function loadActivity(dataDir) {
  const raw = readJsonSafeSync(activityPath(dataDir))
  if (!raw || typeof raw !== 'object') {
    return { updatedAt: 0, agents: {}, events: [] }
  }
  return {
    updatedAt: Number(raw.updatedAt) || 0,
    agents: raw.agents && typeof raw.agents === 'object' ? raw.agents : {},
    events: Array.isArray(raw.events) ? raw.events : [],
  }
}

export function saveActivity(dataDir, state) {
  atomicWriteJsonSync(activityPath(dataDir), state)
  return state
}

function normalizeSlash(p) {
  return String(p ?? '').replace(/\\/g, '/')
}

function normalizeWorkspaceKey(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null
  const gh = parseGitHubWorkspace(rawPath)
  if (gh) return gh.id.toLowerCase()
  const expanded = expandUserPath(rawPath)
  if (!expanded) return null
  try {
    return fs.realpathSync(expanded)
  } catch {
    return expanded
  }
}

function workspaceMatches(targetKey, item) {
  if (!targetKey) return true
  const keys = []
  if (Array.isArray(item?.workspacePaths)) {
    for (const p of item.workspacePaths) {
      const k = normalizeWorkspaceKey(p)
      if (k) keys.push(k)
    }
  }
  const primary = normalizeWorkspaceKey(item?.workspacePath)
  if (primary) keys.push(primary)
  if (keys.length === 0) return false
  return keys.includes(targetKey)
}

function toRelativePath(rawPath, workspacePath) {
  if (!rawPath || typeof rawPath !== 'string') return null
  const cleaned = rawPath.trim()
  if (!cleaned) return null
  if (workspacePath && path.isAbsolute(cleaned)) {
    const rel = path.relative(path.resolve(workspacePath), path.resolve(cleaned))
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
      return normalizeSlash(rel)
    }
  }
  return normalizeSlash(cleaned)
}

/**
 * Extract candidate file paths, ticket refs, epic slugs, and plan filenames
 * from a hook payload (prompt text or tool call arguments).
 */
export function extractHintsFromHook(payload) {
  const workspacePaths = []
  if (Array.isArray(payload.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      const expanded = expandUserPath(p)
      if (expanded && !workspacePaths.includes(expanded)) workspacePaths.push(expanded)
    }
  }
  if (workspacePaths.length === 0 && typeof payload.cwd === 'string' && payload.cwd.trim()) {
    const expanded = expandUserPath(payload.cwd)
    if (expanded) workspacePaths.push(expanded)
  }
  const workspacePath = workspacePaths[0] ?? null

  const files = []
  const refs = new Set()
  const epics = new Set()
  const textBlobs = []

  const addFile = (value) => {
    if (typeof value !== 'string' || !value.trim()) return
    const rel = toRelativePath(value, workspacePath)
    if (rel) files.push(rel)
    textBlobs.push(rel ?? value)
  }

  const scanText = (text) => {
    if (typeof text !== 'string' || !text.trim()) return
    // Ticket references like "1.2", "[1.2]", "ticket 2.4", "story 3.1"
    for (const m of text.matchAll(/(?:^|[\s([`"'])(?:(?:ticket|story|bug|spike|bmad)\s+#?)?(\d+\.\d+)(?=$|[\s)\].,:;`"'/?#])/gi)) {
      refs.add(m[1])
    }
    // Epic slugs like epic-auth-flow
    for (const m of text.matchAll(/\b(epic-[a-z0-9][a-z0-9-]*)\b/gi)) {
      epics.add(m[1].toLowerCase())
    }
    // BMAD file stems like story-foo-bar.md, story-foo-bar-plan.md, or story-foo-bar-result.md
    for (const m of text.matchAll(/\b((?:story|bug|spike)-[a-z0-9][a-z0-9-]*(?:-plan|-result)?\.md)\b/gi)) {
      files.push(m[1].toLowerCase())
    }
  }

  if (typeof payload.lastUserInput === 'string') {
    textBlobs.push(payload.lastUserInput)
  }

  const toolCall = payload.toolCall && typeof payload.toolCall === 'object' ? payload.toolCall : null
  const toolName = typeof toolCall?.name === 'string' ? toolCall.name : null
  const args = toolCall?.args && typeof toolCall.args === 'object' ? toolCall.args : {}

  // Common file path arg keys across Antigravity tool versions (both current & legacy)
  for (const key of ['Path', 'AbsolutePath', 'TargetFile', 'path', 'file_path', 'filePath']) {
    addFile(args[key])
  }
  if (typeof args.CommandLine === 'string') {
    textBlobs.push(args.CommandLine)
  }
  // MCP tool arguments (lazy `call_mcp_tool` or eager `mcp_*`)
  const mcpArgs = args.Arguments && typeof args.Arguments === 'object' ? args.Arguments : args
  if (typeof mcpArgs.ticketRef === 'string') refs.add(mcpArgs.ticketRef.trim())
  if (typeof mcpArgs.ticket === 'string') refs.add(mcpArgs.ticket.trim())
  if (typeof mcpArgs.epicSlug === 'string') epics.add(mcpArgs.epicSlug.trim().toLowerCase())
  if (typeof mcpArgs.initiativeSlug === 'string') textBlobs.push(mcpArgs.initiativeSlug)

  for (const blob of textBlobs) scanText(blob)

  const target = files[0]
    ?? (typeof args.CommandLine === 'string' ? args.CommandLine.slice(0, 80) : null)
    ?? (typeof args.ToolName === 'string' ? args.ToolName : null)
    ?? null

  return {
    workspacePath,
    workspacePaths,
    toolName,
    args,
    files: [...new Set(files)],
    refs: [...refs],
    epics: [...epics],
    target,
  }
}

function mergeUnique(existing, additions, limit = 20) {
  const out = [...(existing ?? [])]
  for (const item of additions ?? []) {
    if (!item) continue
    const idx = out.indexOf(item)
    if (idx !== -1) out.splice(idx, 1)
    out.unshift(item)
  }
  return out.slice(0, limit)
}

function summarizeLabel(conversationId, modelName, lastUserInput) {
  if (typeof lastUserInput === 'string' && lastUserInput.trim()) {
    const clean = lastUserInput.trim().replace(/\s+/g, ' ')
    return clean.length > 44 ? `${clean.slice(0, 41)}...` : clean
  }
  const shortId = String(conversationId ?? 'agent').slice(-6)
  return modelName ? `${modelName} (${shortId})` : `Agent ${shortId}`
}

/**
 * Apply an Antigravity lifecycle hook payload to the activity state (pure transform).
 */
export function applyHookEvent(state, payload, now = Date.now()) {
  const next = {
    updatedAt: now,
    agents: { ...(state?.agents ?? {}) },
    events: Array.isArray(state?.events) ? [...state.events] : [],
  }

  const eventName = String(payload?.hookEventName ?? '')
  const conversationId = String(payload?.conversationId ?? 'unknown')
  const rootConvId = typeof payload?.rootConversationId === 'string' && payload.rootConversationId.trim()
    ? payload.rootConversationId.trim()
    : null
  const isChildConv = Boolean(rootConvId && rootConvId !== conversationId)
  const modelName = typeof payload?.modelName === 'string' ? payload.modelName : null
  const hints = extractHintsFromHook(payload ?? {})

  const prev = next.agents[conversationId] ?? {
    id: conversationId,
    conversationId,
    parentId: isChildConv ? rootConvId : null,
    kind: isChildConv ? 'subagent' : 'primary',
    name: summarizeLabel(conversationId, modelName, payload?.lastUserInput),
    modelName,
    workspacePath: hints.workspacePath,
    workspacePaths: hints.workspacePaths,
    status: 'starting',
    currentTool: null,
    currentTarget: null,
    lastUserInput: null,
    ticketRefs: [],
    epicSlugs: [],
    filesTouched: [],
    lastError: null,
    startedAt: now,
    updatedAt: now,
    toolCount: 0,
  }

  const updated = {
    ...prev,
    modelName: modelName ?? prev.modelName,
    workspacePath: hints.workspacePath ?? prev.workspacePath,
    workspacePaths: hints.workspacePaths.length > 0 ? hints.workspacePaths : (prev.workspacePaths ?? []),
    lastUserInput: typeof payload?.lastUserInput === 'string' && payload.lastUserInput.trim()
      ? payload.lastUserInput.trim().slice(0, 200)
      : prev.lastUserInput,
    ticketRefs: mergeUnique(prev.ticketRefs, hints.refs, 12),
    epicSlugs: mergeUnique(prev.epicSlugs, hints.epics, 8),
    filesTouched: mergeUnique(prev.filesTouched, hints.files, MAX_FILES_PER_AGENT),
    updatedAt: now,
  }
  if (payload?.lastUserInput && prev.kind === 'primary') {
    updated.name = summarizeLabel(conversationId, updated.modelName, payload.lastUserInput)
  }

  let logEvent = null

  if (eventName === 'SessionStart') {
    updated.status = 'starting'
    updated.currentTool = null
    updated.currentTarget = null
    updated.lastError = null
    logEvent = { event: 'SessionStart', status: 'starting' }
  } else if (eventName === 'PreInvocation') {
    updated.status = 'thinking'
    updated.currentTool = null
    updated.lastError = null
    if (Number(payload?.invocationNum) === 0) {
      logEvent = { event: 'TurnStart', status: 'thinking', target: updated.lastUserInput?.slice(0, 72) ?? null }
    }
  } else if (eventName === 'PreToolUse') {
    updated.status = 'working'
    updated.currentTool = hints.toolName
    updated.currentTarget = hints.target
    updated.toolCount = (prev.toolCount ?? 0) + 1
    logEvent = { event: 'ToolStart', tool: hints.toolName, target: hints.target, status: 'working' }

    // Track parallel subagents launched via `invoke_subagent`
    if (hints.toolName === 'invoke_subagent' && Array.isArray(hints.args?.Subagents)) {
      hints.args.Subagents.forEach((sub, idx) => {
        if (!sub || typeof sub !== 'object') return
        const role = String(sub.Role || sub.TypeName || `Subagent ${idx + 1}`).trim()
        const subId = `subagent:${conversationId}:${role.toLowerCase().replace(/[^a-z0-9]+/g, '-')}:${idx}`
        const subHints = extractHintsFromHook({
          workspacePaths: updated.workspacePath ? [updated.workspacePath] : [],
          lastUserInput: String(sub.Prompt ?? ''),
        })
        next.agents[subId] = {
          id: subId,
          conversationId,
          parentId: conversationId,
          kind: 'subagent',
          name: role,
          modelName: sub.Model && sub.Model !== 'inherit' ? String(sub.Model) : updated.modelName,
          workspacePath: updated.workspacePath,
          workspacePaths: updated.workspacePaths ?? [],
          status: 'working',
          currentTool: sub.TypeName ? String(sub.TypeName) : 'subagent',
          currentTarget: String(sub.Prompt ?? '').trim().slice(0, 90) || null,
          lastUserInput: String(sub.Prompt ?? '').trim().slice(0, 200) || null,
          ticketRefs: subHints.refs.length > 0 ? subHints.refs : [...updated.ticketRefs],
          epicSlugs: subHints.epics.length > 0 ? subHints.epics : [...updated.epicSlugs],
          filesTouched: subHints.files,
          lastError: null,
          startedAt: now,
          updatedAt: now,
          toolCount: 0,
        }
      })
    }

    // Track parallel swarm workers launched via `swarm`
    if (hints.toolName === 'swarm') {
      const action = String(hints.args?.action ?? '')
      if (action === 'add' && typeof hints.args?.name === 'string') {
        const baseName = hints.args.name.trim()
        const tasks = Array.isArray(hints.args.tasks) ? hints.args.tasks : null
        const count = tasks ? tasks.length : Math.max(1, Number(hints.args.n) || 1)
        const sharedBrief = String(hints.args.brief ?? '')
        for (let i = 0; i < count; i += 1) {
          const workerName = count > 1 || tasks ? `${baseName}-${i + 1}` : baseName
          const workerPrompt = tasks ? `${sharedBrief}\n${tasks[i]}` : sharedBrief
          const wHints = extractHintsFromHook({
            workspacePaths: updated.workspacePath ? [updated.workspacePath] : [],
            lastUserInput: workerPrompt,
          })
          const workerId = `swarm:${conversationId}:${workerName}`
          next.agents[workerId] = {
            id: workerId,
            conversationId,
            parentId: conversationId,
            kind: 'swarm',
            name: workerName,
            modelName: typeof hints.args.model === 'string' && hints.args.model ? hints.args.model : updated.modelName,
            workspacePath: updated.workspacePath,
            workspacePaths: updated.workspacePaths ?? [],
            status: 'working',
            currentTool: 'swarm',
            currentTarget: (tasks ? String(tasks[i]) : sharedBrief).trim().slice(0, 90) || null,
            lastUserInput: workerPrompt.trim().slice(0, 200) || null,
            ticketRefs: wHints.refs.length > 0 ? wHints.refs : [...updated.ticketRefs],
            epicSlugs: wHints.epics.length > 0 ? wHints.epics : [...updated.epicSlugs],
            filesTouched: wHints.files,
            lastError: null,
            startedAt: now,
            updatedAt: now,
            toolCount: 0,
          }
        }
      } else if (action === 'kill' && typeof hints.args?.name === 'string') {
        const targetId = `swarm:${conversationId}:${hints.args.name.trim()}`
        if (next.agents[targetId]) {
          next.agents[targetId] = { ...next.agents[targetId], status: 'done', updatedAt: now }
        }
      }
    }

    if (hints.toolName === 'manage_subagents' && (hints.args?.Action === 'kill' || hints.args?.Action === 'kill_all')) {
      for (const [id, ag] of Object.entries(next.agents)) {
        if (ag.parentId === conversationId && ag.kind === 'subagent') {
          next.agents[id] = { ...ag, status: 'done', updatedAt: now }
        }
      }
    }
  } else if (eventName === 'PostToolUse') {
    const failed = typeof payload?.error === 'string' && payload.error.trim().length > 0
    updated.status = failed ? 'error' : 'thinking'
    updated.lastError = failed ? payload.error.trim().slice(0, 160) : null
    if (failed) {
      logEvent = { event: 'ToolError', tool: hints.toolName, target: hints.target, status: 'error', error: updated.lastError }
    }
  } else if (eventName === 'PostInvocation') {
    if (updated.status !== 'error') updated.status = 'thinking'
  } else if (eventName === 'Stop') {
    const reason = String(payload?.terminationReason ?? 'NO_TOOL_CALL')
    const failed = reason === 'ERROR' || (typeof payload?.error === 'string' && payload.error.trim().length > 0)
    updated.status = failed ? 'error' : (payload?.fullyIdle === false ? 'working' : 'idle')
    updated.currentTool = null
    updated.lastError = failed ? String(payload?.error || reason).slice(0, 160) : null
    logEvent = { event: 'Stop', status: updated.status, target: reason, error: updated.lastError }

    // If fullyIdle is true, settle synthetic subagents spawned by this conversation
    if (payload?.fullyIdle !== false) {
      for (const [id, ag] of Object.entries(next.agents)) {
        if (ag.parentId === conversationId && ACTIVE_STATUSES.has(ag.status)) {
          next.agents[id] = { ...ag, status: 'done', currentTool: null, updatedAt: now }
        }
      }
    }
  }

  next.agents[conversationId] = updated

  if (logEvent) {
    next.events.unshift({
      ts: now,
      agentId: updated.id,
      agentName: updated.name,
      kind: updated.kind,
      workspacePath: updated.workspacePath,
      workspacePaths: updated.workspacePaths ?? [],
      ticketRefs: updated.ticketRefs,
      ...logEvent,
    })
    next.events = next.events.slice(0, MAX_EVENTS)
  }

  // Prune old inactive entries
  for (const [id, ag] of Object.entries(next.agents)) {
    if (!ACTIVE_STATUSES.has(ag.status) && now - (ag.updatedAt || 0) > PRUNE_IDLE_AFTER_MS) {
      delete next.agents[id]
    }
  }

  return next
}

export function recordHookEvent(dataDir, payload, now = Date.now()) {
  const current = loadActivity(dataDir)
  const next = applyHookEvent(current, payload, now)
  return saveActivity(dataDir, next)
}

/**
 * Overlay live Antigravity agent state onto a serialized BMAD initiative.
 * Resolves touched files and epic slugs to exact ticket refs, fades stale
 * agents past `staleTimeoutSec`, and flags parallel overlaps or blocked deps.
 *
 * When `workspacePath` is provided (local path or `github:owner/repo`), strictly
 * scopes both agents and recent events to that exact workspace so activity from
 * unrelated projects or workspace-less chats never leaks across projects.
 */
export function computeLiveOverlay(activityState, initiative, {
  workspacePath = null,
  staleTimeoutSec = 120,
  now = Date.now(),
} = {}) {
  const normalizedWs = normalizeWorkspaceKey(workspacePath)
  const staleMs = Math.max(15, Number(staleTimeoutSec) || 120) * 1000

  // Build lookup indexes from the BMAD initiative
  const ticketByRef = new Map()
  const ticketByFile = new Map()
  const ticketsByEpic = new Map()

  if (initiative) {
    for (const epic of initiative.epics ?? []) {
      ticketsByEpic.set(epic.slug.toLowerCase(), epic.tickets.map((t) => t.ref))
      for (const t of epic.tickets ?? []) {
        ticketByRef.set(t.ref, t)
        for (const f of [t.leafFile?.path, t.planFile?.path, t.primaryFile?.path]) {
          if (!f) continue
          const norm = normalizeSlash(f).toLowerCase()
          ticketByFile.set(norm, t.ref)
          ticketByFile.set(path.basename(norm), t.ref)
        }
      }
    }
  }

  const agents = []
  const activeByTicket = {}

  for (const raw of Object.values(activityState?.agents ?? {})) {
    if (normalizedWs && !workspaceMatches(normalizedWs, raw)) {
      continue
    }
    const ageMs = Math.max(0, now - (raw.updatedAt || now))
    let effectiveStatus = raw.status
    if (ACTIVE_STATUSES.has(effectiveStatus) && ageMs > staleMs) {
      effectiveStatus = 'idle'
    }

    // Resolve ticket bindings from explicit refs + touched BMAD files
    const matchedRefs = new Set()
    for (const r of raw.ticketRefs ?? []) {
      if (ticketByRef.has(r)) matchedRefs.add(r)
    }
    for (const f of raw.filesTouched ?? []) {
      const norm = normalizeSlash(f).toLowerCase()
      const hit = ticketByFile.get(norm) ?? ticketByFile.get(path.basename(norm))
      if (hit) matchedRefs.add(hit)
    }

    const boundTicketRefs = [...matchedRefs]
    const isActive = ACTIVE_STATUSES.has(effectiveStatus)

    const summary = {
      id: raw.id,
      conversationId: raw.conversationId,
      parentId: raw.parentId ?? null,
      kind: raw.kind ?? 'primary',
      name: raw.name,
      modelName: raw.modelName ?? null,
      workspacePath: raw.workspacePath ?? null,
      status: effectiveStatus,
      active: isActive,
      currentTool: isActive ? raw.currentTool : null,
      currentTarget: isActive ? raw.currentTarget : null,
      ticketRefs: boundTicketRefs,
      allMentionedRefs: raw.ticketRefs ?? [],
      epicSlugs: raw.epicSlugs ?? [],
      filesTouched: raw.filesTouched ?? [],
      lastError: raw.lastError ?? null,
      toolCount: raw.toolCount ?? 0,
      startedAt: raw.startedAt ?? now,
      updatedAt: raw.updatedAt ?? now,
      ageSec: Math.round(ageMs / 1000),
    }

    agents.push(summary)

    if (isActive) {
      for (const ref of boundTicketRefs) {
        if (!activeByTicket[ref]) activeByTicket[ref] = []
        activeByTicket[ref].push({
          id: summary.id,
          name: summary.name,
          kind: summary.kind,
          status: summary.status,
          currentTool: summary.currentTool,
        })
      }
    }
  }

  agents.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1
    return b.updatedAt - a.updatedAt
  })

  // Detect live parallel overlaps & dependency conflicts
  const warnings = []
  for (const [ref, list] of Object.entries(activeByTicket)) {
    if (list.length > 1) {
      warnings.push({
        kind: 'parallel-overlap',
        severity: 'high',
        ticketRef: ref,
        agents: list.map((a) => a.name),
        message: `${list.length} active agents (${list.map((a) => a.name).join(', ')}) are touching ticket ${ref} in parallel.`,
      })
    }
    const ticket = ticketByRef.get(ref)
    if (ticket) {
      const unsettledDeps = (ticket.after ?? []).filter((dep) => {
        const depTicket = ticketByRef.get(dep)
        return depTicket && !depTicket.settled
      })
      if (unsettledDeps.length > 0) {
        warnings.push({
          kind: 'unsettled-dependency',
          severity: 'medium',
          ticketRef: ref,
          agents: list.map((a) => a.name),
          message: `Agent working on ${ref} while prerequisite(s) ${unsettledDeps.join(', ')} are not settled.`,
        })
      }
    }
  }

  const events = (activityState?.events ?? [])
    .filter((e) => !normalizedWs || workspaceMatches(normalizedWs, e))
    .slice(0, 30)

  const activeCount = agents.filter((a) => a.active).length
  const parallelCount = agents.filter((a) => a.active && (a.kind === 'subagent' || a.kind === 'swarm')).length

  return {
    now,
    activeCount,
    parallelCount,
    totalTracked: agents.length,
    agents,
    activeByTicket,
    warnings,
    events,
  }
}
