/**
 * Pure SVG Live Execution & Ticket Dependency Graph renderer.
 *
 * Designed for crisp readability at any viewport width:
 * - Epic Swimlanes: groups tickets into horizontal Epic lanes with progress
 *   headers; lays out dependent chains left-to-right and independent tickets
 *   in balanced multi-column rows (no tall skinny towers).
 * - Zero-spaghetti edge routing:
 *     - Intra-epic `after` edges flow smoothly left-to-right.
 *     - Adjacent cross-epic `after` edges flow cleanly down across the lane gap.
 *     - Long cross-epic jumps route along the right outer gutter.
 *     - Live Agent -> Ticket execution edges route through a dedicated
 *       horizontal bus + vertical column gutters so they never slash through
 *       unrelated ticket cards.
 * - Idle sessions stay quiet (shown as compact clickable cards + subtle ticket
 *   dots); clicking any agent card focuses its connected tickets and routes
 *   its links on demand.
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

// Distinct vivid palette for parallel active agents so concurrent workers are
// instantly distinguishable on the graph.
const PARALLEL_PALETTE = [
  'var(--bmad-success)',
  'var(--bmad-info)',
  'var(--bmad-purple)',
  'var(--bmad-warn)',
  'var(--bmad-brand)',
]

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function clip(str, max) {
  const s = String(str ?? '').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/**
 * Word-wrap a label into at most `maxLines` lines of roughly `maxChars` chars.
 */
function wrapLines(text, maxChars = 27, maxLines = 2) {
  const words = String(text ?? '').trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return ['']
  const lines = []
  let cur = ''
  for (const word of words) {
    const candidate = cur ? `${cur} ${word}` : word
    if (candidate.length <= maxChars) {
      cur = candidate
    } else {
      if (cur) {
        lines.push(cur)
        if (lines.length === maxLines - 1) {
          // Pack remaining words into last line and clip cleanly
          const idx = words.indexOf(word)
          cur = words.slice(idx).join(' ')
          break
        }
        cur = word
      } else {
        lines.push(clip(word, maxChars))
        if (lines.length === maxLines) return lines
        cur = ''
      }
    }
  }
  if (cur) lines.push(clip(cur, maxChars))
  return lines.slice(0, maxLines)
}

/**
 * Compute topological depth within a subset of nodes (only following edges
 * whose endpoints are both inside the subset).
 */
function computeLocalLayers(nodes, edges) {
  const nodeSet = new Set(nodes.map((n) => n.ref))
  const deps = new Map(nodes.map((n) => [n.ref, []]))
  for (const e of edges) {
    if (nodeSet.has(e.from) && nodeSet.has(e.to)) {
      deps.get(e.to).push(e.from)
    }
  }

  const memo = new Map()
  const visiting = new Set()
  const depthOf = (ref) => {
    if (memo.has(ref)) return memo.get(ref)
    if (visiting.has(ref)) return 0
    visiting.add(ref)
    let d = 0
    for (const p of deps.get(ref) ?? []) {
      d = Math.max(d, depthOf(p) + 1)
    }
    visiting.delete(ref)
    memo.set(ref, d)
    return d
  }

  for (const n of nodes) depthOf(n.ref)
  return { depthMap: memo, hasLocalEdges: [...deps.values()].some((arr) => arr.length > 0) }
}

/**
 * Build a smooth rounded SVG polyline path from an array of `{ x, y }` points.
 */
function roundedOrthogonalPath(points, radius = 10) {
  if (points.length < 2) return ''
  // Collapse consecutive duplicate points
  const pts = [points[0]]
  for (let i = 1; i < points.length; i += 1) {
    const prev = pts[pts.length - 1]
    if (Math.abs(points[i].x - prev.x) > 0.5 || Math.abs(points[i].y - prev.y) > 0.5) {
      pts.push(points[i])
    }
  }
  if (pts.length < 2) return ''
  let d = `M ${pts[0].x} ${pts[0].y}`
  for (let i = 1; i < pts.length - 1; i += 1) {
    const p0 = pts[i - 1]
    const p1 = pts[i]
    const p2 = pts[i + 1]
    const v1x = p1.x - p0.x
    const v1y = p1.y - p0.y
    const v2x = p2.x - p1.x
    const v2y = p2.y - p1.y
    const len1 = Math.hypot(v1x, v1y)
    const len2 = Math.hypot(v2x, v2y)
    const r = Math.min(radius, len1 / 2, len2 / 2)
    if (r < 1) {
      d += ` L ${p1.x} ${p1.y}`
      continue
    }
    const sx = p1.x - (v1x / len1) * r
    const sy = p1.y - (v1y / len1) * r
    const ex = p1.x + (v2x / len2) * r
    const ey = p1.y + (v2y / len2) * r
    d += ` L ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`
  }
  const last = pts[pts.length - 1]
  d += ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`
  return d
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
  selectedAgentId = null,
}) {
  const allNodes = initiative?.graph?.nodes ?? []
  const allEdges = initiative?.graph?.edges ?? []
  const activeByTicket = live?.activeByTicket ?? {}
  const allAgents = live?.agents ?? []
  const activeAgents = allAgents.filter((a) => a.active || a.status === 'error')
  const displayedAgents = activeAgents.length > 0 ? activeAgents : allAgents.slice(0, 4)

  // Assign each active agent a distinct accent color
  const agentAccent = new Map()
  let activeColorIdx = 0
  for (const ag of displayedAgents) {
    if (ag.status === 'error') {
      agentAccent.set(ag.id, 'var(--bmad-error)')
    } else if (ag.active) {
      agentAccent.set(ag.id, PARALLEL_PALETTE[activeColorIdx % PARALLEL_PALETTE.length])
      activeColorIdx += 1
    } else {
      agentAccent.set(ag.id, AGENT_COLORS[ag.status] ?? 'var(--bmad-muted)')
    }
  }

  // Track last-known idle agent per ticket (for subtle badge on card when idle)
  const recentAgentByTicket = new Map()
  for (const ag of displayedAgents) {
    for (const ref of ag.ticketRefs ?? []) {
      if (!recentAgentByTicket.has(ref)) recentAgentByTicket.set(ref, ag)
    }
  }

  // Filter visible ticket nodes
  let nodes = allNodes
  if (filter === 'open') {
    nodes = allNodes.filter((n) => !n.settled || (activeByTicket[n.ref]?.length ?? 0) > 0)
  } else if (filter === 'active') {
    const activeSet = new Set(Object.keys(activeByTicket))
    if (selectedAgentId) {
      const selAg = displayedAgents.find((a) => a.id === selectedAgentId)
      for (const r of selAg?.ticketRefs ?? []) activeSet.add(r)
    }
    const keep = new Set(activeSet)
    for (const e of allEdges) {
      if (activeSet.has(e.from)) keep.add(e.to)
      if (activeSet.has(e.to)) keep.add(e.from)
    }
    nodes = keep.size > 0 ? allNodes.filter((n) => keep.has(n.ref)) : allNodes.filter((n) => !n.settled).slice(0, 12)
  }

  const visibleRefs = new Set(nodes.map((n) => n.ref))
  const edges = allEdges.filter((e) => visibleRefs.has(e.from) && visibleRefs.has(e.to))
  const nodeByRef = new Map(nodes.map((n) => [n.ref, n]))

  // Determine which agents should draw live/focused connector lines
  const routedAgents = displayedAgents.filter((ag) => {
    const hasVisibleTarget = (ag.ticketRefs ?? []).some((r) => visibleRefs.has(r))
    if (!hasVisibleTarget) return false
    return ag.active || ag.id === selectedAgentId
  })

  // Focus dimming when an agent is explicitly selected
  const focusedAgent = selectedAgentId
    ? displayedAgents.find((a) => a.id === selectedAgentId) ?? null
    : null
  const focusedTicketSet = focusedAgent
    ? new Set((focusedAgent.ticketRefs ?? []).filter((r) => visibleRefs.has(r)))
    : null

  // Geometry constants
  const OUTER_PAD_X = 24
  const NODE_W = 228
  const NODE_H = 78
  const COL_GAP = 48
  const ROW_GAP = 18
  const MAX_GRID_COLS = 4
  const LANE_PAD_X = 18
  const LANE_HEADER_H = 38
  const LANE_PAD_BOTTOM = 18
  const LANE_GAP = 26

  // 1. Agent Rail layout
  const hasAgents = displayedAgents.length > 0
  const AGENT_W = 204
  const AGENT_H = 60
  const AGENT_GAP = 14
  const AGENT_BOX_Y = 14
  const AGENT_CARDS_Y = 44
  const AGENT_BOX_H = hasAgents ? 104 : 0
  const BUS_H = routedAgents.length > 0 ? Math.max(26, routedAgents.length * 10 + 18) : 16
  const LANES_START_Y = hasAgents ? AGENT_BOX_Y + AGENT_BOX_H + BUS_H : 22

  const agentPos = new Map()
  displayedAgents.forEach((ag, idx) => {
    agentPos.set(ag.id, {
      x: OUTER_PAD_X + 14 + idx * (AGENT_W + AGENT_GAP),
      y: AGENT_CARDS_Y,
    })
  })

  // 2. Group visible tickets into Epic Swimlanes (preserving BMAD epic order)
  const epicOrderMap = new Map()
  ;(initiative?.epics ?? []).forEach((ep, idx) => {
    epicOrderMap.set(ep.slug, {
      order: idx,
      id: ep.id ?? idx + 1,
      title: ep.title || ep.slug,
      slug: ep.slug,
    })
  })

  const laneGroups = new Map()
  for (const n of nodes) {
    const key = n.epicSlug || 'default'
    if (!laneGroups.has(key)) {
      const meta = epicOrderMap.get(key) ?? {
        order: laneGroups.size + 100,
        id: laneGroups.size + 1,
        title: n.epicTitle || key,
        slug: key,
      }
      laneGroups.set(key, { meta, nodes: [] })
    }
    laneGroups.get(key).nodes.push(n)
  }

  const orderedLanes = [...laneGroups.values()].sort((a, b) => a.meta.order - b.meta.order)

  // Compute node positions inside each Epic Swimlane
  const positions = new Map()
  const laneBoxes = []
  let cursorY = LANES_START_Y
  let maxLaneRight = 0

  orderedLanes.forEach((lane, laneIdx) => {
    const laneNodes = lane.nodes
    laneNodes.sort((a, b) => String(a.ref).localeCompare(String(b.ref), undefined, { numeric: true }))
    const { depthMap, hasLocalEdges } = computeLocalLayers(laneNodes, edges)

    let colsCount = 1
    let rowsCount = 1

    if (hasLocalEdges) {
      // Topological left-to-right columns inside the epic
      const colBuckets = new Map()
      for (const n of laneNodes) {
        const c = depthMap.get(n.ref) ?? 0
        if (!colBuckets.has(c)) colBuckets.set(c, [])
        colBuckets.get(c).push(n)
      }
      const colKeys = [...colBuckets.keys()].sort((a, b) => a - b)
      colsCount = colKeys.length
      colKeys.forEach((cKey, colIdx) => {
        const bucket = colBuckets.get(cKey)
        rowsCount = Math.max(rowsCount, bucket.length)
        bucket.forEach((n, rowIdx) => {
          const x = OUTER_PAD_X + LANE_PAD_X + colIdx * (NODE_W + COL_GAP)
          const y = cursorY + LANE_HEADER_H + rowIdx * (NODE_H + ROW_GAP)
          positions.set(n.ref, { x, y, laneIdx, colIdx, rowIdx })
        })
      })
    } else {
      // Independent tickets in this epic: clean balanced horizontal grid
      colsCount = Math.min(MAX_GRID_COLS, Math.max(1, laneNodes.length))
      rowsCount = Math.ceil(laneNodes.length / colsCount)
      laneNodes.forEach((n, idx) => {
        const colIdx = idx % colsCount
        const rowIdx = Math.floor(idx / colsCount)
        const x = OUTER_PAD_X + LANE_PAD_X + colIdx * (NODE_W + COL_GAP)
        const y = cursorY + LANE_HEADER_H + rowIdx * (NODE_H + ROW_GAP)
        positions.set(n.ref, { x, y, laneIdx, colIdx, rowIdx })
      })
    }

    const contentW = colsCount * NODE_W + Math.max(0, colsCount - 1) * COL_GAP
    const laneW = contentW + LANE_PAD_X * 2
    const laneH = LANE_HEADER_H + rowsCount * NODE_H + Math.max(0, rowsCount - 1) * ROW_GAP + LANE_PAD_BOTTOM
    const settledCount = laneNodes.filter((n) => n.settled).length

    laneBoxes.push({
      laneIdx,
      meta: lane.meta,
      x: OUTER_PAD_X,
      y: cursorY,
      w: laneW,
      h: laneH,
      total: laneNodes.length,
      settled: settledCount,
    })

    maxLaneRight = Math.max(maxLaneRight, OUTER_PAD_X + laneW)
    cursorY += laneH + LANE_GAP
  })

  // Normalize all lane container widths to match the widest lane (or agent rail)
  const agentRowW = hasAgents
    ? displayedAgents.length * AGENT_W + Math.max(0, displayedAgents.length - 1) * AGENT_GAP + 28
    : 0
  const uniformLaneW = Math.max(
    520,
    maxLaneRight - OUTER_PAD_X,
    agentRowW,
  )
  for (const box of laneBoxes) {
    box.w = uniformLaneW
  }

  const RIGHT_GUTTER = 36
  const width = Math.max(580, OUTER_PAD_X * 2 + uniformLaneW + RIGHT_GUTTER)
  const height = Math.max(260, cursorY + 10)

  const parts = []
  parts.push(
    `<svg class="graph-svg" width="${Math.round(width * zoom)}" height="${Math.round(height * zoom)}" `
    + `viewBox="0 0 ${width} ${height}" role="img" aria-label="BMAD ticket dependency and live Antigravity agent execution graph">`,
  )

  // Defs: subtle card shadow + crisp arrowheads (no green arrow on grey lines!)
  parts.push(`<defs>
    <filter id="bmad-card-shadow" x="-6%" y="-8%" width="112%" height="124%">
      <feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="#000000" flood-opacity="0.16" />
    </filter>
    <marker id="arrow-dep" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--bmad-muted)" />
    </marker>
    <marker id="arrow-warn" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--bmad-warn)" />
    </marker>
    <marker id="arrow-err" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--bmad-error)" />
    </marker>
    <marker id="arrow-live-0" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--bmad-success)" />
    </marker>
    <marker id="arrow-live-1" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--bmad-info)" />
    </marker>
    <marker id="arrow-live-2" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--bmad-purple)" />
    </marker>
    <marker id="arrow-live-3" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--bmad-warn)" />
    </marker>
    <marker id="arrow-live-4" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto">
      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--bmad-brand)" />
    </marker>
  </defs>`)

  // 1. Epic Swimlane Backdrops (headers rendered after dependency edges so lines never cut across text)
  for (const box of laneBoxes) {
    parts.push(`<g class="graph-lane">`)
    parts.push(
      `<rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" rx="12" `
      + `fill="color-mix(in srgb, var(--bmad-surface-2) 48%, transparent)" `
      + `stroke="color-mix(in srgb, var(--bmad-border) 85%, transparent)" stroke-width="1" />`,
    )
    parts.push('</g>')
  }

  // 2. Agent Rail Backdrop (with generous spacing above cards — never colliding!)
  if (hasAgents) {
    const activeCount = live?.activeCount ?? 0
    const parallelCount = live?.parallelCount ?? 0
    const railStroke = activeCount > 0
      ? 'color-mix(in srgb, var(--bmad-success) 42%, var(--bmad-border))'
      : 'var(--bmad-border)'
    const railFill = activeCount > 0
      ? 'color-mix(in srgb, var(--bmad-success) 5%, var(--bmad-surface))'
      : 'color-mix(in srgb, var(--bmad-surface-2) 40%, transparent)'
    const headerLabel = activeCount > 0
      ? `LIVE ANTIGRAVITY AGENTS · ${activeCount} ACTIVE${parallelCount > 0 ? ` · ${parallelCount} PARALLEL` : ''}`
      : `RECENT ANTIGRAVITY SESSIONS · 0 ACTIVE`
    const hintLabel = focusedAgent ? 'Click agent again to clear focus' : 'Click an agent to focus its tickets'

    parts.push(
      `<rect x="${OUTER_PAD_X}" y="${AGENT_BOX_Y}" width="${uniformLaneW}" height="${AGENT_BOX_H}" rx="12" `
      + `fill="${railFill}" stroke="${railStroke}" stroke-dasharray="${activeCount > 0 ? 'none' : '4 4'}" />`,
    )
    parts.push(
      `<text x="${OUTER_PAD_X + 16}" y="${AGENT_BOX_Y + 20}" font-size="10" font-weight="700" `
      + `fill="${activeCount > 0 ? 'var(--bmad-success)' : 'var(--bmad-muted)'}" letter-spacing="0.06em">`
      + `${esc(headerLabel)}</text>`,
    )
    parts.push(
      `<text x="${OUTER_PAD_X + uniformLaneW - 16}" y="${AGENT_BOX_Y + 20}" text-anchor="end" `
      + `font-size="10" fill="var(--bmad-muted)">${esc(hintLabel)}</text>`,
    )
  }

  // 3. Ticket Dependency Edges (`after`) — cleanly routed per geometry with fanned endpoints
  const incomingCrossByTarget = new Map()
  for (const e of edges) {
    const p1 = positions.get(e.from)
    const p2 = positions.get(e.to)
    if (!p1 || !p2) continue
    if (Math.abs(p2.laneIdx - p1.laneIdx) === 1 && p2.y > p1.y) {
      if (!incomingCrossByTarget.has(e.to)) incomingCrossByTarget.set(e.to, [])
      incomingCrossByTarget.get(e.to).push(e.from)
    }
  }
  for (const list of incomingCrossByTarget.values()) {
    list.sort((a, b) => (positions.get(a)?.x ?? 0) - (positions.get(b)?.x ?? 0))
  }

  let outerGutterIdx = 0
  for (const e of edges) {
    const p1 = positions.get(e.from)
    const p2 = positions.get(e.to)
    if (!p1 || !p2) continue

    const targetActive = (activeByTicket[e.to]?.length ?? 0) > 0
    const depUnsettled = !nodeByRef.get(e.from)?.settled
    const isConflictEdge = targetActive && depUnsettled
    const dimmed = focusedTicketSet && !focusedTicketSet.has(e.from) && !focusedTicketSet.has(e.to)
    const stroke = isConflictEdge ? 'var(--bmad-warn)' : 'var(--bmad-muted)'
    const marker = isConflictEdge ? 'url(#arrow-warn)' : 'url(#arrow-dep)'
    const opacity = dimmed ? 0.16 : isConflictEdge ? 0.95 : 0.48
    const strokeW = isConflictEdge ? 2 : 1.4

    let pathD = ''
    if (p1.laneIdx === p2.laneIdx && p2.x > p1.x) {
      // Same epic lane, left -> right
      const x1 = p1.x + NODE_W
      const y1 = p1.y + NODE_H / 2
      const x2 = p2.x - 2
      const y2 = p2.y + NODE_H / 2
      const cx = (x1 + x2) / 2
      pathD = `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`
    } else if (Math.abs(p2.laneIdx - p1.laneIdx) === 1 && p2.y > p1.y) {
      // Adjacent epic lane (top -> bottom across clean open lane gap, fanning multiple incoming arrows)
      const siblings = incomingCrossByTarget.get(e.to) ?? [e.from]
      const slotIdx = Math.max(0, siblings.indexOf(e.from))
      const fanOffset = (slotIdx - (siblings.length - 1) / 2) * 22
      const x1 = p1.x + NODE_W / 2
      const y1 = p1.y + NODE_H
      const x2 = p2.x + NODE_W / 2 + fanOffset
      const y2 = p2.y - 2
      const gapY = laneBoxes[p1.laneIdx].y + laneBoxes[p1.laneIdx].h + LANE_GAP / 2
      pathD = `M ${x1} ${y1} C ${x1} ${gapY}, ${x2} ${gapY}, ${x2} ${y2}`
    } else {
      // Long jump across multiple lanes or reverse order: route cleanly around right gutter
      const gutterX = OUTER_PAD_X + uniformLaneW + 12 + (outerGutterIdx % 4) * 7
      outerGutterIdx += 1
      const x1 = p1.x + NODE_W
      const y1 = p1.y + NODE_H / 2
      const x2 = p2.x + NODE_W + 2
      const y2 = p2.y + NODE_H / 2
      pathD = roundedOrthogonalPath([
        { x: x1, y: y1 },
        { x: gutterX, y: y1 },
        { x: gutterX, y: y2 },
        { x: x2, y: y2 },
      ], 10)
    }

    parts.push(
      `<path d="${pathD}" fill="none" stroke="${stroke}" stroke-width="${strokeW}" `
      + `marker-end="${marker}" opacity="${opacity}" />`,
    )
  }

  // 3b. Epic Swimlane Header Badges & Titles (layered cleanly above dependency lines)
  for (const box of laneBoxes) {
    const allDone = box.total > 0 && box.settled === box.total
    const pillTone = allDone ? 'var(--bmad-success)' : 'var(--bmad-muted)'
    const progressText = `${box.settled}/${box.total} settled`
    const epicTag = `EPIC ${box.meta.id}`
    const titleClipped = clip(box.meta.title, 64)
    const titlePillW = Math.min(box.w - 220, titleClipped.length * 6.8 + 18)

    parts.push(`<g class="graph-lane-header">`)
    parts.push(
      `<rect x="${box.x + 14}" y="${box.y + 10}" width="52" height="18" rx="5" `
      + `fill="var(--bmad-surface)" stroke="color-mix(in srgb, var(--bmad-brand) 45%, transparent)" stroke-width="1" />`,
    )
    parts.push(
      `<text x="${box.x + 40}" y="${box.y + 22}" text-anchor="middle" font-family="var(--bmad-mono)" `
      + `font-size="9.5" font-weight="700" fill="var(--bmad-brand)">${esc(epicTag)}</text>`,
    )
    parts.push(
      `<rect x="${box.x + 70}" y="${box.y + 9}" width="${titlePillW}" height="20" rx="5" `
      + `fill="color-mix(in srgb, var(--bmad-bg) 82%, transparent)" />`,
    )
    parts.push(
      `<text x="${box.x + 76}" y="${box.y + 22.5}" font-size="12" font-weight="600" fill="var(--bmad-text)">`
      + `${esc(titleClipped)}</text>`,
    )
    const pillW = progressText.length * 6.2 + 16
    parts.push(
      `<rect x="${box.x + box.w - pillW - 14}" y="${box.y + 10}" width="${pillW}" height="18" rx="9" `
      + `fill="color-mix(in srgb, ${pillTone} 14%, transparent)" />`,
    )
    parts.push(
      `<text x="${box.x + box.w - pillW / 2 - 14}" y="${box.y + 22}" text-anchor="middle" `
      + `font-size="10" font-weight="600" fill="${pillTone}">${esc(progressText)}</text>`,
    )
    parts.push('</g>')
  }

  // 4. Parent -> Child Subagent / Swarm hierarchy connectors (clean top tree bracket)
  for (const ag of displayedAgents) {
    if (!ag.parentId || !agentPos.has(ag.parentId)) continue
    const p = agentPos.get(ag.parentId)
    const c = agentPos.get(ag.id)
    const isAdjacent = Math.abs(c.x - (p.x + AGENT_W)) <= AGENT_GAP + 4
    let d = ''
    if (isAdjacent) {
      d = `M ${p.x + AGENT_W} ${p.y + AGENT_H / 2} L ${c.x} ${c.y + AGENT_H / 2}`
    } else {
      const topY = AGENT_CARDS_Y - 8
      d = roundedOrthogonalPath([
        { x: p.x + AGENT_W / 2, y: p.y },
        { x: p.x + AGENT_W / 2, y: topY },
        { x: c.x + AGENT_W / 2, y: topY },
        { x: c.x + AGENT_W / 2, y: c.y },
      ], 6)
    }
    parts.push(
      `<path d="${d}" fill="none" stroke="var(--bmad-purple)" `
      + `stroke-width="1.5" stroke-dasharray="3 3" opacity="0.85" />`,
    )
  }

  // 5. Ticket Nodes (rendered BEFORE live overlay ports, with clean inset status bar)
  for (const n of nodes) {
    const pos = positions.get(n.ref)
    if (!pos) continue
    const liveAgents = activeByTicket[n.ref] ?? []
    const isLive = liveAgents.length > 0
    const isOverlap = liveAgents.length > 1
    const isSelected = selectedTicketRef === n.ref
    const dimmed = focusedTicketSet && !focusedTicketSet.has(n.ref)
    const statusColor = STATUS_COLORS[n.status] ?? 'var(--bmad-muted)'

    const primaryActiveColor = isLive
      ? (isOverlap ? 'var(--bmad-error)' : (agentAccent.get(liveAgents[0].id) ?? 'var(--bmad-success)'))
      : null

    const borderStroke = isOverlap
      ? 'var(--bmad-error)'
      : isSelected
        ? 'var(--bmad-brand)'
        : isLive
          ? primaryActiveColor
          : 'var(--bmad-border)'
    const strokeW = isOverlap || isSelected || isLive ? 2 : 1
    const titleLines = wrapLines(n.title, 28, 2)
    const recentAg = !isLive ? recentAgentByTicket.get(n.ref) : null

    parts.push(
      `<g class="graph-ticket-node" data-ticket-ref="${esc(n.ref)}" opacity="${dimmed ? 0.32 : 1}" style="cursor:pointer">`,
    )

    // Soft glow ring when active or selected
    if (isLive || isSelected) {
      const glowColor = isOverlap ? 'var(--bmad-error)' : isSelected ? 'var(--bmad-brand)' : primaryActiveColor
      parts.push(
        `<rect x="${pos.x - 3}" y="${pos.y - 3}" width="${NODE_W + 6}" height="${NODE_H + 6}" rx="12" `
        + `fill="none" stroke="${glowColor}" stroke-width="2" opacity="0.22" />`,
      )
    }

    // Main card body
    parts.push(
      `<rect class="ticket-bg" x="${pos.x}" y="${pos.y}" width="${NODE_W}" height="${NODE_H}" rx="10" `
      + `fill="var(--bmad-surface)" stroke="${borderStroke}" stroke-width="${strokeW}" filter="url(#bmad-card-shadow)" />`,
    )

    // Clean inset rounded status accent bar (never pokes outside rounded card corners!)
    parts.push(
      `<rect x="${pos.x + 6}" y="${pos.y + 10}" width="3.5" height="${NODE_H - 20}" rx="2" fill="${statusColor}" />`,
    )

    // Top row: Ticket ref on left
    parts.push(
      `<text x="${pos.x + 17}" y="${pos.y + 20}" font-family="var(--bmad-mono)" font-size="11" font-weight="700" fill="var(--bmad-text)">`
      + `${esc(n.ref)}</text>`,
    )

    // Status pill right next to ref
    const stText = String(n.status || 'backlog')
    const stPillW = stText.length * 5.8 + 12
    const stPillX = pos.x + 17 + String(n.ref).length * 7 + 8
    parts.push(
      `<rect x="${stPillX}" y="${pos.y + 9.5}" width="${stPillW}" height="15" rx="7.5" `
      + `fill="color-mix(in srgb, ${statusColor} 16%, transparent)" />`,
    )
    parts.push(
      `<text x="${stPillX + stPillW / 2}" y="${pos.y + 20}" text-anchor="middle" `
      + `font-size="9.5" font-weight="600" fill="${statusColor}">${esc(stText)}</text>`,
    )

    // Right badge: LIVE count or HITL
    if (isLive) {
      const badgeColor = isOverlap ? 'var(--bmad-error)' : primaryActiveColor
      const label = `${liveAgents.length} LIVE`
      const bw = 46
      parts.push(
        `<rect x="${pos.x + NODE_W - bw - 8}" y="${pos.y + 9}" width="${bw}" height="16" rx="8" fill="${badgeColor}" />`,
      )
      parts.push(
        `<text x="${pos.x + NODE_W - bw / 2 - 8}" y="${pos.y + 20}" text-anchor="middle" `
        + `font-size="9" font-weight="700" fill="#ffffff">${label}</text>`,
      )
    } else if (n.hitl) {
      parts.push(
        `<rect x="${pos.x + NODE_W - 42}" y="${pos.y + 9}" width="34" height="16" rx="8" `
        + `fill="color-mix(in srgb, var(--bmad-warn) 22%, transparent)" stroke="var(--bmad-warn)" stroke-width="0.9" />`,
      )
      parts.push(
        `<text x="${pos.x + NODE_W - 25}" y="${pos.y + 20}" text-anchor="middle" `
        + `font-size="8.5" font-weight="700" fill="var(--bmad-warn)">HITL</text>`,
      )
    }

    // Wrapped 2-line readable title
    parts.push(
      `<text x="${pos.x + 17}" y="${pos.y + 39}" font-size="11.5" font-weight="600" fill="var(--bmad-text)">`
      + `${esc(titleLines[0])}</text>`,
    )
    if (titleLines[1]) {
      parts.push(
        `<text x="${pos.x + 17}" y="${pos.y + 53}" font-size="11.5" font-weight="600" fill="var(--bmad-text)">`
        + `${esc(titleLines[1])}</text>`,
      )
    }

    // Bottom subtle metadata / live agent strip
    if (isLive) {
      const who = liveAgents.map((a) => clip(a.name, 16)).join(', ')
      parts.push(
        `<circle cx="${pos.x + 20}" cy="${pos.y + 67}" r="3" fill="${primaryActiveColor}" />`,
      )
      parts.push(
        `<text x="${pos.x + 27}" y="${pos.y + 70}" font-size="9.5" font-weight="600" fill="${primaryActiveColor}">`
        + `${esc(clip(who, 30))}</text>`,
      )
    } else if (recentAg) {
      parts.push(
        `<circle cx="${pos.x + 20}" cy="${pos.y + 67}" r="2.5" fill="var(--bmad-muted)" opacity="0.7" />`,
      )
      parts.push(
        `<text x="${pos.x + 27}" y="${pos.y + 70}" font-size="9.5" fill="var(--bmad-muted)">`
        + `last: ${esc(clip(recentAg.name, 26))}</text>`,
      )
    } else {
      const foot = n.type ? String(n.type) : 'ticket'
      parts.push(
        `<text x="${pos.x + 17}" y="${pos.y + 70}" font-size="9.5" fill="var(--bmad-muted)">`
        + `${esc(foot)}${n.after?.length ? ` · after ${esc(n.after.join(', '))}` : ''}</text>`,
      )
    }

    parts.push('</g>')
  }

  // 6. Clean Channel-Routed Live / Focused Agent -> Ticket Edges
  //    Routes down to horizontal bus -> horizontally to the empty vertical gutter
  //    to the left of the target ticket's column -> straight down gutter -> clean
  //    plug-in to the left side of the ticket card (zero slashing through cards!).
  routedAgents.forEach((ag, routeIdx) => {
    const ap = agentPos.get(ag.id)
    if (!ap) return
    const ax = ap.x + AGENT_W / 2
    const ay = ap.y + AGENT_H
    const busY = AGENT_BOX_Y + AGENT_BOX_H + 10 + routeIdx * 9
    const color = agentAccent.get(ag.id) ?? 'var(--bmad-success)'
    const paletteIdx = PARALLEL_PALETTE.indexOf(color)
    const defaultMarker = paletteIdx >= 0 ? `url(#arrow-live-${paletteIdx})` : 'url(#arrow-dep)'

    for (const ref of ag.ticketRefs ?? []) {
      const tp = positions.get(ref)
      if (!tp) continue
      const isOverlap = (activeByTicket[ref]?.length ?? 0) > 1
      const stroke = isOverlap ? 'var(--bmad-error)' : color
      const marker = isOverlap ? 'url(#arrow-err)' : defaultMarker

      // Enter through the open vertical channel just left of the target card
      const gutterX = tp.x - 14 - (routeIdx % 3) * 5
      const entryY = tp.y + NODE_H / 2
      const targetX = tp.x - 2

      const d = roundedOrthogonalPath([
        { x: ax, y: ay },
        { x: ax, y: busY },
        { x: gutterX, y: busY },
        { x: gutterX, y: entryY },
        { x: targetX, y: entryY },
      ], 10)

      parts.push(
        `<path class="${ag.active ? 'graph-edge-live' : ''}" d="${d}" fill="none" `
        + `stroke="${stroke}" stroke-width="${ag.active ? 2.2 : 1.8}" `
        + `marker-end="${marker}" opacity="${ag.active ? 0.95 : 0.8}" />`,
      )
      // Connection anchor dot on agent card bottom
      parts.push(
        `<circle cx="${ax}" cy="${ay}" r="3" fill="${stroke}" />`,
      )
    }
  })

  // 7. Agent Nodes inside Top Rail
  for (const ag of displayedAgents) {
    const pos = agentPos.get(ag.id)
    if (!pos) continue
    const tone = agentAccent.get(ag.id) ?? 'var(--bmad-muted)'
    const isSel = selectedAgentId === ag.id
    const kindLabel = ag.kind === 'swarm' ? 'SWARM' : ag.kind === 'subagent' ? 'SUB' : 'AGENT'
    const borderColor = isSel ? 'var(--bmad-brand)' : ag.active ? tone : 'var(--bmad-border)'
    const linkedRefs = (ag.ticketRefs ?? []).filter((r) => visibleRefs.has(r))

    parts.push(
      `<g class="graph-agent-node" data-agent-id="${esc(ag.id)}" style="cursor:pointer">`,
    )
    if (ag.active || isSel) {
      parts.push(
        `<rect x="${pos.x - 2.5}" y="${pos.y - 2.5}" width="${AGENT_W + 5}" height="${AGENT_H + 5}" rx="12" `
        + `fill="none" stroke="${isSel ? 'var(--bmad-brand)' : tone}" stroke-width="1.8" opacity="0.28" />`,
      )
    }
    parts.push(
      `<rect class="agent-bg" x="${pos.x}" y="${pos.y}" width="${AGENT_W}" height="${AGENT_H}" rx="10" `
      + `fill="var(--bmad-surface)" stroke="${borderColor}" stroke-width="${ag.active || isSel ? 1.8 : 1}" filter="url(#bmad-card-shadow)" />`,
    )
    // Status dot
    parts.push(
      `<circle cx="${pos.x + 14}" cy="${pos.y + 18}" r="4" fill="${tone}" />`,
    )
    // Agent name
    parts.push(
      `<text x="${pos.x + 24}" y="${pos.y + 21.5}" font-size="11.5" font-weight="700" fill="var(--bmad-text)">`
      + `${esc(clip(ag.name, 20))}</text>`,
    )
    // Kind & status line
    parts.push(
      `<text x="${pos.x + 14}" y="${pos.y + 37}" font-size="9.5" font-weight="600" fill="${tone}">`
      + `${kindLabel} · ${esc(ag.status)}${ag.currentTool ? ` (${esc(clip(ag.currentTool, 14))})` : ''}</text>`,
    )
    // Bottom line: linked tickets or model name
    const subText = linkedRefs.length > 0
      ? `Tickets: ${linkedRefs.join(', ')}`
      : clip(ag.currentTarget || ag.modelName || 'monitoring workspace', 28)
    parts.push(
      `<text x="${pos.x + 14}" y="${pos.y + 51}" font-size="9.5" fill="var(--bmad-muted)">`
      + `${esc(subText)}</text>`,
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
