/**
 * BMAD Sprint Board — Interactive Antigravity MCP App (Side Panel + Global Full-Page).
 *
 * Uses @modelcontextprotocol/ext-apps (`App`) over postMessage JSON-RPC.
 * Zero LLM tokens for all navigation, polling, filtering, file preview, and settings.
 */

import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps'
import { renderLiveGraphSvg } from './graph.js'

const TABS = [
  { id: 'status', label: 'Status' },
  { id: 'live', label: 'Live Graph' },
  { id: 'kanban', label: 'Kanban' },
  { id: 'requirements', label: 'Requirements' },
  { id: 'epics', label: 'Epics' },
  { id: 'initiatives', label: 'Initiatives' },
  { id: 'settings', label: 'Settings' },
]

const STATUS_TONE = {
  done: 'success',
  dropped: 'neutral',
  'in-progress': 'info',
  review: 'purple',
  blocked: 'error',
  backlog: 'neutral',
  unknown: 'warn',
}

const GUARDRAIL_CHECKS = ['REQ', 'B1', 'B3', 'U1', 'U2', 'E2', 'C1', 'C2', 'L2', 'L3', 'L4']

const ICONS = {
  layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>',
  chevron: '<polyline points="9 18 15 12 9 6"/>',
  minus: '<line x1="5" y1="12" x2="19" y2="12"/>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
  play: '<polygon points="6 4 20 12 6 20 6 4"/>',
  x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
  compass: '<circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>',
  cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
}

function icon(name, extraClass = '') {
  const path = ICONS[name] ?? ''
  return `<svg class="icon${extraClass ? ` ${extraClass}` : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function relativeAge(sec) {
  if (!Number.isFinite(sec) || sec < 3) return 'just now'
  if (sec < 60) return `${sec}s ago`
  const m = Math.floor(sec / 60)
  if (m < 60) return `${m}m ago`
  return `${Math.floor(m / 60)}h ago`
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch {
    return false
  }
}

const state = {
  snapshot: null,
  tab: 'status',
  foldedLanes: new Set(['done', 'dropped']),
  kanbanEpic: 'all',
  kanbanType: 'all',
  kanbanOnlyLive: false,
  kanbanOnlyHitl: false,
  graphFilter: 'all',
  graphZoom: 1,
  livePaused: false,
  selectedTicket: null,
  selectedAgentId: null,
  filePreview: null,
  toast: null,
  toastTimer: null,
  pollTimer: null,
  remoteFollowUpTimer: null,
  pollInFlight: false,
  hostSupportsMessage: true,
  hostSupportsContext: true,
  addWsDraft: '',
  wsActionBusy: false,
  wsActionError: null,
  wsActionInfo: null,
  lastRenderSig: null,
  hostContext: null,
  interactingControl: false,
  pendingRender: false,
  switchingWorkspace: false,
  lastLoadingAnnouncement: '',
  loading: true,
  error: null,
}

const app = new App({ name: 'BMAD Sprint Board', version: '1.1.7' })
let connectPromise = null

function extractPayload(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (raw.structuredContent && typeof raw.structuredContent === 'object') {
    return raw.structuredContent
  }
  if (Array.isArray(raw.content)) {
    const textItem = raw.content.find((c) => c && typeof c === 'object' && c.type === 'text' && typeof c.text === 'string')
    if (textItem?.text) {
      try {
        const parsed = JSON.parse(textItem.text)
        if (parsed && typeof parsed === 'object') return parsed
      } catch {
        return { message: textItem.text }
      }
    }
  }
  return null
}

function extractErrorText(res, fallback) {
  const payload = extractPayload(res)
  if (payload && typeof payload.error === 'string' && payload.error.trim()) {
    return payload.error.trim()
  }
  if (Array.isArray(res?.content)) {
    const joined = res.content
      .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text.trim())
      .filter(Boolean)
      .join('\n')
    if (joined) return joined
  }
  return fallback
}

function isSelectOpenOrFocused(selectEl) {
  if (!selectEl) return false
  if (document.activeElement === selectEl || selectEl.contains(document.activeElement)) return true
  try {
    if (selectEl.matches(':open')) return true
  } catch {
    // Older engine without :open
  }
  return false
}

function isEditingFormControl() {
  if (state.interactingControl) return true
  const el = document.activeElement
  if (el) {
    const tag = el.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'OPTION') return true
  }
  try {
    if (document.querySelector('select:open, select:focus, select:focus-within')) return true
  } catch {
    if (document.querySelector('select:focus, select:focus-within')) return true
  }
  return false
}

function flushPendingRender() {
  if (state.pendingRender && !isEditingFormControl()) {
    state.pendingRender = false
    render()
  }
}

function computeSnapshotSignature(snap) {
  if (!snap) return ''
  const p = snap.project ?? {}
  const init = snap.selectedInitiative
  const live = snap.live ?? {}
  return JSON.stringify({
    ws: p.workspacePath,
    ver: p.version,
    sel: p.selectedInitiative,
    inits: (p.summaries ?? []).map((s) => [s.slug, s.settled, s.tickets, s.unfinished, s.contradictions]),
    counts: init?.counts ?? null,
    health: init?.health ?? null,
    gaps: (init?.gaps ?? []).map((g) => [g.id, g.items, g.severity]),
    live: [
      live.activeCount,
      live.parallelCount,
      live.totalTracked,
      (live.agents ?? []).map((a) => [a.id, a.status, a.currentTool, a.currentTarget, a.ticketRefs]),
      (live.warnings ?? []).map((w) => w.message),
      (live.events ?? []).slice(0, 12).map((e) => e.ts),
    ],
    portfolio: (snap.portfolio ?? []).map((x) => [x.path, x.version, x.activeAgents, x.selected, x.unfinished, x.contradictions, Boolean(x.remoteStatsDeferred)]),
    remoteDiscovery: [Boolean(snap.remoteDiscovery?.running), snap.remoteDiscovery?.foundCount ?? 0],
    remoteLoading: Boolean(snap.remoteLoading),
    remoteStatus: snap.remoteStatus?.mode ?? null,
    settings: snap.settings ?? null,
  })
}

function renderToastNode(msg) {
  let el = document.getElementById('bmad-toast')
  if (!msg) {
    el?.remove()
    return
  }
  if (!el) {
    el = document.createElement('div')
    el.id = 'bmad-toast'
    el.className = 'toast'
    el.setAttribute('role', 'status')
    el.setAttribute('aria-live', 'polite')
    document.body.appendChild(el)
  }
  el.textContent = msg
}

function showToast(msg) {
  state.toast = msg
  clearTimeout(state.toastTimer)
  // Update toast node directly — never rebuild #app (which would close open <select> dropdowns)
  renderToastNode(msg)
  state.toastTimer = setTimeout(() => {
    state.toast = null
    renderToastNode(null)
  }, 3000)
}

function scheduleRemoteFollowUp(snap) {
  clearTimeout(state.remoteFollowUpTimer)
  if (window.__BMAD_DEMO_DATA__) return
  const remoteBusy = Boolean(snap?.remoteDiscovery?.running || snap?.remoteStatus?.pending)
  if (!remoteBusy) return
  state.remoteFollowUpTimer = setTimeout(() => {
    if (document.visibilityState === 'hidden') return
    void pollNow({ quiet: true, includePortfolio: true })
  }, 1200)
}

function applySnapshot(snap) {
  if (!snap || typeof snap !== 'object') return
  const firstLoad = !state.snapshot
  state.snapshot = snap
  state.loading = false
  state.switchingWorkspace = false
  state.error = null
  state.lastRenderSig = computeSnapshotSignature(snap)
  if (snap.view && TABS.some((t) => t.id === snap.view)) {
    state.tab = snap.view
  }
  if (firstLoad && snap.settings?.ui?.defaultGraphFilter) {
    state.graphFilter = snap.settings.ui.defaultGraphFilter
  }
  schedulePoll()
  scheduleRemoteFollowUp(snap)
  render()
  // If bmad_open_board returned immediately with `remoteLoading: true`,
  // hydrate from the already-in-flight background remote scan right away.
  if (snap.remoteLoading && !window.__BMAD_DEMO_DATA__) {
    void pollNow({ quiet: false, includePortfolio: true })
  }
}

function schedulePoll() {
  clearInterval(state.pollTimer)
  const interval = state.snapshot?.settings?.live?.pollIntervalMs ?? 2000
  const hasWorkspace = Boolean(state.snapshot?.project?.workspacePath && state.snapshot?.project?.version === 'v7')
  if (state.livePaused || !interval || interval <= 0 || !hasWorkspace || window.__BMAD_DEMO_DATA__) return
  state.pollTimer = setInterval(() => {
    if (document.visibilityState === 'hidden' || isEditingFormControl()) return
    void pollNow({ quiet: true })
  }, Math.max(1000, interval))
}

async function ensureConnected() {
  if (window.__BMAD_DEMO_DATA__) return
  if (connectPromise) return connectPromise
  connectPromise = (async () => {
    try {
      await app.connect()
      applyHostTheme(app.getHostContext())
    } catch (err) {
      connectPromise = null
      throw err
    }
  })()
  return connectPromise
}

async function callAppTool(name, args = {}) {
  if (window.__BMAD_DEMO_DATA__) {
    return state.snapshot
  }
  await ensureConnected()
  const res = await app.callServerTool({ name, arguments: args })
  if (res?.isError) {
    throw new Error(extractErrorText(res, `Tool "${name}" returned an error.`))
  }
  const payload = extractPayload(res)
  if (!payload) {
    throw new Error(`Tool "${name}" returned an empty response.`)
  }
  return payload
}

async function pollNow({ quiet = false, forceRefresh = false, includePortfolio = undefined } = {}) {
  if (state.pollInFlight) return
  state.pollInFlight = true
  try {
    const ws = state.snapshot?.project?.workspacePath ?? undefined
    const init = state.snapshot?.project?.selectedInitiative ?? undefined
    const wantPortfolio = typeof includePortfolio === 'boolean'
      ? includePortfolio
      : (state.tab === 'initiatives' || state.tab === 'settings' || Boolean(state.snapshot?.remoteDiscovery?.running))
    const payload = await callAppTool('bmad_ui_poll', {
      workspacePath: ws,
      initiative: init,
      includePortfolio: wantPortfolio,
      forceRefresh,
    })
    const merged = {
      ...state.snapshot,
      ...payload,
      portfolio: payload.portfolio?.length
        ? payload.portfolio
        : (state.snapshot?.portfolio ?? []),
    }
    const nextSig = computeSnapshotSignature(merged)
    const changed = nextSig !== state.lastRenderSig
    state.snapshot = merged
    state.loading = false
    state.switchingWorkspace = false
    state.error = null
    state.lastRenderSig = nextSig
    schedulePoll()
    scheduleRemoteFollowUp(merged)
    if (changed) {
      if (isEditingFormControl()) {
        state.pendingRender = true
      } else {
        render()
      }
    }
  } catch (err) {
    if (!quiet) {
      state.loading = false
      state.switchingWorkspace = false
      state.error = err instanceof Error ? err.message : String(err)
      render()
    }
  } finally {
    state.pollInFlight = false
  }
}

async function sendPrompt(prompt, mode = null) {
  const effectiveMode = mode ?? state.snapshot?.settings?.ui?.defaultAskMode ?? 'current'
  if (effectiveMode === 'copy') {
    const ok = await copyText(prompt)
    showToast(ok ? 'Prompt copied to clipboard' : 'Copy failed')
    return
  }

  if (window.__BMAD_DEMO_DATA__) {
    showToast(effectiveMode === 'new' ? 'Demo: would open new background chat' : 'Demo: would send to current chat')
    return
  }

  try {
    const params = {
      role: 'user',
      content: [{ type: 'text', text: prompt }],
    }
    if (effectiveMode === 'new') {
      params._meta = { 'com.google.antigravity/message': { target: 'new' } }
    }
    await app.sendMessage(params)
    showToast(effectiveMode === 'new' ? 'Started new background conversation' : 'Sent prompt to chat')
  } catch {
    // Global full-page view omits conversation-only `message`; fall back to copy
    const ok = await copyText(prompt)
    showToast(ok ? 'Copied prompt (open in side panel to send directly)' : 'Could not send message')
  }
}

async function syncModelContext(text) {
  if (!state.snapshot?.settings?.live?.autoSyncModelContext) return
  if (window.__BMAD_DEMO_DATA__ || !state.hostSupportsContext) return
  try {
    await app.updateModelContext({ content: [{ type: 'text', text }] })
  } catch {
    state.hostSupportsContext = false
  }
}

async function openWorkspaceFile(fileInfo) {
  if (!fileInfo?.path) return
  // 1. Try native Antigravity side-panel file viewer
  if (!window.__BMAD_DEMO_DATA__ && fileInfo.fileUri) {
    try {
      await app.request(
        {
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri: fileInfo.fileUri },
        },
        // Pass through raw response without strict zod schema rejection
        { parse: (x) => x },
      )
      showToast(`Opened ${fileInfo.path.split('/').pop()}`)
      return
    } catch {
      // Fall back to in-app read-only file preview drawer (e.g., global view or non-Antigravity host)
    }
  }

  // 2. Fallback: in-app read-only preview drawer
  if (window.__BMAD_DEMO_DATA__) {
    state.filePreview = {
      path: fileInfo.path,
      content: `# Preview of ${fileInfo.path}\n\n(Read-only file preview available when connected to the BMAD MCP server.)`,
      truncated: false,
    }
    render()
    return
  }

  try {
    const preview = await callAppTool('bmad_ui_read_file_preview', {
      workspacePath: state.snapshot?.project?.workspacePath,
      filePath: fileInfo.path,
    })
    if (preview) {
      state.filePreview = preview
      render()
    }
  } catch (err) {
    showToast(`Cannot preview file: ${err instanceof Error ? err.message : err}`)
  }
}

function getAllTickets(init) {
  return (init?.epics ?? []).flatMap((e) => e.tickets ?? [])
}

function findTicket(ref) {
  return getAllTickets(state.snapshot?.selectedInitiative).find((t) => t.ref === ref) ?? null
}

function renderSplitAskButtons(prompt, primaryLabel = 'Ask') {
  const def = state.snapshot?.settings?.ui?.defaultAskMode ?? 'current'
  const defLabel = def === 'new' ? 'New chat' : def === 'copy' ? 'Copy' : primaryLabel
  const encoded = esc(prompt)
  return `<span class="split-actions">
    <button type="button" class="btn btn-primary btn-sm" data-ask-mode="${esc(def)}" data-prompt="${encoded}">${esc(defLabel)}</button>
    ${def !== 'current' ? `<button type="button" class="btn btn-sm" data-ask-mode="current" data-prompt="${encoded}" title="Send to current conversation">Chat</button>` : ''}
    ${def !== 'new' ? `<button type="button" class="btn btn-sm" data-ask-mode="new" data-prompt="${encoded}" title="Start a new background conversation in this project">New chat</button>` : ''}
    ${def !== 'copy' ? `<button type="button" class="btn btn-sm" data-ask-mode="copy" data-prompt="${encoded}" title="Copy prompt to clipboard">Copy</button>` : ''}
  </span>`
}

function renderTicketCard(ticket, liveByTicket) {
  const liveAgents = liveByTicket[ticket.ref] ?? []
  const isLive = liveAgents.length > 0
  const tone = STATUS_TONE[ticket.status] ?? 'neutral'
  const metaParts = []
  if (ticket.blockedReason) {
    metaParts.push(`<span style="color:var(--bmad-error);font-weight:600">Blocked: ${esc(ticket.blockedReason)}</span>`)
  } else {
    if (ticket.assignee) metaParts.push(`@${esc(ticket.assignee)}`)
    if (ticket.estimate) metaParts.push(`est: ${esc(ticket.estimate)}`)
    if (ticket.risk) metaParts.push(`risk: ${esc(ticket.risk)}`)
    if (ticket.after?.length) metaParts.push(`after: ${esc(ticket.after.join(', '))}`)
  }
  if (ticket.untickedReviewPatches > 0) {
    metaParts.push(`<span style="color:var(--bmad-warn)">${ticket.untickedReviewPatches} unticked review patch(es)</span>`)
  }

  return `<button type="button" class="ticket-card" data-open-ticket="${esc(ticket.ref)}" data-live="${isLive}">
    <div class="ticket-top">
      <span class="ticket-ref">${esc(ticket.ref)}</span>
      <span class="tag" data-tone="${tone}">${esc(ticket.status)}</span>
      <span class="tag">${esc(ticket.type)}</span>
      ${ticket.hitl ? '<span class="tag" data-tone="warn">HITL</span>' : ''}
      ${isLive ? `<span class="tag" data-tone="${liveAgents.length > 1 ? 'solid-error' : 'success'}">● ${liveAgents.length} live</span>` : ''}
    </div>
    <div class="ticket-title">${esc(ticket.title)}</div>
    ${metaParts.length > 0 ? `<div class="ticket-meta">${metaParts.join(' · ')}</div>` : ''}
  </button>`
}

function renderStatusView(init, live, settings) {
  if (!init) {
    return `<div class="empty-box">
      <strong>No initiatives found in this BMAD v7 project.</strong>
      <span class="field-desc">Check <code>_bmad/config.toml</code> or switch workspaces in the header.</span>
    </div>`
  }

  const h = init.health
  const r = h.requirements
  const reqPctCov = r.total > 0 ? Math.round((r.covered / r.total) * 100) : 0
  const reqPctPart = r.total > 0 ? Math.round((r.partial / r.total) * 100) : 0
  const activeAgents = live.agents.filter((a) => a.active)

  const lanesHtml = init.lanes.map((lane) => {
    const folded = state.foldedLanes.has(lane.status)
    const tickets = lane.ticketRefs.map((ref) => findTicket(ref)).filter(Boolean)
    const tone = STATUS_TONE[lane.status] ?? 'neutral'
    return `<div class="lane">
      <button type="button" class="lane-toggle" data-toggle-lane="${esc(lane.status)}" aria-expanded="${!folded}">
        ${icon('chevron', 'icon-sm lane-chevron')}
        <span class="tag" data-tone="${tone}">${esc(lane.status)}</span>
        <span style="font-size:12px;font-weight:500;flex:1">${lane.count} ticket${lane.count === 1 ? '' : 's'}</span>
      </button>
      ${folded ? '' : `<div class="lane-body">${tickets.map((t) => renderTicketCard(t, live.activeByTicket)).join('')}</div>`}
    </div>`
  }).join('')

  const actionableGaps = init.gaps.filter((g) => g.bucket !== 'note')
  const gapsHtml = actionableGaps.length === 0
    ? '<div class="card"><span class="field-desc">No unfinished debts or store contradictions detected.</span></div>'
    : actionableGaps.map((g) => {
        const sevTone = g.severity === 'high' ? 'solid-error' : g.severity === 'medium' ? 'warn' : 'neutral'
        const bucketLabel = g.bucket === 'contradiction' ? 'Does not add up' : 'Unfinished'
        return `<div class="card">
          <div class="ticket-top">
            <span class="ticket-ref">${esc(g.id)}</span>
            <strong style="font-size:12.5px;flex:1">${esc(g.title)}</strong>
            <span class="tag" data-tone="${sevTone}">${esc(g.severity)}</span>
            <span class="tag">${esc(bucketLabel)} (${g.items})</span>
          </div>
          <div class="field-desc">${esc(g.evidence)}</div>
          ${g.action?.payload ? `<div>${renderSplitAskButtons(g.action.payload, 'Ask agent')}</div>` : ''}
        </div>`
      }).join('')

  const notesLine = settings.ui.showIgnoredNotes && init.notes.length > 0
    ? `<div class="footnote">${init.notes.map((n) => `${n.items} ${esc(n.title)}`).join(' · ')}</div>`
    : ''

  return `
    ${live.warnings.length > 0 ? `<div class="warning-banner">
      <strong>Live Parallel Agent Warning</strong>
      ${live.warnings.map((w) => `<div>${esc(w.message)}</div>`).join('')}
    </div>` : ''}

    <div class="health-grid">
      <div class="stat-card" data-tone="${h.unfinished > 0 ? 'warn' : 'success'}">
        <div class="stat-val">${h.unfinished}</div>
        <div class="stat-label">Unfinished</div>
      </div>
      <div class="stat-card" data-tone="${h.contradictions > 0 ? 'error' : 'success'}">
        <div class="stat-val">${h.contradictions}</div>
        <div class="stat-label">Does not add up</div>
      </div>
      <div class="stat-card" data-tone="info">
        <div class="stat-val">${init.counts.settled}/${init.counts.tickets}</div>
        <div class="stat-label">Tickets settled</div>
      </div>
      <div class="stat-card" data-tone="${activeAgents.length > 0 ? 'success' : 'neutral'}">
        <div class="stat-val">${activeAgents.length}</div>
        <div class="stat-label">Active agents${live.parallelCount > 0 ? ` (${live.parallelCount} parallel)` : ''}</div>
      </div>
    </div>

    ${init.next ? `<div class="next-banner">
      <div style="min-width:0">
        <div class="next-kicker">Next recommended step · ${esc(init.next.kind)}</div>
        <div class="next-title">${esc(init.next.label)}</div>
      </div>
      <div>${renderSplitAskButtons(init.next.prompt, 'Ask agent')}</div>
    </div>` : ''}

    ${r.total > 0 ? `<div class="card">
      <div class="section-head">
        <span>Requirements (${r.total})</span>
        <span>${r.covered} covered · ${r.partial} partial · ${r.uncovered} uncovered</span>
      </div>
      <div class="progress-track" role="img" aria-label="${r.covered} covered, ${r.partial} partial, ${r.uncovered} uncovered">
        <span class="progress-fill" data-tone="success" style="width:${reqPctCov}%"></span>
        <span class="progress-fill" data-tone="info" style="width:${reqPctPart}%"></span>
      </div>
    </div>` : ''}

    ${activeAgents.length > 0 ? `<div class="card">
      <div class="section-head">
        <span>Working right now in Antigravity</span>
        <button type="button" class="btn btn-sm btn-ghost" data-jump-tab="live">Open Live Graph →</button>
      </div>
      ${activeAgents.map((ag) => `<div class="agent-row" data-active="true">
        <div class="ticket-top">
          <span class="tag" data-tone="success">● ${esc(ag.status)}</span>
          <span class="tag" data-tone="purple">${esc(ag.kind)}</span>
          <strong style="font-size:12px">${esc(ag.name)}</strong>
          ${ag.ticketRefs.length > 0 ? ag.ticketRefs.map((ref) => `<button type="button" class="btn btn-sm" data-open-ticket="${esc(ref)}">${esc(ref)}</button>`).join('') : ''}
        </div>
        ${ag.currentTool ? `<div class="field-desc"><code>${esc(ag.currentTool)}</code> ${esc(ag.currentTarget ?? '')}</div>` : ''}
      </div>`).join('')}
    </div>` : ''}

    <div class="section-head"><span>Status Lanes</span><span>${init.counts.epics} epic(s)</span></div>
    ${lanesHtml}

    <div class="section-head"><span>Gaps (${actionableGaps.length})</span></div>
    ${gapsHtml}
    ${notesLine}
  `
}

function renderLiveGraphView(init, live, project = null) {
  const svg = renderLiveGraphSvg({
    initiative: init,
    live,
    filter: state.graphFilter,
    zoom: state.graphZoom,
    selectedTicketRef: state.selectedTicket?.ref ?? null,
    selectedAgentId: state.selectedAgentId,
  })

  const emptyAgentsText = project?.workspaceKind === 'github'
    ? 'Live agent telemetry tracks local Antigravity sessions via plugin hooks. No local agent activity is associated with this remote GitHub repository.'
    : 'No live Antigravity agent sessions detected yet for this workspace. Start a chat, subagent, or <code>/swarm</code> in this project and this graph will light up automatically via plugin hooks.'

  const agentsHtml = live.agents.length === 0
    ? `<div class="field-desc">${emptyAgentsText}</div>`
    : live.agents.map((ag) => {
        const isFocused = state.selectedAgentId === ag.id
        return `<div class="agent-row" data-active="${ag.active}" data-status="${esc(ag.status)}" data-focused="${isFocused}">
        <div class="ticket-top">
          <span class="tag" data-tone="${ag.status === 'error' ? 'error' : ag.active ? 'success' : 'neutral'}">${ag.active ? '● ' : ''}${esc(ag.status)}</span>
          <span class="tag" data-tone="${ag.kind === 'swarm' ? 'purple' : ag.kind === 'subagent' ? 'info' : 'neutral'}">${esc(ag.kind)}</span>
          <strong style="font-size:12px;flex:1;overflow:hidden;text-overflow:ellipsis">${esc(ag.name)}</strong>
          <span class="field-desc">${relativeAge(ag.ageSec)}</span>
        </div>
        ${ag.currentTool ? `<div class="field-desc">Tool: <code>${esc(ag.currentTool)}</code> ${esc(ag.currentTarget ?? '')}</div>` : ''}
        <div class="ticket-top" style="margin-top:2px">
          ${ag.ticketRefs.length > 0 ? `<span class="field-desc">Tickets:</span>${ag.ticketRefs.map((ref) => `<button type="button" class="btn btn-sm" data-open-ticket="${esc(ref)}">${esc(ref)}</button>`).join('')}` : ''}
          ${ag.ticketRefs.length > 0 ? `<button type="button" class="btn btn-sm ${isFocused ? 'btn-primary' : 'btn-ghost'}" data-focus-agent="${esc(ag.id)}" style="margin-left:auto">${isFocused ? 'Focused' : 'Highlight'}</button>` : ''}
        </div>
        ${ag.lastError ? `<div class="field-desc" style="color:var(--bmad-error)">${esc(ag.lastError)}</div>` : ''}
      </div>`
      }).join('')

  const feedHtml = live.events.slice(0, 12).map((ev) => `<div class="field-desc" style="padding:3px 0;border-bottom:1px solid color-mix(in srgb, var(--bmad-border) 45%, transparent)">
    <strong>${esc(ev.agentName)}</strong> · ${esc(ev.event)}${ev.tool ? ` <code>${esc(ev.tool)}</code>` : ''}${ev.target ? ` — ${esc(String(ev.target).slice(0, 48))}` : ''}
  </div>`).join('')

  return `
    ${live.warnings.length > 0 ? `<div class="warning-banner">
      <strong>Live Execution Alerts (${live.warnings.length})</strong>
      ${live.warnings.map((w) => `<div>• ${esc(w.message)}</div>`).join('')}
    </div>` : ''}

    <div class="graph-toolbar">
      <div class="split-actions">
        <div class="segmented" role="group" aria-label="Filter graph tickets">
          ${['all', 'open', 'active'].map((f) => `<button type="button" class="segmented-btn" aria-pressed="${state.graphFilter === f}" data-graph-filter="${f}">${f === 'all' ? 'All Tickets' : f === 'open' ? 'Open Only' : 'Active & Neighbors'}</button>`).join('')}
        </div>
        ${state.selectedAgentId ? `<button type="button" class="btn btn-sm" data-clear-agent-focus="1">${icon('x', 'icon-sm')} Clear focus</button>` : ''}
      </div>
      <div class="split-actions">
        <div class="segmented" role="group" aria-label="Graph zoom">
          <button type="button" class="segmented-btn" data-graph-zoom="-0.15" aria-label="Zoom out">${icon('minus', 'icon-sm')}</button>
          <span class="segmented-label">${Math.round(state.graphZoom * 100)}%</span>
          <button type="button" class="segmented-btn" data-graph-zoom="0.15" aria-label="Zoom in">${icon('plus', 'icon-sm')}</button>
          <button type="button" class="segmented-btn" data-graph-zoom="reset">Reset</button>
        </div>
        <button type="button" class="btn btn-sm" data-toggle-pause="1">${state.livePaused ? `${icon('play', 'icon-sm')} Resume` : `${icon('pause', 'icon-sm')} Pause`}</button>
      </div>
    </div>

    <div class="graph-layout">
      <div style="display:flex;flex-direction:column;gap:8px;min-width:0">
        <div class="graph-stage" tabindex="0" aria-label="Interactive ticket and live agent execution graph">
          ${svg}
        </div>
        <div class="graph-legend" aria-label="Graph legend">
          <span class="graph-legend-item"><span class="graph-legend-dot" style="background:var(--bmad-success)"></span>Done / Active</span>
          <span class="graph-legend-item"><span class="graph-legend-dot" style="background:var(--bmad-info)"></span>In progress</span>
          <span class="graph-legend-item"><span class="graph-legend-dot" style="background:var(--bmad-purple)"></span>Review</span>
          <span class="graph-legend-item"><span class="graph-legend-dot" style="background:var(--bmad-error)"></span>Blocked / Overlap</span>
          <span class="graph-legend-item"><span class="graph-legend-dot" style="background:var(--bmad-muted)"></span>Backlog</span>
          <span class="graph-legend-item">→ Dependency (<code>after</code>)</span>
          <span class="graph-legend-item">┄ Active agent flow</span>
        </div>
      </div>
      <div style="display:flex;flex-direction:column;gap:10px;min-width:0">
        <div class="card">
          <div class="section-head">
            <span>Antigravity Agents</span>
            <span>${live.activeCount} active / ${live.totalTracked} tracked</span>
          </div>
          ${agentsHtml}
        </div>
        <div class="card">
          <div class="section-head"><span>Recent Activity Pulse</span></div>
          ${feedHtml || '<div class="field-desc">Waiting for tool/turn hook events…</div>'}
        </div>
      </div>
    </div>
  `
}

function renderKanbanView(init, live) {
  if (!init) return '<div class="empty-box">No initiative selected.</div>'
  const allTickets = getAllTickets(init)
  const types = [...new Set(allTickets.map((t) => t.type))].sort()
  const filtered = allTickets.filter((t) => {
    if (state.kanbanEpic !== 'all' && t.epicSlug !== state.kanbanEpic) return false
    if (state.kanbanType !== 'all' && t.type !== state.kanbanType) return false
    if (state.kanbanOnlyLive && !(live.activeByTicket[t.ref]?.length > 0)) return false
    if (state.kanbanOnlyHitl && !t.hitl) return false
    return true
  })

  const statusOrder = ['backlog', 'in-progress', 'review', 'blocked', 'unknown', 'done', 'dropped']
  const cols = statusOrder.map((st) => ({
    status: st,
    tickets: filtered.filter((t) => t.status === st),
  })).filter((c) => c.tickets.length > 0 || ['backlog', 'in-progress', 'review', 'done'].includes(c.status))

  return `<div class="kanban-wrap">
    <div class="kanban-filters">
      <select class="select-input" data-kanban-epic aria-label="Filter by epic">
        <option value="all">All Epics (${init.epics.length})</option>
        ${init.epics.map((e) => `<option value="${esc(e.slug)}" ${state.kanbanEpic === e.slug ? 'selected' : ''}>${esc(e.title)}</option>`).join('')}
      </select>
      <select class="select-input" data-kanban-type aria-label="Filter by ticket type">
        <option value="all">All Types</option>
        ${types.map((tp) => `<option value="${esc(tp)}" ${state.kanbanType === tp ? 'selected' : ''}>${esc(tp)}</option>`).join('')}
      </select>
      <label class="switch-label"><input type="checkbox" role="switch" class="ag-switch" data-kanban-live ${state.kanbanOnlyLive ? 'checked' : ''} /> Active only</label>
      <label class="switch-label"><input type="checkbox" role="switch" class="ag-switch" data-kanban-hitl ${state.kanbanOnlyHitl ? 'checked' : ''} /> HITL only</label>
    </div>
    <div class="kanban-cols">
      ${cols.map((col) => `<div class="kanban-col">
        <div class="section-head">
          <span class="tag" data-tone="${STATUS_TONE[col.status] ?? 'neutral'}">${esc(col.status)}</span>
          <span>${col.tickets.length}</span>
        </div>
        ${col.tickets.length === 0
          ? '<div class="field-desc" style="padding:8px 2px">Empty</div>'
          : col.tickets.map((t) => renderTicketCard(t, live.activeByTicket)).join('')}
      </div>`).join('')}
    </div>
  </div>`
}

function renderRequirementsView(init, live) {
  if (!init) return '<div class="empty-box">No initiative selected.</div>'
  if (init.requirements.length === 0) {
    return '<div class="empty-box">No requirements declared under <code>## Requirements</code> in this initiative or its epics.</div>'
  }
  return `<div tabindex="0" role="region" aria-label="Requirements traceability matrix" class="table-wrapper">
    <table class="req-table">
      <thead>
        <tr>
          <th scope="col">ID</th>
          <th scope="col">State</th>
          <th scope="col">Requirement</th>
          <th scope="col">Covered By</th>
        </tr>
      </thead>
      <tbody>
        ${init.requirements.map((req) => {
          const tone = req.state === 'covered' ? 'success' : req.state === 'partial' ? 'info' : 'error'
          const coverChips = req.coveredBy.length === 0
            ? '<span class="tag" data-tone="error">uncovered</span>'
            : req.coveredBy.map((c) => {
                const isLive = !c.container && (live.activeByTicket[c.ref]?.length ?? 0) > 0
                return c.container
                  ? `<span class="tag" data-tone="${STATUS_TONE[c.status] ?? 'neutral'}">epic: ${esc(c.ref)}</span>`
                  : `<button type="button" class="btn btn-sm" data-open-ticket="${esc(c.ref)}">${esc(c.ref)} (${esc(c.status)})${isLive ? ' ●' : ''}</button>`
              }).join(' ')
          return `<tr>
            <th scope="row">${esc(req.id)}</th>
            <td><span class="tag" data-tone="${tone}">${esc(req.state)}</span></td>
            <td>${req.source ? `<strong>${esc(req.source)}:</strong> ` : ''}${esc(req.text)}</td>
            <td><div class="ticket-top">${coverChips}</div></td>
          </tr>`
        }).join('')}
      </tbody>
    </table>
  </div>`
}

function renderEpicsView(init, live) {
  if (!init || init.epics.length === 0) {
    return '<div class="empty-box">No epics listed in this initiative\'s ticket index.</div>'
  }
  return init.epics.map((epic) => {
    const pct = epic.counts.total > 0 ? Math.round((epic.counts.settled / epic.counts.total) * 100) : 0
    return `<div class="card">
      <div class="topbar-row">
        <div class="ticket-top">
          <strong style="font-size:13px">${esc(epic.title)}</strong>
          <span class="tag" data-tone="${STATUS_TONE[epic.status] ?? 'neutral'}">${esc(epic.status ?? 'unstarted')}</span>
          <span class="field-desc">${epic.counts.settled}/${epic.counts.total} settled</span>
        </div>
        ${epic.epicFile?.path ? `<button type="button" class="btn btn-sm" data-open-file="${esc(epic.epicFile.path)}" data-open-uri="${esc(epic.epicFile.fileUri ?? '')}">Open epic</button>` : ''}
      </div>
      <div class="progress-track"><span class="progress-fill" data-tone="success" style="width:${pct}%"></span></div>
      ${epic.tickets.length === 0
        ? `<div class="field-desc">No stories listed yet. ${renderSplitAskButtons(`/bmad-agent-po Plan epic ${epic.slug} ("${epic.title}").`, 'Plan stories')}</div>`
        : `<div style="display:flex;flex-direction:column;gap:6px">${epic.tickets.map((t) => renderTicketCard(t, live.activeByTicket)).join('')}</div>`}
    </div>`
  }).join('')
}

function renderInitiativesView(project, portfolio) {
  const initCards = project.summaries.length === 0
    ? '<div class="empty-box">No BMAD v7 initiatives found in the selected workspace.</div>'
    : project.summaries.map((s) => `<div class="card" style="${s.selected ? 'border-color:var(--ag-info-border)' : ''}">
        <div class="topbar-row">
          <div class="ticket-top">
            <strong>${esc(s.title)}</strong>
            <span class="ticket-ref">${esc(s.slug)}</span>
            ${s.program ? `<span class="tag" data-tone="purple">program: ${esc(s.program)}</span>` : ''}
            ${s.active ? '<span class="tag" data-tone="info">BMAD active</span>' : ''}
            ${s.selected ? '<span class="tag" data-tone="success">Viewing</span>' : ''}
          </div>
          ${s.selected ? '' : `<button type="button" class="btn btn-sm btn-primary" data-select-initiative="${esc(s.slug)}">Inspect</button>`}
        </div>
        <div class="ticket-meta">
          <span>${s.settled}/${s.tickets} tickets settled</span>
          <span>${s.epics} epic(s)</span>
          <span>${s.unfinished} unfinished</span>
          <span>${s.contradictions} contradictions</span>
        </div>
      </div>`).join('')

  const portfolioHtml = portfolio.length === 0 ? '' : `
    <div class="section-head" style="margin-top:6px"><span>Workspaces portfolio (${portfolio.length})</span></div>
    ${portfolio.map((p) => `<div class="card" style="${p.selected ? 'border-color:var(--ag-info-border)' : ''}">
      <div class="topbar-row">
        <div class="ticket-top" style="min-width:0;flex:1 1 auto">
          <strong class="portfolio-name" title="${esc(p.name)}">${esc(p.name)}</strong>
          ${p.kind === 'github' ? `<span class="tag" data-tone="info">${icon('cloud', 'icon-sm')} GitHub</span>` : ''}
          <span class="tag" data-tone="${p.version === 'v7' ? 'success' : 'warn'}">${esc(p.version)}</span>
          ${p.activeAgents > 0 ? `<span class="tag" data-tone="success">● ${p.activeAgents} active</span>` : ''}
          ${p.selected ? '<span class="tag" data-tone="info">Selected</span>' : ''}
        </div>
        <div class="split-actions" style="flex-shrink:0">
          ${p.selected ? '' : `<button type="button" class="btn btn-sm btn-primary" data-select-workspace="${esc(p.path)}">Open</button>`}
          <button type="button" class="btn btn-icon btn-ghost" data-remove-workspace="${esc(p.path)}" title="Remove from saved list" aria-label="Remove workspace">${icon('x', 'icon-sm')}</button>
        </div>
      </div>
      <div class="field-desc portfolio-path" title="${esc(p.path)}"><code>${esc(p.path)}</code></div>
      ${p.remoteStatsDeferred
        ? '<div class="ticket-meta"><span>Remote GitHub repo · open to load sprint details</span></div>'
        : p.version === 'v7' ? `<div class="ticket-meta">
        <span>${p.initiativesCount} initiative(s)</span>
        <span>${p.settled}/${p.tickets} settled</span>
        <span>${p.unfinished} unfinished</span>
        <span>${p.contradictions} contradictions</span>
      </div>` : ''}
    </div>`).join('')}
  `

  return `
    <div class="section-head"><span>Initiatives in ${esc(project.workspaceName ?? 'workspace')}</span><span class="field-desc">Local view · never edits BMAD config</span></div>
    ${initCards}
    ${portfolioHtml}
  `
}

function renderHostDiagnostics() {
  const ctx = state.hostContext
  const vars = ctx?.styles?.variables ?? {}
  const entries = Object.entries(vars)
  const theme = ctx?.theme ?? 'system'
  const summary = entries.length > 0
    ? `Host theme diagnostics (${theme} · ${entries.length} Antigravity tokens active)`
    : `Host theme diagnostics (${theme} · fallback tokens active)`

  return `<details class="diag-details">
    <summary>${esc(summary)}</summary>
    <div style="margin-top:8px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
      <span class="field-desc">Inspect runtime CSS variables injected by Antigravity Desktop via <code>getHostContext()</code>.</span>
      <button type="button" class="btn btn-sm" data-copy-host-tokens="1">Copy host tokens JSON</button>
    </div>
    ${entries.length > 0 ? `<div class="diag-grid">
      ${entries.slice(0, 48).map(([k, v]) => {
        const isColor = k.startsWith('--color-') && typeof v === 'string'
        return `<div class="diag-item" title="${esc(k)}: ${esc(v)}">
          ${isColor ? `<span class="diag-swatch" style="background:${esc(v)}"></span>` : ''}
          <span>${esc(k)}: <strong>${esc(String(v).slice(0, 26))}</strong></span>
        </div>`
      }).join('')}
    </div>` : '<div class="field-desc" style="margin-top:6px">No custom host variables reported by host yet.</div>'}
  </details>`
}

function renderSettingsView(settings, remoteStatus) {
  const h = settings.hooks
  const l = settings.live
  const r = settings.remote ?? { enableGitHubProjects: true, autoDiscoverGitHub: true, cacheTtlSec: 30 }
  const u = settings.ui

  const authBadge = remoteStatus?.mode === 'gh-cli'
    ? '<span class="tag" data-tone="success">gh CLI signed in (private + public)</span>'
    : remoteStatus?.mode === 'env-token'
      ? '<span class="tag" data-tone="success">GITHUB_TOKEN set (private + public)</span>'
      : remoteStatus?.mode === 'checking'
        ? '<span class="tag">Checking GitHub CLI…</span>'
        : '<span class="tag" data-tone="warn">Public REST API only (gh not signed in)</span>'

  return `<div class="settings-grid">
    <div class="card">
      <div class="section-head"><span>Lifecycle hooks & guardrails</span></div>
      <div class="field-row">
        <div>
          <div class="field-title">Auto-discover BMAD workspaces</div>
          <div class="field-desc">Register workspaces automatically on <code>SessionStart</code>.</div>
        </div>
        <input type="checkbox" role="switch" class="ag-switch" aria-label="Auto-discover BMAD workspaces" data-setting="hooks.trackWorkspaceOnSessionStart" ${h.trackWorkspaceOnSessionStart ? 'checked' : ''} />
      </div>
      <div class="field-row">
        <div>
          <div class="field-title">Live agent & parallel telemetry</div>
          <div class="field-desc">Track active agents, subagents, and <code>/swarm</code> workers for the Live Graph.</div>
        </div>
        <input type="checkbox" role="switch" class="ag-switch" aria-label="Live agent and parallel telemetry" data-setting="hooks.liveAgentTelemetry" ${h.liveAgentTelemetry ? 'checked' : ''} />
      </div>
      <div class="field-row">
        <div>
          <div class="field-title">SessionStart health banner</div>
          <div class="field-desc">Renders inline to you only (<code>metadata.user_markdown</code>, 0 model tokens).</div>
        </div>
        <select class="select-input" data-setting="hooks.sessionStartBanner">
          <option value="off" ${h.sessionStartBanner === 'off' ? 'selected' : ''}>Off</option>
          <option value="gaps-only" ${h.sessionStartBanner === 'gaps-only' ? 'selected' : ''}>When gaps exist</option>
          <option value="summary" ${h.sessionStartBanner === 'summary' ? 'selected' : ''}>Always summary</option>
        </select>
      </div>
      <div class="field-row">
        <div>
          <div class="field-title">Stop hook guardrail</div>
          <div class="field-desc">Check BMAD store contradictions before agent stops (loop-safe).</div>
        </div>
        <select class="select-input" data-setting="hooks.stopGuardrail">
          <option value="off" ${h.stopGuardrail === 'off' ? 'selected' : ''}>Off</option>
          <option value="warn" ${h.stopGuardrail === 'warn' ? 'selected' : ''}>Log warning only</option>
          <option value="enforce" ${h.stopGuardrail === 'enforce' ? 'selected' : ''}>Enforce (continue once)</option>
        </select>
      </div>
      <div style="padding-top:4px">
        <div class="field-desc" style="margin-bottom:5px">Checks monitored by Stop guardrail:</div>
        <div class="split-actions">
          ${GUARDRAIL_CHECKS.map((code) => {
            const on = h.stopGuardrailChecks.includes(code)
            return `<button type="button" class="btn btn-sm ${on ? 'btn-primary' : ''}" data-toggle-check="${code}">${code}</button>`
          }).join('')}
        </div>
      </div>
    </div>

    <div class="card">
      <div class="section-head"><span>Live graph, context & actions</span></div>
      <div class="field-row">
        <div>
          <div class="field-title">Live refresh interval</div>
          <div class="field-desc">Zero-token MCP App polling cadence.</div>
        </div>
        <select class="select-input" data-setting="live.pollIntervalMs" data-type="number">
          <option value="1000" ${l.pollIntervalMs === 1000 ? 'selected' : ''}>1 second</option>
          <option value="2000" ${l.pollIntervalMs === 2000 ? 'selected' : ''}>2 seconds</option>
          <option value="5000" ${l.pollIntervalMs === 5000 ? 'selected' : ''}>5 seconds</option>
          <option value="0" ${l.pollIntervalMs === 0 ? 'selected' : ''}>Manual only</option>
        </select>
      </div>
      <div class="field-row">
        <div>
          <div class="field-title">Stale agent fade timeout</div>
          <div class="field-desc">Fade active agent to idle after inactivity (seconds).</div>
        </div>
        <input type="number" min="15" max="3600" class="text-input" style="width:76px" data-setting="live.staleAgentTimeoutSec" data-type="number" value="${l.staleAgentTimeoutSec}" />
      </div>
      <div class="field-row">
        <div>
          <div class="field-title">Auto-sync model context</div>
          <div class="field-desc">Inform agent silently when you click a ticket or initiative.</div>
        </div>
        <input type="checkbox" role="switch" class="ag-switch" aria-label="Auto-sync model context" data-setting="live.autoSyncModelContext" ${l.autoSyncModelContext ? 'checked' : ''} />
      </div>
      <div class="field-row">
        <div>
          <div class="field-title">Default "Ask agent" action</div>
          <div class="field-desc">Primary button behavior (other modes stay one click away).</div>
        </div>
        <select class="select-input" data-setting="ui.defaultAskMode">
          <option value="current" ${u.defaultAskMode === 'current' ? 'selected' : ''}>Send to current chat</option>
          <option value="new" ${u.defaultAskMode === 'new' ? 'selected' : ''}>Start new background chat</option>
          <option value="copy" ${u.defaultAskMode === 'copy' ? 'selected' : ''}>Copy prompt only</option>
        </select>
      </div>
      <div class="field-row">
        <div>
          <div class="field-title">Show quiet footnote notes (L1 / E1)</div>
          <div class="field-desc">Display ignored files & empty initiative counts beneath gaps.</div>
        </div>
        <input type="checkbox" role="switch" class="ag-switch" aria-label="Show quiet footnote notes" data-setting="ui.showIgnoredNotes" ${u.showIgnoredNotes ? 'checked' : ''} />
      </div>
    </div>

    <div class="card" style="grid-column:1 / -1">
      <div class="section-head">
        <span>${icon('cloud', 'icon-sm')} Remote GitHub projects</span>
        ${authBadge}
      </div>
      <div class="field-row">
        <div>
          <div class="field-title">Enable remote GitHub projects</div>
          <div class="field-desc">Inspect GitHub-backed Antigravity cloud repos (<code>owner/repo</code> or <code>owner/repo@branch</code>) read-only without a local clone.</div>
        </div>
        <input type="checkbox" role="switch" class="ag-switch" aria-label="Enable remote GitHub projects" data-setting="remote.enableGitHubProjects" ${r.enableGitHubProjects ? 'checked' : ''} />
      </div>
      <div class="field-row">
        <div>
          <div class="field-title">Auto-discover GitHub repos from Antigravity</div>
          <div class="field-desc">Check GitHub repos referenced in Antigravity project configs for BMAD v7+ stores.</div>
        </div>
        <input type="checkbox" role="switch" class="ag-switch" aria-label="Auto-discover GitHub repos" data-setting="remote.autoDiscoverGitHub" ${r.autoDiscoverGitHub ? 'checked' : ''} />
      </div>
      <div class="field-row">
        <div>
          <div class="field-title">Remote repo cache TTL</div>
          <div class="field-desc">Avoid hitting GitHub rate limits during polling (manual refresh always fetches fresh).</div>
        </div>
        <select class="select-input" data-setting="remote.cacheTtlSec" data-type="number">
          <option value="15" ${r.cacheTtlSec === 15 ? 'selected' : ''}>15 seconds</option>
          <option value="30" ${r.cacheTtlSec === 30 ? 'selected' : ''}>30 seconds</option>
          <option value="60" ${r.cacheTtlSec === 60 ? 'selected' : ''}>1 minute</option>
          <option value="300" ${r.cacheTtlSec === 300 ? 'selected' : ''}>5 minutes</option>
        </select>
      </div>
      ${remoteStatus && !remoteStatus.canAccessPrivate ? `<div class="field-desc">Tip: public GitHub repos work automatically without <code>gh</code>. For private Antigravity cloud repos, run <code>gh auth login</code> or set <code>GITHUB_TOKEN</code>.</div>` : ''}
    </div>

    <div class="card" style="grid-column:1 / -1">
      ${renderWorkspaceFinderBox({ heading: 'Open, scan, or auto-discover BMAD projects' })}
      ${renderHostDiagnostics()}
    </div>
  </div>`
}

function renderWorkspaceFinderBox({ heading = 'Open or discover a BMAD v7+ project', compact = false } = {}) {
  const busy = state.wsActionBusy
  return `
    <div class="section-head"><span>${esc(heading)}</span></div>
    <div data-ws-form="1" style="display:flex;flex-direction:column;gap:8px">
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <input type="text" class="text-input" style="flex:1;min-width:220px" placeholder="~/projects/my-app, ~/projects (scan), or owner/repo[@branch]" data-ws-input value="${esc(state.addWsDraft)}" ${busy ? 'disabled' : ''} />
        <button type="button" class="btn btn-primary" data-add-ws="1" ${busy ? 'disabled' : ''}>${busy ? 'Working…' : 'Open Workspace'}</button>
        <button type="button" class="btn" data-scan-folder="1" ${busy ? 'disabled' : ''} title="Scan local subfolders (up to 3 levels) for BMAD v7+ projects">${icon('folder', 'icon-sm')} Scan Folder</button>
      </div>
      <div class="split-actions">
        <button type="button" class="btn btn-sm" data-discover-projects="1" ${busy ? 'disabled' : ''}>${icon('compass', 'icon-sm')} Auto-Discover Antigravity Projects</button>
        ${!compact ? '<span class="field-desc">Supports local paths (<code>~</code>), parent folder scans, and remote GitHub repos (<code>owner/repo</code>, <code>https://github.com/...</code>).</span>' : ''}
      </div>
      ${state.wsActionError ? `<div class="warning-banner" style="padding:6px 9px;font-size:11.5px">${esc(state.wsActionError)}</div>` : ''}
      ${state.wsActionInfo ? `<div class="field-desc" style="color:var(--ag-info);font-weight:500">${esc(state.wsActionInfo)}</div>` : ''}
    </div>
  `
}

function renderDrawer() {
  if (state.filePreview) {
    const fp = state.filePreview
    return `<div class="drawer-backdrop" data-close-drawer="1">
      <div class="drawer-panel" role="dialog" aria-label="File preview">
        <div class="topbar-row">
          <strong style="font-size:13px">${esc(fp.path)}</strong>
          <button type="button" class="btn btn-icon btn-ghost" data-close-drawer="1" aria-label="Close file preview">${icon('x')}</button>
        </div>
        ${fp.truncated ? '<div class="tag" data-tone="warn">Showing first 64 KiB (read-only)</div>' : ''}
        <pre class="code-preview">${esc(fp.content)}</pre>
      </div>
    </div>`
  }

  if (!state.selectedTicket) return ''
  const t = state.selectedTicket
  const init = state.snapshot?.selectedInitiative
  const liveAgents = state.snapshot?.live?.activeByTicket?.[t.ref] ?? []
  const prompt = `Inspect and work on BMAD ticket ${t.ref} ("${t.title}", status: ${t.status}) in initiative ${init?.slug ?? ''}`
    + (t.primaryFile?.path ? ` (${t.primaryFile.path})` : '')
    + '. Check its dependencies, acceptance criteria, and any review patches.'

  return `<div class="drawer-backdrop" data-close-drawer="1">
    <div class="drawer-panel" role="dialog" aria-label="Ticket ${esc(t.ref)} details">
      <div class="topbar-row">
        <div class="ticket-top">
          <span class="ticket-ref">${esc(t.ref)}</span>
          <span class="tag" data-tone="${STATUS_TONE[t.status] ?? 'neutral'}">${esc(t.status)}</span>
          <span class="tag">${esc(t.type)}</span>
          ${t.hitl ? '<span class="tag" data-tone="warn">HITL</span>' : ''}
        </div>
        <button type="button" class="btn btn-icon btn-ghost" data-close-drawer="1" aria-label="Close ticket details">${icon('x')}</button>
      </div>
      <h3 style="margin:0;font-size:15px">${esc(t.title)}</h3>
      <div class="field-desc">Epic: <strong>${esc(t.epicTitle)}</strong> (${esc(t.epicSlug)})</div>

      ${liveAgents.length > 0 ? `<div class="card" style="border-color:var(--ag-success-border)">
        <div class="section-head"><span>Active Antigravity Agents on this ticket</span></div>
        ${liveAgents.map((a) => `<div class="ticket-top">
          <span class="tag" data-tone="success">● ${esc(a.status)}</span>
          <strong>${esc(a.name)}</strong>
          ${a.currentTool ? `<code>${esc(a.currentTool)}</code>` : ''}
        </div>`).join('')}
      </div>` : ''}

      <div class="card">
        ${t.blockedReason ? `<div style="color:var(--ag-danger)"><strong>Blocked:</strong> ${esc(t.blockedReason)}</div>` : ''}
        <div class="ticket-meta">
          ${t.assignee ? `<span>Assignee: @${esc(t.assignee)}</span>` : ''}
          ${t.estimate ? `<span>Estimate: ${esc(t.estimate)}</span>` : ''}
          ${t.risk ? `<span>Risk: ${esc(t.risk)}</span>` : ''}
          <span>Linked by: ${esc(t.linkedBy)}</span>
        </div>
        ${t.after?.length ? `<div class="field-desc">Depends on (<code>after</code>): ${t.after.map((d) => `<button type="button" class="btn btn-sm" data-open-ticket="${esc(d)}">${esc(d)}</button>`).join(' ')}</div>` : ''}
        ${t.covers?.length ? `<div class="field-desc">Covers requirements: ${t.covers.map((c) => `<span class="tag">${esc(c)}</span>`).join(' ')}</div>` : ''}
        ${t.untickedReviewPatches > 0 ? `<div style="color:var(--ag-warn)"><strong>${t.untickedReviewPatches}</strong> unticked <code>[Review][Patch]</code> item(s)</div>` : ''}
      </div>

      <div class="split-actions">
        ${t.planFile?.path ? `<button type="button" class="btn btn-sm" data-open-file="${esc(t.planFile.path)}" data-open-uri="${esc(t.planFile.fileUri ?? '')}">${icon('file', 'icon-sm')} Open plan file</button>` : ''}
        ${t.leafFile?.path ? `<button type="button" class="btn btn-sm" data-open-file="${esc(t.leafFile.path)}" data-open-uri="${esc(t.leafFile.fileUri ?? '')}">${icon('file', 'icon-sm')} Open ticket file</button>` : ''}
      </div>

      <div style="margin-top:4px">
        <div class="section-head" style="margin-bottom:6px"><span>Agent Actions</span></div>
        ${renderSplitAskButtons(prompt, 'Ask agent')}
      </div>
    </div>
  </div>`
}

let shellRefs = null

function formatWorkspaceOptionLabel(p) {
  if (p.kind !== 'github') return p.name
  const raw = String(p.name ?? '')
  const slash = raw.indexOf('/')
  if (slash > 0) {
    const owner = raw.slice(0, slash)
    const repo = raw.slice(slash + 1)
    return `☁ ${repo} · ${owner}`
  }
  return `☁ ${raw}`
}

function renderBoardSkeleton() {
  return `<section class="skeleton" aria-busy="true" inert aria-hidden="true">
    <div class="health-grid">
      <div class="stat-card"><span class="sk-val">0</span><span class="sk-bar" style="--sk-w:64%">Unfinished</span></div>
      <div class="stat-card"><span class="sk-val">0</span><span class="sk-bar" style="--sk-w:78%">Does not add up</span></div>
      <div class="stat-card"><span class="sk-val">0/0</span><span class="sk-bar" style="--sk-w:70%">Tickets settled</span></div>
      <div class="stat-card"><span class="sk-val">0</span><span class="sk-bar" style="--sk-w:62%">Active agents</span></div>
    </div>
    <div class="next-banner">
      <div style="flex:1;display:flex;flex-direction:column;gap:7px">
        <span class="sk-bar" style="--sk-w:34%">Next step</span>
        <span class="sk-bar sk-bar-lg" style="--sk-w:74%">Recommended ticket</span>
      </div>
      <span class="sk-chip" style="--sk-w:92px">Ask agent</span>
    </div>
    <div class="card">
      <div class="section-head">
        <span class="sk-bar" style="--sk-w:28%">Status lanes</span>
        <span class="sk-bar" style="--sk-w:16%">Epics</span>
      </div>
      <div class="lane-body" style="border-top:0;gap:10px;padding-top:4px">
        <div style="display:flex;flex-direction:column;gap:6px;padding:4px 0">
          <div style="display:flex;gap:6px"><span class="sk-chip" style="--sk-w:44px">1.1</span><span class="sk-chip" style="--sk-w:72px">in-progress</span></div>
          <span class="sk-bar sk-bar-lg" style="--sk-w:84%">Ticket title</span>
          <span class="sk-bar" style="--sk-w:46%">Metadata</span>
        </div>
        <div style="display:flex;flex-direction:column;gap:6px;padding:4px 0">
          <div style="display:flex;gap:6px"><span class="sk-chip" style="--sk-w:44px">1.2</span><span class="sk-chip" style="--sk-w:64px">backlog</span></div>
          <span class="sk-bar sk-bar-lg" style="--sk-w:68%">Ticket title</span>
          <span class="sk-bar" style="--sk-w:38%">Metadata</span>
        </div>
      </div>
    </div>
  </section>`
}

function setLoadingAnnouncement(message) {
  const statusEl = shellRefs?.loadingStatus
  if (!statusEl) return
  if (!message) {
    statusEl.textContent = ''
    return
  }
  let next = message
  if (next === state.lastLoadingAnnouncement) next += '\u00A0'
  state.lastLoadingAnnouncement = next
  statusEl.textContent = next
}

function ensureShellMounted(root) {
  if (shellRefs && root.contains(shellRefs.shell)) return shellRefs

  root.innerHTML = `<p id="bmad-loading-status" class="sr-only" role="status"></p>
  <div class="app-shell">
    <header class="topbar">
      <div class="topbar-row">
        <div class="brand-group">
          <span class="brand-mark">${icon('layers', 'icon-sm')}</span>
          <span class="brand-title">BMAD Board</span>
          <div class="topbar-controls">
            <select class="ws-select ws-select-project" data-quick-ws aria-label="Switch workspace" hidden></select>
            <select class="ws-select ws-select-init" data-quick-init aria-label="Select initiative" hidden></select>
            <span class="tag remote-ref-tag" data-ws-tag hidden></span>
          </div>
        </div>
        <div class="topbar-actions">
          <span class="remote-sync-pill" data-remote-sync hidden title="Discovering remote GitHub BMAD projects in background">
            <span class="pulse-dot"></span>
            <span>Syncing</span>
          </span>
          <button type="button" class="live-pill" data-active="false" data-jump-tab="live" title="Open real-time Antigravity agent graph">
            <span class="pulse-dot"></span>
            <span data-live-label>Idle</span>
          </button>
          <button type="button" class="btn btn-icon btn-ghost" data-refresh="1" title="Refresh BMAD files and live activity" aria-label="Refresh">${icon('refresh')}</button>
        </div>
      </div>
      <div class="tablist" role="tablist" aria-label="BMAD Sprint Board views">
        ${TABS.map((t) => `<button type="button" role="tab" class="tab-btn" id="tab-${t.id}" aria-selected="${state.tab === t.id}" tabindex="${state.tab === t.id ? 0 : -1}" data-tab="${t.id}"><span>${esc(t.label)}</span><span class="tab-badge" data-tab-badge="${t.id}" hidden></span></button>`).join('')}
      </div>
    </header>
    <main class="main-content" role="tabpanel" aria-labelledby="tab-${state.tab}"></main>
    <div id="bmad-drawer-root"></div>
  </div>`

  const tabButtons = new Map()
  const tabBadges = new Map()
  for (const t of TABS) {
    tabButtons.set(t.id, root.querySelector(`#tab-${t.id}`))
    tabBadges.set(t.id, root.querySelector(`[data-tab-badge="${t.id}"]`))
  }

  shellRefs = {
    loadingStatus: root.querySelector('#bmad-loading-status'),
    shell: root.querySelector('.app-shell'),
    wsSelect: root.querySelector('[data-quick-ws]'),
    initSelect: root.querySelector('[data-quick-init]'),
    wsTag: root.querySelector('[data-ws-tag]'),
    remoteSyncPill: root.querySelector('[data-remote-sync]'),
    livePill: root.querySelector('.live-pill'),
    liveLabel: root.querySelector('[data-live-label]'),
    refreshBtn: root.querySelector('[data-refresh]'),
    tabButtons,
    tabBadges,
    main: root.querySelector('main.main-content'),
    drawerRoot: root.querySelector('#bmad-drawer-root'),
    wsSelectSig: null,
    initSelectSig: null,
    lastBodyHtml: null,
    lastDrawerHtml: null,
  }
  return shellRefs
}

function syncSelectControl(selectEl, options, selectedValue, sigKey, tooltipText) {
  if (!selectEl) return
  if (options.length === 0) {
    selectEl.hidden = true
    return
  }
  selectEl.hidden = false
  if (tooltipText) selectEl.title = tooltipText
  else selectEl.removeAttribute('title')

  // Never rebuild options while the user has the select focused/open
  if (isSelectOpenOrFocused(selectEl)) return

  const sig = JSON.stringify(options)
  if (shellRefs[sigKey] !== sig) {
    shellRefs[sigKey] = sig
    selectEl.innerHTML = `<button type="button"><selectedcontent></selectedcontent></button>${options.map((o) =>
      `<option value="${esc(o.value)}" title="${esc(o.title ?? o.label)}"${o.value === selectedValue ? ' selected' : ''}>${esc(o.label)}</option>`,
    ).join('')}`
  }
  if (selectedValue != null && selectEl.value !== selectedValue) {
    selectEl.value = selectedValue
  }
}

function render() {
  const root = document.getElementById('app')
  if (!root) return
  const refs = ensureShellMounted(root)

  const snap = state.snapshot
  const project = snap?.project ?? { version: 'none', summaries: [], initiatives: [] }
  const init = snap?.selectedInitiative ?? null
  const live = snap?.live ?? { activeCount: 0, parallelCount: 0, totalTracked: 0, agents: [], activeByTicket: {}, warnings: [], events: [] }
  const portfolio = snap?.portfolio ?? []
  const settings = snap?.settings ?? { hooks: {}, live: {}, remote: {}, ui: {} }
  const remoteStatus = snap?.remoteStatus ?? null
  const remoteDiscovery = snap?.remoteDiscovery ?? null
  const remoteError = snap?.remoteError ?? null

  const showSkeleton = (state.loading && !snap) || Boolean(snap?.remoteLoading) || state.switchingWorkspace
  if (showSkeleton) {
    setLoadingAnnouncement(state.switchingWorkspace || snap?.remoteLoading ? 'Loading workspace…' : 'Loading BMAD Sprint Board…')
  } else {
    setLoadingAnnouncement('')
  }

  // 1. Patch persistent header controls in place (zero DOM teardown -> zero tab blink or swallowed clicks)
  const v7Portfolio = portfolio.filter((p) => p.version === 'v7' || p.selected)
  const wsOptions = v7Portfolio.length > 1
    ? v7Portfolio.map((p) => ({
        value: p.path,
        label: formatWorkspaceOptionLabel(p),
        title: p.name,
      }))
    : []
  const selectedWsObj = v7Portfolio.find((p) => p.selected) ?? null
  syncSelectControl(
    refs.wsSelect,
    wsOptions,
    selectedWsObj?.path ?? project.workspacePath ?? null,
    'wsSelectSig',
    selectedWsObj?.name ?? project.workspaceName ?? '',
  )

  const initOptions = (project.summaries ?? []).map((s) => ({
    value: s.slug,
    label: `${s.slug}${s.active ? ' ★' : ''}`,
    title: `${s.title ?? s.slug} (${s.slug})`,
  }))
  const selectedInitObj = (project.summaries ?? []).find((s) => s.selected) ?? null
  syncSelectControl(
    refs.initSelect,
    initOptions,
    selectedInitObj?.slug ?? project.selectedInitiative ?? null,
    'initSelectSig',
    selectedInitObj ? `${selectedInitObj.title ?? selectedInitObj.slug}` : '',
  )

  // Compact workspace/remote tag (when single workspace or remote branch ref)
  if (project.workspaceKind === 'github') {
    const tagLabel = v7Portfolio.length > 1
      ? (project.remoteRef || 'GitHub')
      : `${project.workspaceName ?? 'GitHub'}${project.remoteRef ? ` · ${project.remoteRef}` : ''}`
    const tagHtml = `${icon('cloud', 'icon-sm')} <span>${esc(tagLabel)}</span>`
    refs.wsTag.hidden = false
    refs.wsTag.dataset.tone = 'info'
    refs.wsTag.title = project.workspacePath ?? ''
    if (refs.wsTag.innerHTML !== tagHtml) refs.wsTag.innerHTML = tagHtml
  } else if (project.summaries.length === 0 && project.workspaceName && v7Portfolio.length <= 1) {
    refs.wsTag.hidden = false
    delete refs.wsTag.dataset.tone
    refs.wsTag.title = project.workspacePath ?? ''
    if (refs.wsTag.textContent !== project.workspaceName) refs.wsTag.textContent = project.workspaceName
  } else {
    refs.wsTag.hidden = true
  }

  // Non-intrusive background remote discovery pill
  const remoteSyncing = Boolean(remoteDiscovery?.running)
  refs.remoteSyncPill.hidden = !remoteSyncing
  refs.refreshBtn.classList.toggle('is-spinning', Boolean(state.switchingWorkspace || snap?.remoteLoading))

  // Live status pill (updated in place)
  refs.livePill.dataset.active = String(live.activeCount > 0)
  const liveText = live.activeCount > 0 ? `${live.activeCount} live` : 'Idle'
  if (refs.liveLabel.textContent !== liveText) refs.liveLabel.textContent = liveText

  // Persistent tabs (NEVER destroyed -> hover never blinks, clicks always register on 1st click)
  const gapCount = (init?.health?.unfinished ?? 0) + (init?.health?.contradictions ?? 0)
  for (const t of TABS) {
    const btn = refs.tabButtons.get(t.id)
    const badge = refs.tabBadges.get(t.id)
    if (btn) {
      const selected = state.tab === t.id
      btn.setAttribute('aria-selected', String(selected))
      btn.tabIndex = selected ? 0 : -1
    }
    if (badge) {
      if (t.id === 'live' && live.activeCount > 0) {
        badge.hidden = false
        badge.dataset.tone = 'live'
        badge.textContent = String(live.activeCount)
      } else if (t.id === 'status' && gapCount > 0) {
        badge.hidden = false
        badge.dataset.tone = (init?.health?.contradictions ?? 0) > 0 ? 'warn' : ''
        badge.textContent = String(gapCount)
      } else {
        badge.hidden = true
      }
    }
  }
  refs.main.setAttribute('aria-labelledby', `tab-${state.tab}`)

  // 2. Render main content body (only touch DOM when markup actually changed)
  let bodyHtml = ''
  if (showSkeleton) {
    bodyHtml = renderBoardSkeleton()
  } else if (state.error) {
    bodyHtml = `<div class="warning-banner"><strong>Error</strong><div>${esc(state.error)}</div></div>`
  } else if (project.version === 'v6' && state.tab !== 'settings' && state.tab !== 'initiatives') {
    bodyHtml = `<div class="empty-box">
      <strong>BMAD v6 project detected (${esc(project.workspacePath ?? '')})</strong>
      <div class="field-desc">This plugin targets <strong>BMAD v7+</strong> ticket stores (<code>_bmad/config.toml</code> + <code>tickets.toml</code>). Upgrade the project to BMAD v7 or open another workspace below.</div>
      ${renderWorkspaceFinderBox({ heading: 'Switch or scan for BMAD v7+ projects', compact: true })}
    </div>`
  } else if (project.version === 'none' && state.tab !== 'settings' && state.tab !== 'initiatives') {
    bodyHtml = `<div class="empty-box">
      <strong>${project.workspacePath ? `No BMAD v7+ store found in ${esc(project.workspaceName)}` : 'No BMAD v7+ project selected yet'}</strong>
      ${remoteError ? `<div class="warning-banner" style="text-align:left;width:min(540px,100%)">${esc(remoteError)}</div>` : ''}
      <div class="field-desc">${project.workspacePath
        ? `Checked <code>${esc(project.workspacePath)}</code> for <code>_bmad/config.toml</code>. Enter a local folder, parent folder to scan, or GitHub <code>owner/repo</code> below.`
        : 'Click <strong>Auto-Discover Antigravity Projects</strong> to scan local & GitHub Antigravity projects, or enter a path / <code>owner/repo</code> below.'}</div>
      ${renderWorkspaceFinderBox({ heading: 'Local path, parent folder, or GitHub owner/repo', compact: true })}
    </div>`
  } else if (state.tab === 'status') {
    bodyHtml = renderStatusView(init, live, settings)
  } else if (state.tab === 'live') {
    bodyHtml = renderLiveGraphView(init, live, project)
  } else if (state.tab === 'kanban') {
    bodyHtml = renderKanbanView(init, live)
  } else if (state.tab === 'requirements') {
    bodyHtml = renderRequirementsView(init, live)
  } else if (state.tab === 'epics') {
    bodyHtml = renderEpicsView(init, live)
  } else if (state.tab === 'initiatives') {
    bodyHtml = `${renderInitiativesView(project, portfolio)}<div class="card" style="margin-top:4px">${renderWorkspaceFinderBox({ heading: 'Add or scan more BMAD projects' })}</div>`
  } else if (state.tab === 'settings') {
    bodyHtml = renderSettingsView(settings, remoteStatus)
  }

  if (bodyHtml !== refs.lastBodyHtml) {
    const prevGraph = refs.main.querySelector('.graph-stage')
    const prevGraphScroll = prevGraph ? { left: prevGraph.scrollLeft, top: prevGraph.scrollTop } : null
    const prevTable = refs.main.querySelector('.table-wrapper')
    const prevTableScroll = prevTable ? { left: prevTable.scrollLeft, top: prevTable.scrollTop } : null

    refs.main.innerHTML = bodyHtml
    refs.lastBodyHtml = bodyHtml

    if (prevGraphScroll) {
      const nextGraph = refs.main.querySelector('.graph-stage')
      if (nextGraph) {
        nextGraph.scrollLeft = prevGraphScroll.left
        nextGraph.scrollTop = prevGraphScroll.top
      }
    }
    if (prevTableScroll) {
      const nextTable = refs.main.querySelector('.table-wrapper')
      if (nextTable) {
        nextTable.scrollLeft = prevTableScroll.left
        nextTable.scrollTop = prevTableScroll.top
      }
    }
  }

  // 3. Patch drawer independently
  const drawerHtml = showSkeleton ? '' : renderDrawer()
  if (drawerHtml !== refs.lastDrawerHtml) {
    refs.drawerRoot.innerHTML = drawerHtml
    refs.lastDrawerHtml = drawerHtml
  }
}

async function handleOpenWorkspaceSubmit(rawVal) {
  const val = String(rawVal ?? '').trim()
  if (!val) {
    state.wsActionError = 'Please enter a folder path (e.g. ~/projects/my-app) or GitHub owner/repo.'
    state.wsActionInfo = null
    render()
    return
  }
  state.wsActionBusy = true
  state.wsActionError = null
  state.wsActionInfo = null
  render()
  try {
    const payload = await callAppTool('bmad_ui_select_workspace', { workspacePath: val, pin: true })
    state.wsActionBusy = false
    if (payload.project?.version === 'v7') {
      state.addWsDraft = ''
      state.wsActionError = null
      state.wsActionInfo = null
      applySnapshot(payload)
      state.tab = 'status'
      render()
      showToast(`Opened ${payload.project.workspaceName}`)
    } else if (payload.project?.version === 'v6') {
      state.wsActionError = `Detected BMAD v6 in ${payload.project.workspacePath}. This plugin requires BMAD v7+.`
      applySnapshot(payload)
    } else {
      state.wsActionError = `Opened ${payload.project?.workspacePath ?? val}, but no _bmad/config.toml (BMAD v7+) was found there. Click "Scan Folder" if your BMAD repos are in subfolders.`
      applySnapshot(payload)
    }
  } catch (err) {
    state.wsActionBusy = false
    state.wsActionError = err instanceof Error ? err.message : String(err)
    render()
    showToast(state.wsActionError)
  }
}

async function handleScanFolder(rawVal) {
  const val = String(rawVal ?? '').trim()
  if (!val) {
    state.wsActionError = 'Enter a parent folder path to scan (e.g. ~/projects or ~/dev).'
    state.wsActionInfo = null
    render()
    return
  }
  state.wsActionBusy = true
  state.wsActionError = null
  state.wsActionInfo = null
  render()
  try {
    const payload = await callAppTool('bmad_ui_scan_folder', { folderPath: val })
    state.wsActionBusy = false
    const found = payload.folderScan?.found ?? []
    const v7Count = found.filter((f) => f.bmadVersion === 'v7').length
    if (v7Count > 0) {
      state.addWsDraft = ''
      state.wsActionError = null
      state.wsActionInfo = `Found ${v7Count} BMAD v7+ project(s) in ${payload.folderScan.scannedDir}.`
      applySnapshot(payload)
      state.tab = v7Count > 1 ? 'initiatives' : 'status'
      render()
      showToast(`Found ${v7Count} BMAD v7+ project(s)`)
    } else {
      state.wsActionError = `Scanned ${payload.folderScan?.scannedDir ?? val} (3 levels deep) — no BMAD v7+ projects (_bmad/config.toml) found.`
      applySnapshot(payload)
    }
  } catch (err) {
    state.wsActionBusy = false
    state.wsActionError = err instanceof Error ? err.message : String(err)
    render()
    showToast(state.wsActionError)
  }
}

async function handleDiscoverProjects() {
  state.wsActionBusy = true
  state.wsActionError = null
  state.wsActionInfo = null
  render()
  try {
    const payload = await callAppTool('bmad_ui_discover_projects', {})
    state.wsActionBusy = false
    const found = payload.discovery?.found ?? []
    const localCount = found.filter((f) => f.kind !== 'github').length
    const remoteCount = found.filter((f) => f.kind === 'github').length
    const total = payload.discovery?.discoveredCount ?? found.length
    if (total > 0) {
      const breakdown = `${localCount} local${remoteCount > 0 ? ` + ${remoteCount} remote GitHub` : ''}`
      state.wsActionInfo = `Discovered ${total} BMAD project(s) (${breakdown}).`
      applySnapshot(payload)
      if (remoteCount > 0 && state.tab === 'settings') {
        state.tab = 'initiatives'
      } else if (payload.project?.version === 'v7' && state.tab !== 'initiatives') {
        state.tab = 'status'
      }
      render()
      showToast(`Discovered ${total} BMAD project(s)`)
    } else {
      const ghHint = payload.remoteStatus && !payload.remoteStatus.canAccessPrivate
        ? ' Run "gh auth login" to auto-discover private GitHub repos, or paste owner/repo above.'
        : ' Paste a local folder, ~/projects parent folder, or GitHub owner/repo above.'
      state.wsActionInfo = `No BMAD v7+ projects discovered automatically.${ghHint}`
      applySnapshot(payload)
    }
  } catch (err) {
    state.wsActionBusy = false
    state.wsActionError = err instanceof Error ? err.message : String(err)
    render()
    showToast(state.wsActionError)
  }
}

// Delegated click handling
document.addEventListener('click', (event) => {
  const target = event.target.closest('button, g[data-ticket-ref], g[data-agent-id], [data-close-drawer]')
  if (!target) return

  if (target.dataset.closeDrawer && (event.target === target || target.tagName === 'BUTTON')) {
    state.filePreview = null
    state.selectedTicket = null
    render()
    return
  }

  if (target.dataset.tab || target.dataset.jumpTab) {
    const nextTab = target.dataset.tab ?? target.dataset.jumpTab
    state.tab = nextTab
    state.wsActionError = null
    render()
    document.getElementById(`tab-${nextTab}`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    if (nextTab === 'initiatives') void pollNow({ quiet: true })
    return
  }

  if (target.dataset.refresh) {
    void pollNow({ quiet: false, forceRefresh: true })
    showToast('Refreshed')
    return
  }

  if (target.dataset.copyHostTokens) {
    const dump = JSON.stringify({
      theme: state.hostContext?.theme ?? null,
      variables: state.hostContext?.styles?.variables ?? {},
      safeAreaInsets: state.hostContext?.safeAreaInsets ?? null,
    }, null, 2)
    void copyText(dump).then((ok) => showToast(ok ? 'Copied host tokens JSON' : 'Copy failed'))
    return
  }

  if (target.dataset.toggleLane) {
    const st = target.dataset.toggleLane
    if (state.foldedLanes.has(st)) state.foldedLanes.delete(st)
    else state.foldedLanes.add(st)
    render()
    return
  }

  if (target.dataset.askMode && target.dataset.prompt) {
    void sendPrompt(target.dataset.prompt, target.dataset.askMode)
    return
  }

  if (target.dataset.agentId || target.dataset.focusAgent) {
    const id = target.dataset.agentId ?? target.dataset.focusAgent
    state.selectedAgentId = state.selectedAgentId === id ? null : id
    render()
    return
  }

  if (target.dataset.clearAgentFocus) {
    state.selectedAgentId = null
    render()
    return
  }

  if (target.dataset.openTicket || target.dataset.ticketRef) {
    const ref = target.dataset.openTicket ?? target.dataset.ticketRef
    const t = findTicket(ref)
    if (t) {
      state.selectedTicket = t
      state.filePreview = null
      render()
      void syncModelContext(
        `User is inspecting BMAD ticket ${t.ref} ("${t.title}", status: ${t.status}, epic: ${t.epicSlug})`
        + (t.primaryFile?.path ? `, file: ${t.primaryFile.path}` : '')
        + '.',
      )
    }
    return
  }

  if (target.dataset.openFile) {
    void openWorkspaceFile({
      path: target.dataset.openFile,
      fileUri: target.dataset.openUri || null,
    })
    return
  }

  if (target.dataset.graphFilter) {
    state.graphFilter = target.dataset.graphFilter
    render()
    return
  }

  if (target.dataset.graphZoom) {
    if (target.dataset.graphZoom === 'reset') state.graphZoom = 1
    else state.graphZoom = Math.min(2, Math.max(0.5, state.graphZoom + Number(target.dataset.graphZoom)))
    render()
    return
  }

  if (target.dataset.togglePause) {
    state.livePaused = !state.livePaused
    schedulePoll()
    render()
    return
  }

  if (target.dataset.selectInitiative) {
    const slug = target.dataset.selectInitiative
    void (async () => {
      try {
        const payload = await callAppTool('bmad_ui_select_initiative', {
          workspacePath: state.snapshot?.project?.workspacePath,
          initiative: slug,
        })
        applySnapshot(payload)
        state.tab = 'status'
        render()
        void syncModelContext(`User switched BMAD Sprint Board view to initiative "${slug}".`)
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
      }
    })()
    return
  }

  if (target.dataset.selectWorkspace) {
    const ws = target.dataset.selectWorkspace
    state.switchingWorkspace = true
    state.tab = 'status'
    render()
    void (async () => {
      try {
        const payload = await callAppTool('bmad_ui_select_workspace', { workspacePath: ws })
        state.wsActionError = null
        state.switchingWorkspace = false
        applySnapshot(payload)
      } catch (err) {
        state.switchingWorkspace = false
        render()
        showToast(err instanceof Error ? err.message : String(err))
      }
    })()
    return
  }

  if (target.dataset.removeWorkspace) {
    const ws = target.dataset.removeWorkspace
    void (async () => {
      try {
        const payload = await callAppTool('bmad_ui_remove_workspace', { workspacePath: ws })
        applySnapshot(payload)
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
      }
    })()
    return
  }

  if (target.dataset.addWs) {
    const box = target.closest('[data-ws-form]')
    const input = box?.querySelector('[data-ws-input]') ?? document.querySelector('[data-ws-input]')
    void handleOpenWorkspaceSubmit(input?.value ?? state.addWsDraft)
    return
  }

  if (target.dataset.scanFolder) {
    const box = target.closest('[data-ws-form]')
    const input = box?.querySelector('[data-ws-input]') ?? document.querySelector('[data-ws-input]')
    void handleScanFolder(input?.value ?? state.addWsDraft)
    return
  }

  if (target.dataset.discoverProjects) {
    void handleDiscoverProjects()
    return
  }

  if (target.dataset.toggleCheck) {
    const code = target.dataset.toggleCheck
    const current = state.snapshot?.settings?.hooks?.stopGuardrailChecks ?? []
    const next = current.includes(code)
      ? current.filter((c) => c !== code)
      : [...current, code]
    if (next.length === 0) return
    void saveSettingPatch({ hooks: { stopGuardrailChecks: next } })
  }
})

document.addEventListener('pointerdown', (event) => {
  if (event.target.closest?.('select, input, textarea')) {
    state.interactingControl = true
  } else {
    state.interactingControl = false
  }
}, true)

document.addEventListener('focusin', (event) => {
  if (event.target.matches?.('select, input, textarea, option')) {
    state.interactingControl = true
  }
})

document.addEventListener('focusout', () => {
  setTimeout(() => {
    const el = document.activeElement
    const tag = el?.tagName
    const stillFocused = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'OPTION'
    if (!stillFocused) {
      state.interactingControl = false
      flushPendingRender()
    }
  }, 120)
})

document.addEventListener('change', (event) => {
  const el = event.target
  state.interactingControl = false

  if (el.matches('[data-quick-ws]')) {
    const ws = el.value
    state.switchingWorkspace = true
    render()
    void (async () => {
      try {
        const payload = await callAppTool('bmad_ui_select_workspace', { workspacePath: ws })
        state.wsActionError = null
        state.switchingWorkspace = false
        applySnapshot(payload)
        showToast(`Switched to ${payload.project?.workspaceName ?? ws}`)
      } catch (err) {
        state.switchingWorkspace = false
        render()
        showToast(err instanceof Error ? err.message : String(err))
      }
    })()
    return
  }

  if (el.matches('[data-quick-init]')) {
    const slug = el.value
    void (async () => {
      try {
        const payload = await callAppTool('bmad_ui_select_initiative', {
          workspacePath: state.snapshot?.project?.workspacePath,
          initiative: slug,
        })
        applySnapshot(payload)
        void syncModelContext(`User switched BMAD Sprint Board view to initiative "${slug}".`)
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
      }
    })()
    return
  }

  if (el.matches('[data-kanban-epic]')) { state.kanbanEpic = el.value; render(); return }
  if (el.matches('[data-kanban-type]')) { state.kanbanType = el.value; render(); return }
  if (el.matches('[data-kanban-live]')) { state.kanbanOnlyLive = el.checked; render(); return }
  if (el.matches('[data-kanban-hitl]')) { state.kanbanOnlyHitl = el.checked; render(); return }

  if (el.matches('[data-setting]')) {
    const [section, key] = el.dataset.setting.split('.')
    let val = el.type === 'checkbox' ? el.checked : el.value
    if (el.dataset.type === 'number') val = Number(val)
    void saveSettingPatch({ [section]: { [key]: val } })
  }
})

document.addEventListener('input', (event) => {
  if (event.target.matches('[data-ws-input]')) {
    state.addWsDraft = event.target.value
  }
})

// Keyboard navigation for accessible tablist, Enter to open workspace, and Esc drawer close
document.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && event.target.matches?.('[data-ws-input]')) {
    event.preventDefault()
    void handleOpenWorkspaceSubmit(event.target.value ?? state.addWsDraft)
    return
  }
  if (event.key === 'Escape' && (state.selectedTicket || state.filePreview)) {
    state.selectedTicket = null
    state.filePreview = null
    render()
    return
  }
  const tabEl = event.target.closest?.('[role="tab"]')
  if (!tabEl) return
  const idx = TABS.findIndex((t) => t.id === tabEl.dataset.tab)
  if (idx === -1) return
  if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
    event.preventDefault()
    const nextIdx = (idx + (event.key === 'ArrowRight' ? 1 : -1) + TABS.length) % TABS.length
    state.tab = TABS[nextIdx].id
    render()
    const nextBtn = document.getElementById(`tab-${state.tab}`)
    nextBtn?.focus()
    nextBtn?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
})

async function saveSettingPatch(patch) {
  try {
    const payload = await callAppTool('bmad_ui_update_settings', patch)
    if (payload?.settings && state.snapshot) {
      state.snapshot.settings = payload.settings
      schedulePoll()
      render()
      showToast('Settings saved')
    }
  } catch (err) {
    showToast(`Save failed: ${err instanceof Error ? err.message : err}`)
  }
}

function applyHostTheme(ctx) {
  if (!ctx) return
  state.hostContext = ctx
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme)
    document.documentElement.dataset.theme = ctx.theme
  }
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts)
  if (ctx.safeAreaInsets) {
    const { top = 0, right = 0, bottom = 0, left = 0 } = ctx.safeAreaInsets
    document.body.style.padding = `${top}px ${right}px ${bottom}px ${left}px`
  }
  if (state.tab === 'settings' && state.snapshot) {
    render()
  }
}

async function boot() {
  if (window.__BMAD_DEMO_DATA__) {
    applySnapshot(window.__BMAD_DEMO_DATA__)
    return
  }

  app.ontoolresult = (result) => {
    const payload = extractPayload(result)
    if (payload && payload.project) {
      applySnapshot(payload)
    }
  }

  app.onhostcontextchanged = (ctx) => {
    applyHostTheme(ctx)
  }

  try {
    await ensureConnected()
    // If launched manually with `{}` and no ontoolresult yet, fetch snapshot promptly
    setTimeout(() => {
      if (!state.snapshot) void pollNow({ quiet: false, includePortfolio: true })
    }, 40)
  } catch (err) {
    state.loading = false
    state.error = `Could not connect to Antigravity MCP App host: ${err instanceof Error ? err.message : err}`
    render()
  }
}

render()
void boot()
