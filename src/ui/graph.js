/**
 * Pure SVG Live Execution & Ticket Dependency Graph renderer.
 *
 * Combines:
 * - BMAD v7 ticket dependency DAG (`after` edges, layered topologically and
 *   grouped by Epic, colored by BMAD store status).
 * - Real-time Antigravity Agent / Subagent / Swarm overlay: live agent nodes
 *   connected via animated flow edges to the exact tickets they are working on,
 *   plus parent->child subagent/swarm hierarchy edges and overlap highlights.
 */

const STATUS_COLORS = {
  done: 'var(--bmad-success)',
  dropped: 'var(--bmad-muted)',
  'in-progress': 'var(--bmad-info)',
  review: 'var(--bmad-purple)',
  blocked: 'var(--bmad-error)',
  backlog: 'var(--bmad-muted)',
  unknown: 'var(--bmad-warn)',
}

const AGENT_COLORS = {
  working: 'var(--bmad-success)',
  thinking: 'var(--bmad-info)',
  starting: 'var(--bmad-purple)',
  error: 'var(--bmad-error)',
  idle: 'var(--bmad-muted)',
  done: 'var(--bmad-muted)',
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function clip(str, max) {
  const s = String(str ?? '')
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/**
 * Compute topological depth (column index) for each ticket based on `after`.
 */
function computeLayers(nodes, edges) {
  const nodeMap = new Map(nodes.map((n) => [n.ref, n]))
  const deps = new Map(nodes.map((n) => [n.ref, []]))
  for (const e of edges) {
    if (nodeMap.has(e.from) && nodeMap.has(e.to)) {
      deps.get(e.to).push(e.from)
    }
  }

  const memo = new Map()
  const visiting = new Set()
  const depthOf = (ref) => {
    if (memo.has(ref)) return memo.get(ref)
    if (visiting.has(ref)) return 0 // cycle guard
    visiting.add(ref)
    const parents = deps.get(ref) ?? []
    let d = 0
    for (const p of parents) {
      d = Math.max(d, depthOf(p) + 1)
    }
    visiting.delete(ref)
    memo.set(ref, d)
    return d
  }

  for (const n of nodes) depthOf(n.ref)
  return memo
}

/**
 * Render the interactive SVG graph HTML string.
 */
export function renderLiveGraphSvg({
  initiative,
  live,
  filter = 'all',
  zoom = 1,
  selectedTicketRef = null,
}) {
  const allNodes = initiative?.graph?.nodes ?? []
  const allEdges = initiative?.graph?.edges ?? []
  const activeByTicket = live?.activeByTicket ?? {}
  const activeAgents = (live?.agents ?? []).filter((a) => a.active || a.status === 'error')
  const recentAgents = activeAgents.length > 0 ? activeAgents : (live?.agents ?? []).slice(0, 4)

  // Filter ticket nodes according to user view mode
  let nodes = allNodes
  if (filter === 'open') {
    nodes = allNodes.filter((n) => !n.settled || (activeByTicket[n.ref]?.length ?? 0) > 0)
  } else if (filter === 'active') {
    const activeSet = new Set(Object.keys(activeByTicket))
    const keep = new Set(activeSet)
    for (const e of allEdges) {
      if (activeSet.has(e.from)) keep.add(e.to)
      if (activeSet.has(e.to)) keep.add(e.from)
    }
    nodes = keep.size > 0 ? allNodes.filter((n) => keep.has(n.ref)) : allNodes.filter((n) => !n.settled).slice(0, 12)
  }

  const visibleRefs = new Set(nodes.map((n) => n.ref))
  const edges = allEdges.filter((e) => visibleRefs.has(e.from) && visibleRefs.has(e.to))

  // Layout parameters
  const NODE_W = 176
  const NODE_H = 56
  const COL_GAP = 54
  const ROW_GAP = 16
  const PAD_X = 24
  const AGENT_BAND_H = recentAgents.length > 0 ? 106 : 16

  // Group columns by topological depth
  const depthMap = computeLayers(nodes, edges)
  const columns = new Map()
  for (const n of nodes) {
    const col = depthMap.get(n.ref) ?? 0
    if (!columns.has(col)) columns.set(col, [])
    columns.get(col).push(n)
  }

  const colKeys = [...columns.keys()].sort((a, b) => a - b)
  const positions = new Map()
  let maxRows = 1
  for (const col of colKeys) {
    const list = columns.get(col)
    // Sort within column by epicId then ticket ref
    list.sort((a, b) => String(a.epicSlug).localeCompare(String(b.epicSlug)) || String(a.ref).localeCompare(String(b.ref)))
    maxRows = Math.max(maxRows, list.length)
    list.forEach((n, row) => {
      positions.set(n.ref, {
        x: PAD_X + col * (NODE_W + COL_GAP),
        y: AGENT_BAND_H + row * (NODE_H + ROW_GAP),
      })
    })
  }

  // Layout Antigravity agent nodes across the top live swimlane
  const AGENT_W = 186
  const AGENT_H = 52
  const AGENT_GAP = 18
  const agentPos = new Map()
  recentAgents.forEach((ag, idx) => {
    agentPos.set(ag.id, {
      x: PAD_X + idx * (AGENT_W + AGENT_GAP),
      y: 18,
    })
  })

  const ticketWidth = Math.max(1, colKeys.length) * (NODE_W + COL_GAP) + PAD_X * 2
  const agentWidth = recentAgents.length * (AGENT_W + AGENT_GAP) + PAD_X * 2
  const width = Math.max(540, ticketWidth, agentWidth)
  const height = Math.max(260, AGENT_BAND_H + maxRows * (NODE_H + ROW_GAP) + 28)

  const parts = []
  parts.push(
    `<svg class="graph-svg" width="${Math.round(width * zoom)}" height="${Math.round(height * zoom)}" `
    + `viewBox="0 0 ${width} ${height}" role="img" aria-label="BMAD ticket dependency and live Antigravity agent execution graph">`,
  )

  // Arrowhead markers
  parts.push(`<defs>
    <marker id="arrow-dep" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--bmad-border)" />
    </marker>
    <marker id="arrow-live" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--bmad-success)" />
    </marker>
    <marker id="arrow-warn" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--bmad-warn)" />
    </marker>
  </defs>`)

  // Swimlane backdrop for live Antigravity agents
  if (recentAgents.length > 0) {
    parts.push(
      `<rect x="10" y="6" width="${width - 20}" height="78" rx="10" `
      + `fill="color-mix(in srgb, var(--bmad-brand) 6%, transparent)" `
      + `stroke="var(--bmad-border)" stroke-dasharray="4 4" />`,
    )
    parts.push(
      `<text x="20" y="16" font-size="9.5" font-weight="700" fill="var(--bmad-muted)" letter-spacing="0.06em">`
      + `LIVE ANTIGRAVITY AGENTS (${live?.activeCount ?? 0} ACTIVE${(live?.parallelCount ?? 0) > 0 ? ` · ${live.parallelCount} PARALLEL` : ''})`
      + `</text>`,
    )
  }

  // 1. Ticket dependency edges (`after`)
  const nodeByRef = new Map(nodes.map((n) => [n.ref, n]))
  for (const e of edges) {
    const p1 = positions.get(e.from)
    const p2 = positions.get(e.to)
    if (!p1 || !p2) continue
    const x1 = p1.x + NODE_W
    const y1 = p1.y + NODE_H / 2
    const x2 = p2.x
    const y2 = p2.y + NODE_H / 2
    const cx = (x1 + x2) / 2
    const targetActive = (activeByTicket[e.to]?.length ?? 0) > 0
    const depUnsettled = !nodeByRef.get(e.from)?.settled
    const isConflictEdge = targetActive && depUnsettled
    const stroke = isConflictEdge ? 'var(--bmad-warn)' : 'var(--bmad-border)'
    const marker = isConflictEdge ? 'url(#arrow-warn)' : 'url(#arrow-dep)'
    parts.push(
      `<path d="M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}" `
      + `fill="none" stroke="${stroke}" stroke-width="${isConflictEdge ? 2 : 1.4}" `
      + `marker-end="${marker}" opacity="${isConflictEdge ? 0.95 : 0.78}" />`,
    )
  }

  // 2. Parent -> child subagent/swarm edges
  for (const ag of recentAgents) {
    if (!ag.parentId || !agentPos.has(ag.parentId)) continue
    const p = agentPos.get(ag.parentId)
    const c = agentPos.get(ag.id)
    const x1 = p.x + AGENT_W
    const y1 = p.y + AGENT_H / 2
    const x2 = c.x
    const y2 = c.y + AGENT_H / 2
    parts.push(
      `<path d="M ${x1} ${y1} L ${x2} ${y2}" fill="none" stroke="var(--bmad-purple)" `
      + `stroke-width="1.5" stroke-dasharray="3 3" opacity="0.85" />`,
    )
  }

  // 3. Animated live agent -> ticket edges
  for (const ag of recentAgents) {
    const ap = agentPos.get(ag.id)
    if (!ap) continue
    const ax = ap.x + AGENT_W / 2
    const ay = ap.y + AGENT_H
    for (const ref of ag.ticketRefs ?? []) {
      const tp = positions.get(ref)
      if (!tp) continue
      const tx = tp.x + NODE_W / 2
      const ty = tp.y
      const midY = (ay + ty) / 2
      const isOverlap = (activeByTicket[ref]?.length ?? 0) > 1
      const stroke = isOverlap
        ? 'var(--bmad-error)'
        : ag.active
          ? 'var(--bmad-success)'
          : 'var(--bmad-muted)'
      parts.push(
        `<path class="${ag.active ? 'graph-edge-live' : ''}" `
        + `d="M ${ax} ${ay} C ${ax} ${midY}, ${tx} ${midY}, ${tx} ${ty}" `
        + `fill="none" stroke="${stroke}" stroke-width="${ag.active ? 2.2 : 1.2}" `
        + `marker-end="url(#arrow-live)" opacity="${ag.active ? 0.95 : 0.45}" />`,
      )
    }
  }

  // 4. Ticket nodes
  for (const n of nodes) {
    const pos = positions.get(n.ref)
    if (!pos) continue
    const liveAgents = activeByTicket[n.ref] ?? []
    const isLive = liveAgents.length > 0
    const isOverlap = liveAgents.length > 1
    const isSelected = selectedTicketRef === n.ref
    const accent = STATUS_COLORS[n.status] ?? 'var(--bmad-muted)'
    const borderStroke = isOverlap
      ? 'var(--bmad-error)'
      : isSelected
        ? 'var(--bmad-brand)'
        : isLive
          ? 'var(--bmad-success)'
          : 'var(--bmad-border)'
    const strokeW = isOverlap || isSelected || isLive ? 2 : 1

    parts.push(`<g data-ticket-ref="${esc(n.ref)}" style="cursor:pointer">`)
    parts.push(
      `<rect x="${pos.x}" y="${pos.y}" width="${NODE_W}" height="${NODE_H}" rx="8" `
      + `fill="var(--bmad-surface-2)" stroke="${borderStroke}" stroke-width="${strokeW}" />`,
    )
    // Left status strip
    parts.push(
      `<rect x="${pos.x}" y="${pos.y}" width="4.5" height="${NODE_H}" rx="2" fill="${accent}" />`,
    )
    // Ref + status text
    parts.push(
      `<text x="${pos.x + 12}" y="${pos.y + 16}" font-family="var(--bmad-mono)" font-size="10.5" font-weight="700" fill="var(--bmad-muted)">`
      + `${esc(n.ref)} · ${esc(n.status)}</text>`,
    )
    // Live agent count pill on right
    if (isLive) {
      const badgeColor = isOverlap ? 'var(--bmad-error)' : 'var(--bmad-success)'
      parts.push(
        `<rect x="${pos.x + NODE_W - 44}" y="${pos.y + 6}" width="38" height="14" rx="7" fill="${badgeColor}" />`,
      )
      parts.push(
        `<text x="${pos.x + NODE_W - 25}" y="${pos.y + 16}" text-anchor="middle" font-size="9" font-weight="700" fill="#ffffff">`
        + `${liveAgents.length} LIVE</text>`,
      )
    } else if (n.hitl) {
      parts.push(
        `<rect x="${pos.x + NODE_W - 38}" y="${pos.y + 6}" width="32" height="14" rx="7" fill="var(--bmad-warn)" />`,
      )
      parts.push(
        `<text x="${pos.x + NODE_W - 22}" y="${pos.y + 16}" text-anchor="middle" font-size="8.5" font-weight="700" fill="#ffffff">HITL</text>`,
      )
    }
    // Title
    parts.push(
      `<text x="${pos.x + 12}" y="${pos.y + 33}" font-size="11.5" font-weight="600" fill="var(--bmad-text)">`
      + `${esc(clip(n.title, 24))}</text>`,
    )
    // Epic subtitle
    parts.push(
      `<text x="${pos.x + 12}" y="${pos.y + 47}" font-size="9.5" fill="var(--bmad-muted)">`
      + `${esc(clip(n.epicTitle || n.epicSlug, 27))}</text>`,
    )
    parts.push('</g>')
  }

  // 5. Agent nodes
  for (const ag of recentAgents) {
    const pos = agentPos.get(ag.id)
    if (!pos) continue
    const tone = AGENT_COLORS[ag.status] ?? 'var(--bmad-muted)'
    const kindLabel = ag.kind === 'swarm' ? 'SWARM' : ag.kind === 'subagent' ? 'SUB' : 'AGENT'
    parts.push(`<g data-agent-id="${esc(ag.id)}">`)
    parts.push(
      `<rect x="${pos.x}" y="${pos.y}" width="${AGENT_W}" height="${AGENT_H}" rx="10" `
      + `fill="var(--bmad-surface)" stroke="${tone}" stroke-width="${ag.active ? 2 : 1.2}" />`,
    )
    parts.push(
      `<circle cx="${pos.x + 13}" cy="${pos.y + 17}" r="4.5" fill="${tone}" />`,
    )
    parts.push(
      `<text x="${pos.x + 23}" y="${pos.y + 20}" font-size="11" font-weight="700" fill="var(--bmad-text)">`
      + `${esc(clip(ag.name, 19))}</text>`,
    )
    parts.push(
      `<text x="${pos.x + 13}" y="${pos.y + 35}" font-size="9.5" font-weight="600" fill="${tone}">`
      + `${kindLabel} · ${esc(ag.status)}${ag.currentTool ? ` (${esc(clip(ag.currentTool, 14))})` : ''}</text>`,
    )
    parts.push(
      `<text x="${pos.x + 13}" y="${pos.y + 46}" font-size="9" fill="var(--bmad-muted)">`
      + `${ag.ticketRefs?.length ? `Tickets: ${esc(ag.ticketRefs.join(', '))}` : esc(clip(ag.currentTarget || ag.modelName || 'monitoring workspace', 26))}</text>`,
    )
    parts.push('</g>')
  }

  if (nodes.length === 0) {
    parts.push(
      `<text x="${width / 2}" y="${height / 2}" text-anchor="middle" font-size="12.5" fill="var(--bmad-muted)">`
      + `No tickets match the "${esc(filter)}" graph filter.</text>`,
    )
  }

  parts.push('</svg>')
  return parts.join('')
}
