/**
 * Serialize scanned BMAD v7 models into JSON-safe snapshots for MCP tools,
 * MCP App UIs, and plain-text CLI/model summaries.
 */

import path from 'node:path'
import { KNOWN_STATUS, SETTLED, STATUS_ORDER, nextStep, statusLanes } from './model.js'
import { BUCKETS, SEVERITY, detectInitiative } from './detect.js'
import { coverageOf, coverageState } from './requirements.js'
import { parseGitHubWorkspace } from './github-io.js'

const SEVERITY_RANK = Object.fromEntries(SEVERITY.map((s, i) => [s, i]))

function toFileUrl(absPath) {
  if (!absPath) return null
  const normalized = absPath.replace(/\\/g, '/')
  return normalized.startsWith('/') ? `file://${encodeURI(normalized)}` : `file:///${encodeURI(normalized)}`
}

function resolveFile(rootDir, relPath) {
  if (!rootDir || !relPath) return { path: relPath ?? null, absPath: null, fileUri: null }
  const gh = parseGitHubWorkspace(rootDir)
  if (gh) {
    const cleanRel = String(relPath).replace(/^\/+/, '')
    return {
      path: cleanRel,
      absPath: cleanRel,
      fileUri: null,
      webUrl: `https://github.com/${gh.owner}/${gh.repo}/blob/${encodeURIComponent(gh.ref || 'HEAD')}/${cleanRel}`,
    }
  }
  const absPath = path.resolve(rootDir, relPath)
  return { path: relPath, absPath, fileUri: toFileUrl(absPath) }
}

/**
 * Build an actionable prompt for the recommended next step.
 */
export function buildNextStepAction(initiative, step) {
  if (!step || step.kind === 'none') return null
  if (step.kind === 'continue' && step.ticket) {
    const t = step.ticket
    const fileHint = t.plan?.path ?? t.leaf?.path ?? ''
    return {
      kind: 'continue',
      label: `Continue ${t.ref}: ${t.title}`,
      ticketRef: t.ref,
      epicSlug: t.epic?.slug ?? null,
      status: t.status,
      filePath: fileHint || null,
      prompt: `Continue BMAD ticket ${t.ref} ("${t.title}", currently ${t.status}) in initiative ${initiative.slug}`
        + (fileHint ? ` (${fileHint})` : '')
        + '. Inspect the current plan/ticket, finish any remaining work or review patches, and update the ticket status accurately.',
    }
  }
  if (step.kind === 'start' && step.ticket) {
    const t = step.ticket
    const fileHint = t.leaf?.path ?? ''
    return {
      kind: 'start',
      label: `Start ${t.ref}: ${t.title}`,
      ticketRef: t.ref,
      epicSlug: t.epic?.slug ?? null,
      status: t.status,
      filePath: fileHint || null,
      prompt: `Start BMAD ticket ${t.ref} ("${t.title}") in initiative ${initiative.slug}`
        + (fileHint ? ` (${fileHint})` : '')
        + '. Its dependencies are met; build it according to BMAD v7.3 workflow (`/bmad-agent-dev` writing a `*-result.md` receipt, or legacy `*-plan.md`).',
    }
  }
  if (step.kind === 'slice' && step.epic) {
    const e = step.epic
    return {
      kind: 'slice',
      label: `Plan stories for "${e.title}"`,
      ticketRef: null,
      epicSlug: e.slug,
      status: e.status,
      filePath: e.folder ? `${e.folder}/${e.slug}.md` : null,
      prompt: `/bmad-agent-po Plan epic ${e.slug} ("${e.title}") in initiative ${initiative.slug}. Its ticket store lists no stories yet: refine it and write its stories.`,
    }
  }
  return null
}

function buildSerializedNextAction(init, kind, ticket, epic) {
  if (kind === 'continue' && ticket) {
    const fileHint = ticket.planFile?.path ?? ticket.leafFile?.path ?? ''
    return {
      kind: 'continue',
      label: `Continue ${ticket.ref}: ${ticket.title}`,
      ticketRef: ticket.ref,
      epicSlug: ticket.epicSlug ?? epic?.slug ?? null,
      status: ticket.status,
      filePath: fileHint || null,
      prompt: `Continue BMAD ticket ${ticket.ref} ("${ticket.title}", currently ${ticket.status}) in initiative ${init.slug}`
        + (fileHint ? ` (${fileHint})` : '')
        + '. Inspect the current result/plan/ticket, finish any remaining work or review patches, and update the ticket status accurately.',
    }
  }
  if (kind === 'start' && ticket) {
    const fileHint = ticket.leafFile?.path ?? ''
    return {
      kind: 'start',
      label: `Start ${ticket.ref}: ${ticket.title}`,
      ticketRef: ticket.ref,
      epicSlug: ticket.epicSlug ?? epic?.slug ?? null,
      status: ticket.status,
      filePath: fileHint || null,
      prompt: `Start BMAD ticket ${ticket.ref} ("${ticket.title}") in initiative ${init.slug}`
        + (fileHint ? ` (${fileHint})` : '')
        + '. Its dependencies are met; build it according to BMAD v7.3 workflow (`/bmad-agent-dev` writing a `*-result.md` receipt, or legacy `*-plan.md`).',
    }
  }
  if (kind === 'slice' && epic) {
    return {
      kind: 'slice',
      label: `Plan stories for "${epic.title}"`,
      ticketRef: null,
      epicSlug: epic.slug,
      status: epic.status,
      filePath: epic.folder ? `${epic.folder}/${epic.slug}.md` : null,
      prompt: `/bmad-agent-po Plan epic ${epic.slug} ("${epic.title}") in initiative ${init.slug}. Its ticket store lists no stories yet: refine it and write its stories.`,
    }
  }
  return null
}

/**
 * Compute deterministic live-agent collision context around an initiative's
 * next step: active agents on the recommended ticket, active agents on
 * upstream (`after`) or downstream dependent tickets, and the next uncontested
 * step following exact `nextStep` precedence when the primary step is busy.
 */
export function computeNextStepLiveContext(init, activeByTicket = {}, { excludeActive = false } = {}) {
  if (!init) {
    return {
      next: null,
      activeAgentsOnNext: [],
      adjacentActiveAgents: [],
      nextUncontested: null,
    }
  }

  const epics = init.epics ?? []
  const allTickets = epics.flatMap((epic) =>
    (epic.tickets ?? []).map((ticket) => ({ ticket, epic })))
  // Match BMAD v7.3 `tickets.py`: `done` or `review` (`in-review`/`built`) meets
  // a ticket `after`, `dropped` still blocks, and an epic's own `after` waits
  // for that epic to be `done`.
  const metRefs = new Set(
    allTickets
      .filter(({ ticket }) => ticket.status === 'done' || ticket.status === 'review')
      .map(({ ticket }) => ticket.ref),
  )
  const doneEpicKeys = new Set()
  for (const epic of epics) {
    if (epic.status !== 'done') continue
    if (epic.slug) {
      doneEpicKeys.add(epic.slug)
      doneEpicKeys.add(epic.slug.replace(/^epic-/, ''))
    }
    if (epic.id !== null && epic.id !== undefined) doneEpicKeys.add(String(epic.id))
  }
  const activeFor = (ref) => (ref && Array.isArray(activeByTicket?.[ref]) ? activeByTicket[ref] : [])

  const findUncontested = () => {
    const openUncontested = allTickets.filter(({ ticket }) =>
      !(ticket.settled || SETTLED.has(ticket.status)) && activeFor(ticket.ref).length === 0)
    const running = openUncontested.find(({ ticket }) =>
      (ticket.status === 'in-progress' && ticket.word !== 'blocked') || ticket.status === 'review')
    if (running) return buildSerializedNextAction(init, 'continue', running.ticket, running.epic)

    const ready = openUncontested.find(({ ticket, epic }) =>
      ticket.status !== 'unknown'
      && ticket.word !== 'blocked'
      && (epic.after ?? []).every((dep) => doneEpicKeys.has(dep))
      && (ticket.after ?? []).every((dep) => metRefs.has(dep)))
    if (ready) return buildSerializedNextAction(init, 'start', ready.ticket, ready.epic)

    const unsliced = epics.find((epic) => (epic.tickets?.length ?? 0) === 0)
    if (unsliced) return buildSerializedNextAction(init, 'slice', null, unsliced)

    return null
  }

  const findAdjacent = (ticketRef) => {
    if (!ticketRef) return []
    const target = allTickets.find(({ ticket }) => ticket.ref === ticketRef)?.ticket ?? null
    const results = []
    const seen = new Set()

    const pushAdj = (ref, relation) => {
      if (!ref || ref === ticketRef) return
      const key = `${ref}:${relation}`
      if (seen.has(key)) return
      const agents = activeFor(ref)
      if (agents.length === 0) return
      seen.add(key)
      results.push({ ticketRef: ref, relation, agents })
    }

    for (const dep of target?.after ?? []) {
      pushAdj(dep, 'upstream')
    }
    for (const { ticket } of allTickets) {
      if ((ticket.after ?? []).includes(ticketRef)) {
        pushAdj(ticket.ref, 'downstream')
      }
    }
    return results
  }

  const primaryNext = init.next ?? null
  const primaryActive = primaryNext?.ticketRef ? activeFor(primaryNext.ticketRef) : []

  if (excludeActive) {
    const uncontested = primaryActive.length === 0 ? primaryNext : findUncontested()
    return {
      next: uncontested,
      activeAgentsOnNext: uncontested?.ticketRef ? activeFor(uncontested.ticketRef) : [],
      adjacentActiveAgents: findAdjacent(uncontested?.ticketRef ?? null),
      nextUncontested: uncontested,
    }
  }

  return {
    next: primaryNext,
    activeAgentsOnNext: primaryActive,
    adjacentActiveAgents: findAdjacent(primaryNext?.ticketRef ?? null),
    nextUncontested: primaryActive.length > 0 ? findUncontested() : null,
  }
}

/**
 * Build a JSON-safe snapshot of a single initiative including gaps, buckets,
 * requirement traceability, lanes, nextStep, and dependency graph edges.
 */
export function serializeInitiative(initiative, rootDir = null) {
  const { gaps, unverifiable } = detectInitiative(initiative)
  const sortedGaps = [...gaps].sort((a, b) => {
    const bucketOrder = { contradiction: 0, unfinished: 1, note: 2 }
    const bd = (bucketOrder[a.bucket] ?? 9) - (bucketOrder[b.bucket] ?? 9)
    if (bd !== 0) return bd
    return (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9)
  })

  const unfinished = sortedGaps
    .filter((g) => g.bucket === 'unfinished')
    .reduce((sum, g) => sum + (g.items ?? 1), 0)
  const contradictions = sortedGaps
    .filter((g) => g.bucket === 'contradiction')
    .reduce((sum, g) => sum + (g.items ?? 1), 0)
  const notes = sortedGaps.filter((g) => g.bucket === 'note')

  const coverageMap = coverageOf(initiative)
  const requirements = (initiative.requirements ?? []).map((req) => {
    const coveredBy = coverageMap.get(req.id) ?? []
    const state = coverageState(coveredBy)
    return {
      id: req.id,
      source: req.source,
      text: req.text,
      epic: req.epic ?? null,
      state,
      coveredBy,
    }
  })

  const reqSummary = {
    total: requirements.length,
    covered: requirements.filter((r) => r.state === 'covered').length,
    partial: requirements.filter((r) => r.state === 'partial').length,
    uncovered: requirements.filter((r) => r.state === 'uncovered').length,
  }

  const byStatus = {}
  for (const [k, v] of initiative.counts.byStatus.entries()) {
    byStatus[k] = v
  }

  const ticketRefSet = new Set()
  const epics = initiative.epics.map((epic) => {
    const epicFile = resolveFile(rootDir, `${epic.folder}/${epic.slug}.md`)
    const indexFile = resolveFile(rootDir, `${epic.folder}/tickets/tickets.toml`)
    const tickets = epic.tickets.map((t) => {
      ticketRefSet.add(t.ref)
      const primaryRel = t.plan?.path ?? t.leaf?.path ?? null
      const leafFile = resolveFile(rootDir, t.leaf?.path ?? null)
      const planFile = resolveFile(rootDir, t.plan?.path ?? null)
      const primaryFile = resolveFile(rootDir, primaryRel)
      return {
        id: t.id,
        ref: t.ref,
        epicSlug: epic.slug,
        epicTitle: epic.title,
        epicId: epic.id,
        type: t.type,
        title: t.title,
        status: t.status,
        word: t.word,
        settled: SETTLED.has(t.status),
        hitl: Boolean(t.hitl) && !SETTLED.has(t.status),
        hitlRaw: Boolean(t.hitl),
        assignee: t.assignee ?? null,
        risk: t.risk ?? null,
        estimate: t.estimate ?? null,
        blockedReason: t.blockedReason ?? null,
        after: t.after ?? [],
        covers: t.covers ?? [],
        invariants: t.invariants ?? [],
        okrs: t.okrs ?? [],
        context: t.context ?? [],
        baseline: t.plan?.baseline ?? null,
        unlisted: Boolean(t.unlisted),
        linkedBy: t.linkedBy,
        untickedReviewPatches: t.plan?.openPatches ?? 0,
        leafFile,
        planFile,
        primaryFile,
      }
    })
    const settledCount = tickets.filter((t) => t.settled).length
    return {
      id: epic.id,
      slug: epic.slug,
      title: epic.title,
      status: epic.status,
      rawStatus: epic.rawStatus,
      folder: epic.folder,
      after: epic.after ?? [],
      covers: epic.covers ?? [],
      invariants: epic.invariants ?? [],
      okrs: epic.okrs ?? [],
      context: epic.context ?? [],
      epicFile,
      indexFile,
      tickets,
      counts: {
        total: tickets.length,
        settled: settledCount,
        open: tickets.length - settledCount,
        orphans: epic.orphans.length,
        ignored: epic.ignored.length,
      },
      orphans: epic.orphans.map((p) => resolveFile(rootDir, p.path)),
      ignored: epic.ignored.map((p) => resolveFile(rootDir, p)),
    }
  })

  // Dependency graph (nodes = tickets, edges = after -> ticket)
  const graphNodes = []
  const graphEdges = []
  for (const epic of epics) {
    for (const t of epic.tickets) {
      graphNodes.push({
        ref: t.ref,
        id: t.id,
        title: t.title,
        type: t.type,
        status: t.status,
        settled: t.settled,
        hitl: t.hitl,
        epicId: epic.id,
        epicSlug: epic.slug,
        epicTitle: epic.title,
        assignee: t.assignee,
        blockedReason: t.blockedReason,
        primaryFile: t.primaryFile,
        after: t.after,
        covers: t.covers,
      })
      for (const dep of t.after) {
        graphEdges.push({
          from: dep,
          to: t.ref,
          resolved: ticketRefSet.has(dep),
        })
      }
    }
  }

  const step = nextStep(initiative)
  const next = buildNextStepAction(initiative, step)

  const lanes = statusLanes(initiative).map((lane) => ({
    status: lane.status,
    settled: SETTLED.has(lane.status),
    count: lane.tickets.length,
    ticketRefs: lane.tickets.map((t) => t.ref),
  }))

  const initiativeFile = initiative.isBacklog
    ? resolveFile(rootDir, null)
    : initiative.standaloneEpic
      ? resolveFile(rootDir, `${initiative.dir}/${initiative.slug}.md`)
      : resolveFile(rootDir, `${initiative.dir}/initiative-${initiative.slug}.md`)
  const uxFile = initiative.ux?.run
    ? resolveFile(rootDir, `${initiative.dir}/${initiative.ux.run}/EXPERIENCE.md`)
    : null

  return {
    slug: initiative.slug,
    title: initiative.title,
    program: initiative.program ?? null,
    dir: initiative.dir,
    containerType: initiative.isBacklog ? 'backlog' : (initiative.standaloneEpic ? 'epic' : 'initiative'),
    status: initiative.status,
    rawStatus: initiative.rawStatus,
    initiativeFile,
    ux: initiative.ux
      ? { ...initiative.ux, experienceFile: uxFile }
      : null,
    health: {
      unfinished,
      contradictions,
      notesCount: notes.reduce((s, g) => s + (g.items ?? 1), 0),
      requirements: reqSummary,
      deferred: initiative.counts.deferred,
    },
    counts: {
      epics: initiative.counts.epics,
      tickets: initiative.counts.tickets,
      settled: initiative.counts.settled,
      open: initiative.counts.tickets - initiative.counts.settled,
      unknown: initiative.counts.unknown,
      orphanPlans: initiative.counts.orphanPlans,
      ignoredFiles: initiative.counts.ignoredFiles,
      byStatus,
    },
    next,
    lanes,
    epics,
    requirements,
    deferred: initiative.deferred ?? [],
    gaps: sortedGaps,
    notes,
    unverifiable,
    graph: {
      nodes: graphNodes,
      edges: graphEdges,
    },
  }
}

function matchInitiativeSlug(initiatives, rawRef) {
  if (typeof rawRef !== 'string') return null
  const trimmed = rawRef.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!trimmed) return null
  const exact = initiatives.find((i) => i.slug === trimmed)
  if (exact) return exact.slug

  const lastSeg = trimmed.split('/').pop() ?? trimmed
  const stripped = lastSeg.replace(/^initiative-/, '')
  const byStripped = initiatives.find((i) => i.slug === stripped)
  if (byStripped) return byStripped.slug

  const byDir = initiatives.find((i) => typeof i.dir === 'string' && i.dir.replace(/\\/g, '/').endsWith(trimmed))
  return byDir ? byDir.slug : null
}

/**
 * Serialize a full scanned BMAD project into a JSON-safe payload.
 */
export function serializeProject(scanResult, rootDir = null, selectedSlug = null) {
  const initiatives = (scanResult.initiatives ?? []).map((init) =>
    serializeInitiative(init, rootDir))

  const activeSlug = matchInitiativeSlug(initiatives, scanResult.config?.activeInitiative)
  const chosenSlug = matchInitiativeSlug(initiatives, selectedSlug)
    ?? activeSlug
    ?? (initiatives[0]?.slug ?? null)

  const summaries = initiatives.map((init) => ({
    slug: init.slug,
    title: init.title,
    program: init.program,
    status: init.status,
    active: init.slug === activeSlug,
    selected: init.slug === chosenSlug,
    epics: init.counts.epics,
    tickets: init.counts.tickets,
    settled: init.counts.settled,
    unfinished: init.health.unfinished,
    contradictions: init.health.contradictions,
    requirements: init.health.requirements,
    nextLabel: init.next?.label ?? null,
  }))

  const gh = rootDir ? parseGitHubWorkspace(rootDir) : null
  const workspacePath = gh ? gh.id : (rootDir ? path.resolve(rootDir) : null)
  const workspaceName = gh ? gh.displayName : (rootDir ? path.basename(path.resolve(rootDir)) : null)

  return {
    scannedAt: new Date().toISOString(),
    workspacePath,
    workspaceName,
    workspaceKind: gh ? 'github' : 'local',
    remoteRef: gh ? (gh.ref ?? null) : null,
    remoteWebUrl: gh ? gh.webUrl : null,
    version: scanResult.version,
    config: {
      outputFolder: scanResult.config?.outputFolder ?? null,
      activeInitiative: activeSlug,
    },
    programs: scanResult.programs ?? [],
    selectedInitiative: chosenSlug,
    summaries,
    initiatives,
    unreadable: scanResult.unreadable ?? [],
    statusOrder: STATUS_ORDER,
    knownStatus: [...KNOWN_STATUS],
    buckets: BUCKETS,
  }
}

/**
 * Format a clean, compact plain-text / Markdown report for LLM & CLI clients.
 */
export function formatTextReport(project, initiativeSlug = null) {
  if (project.version === 'none') {
    return `No BMAD v7 project found at ${project.workspacePath ?? '(workspace)'}. Expected _bmad/config.toml with [core] output_folder.`
  }
  if (project.version === 'v6') {
    return `Detected a BMAD v6 project at ${project.workspacePath ?? '(workspace)'}. This plugin targets BMAD v7+ ticket stores only (v6 sprint-status.yaml is not supported).`
  }

  const slug = initiativeSlug ?? project.selectedInitiative
  const init = project.initiatives.find((i) => i.slug === slug) ?? project.initiatives[0]
  if (!init) {
    return `BMAD v7 project at ${project.workspacePath} (${project.config.outputFolder}) has no initiatives yet.`
  }

  const lines = []
  const prog = init.program ? ` [program: ${init.program}]` : ''
  lines.push(`# BMAD Sprint Board — ${init.title} (${init.slug})${prog}`)
  lines.push(`Status: ${init.status ?? 'unstarted'} | Epics: ${init.counts.epics} | Tickets: ${init.counts.settled}/${init.counts.tickets} settled`)
  lines.push(`Health: ${init.health.unfinished} Unfinished | ${init.health.contradictions} Does not add up`)

  const r = init.health.requirements
  if (r.total > 0) {
    lines.push(`Requirements (${r.total}): ${r.covered} covered, ${r.partial} partial, ${r.uncovered} uncovered`)
  }

  if (init.next) {
    lines.push(`NEXT: ${init.next.label}`)
  }

  if (init.lanes.length > 0) {
    const laneSummary = init.lanes.map((l) => `${l.status}: ${l.count}`).join(', ')
    lines.push(`Lanes: ${laneSummary}`)
  }

  const actionableGaps = init.gaps.filter((g) => g.bucket !== 'note')
  if (actionableGaps.length > 0) {
    lines.push('')
    lines.push(`## Gaps (${actionableGaps.length})`)
    for (const g of actionableGaps) {
      lines.push(`- [${g.id}] (${g.severity}, ${g.bucket}, items=${g.items}) ${g.title}: ${g.evidence}`)
    }
  } else {
    lines.push('')
    lines.push('No unfinished debts or store contradictions detected.')
  }

  if (init.notes.length > 0) {
    const noteText = init.notes.map((n) => `${n.items} ${n.title}`).join(', ')
    lines.push(`Notes: ${noteText}`)
  }

  if (project.summaries.length > 1) {
    lines.push('')
    lines.push(`Initiatives (${project.summaries.length}): `
      + project.summaries.map((s) => `${s.slug}${s.active ? ' (active)' : ''} [${s.settled}/${s.tickets}]`).join(', '))
  }

  return lines.join('\n')
}
