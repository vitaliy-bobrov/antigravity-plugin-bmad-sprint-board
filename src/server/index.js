#!/usr/bin/env node
/**
 * BMAD Sprint Board MCP Server + MCP App host for Google Antigravity.
 *
 * Exposes:
 * - Interactive MCP App UIs across Antigravity's three main surfaces:
 *     1. Side panel (`aux_pane`) + Full-page sidebar (`global`): `bmad_open_board`
 *     2. Inline chat summary card: `bmad_summary`
 * - Deterministic plain-text + structured MCP tools for the agent & CLI:
 *     `bmad_gaps`, `bmad_next`, `bmad_ticket`, `bmad_live_activity`
 * - Zero-token app-only UI helper tools (`visibility: ["app"]`, returning JSON
 *   in both `structuredContent` and `content[0].text` for maximum host compat,
 *   and automatically disabled on non-UI CLI clients).
 *
 * Strictly read-only on BMAD files: never writes to `_bmad/` or `_bmad-output/`.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  RESOURCE_MIME_TYPE,
  getUiCapability,
  registerAppResource,
  registerAppTool,
} from '@modelcontextprotocol/ext-apps/server'
import { z } from 'zod'
import { computeNextStepLiveContext, formatTextReport, parseGitHubWorkspace } from '../core/index.js'
import {
  expandUserPath,
  loadSettings,
  normalizeWorkspaceId,
  recordWorkspace,
  removeWorkspace,
  resolveDataDir,
  updateSettings,
} from '../state/settings.js'
import {
  loadBoardSnapshot,
  readSafeFilePreview,
  scanAndRegisterFolder,
  syncDiscoveredWorkspaces,
} from './workspace.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const BOARD_UI_URI = 'ui://bmad-sprint-board/board.html'
export const INLINE_UI_URI = 'ui://bmad-sprint-board/inline-card.html'

function uiOk(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  }
}

function uiFail(message) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: { error: message },
  }
}

export function parseCliArgs(argv) {
  let dataDir = null
  let uiDir = null
  let defaultWorkspace = null
  let geminiDir = undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i]
    } else if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length)
    } else if (arg === '--ui-dir' && argv[i + 1]) {
      uiDir = argv[++i]
    } else if (arg.startsWith('--ui-dir=')) {
      uiDir = arg.slice('--ui-dir='.length)
    } else if (arg === '--workspace' && argv[i + 1]) {
      defaultWorkspace = argv[++i]
    } else if (arg.startsWith('--workspace=')) {
      defaultWorkspace = arg.slice('--workspace='.length)
    } else if (arg === '--gemini-dir' && argv[i + 1]) {
      geminiDir = argv[++i]
    } else if (arg.startsWith('--gemini-dir=')) {
      geminiDir = arg.slice('--gemini-dir='.length)
    }
  }
  return {
    dataDir: resolveDataDir(dataDir),
    uiDir,
    defaultWorkspace,
    geminiDir,
  }
}

const bundledHtmlCache = new Map()

function readBundledHtml(filename, explicitUiDir) {
  const cacheKey = `${explicitUiDir ?? ''}::${filename}`
  if (bundledHtmlCache.has(cacheKey)) {
    return bundledHtmlCache.get(cacheKey)
  }

  const candidates = [
    explicitUiDir ? path.resolve(explicitUiDir, filename) : null,
    path.resolve(__dirname, filename),
    path.resolve(__dirname, '../dist', filename),
    path.resolve(__dirname, '../../dist', filename),
  ].filter(Boolean)

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const html = fs.readFileSync(candidate, 'utf8')
      bundledHtmlCache.set(cacheKey, html)
      return html
    }
  }
  throw new Error(`UI bundle "${filename}" not found. Run "npm run build" first.`)
}

function formatGapsText(snapshot, { bucket = null, severity = null } = {}) {
  const init = snapshot.selectedInitiative
  if (!init) return formatTextReport(snapshot.project)
  const filtered = init.gaps.filter((g) => {
    if (bucket && g.bucket !== bucket) return false
    if (severity && g.severity !== severity) return false
    return true
  })
  if (filtered.length === 0) {
    return `No matching BMAD gaps for ${init.slug} (${init.health.unfinished} unfinished, ${init.health.contradictions} contradictions).`
  }
  const lines = [
    `BMAD Gaps for ${init.slug} (${filtered.length} finding(s)):`,
    ...filtered.map((g) => `- [${g.id}] (${g.severity}, ${g.bucket}, items=${g.items}) ${g.title} — ${g.evidence}\n  Action: ${g.action?.payload ?? ''}`),
  ]
  return lines.join('\n')
}

function formatLiveText(snapshot) {
  const live = snapshot.live
  const lines = [
    `BMAD Live Activity (${snapshot.project.workspaceName ?? 'no workspace'}): ${live.activeCount} active agent(s), ${live.parallelCount} parallel subagent/swarm worker(s), ${live.totalTracked} tracked.`,
  ]
  for (const ag of live.agents) {
    const tickets = ag.ticketRefs.length > 0 ? ` -> tickets: ${ag.ticketRefs.join(', ')}` : ''
    const tool = ag.currentTool ? ` [${ag.currentTool}${ag.currentTarget ? `: ${ag.currentTarget}` : ''}]` : ''
    lines.push(`- ${ag.name} (${ag.kind}, ${ag.status}${ag.modelName ? `, ${ag.modelName}` : ''})${tool}${tickets}`)
  }
  if (live.warnings.length > 0) {
    lines.push('', 'Warnings:')
    for (const w of live.warnings) lines.push(`- [${w.kind}] ${w.message}`)
  }
  return lines.join('\n')
}

function formatTicketText(ticket, activeAgents = []) {
  const lines = [
    `Ticket ${ticket.ref} (${ticket.type}) — ${ticket.title}`,
    `Epic: ${ticket.epicTitle} (${ticket.epicSlug})`,
    `Status: ${ticket.status}${ticket.word && ticket.word !== ticket.status ? ` (raw: "${ticket.word}")` : ''}`,
  ]
  if (ticket.blockedReason) lines.push(`Blocked: ${ticket.blockedReason}`)
  if (ticket.assignee) lines.push(`Assignee: ${ticket.assignee}`)
  if (ticket.estimate) lines.push(`Estimate: ${ticket.estimate}`)
  if (ticket.risk) lines.push(`Risk: ${ticket.risk}`)
  if (ticket.hitl) lines.push('HITL: human action required (unsettled)')
  if (ticket.after.length > 0) lines.push(`After (dependencies): ${ticket.after.join(', ')}`)
  if (ticket.covers.length > 0) lines.push(`Covers requirements: ${ticket.covers.join(', ')}`)
  if (ticket.invariants?.length > 0) lines.push(`Invariants: ${ticket.invariants.join(', ')}`)
  if (ticket.okrs?.length > 0) lines.push(`OKRs: ${ticket.okrs.join(', ')}`)
  if (ticket.context?.length > 0) lines.push(`Context: ${ticket.context.join(', ')}`)
  if (ticket.baseline) lines.push(`Baseline revision: ${ticket.baseline}`)
  if (ticket.untickedReviewPatches > 0) lines.push(`Unticked [Review][Patch] items: ${ticket.untickedReviewPatches}`)
  if (ticket.leafFile?.path) lines.push(`Leaf file: ${ticket.leafFile.path}`)
  if (ticket.planFile?.path) lines.push(`Result/plan file: ${ticket.planFile.path}`)
  if (activeAgents.length > 0) {
    lines.push(`Active Antigravity agents: ${activeAgents.map((a) => `${a.name} (${a.status})`).join(', ')}`)
  }
  return lines.join('\n')
}

export function createBmadServer(options = {}) {
  const opts = {
    dataDir: resolveDataDir(options.dataDir),
    uiDir: options.uiDir ?? null,
    defaultWorkspace: options.defaultWorkspace ?? null,
    geminiDir: options.geminiDir ?? undefined,
  }

  const server = new McpServer({
    name: 'bmad-sprint-board',
    version: '1.2.0',
  })

  let cachedRoots = []
  let clientIsExplicitCli = false

  async function refreshMcpRoots() {
    try {
      const caps = server.server.getClientCapabilities?.()
      if (!caps?.roots) return cachedRoots
      const res = await Promise.race([
        server.server.listRoots?.(),
        new Promise((resolve) => setTimeout(() => resolve(null), 150)),
      ])
      if (Array.isArray(res?.roots)) {
        cachedRoots = res.roots
          .map((r) => r.uri)
          .filter((u) => typeof u === 'string' && u.startsWith('file://'))
          .map((u) => expandUserPath(u))
      }
    } catch {
      // Ignore if client doesn't implement roots/list
    }
    return cachedRoots
  }

  // Register UI resources (default-deny CSP — zero external network origins needed)
  registerAppResource(
    server,
    'BMAD Sprint Board UI',
    BOARD_UI_URI,
    {
      description: 'Interactive BMAD v7 Sprint Board, Requirements Matrix, Kanban, and Live Parallel Agent Execution Graph.',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
          csp: {},
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: BOARD_UI_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: readBundledHtml('board.html', opts.uiDir),
          _meta: { ui: { prefersBorder: false, csp: {} } },
        },
      ],
    }),
  )

  registerAppResource(
    server,
    'BMAD Sprint Summary Inline Card',
    INLINE_UI_URI,
    {
      description: 'Compact inline chat card showing BMAD v7 health counts, active agents, and next action.',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: true,
          csp: {},
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: INLINE_UI_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: readBundledHtml('inline-card.html', opts.uiDir),
          _meta: { ui: { prefersBorder: true, csp: {} } },
        },
      ],
    }),
  )

  // 1. Primary MCP App Tool: Side Panel (aux_pane) + Full-Page Left Sidebar (global)
  registerAppTool(
    server,
    'bmad_open_board',
    {
      title: 'BMAD Sprint Board',
      description: 'Open or refresh the interactive BMAD v7+ Sprint Board (Status, Live Agent Execution Graph, Kanban, Requirements, Epics, Portfolio, Settings) in the Antigravity side panel or full-page sidebar. Read-only on BMAD files.',
      inputSchema: {
        workspacePath: z.string().optional().describe('Path to a BMAD v7+ project workspace (supports ~). Optional: auto-discovers from Antigravity projects.'),
        initiative: z.string().optional().describe('Optional initiative slug to view (local selection only; does not modify BMAD config).'),
        view: z.enum(['status', 'live', 'kanban', 'requirements', 'epics', 'initiatives', 'settings']).optional().describe('Optional initial tab to open.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: {
        ui: { resourceUri: BOARD_UI_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'BMAD Sprint Board' },
            { type: 'global', title: 'BMAD Sprint Board' },
          ],
        },
      },
    },
    async (args = {}) => {
      const roots = await refreshMcpRoots()
      const snapshot = await loadBoardSnapshot({
        dataDir: opts.dataDir,
        workspacePath: args.workspacePath ?? opts.defaultWorkspace,
        initiativeSlug: args.initiative ?? null,
        view: args.view ?? null,
        mcpRoots: roots,
        includePortfolio: true,
        deferRemoteScan: !clientIsExplicitCli,
        geminiDir: opts.geminiDir,
      })
      const text = snapshot.remoteLoading
        ? `Opening BMAD Sprint Board for remote GitHub workspace ${snapshot.project.workspaceName}…`
        : formatTextReport(snapshot.project, args.initiative ?? null)
      return {
        content: [{ type: 'text', text }],
        structuredContent: snapshot,
      }
    },
  )

  // 2. Inline Chat Summary Card MCP App Tool
  registerAppTool(
    server,
    'bmad_summary',
    {
      title: 'BMAD Sprint Summary',
      description: 'Render a compact inline BMAD v7+ sprint health card in chat showing Unfinished vs Does Not Add Up counts, active Antigravity agents, requirement coverage, and the single NEXT recommended step.',
      inputSchema: {
        workspacePath: z.string().optional().describe('Optional workspace root path.'),
        initiative: z.string().optional().describe('Optional initiative slug.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: {
        ui: { resourceUri: INLINE_UI_URI },
      },
    },
    async (args = {}) => {
      const roots = await refreshMcpRoots()
      const snapshot = await loadBoardSnapshot({
        dataDir: opts.dataDir,
        workspacePath: args.workspacePath ?? opts.defaultWorkspace,
        initiativeSlug: args.initiative ?? null,
        mcpRoots: roots,
        includePortfolio: false,
        geminiDir: opts.geminiDir,
      })
      return {
        content: [{ type: 'text', text: formatTextReport(snapshot.project, args.initiative ?? null) }],
        structuredContent: {
          project: {
            workspacePath: snapshot.project.workspacePath,
            workspaceName: snapshot.project.workspaceName,
            version: snapshot.project.version,
            selectedInitiative: snapshot.project.selectedInitiative,
            summaries: snapshot.project.summaries,
          },
          selectedInitiative: snapshot.selectedInitiative,
          live: {
            activeCount: snapshot.live.activeCount,
            parallelCount: snapshot.live.parallelCount,
            agents: snapshot.live.agents.slice(0, 8),
            warnings: snapshot.live.warnings,
          },
          settings: {
            ui: snapshot.settings.ui,
          },
        },
      }
    },
  )

  // 3. Model/CLI Tool: Gap audit (all 13 BMAD v7 checks)
  server.registerTool(
    'bmad_gaps',
    {
      title: 'BMAD Gap & Contradiction Audit',
      description: 'Run all 13 deterministic BMAD v7 checks (REQ, B1, B3, U1, U2, E2, C1, C2, L2, L3, L4, L1, E1) on a workspace and return unfinished debts and store contradictions.',
      inputSchema: {
        workspacePath: z.string().optional().describe('Optional workspace root path.'),
        initiative: z.string().optional().describe('Optional initiative slug.'),
        bucket: z.enum(['unfinished', 'contradiction', 'note']).optional().describe('Filter by gap bucket.'),
        severity: z.enum(['high', 'medium', 'low']).optional().describe('Filter by severity.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args = {}) => {
      const roots = await refreshMcpRoots()
      const snapshot = await loadBoardSnapshot({
        dataDir: opts.dataDir,
        workspacePath: args.workspacePath ?? opts.defaultWorkspace,
        initiativeSlug: args.initiative ?? null,
        mcpRoots: roots,
        includePortfolio: false,
        geminiDir: opts.geminiDir,
      })
      const init = snapshot.selectedInitiative
      const gaps = (init?.gaps ?? []).filter((g) => {
        if (args.bucket && g.bucket !== args.bucket) return false
        if (args.severity && g.severity !== args.severity) return false
        return true
      })
      return {
        content: [{ type: 'text', text: formatGapsText(snapshot, args) }],
        structuredContent: {
          workspacePath: snapshot.project.workspacePath,
          version: snapshot.project.version,
          initiative: init?.slug ?? null,
          health: init?.health ?? null,
          gaps,
        },
      }
    },
  )

  // 4. Model/CLI Tool: Authoritative NEXT step
  server.registerTool(
    'bmad_next',
    {
      title: 'BMAD Next Step',
      description: 'Return the single deterministic next step for the active BMAD v7 initiative (following tickets.py order: continue open in-progress/review -> start ready ticket whose `after` deps are settled -> slice unsliced epic), plus active agents on the ticket, active agents on upstream/downstream dependencies, and the next uncontested step when busy.',
      inputSchema: {
        workspacePath: z.string().optional().describe('Optional workspace root path.'),
        initiative: z.string().optional().describe('Optional initiative slug.'),
        excludeActive: z.boolean().optional().describe('When true, skip tickets already worked on by another active agent and return the next uncontested step.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args = {}) => {
      const roots = await refreshMcpRoots()
      const snapshot = await loadBoardSnapshot({
        dataDir: opts.dataDir,
        workspacePath: args.workspacePath ?? opts.defaultWorkspace,
        initiativeSlug: args.initiative ?? null,
        mcpRoots: roots,
        includePortfolio: false,
        geminiDir: opts.geminiDir,
      })
      const init = snapshot.selectedInitiative
      const {
        next,
        activeAgentsOnNext,
        adjacentActiveAgents,
        nextUncontested,
      } = computeNextStepLiveContext(init, snapshot.live.activeByTicket, {
        excludeActive: Boolean(args.excludeActive),
      })

      let text
      if (!init) {
        text = formatTextReport(snapshot.project)
      } else if (next) {
        const lines = [
          `NEXT (${init.slug}): ${next.label}`,
          `Prompt: ${next.prompt}`,
        ]
        if (activeAgentsOnNext.length > 0) {
          lines.push(`Currently worked on by: ${activeAgentsOnNext.map((a) => a.name).join(', ')}`)
          lines.push(
            nextUncontested
              ? `Next uncontested step: ${nextUncontested.label}`
              : 'Next uncontested step: none (all ready tickets are currently worked on)',
          )
        }
        if (adjacentActiveAgents.length > 0) {
          const adjSummary = adjacentActiveAgents
            .map((item) => `${item.ticketRef} (${item.relation}): ${item.agents.map((a) => a.name).join(', ')}`)
            .join('; ')
          lines.push(`Active agents on adjacent dependencies: ${adjSummary}`)
        }
        text = lines.join('\n')
      } else {
        text = args.excludeActive
          ? `No uncontested next action remaining in ${init.slug} (${init.counts.settled}/${init.counts.tickets} tickets settled).`
          : `No next action remaining in ${init.slug} (${init.counts.settled}/${init.counts.tickets} tickets settled).`
      }

      return {
        content: [{ type: 'text', text }],
        structuredContent: {
          workspacePath: snapshot.project.workspacePath,
          initiative: init?.slug ?? null,
          next,
          activeAgentsOnNext,
          adjacentActiveAgents,
          nextUncontested,
        },
      }
    },
  )

  // 5. Model/CLI Tool: Ticket inspector
  server.registerTool(
    'bmad_ticket',
    {
      title: 'BMAD Ticket Details',
      description: 'Inspect a specific BMAD v7 ticket by ref (e.g. "1.3") or title/slug substring, including its dependencies, requirement coverage, file paths, unticked review patches, and active Antigravity agents.',
      inputSchema: {
        query: z.string().describe('Ticket ref (e.g. "1.3") or title/slug match.'),
        workspacePath: z.string().optional().describe('Optional workspace root path.'),
        initiative: z.string().optional().describe('Optional initiative slug.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const roots = await refreshMcpRoots()
      const snapshot = await loadBoardSnapshot({
        dataDir: opts.dataDir,
        workspacePath: args.workspacePath ?? opts.defaultWorkspace,
        initiativeSlug: args.initiative ?? null,
        mcpRoots: roots,
        includePortfolio: false,
        geminiDir: opts.geminiDir,
      })
      const init = snapshot.selectedInitiative
      if (!init) {
        return { content: [{ type: 'text', text: formatTextReport(snapshot.project) }] }
      }
      const q = args.query.trim().toLowerCase()
      const allTickets = init.epics.flatMap((e) => e.tickets)
      const ticket = allTickets.find((t) => t.ref.toLowerCase() === q)
        ?? allTickets.find((t) => String(t.id).toLowerCase() === q)
        ?? allTickets.find((t) => t.title.toLowerCase().includes(q))
        ?? null
      if (!ticket) {
        return {
          content: [{ type: 'text', text: `No ticket matching "${args.query}" found in initiative ${init.slug}.` }],
          structuredContent: { found: false, query: args.query, initiative: init.slug },
        }
      }
      const activeAgents = snapshot.live.activeByTicket[ticket.ref] ?? []
      return {
        content: [{ type: 'text', text: formatTicketText(ticket, activeAgents) }],
        structuredContent: { found: true, initiative: init.slug, ticket, activeAgents },
      }
    },
  )

  // 6. Model/CLI Tool: Real-time Antigravity agent activity
  server.registerTool(
    'bmad_live_activity',
    {
      title: 'BMAD Live Agent Activity',
      description: 'Inspect which Antigravity agents, subagents, and swarm workers are currently active on BMAD tickets in this workspace, including parallel overlap warnings.',
      inputSchema: {
        workspacePath: z.string().optional().describe('Optional workspace root path.'),
        initiative: z.string().optional().describe('Optional initiative slug.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args = {}) => {
      const roots = await refreshMcpRoots()
      const snapshot = await loadBoardSnapshot({
        dataDir: opts.dataDir,
        workspacePath: args.workspacePath ?? opts.defaultWorkspace,
        initiativeSlug: args.initiative ?? null,
        mcpRoots: roots,
        includePortfolio: false,
        geminiDir: opts.geminiDir,
      })
      return {
        content: [{ type: 'text', text: formatLiveText(snapshot) }],
        structuredContent: {
          workspacePath: snapshot.project.workspacePath,
          initiative: snapshot.selectedInitiative?.slug ?? null,
          live: snapshot.live,
        },
      }
    },
  )

  // =========================================================================
  // App-only UI helper tools (0 LLM tokens — hidden from model in UI hosts,
  // and disabled on non-UI clients like Antigravity CLI during initialize).
  // Every tool returns JSON in BOTH `structuredContent` AND `content[0].text`.
  // =========================================================================
  const appOnlyTools = []

  appOnlyTools.push(
    registerAppTool(
      server,
      'bmad_ui_poll',
      {
        title: 'Poll BMAD Board State',
        description: 'Internal UI refresh helper returning latest BMAD snapshot, live agent graph overlay, portfolio, and settings.',
        inputSchema: {
          workspacePath: z.string().optional(),
          initiative: z.string().optional(),
          includePortfolio: z.boolean().optional(),
          forceRefresh: z.boolean().optional(),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args = {}) => {
        try {
          const roots = await refreshMcpRoots()
          const snapshot = await loadBoardSnapshot({
            dataDir: opts.dataDir,
            workspacePath: args.workspacePath ?? opts.defaultWorkspace,
            initiativeSlug: args.initiative ?? null,
            mcpRoots: roots,
            includePortfolio: args.includePortfolio !== false,
            forceRefresh: Boolean(args.forceRefresh),
            geminiDir: opts.geminiDir,
          })
          return uiOk(snapshot)
        } catch (err) {
          return uiFail(err instanceof Error ? err.message : String(err))
        }
      },
    ),
  )

  appOnlyTools.push(
    registerAppTool(
      server,
      'bmad_ui_discover_projects',
      {
        title: 'Discover Antigravity BMAD Projects',
        description: 'Force-scan Antigravity project configs and conversation metadata for local & remote GitHub BMAD v7+ workspaces.',
        inputSchema: {},
        annotations: { readOnlyHint: true, openWorldHint: false },
        _meta: { ui: { visibility: ['app'] } },
      },
      async () => {
        try {
          const roots = await refreshMcpRoots()
          const discovery = await syncDiscoveredWorkspaces(opts.dataDir, {
            force: true,
            mcpRoots: roots,
            geminiDir: opts.geminiDir,
          })
          const snapshot = await loadBoardSnapshot({
            dataDir: opts.dataDir,
            mcpRoots: roots,
            includePortfolio: true,
            geminiDir: opts.geminiDir,
          })
          return uiOk({ ...snapshot, discovery })
        } catch (err) {
          return uiFail(err instanceof Error ? err.message : String(err))
        }
      },
    ),
  )

  appOnlyTools.push(
    registerAppTool(
      server,
      'bmad_ui_scan_folder',
      {
        title: 'Scan Parent Folder for BMAD Projects',
        description: 'Scan a local parent folder (up to 3 levels deep) for BMAD v7+ projects and add them to the portfolio.',
        inputSchema: {
          folderPath: z.string(),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args) => {
        try {
          const scanResult = scanAndRegisterFolder(opts.dataDir, args.folderPath)
          const roots = await refreshMcpRoots()
          const snapshot = await loadBoardSnapshot({
            dataDir: opts.dataDir,
            workspacePath: scanResult.selected ?? undefined,
            mcpRoots: roots,
            includePortfolio: true,
            geminiDir: opts.geminiDir,
          })
          return uiOk({ ...snapshot, folderScan: scanResult })
        } catch (err) {
          return uiFail(err instanceof Error ? err.message : String(err))
        }
      },
    ),
  )

  appOnlyTools.push(
    registerAppTool(
      server,
      'bmad_ui_select_workspace',
      {
        title: 'Select BMAD Workspace',
        description: 'Switch or add/pin a local folder or remote GitHub BMAD workspace (`owner/repo`, `owner/repo@branch`, `https://github.com/owner/repo`).',
        inputSchema: {
          workspacePath: z.string(),
          pin: z.boolean().optional(),
        },
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args) => {
        try {
          const gh = parseGitHubWorkspace(args.workspacePath)
          if (gh) {
            const currentSettings = loadSettings(opts.dataDir)
            if (!currentSettings.remote?.enableGitHubProjects) {
              return uiFail('Remote GitHub projects are disabled in Settings. Enable "Remote GitHub projects" in the Settings tab to inspect GitHub repos.')
            }
            const snapshot = await loadBoardSnapshot({
              dataDir: opts.dataDir,
              workspacePath: gh.id,
              includePortfolio: true,
              forceRefresh: true,
              geminiDir: opts.geminiDir,
            })
            recordWorkspace(opts.dataDir, gh.id, {
              bmadVersion: snapshot.project?.version ?? null,
              pin: Boolean(args.pin),
            })
            updateSettings(opts.dataDir, { workspaces: { selectedWorkspace: gh.id } })
            snapshot.settings = loadSettings(opts.dataDir)
            return uiOk(snapshot)
          }

          const abs = expandUserPath(args.workspacePath)
          if (!abs) return uiFail('Please enter a workspace folder path or GitHub owner/repo.')
          if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
            return uiFail(`Directory not found: ${abs}`)
          }
          recordWorkspace(opts.dataDir, abs, { pin: Boolean(args.pin) })
          updateSettings(opts.dataDir, { workspaces: { selectedWorkspace: abs } })
          const snapshot = await loadBoardSnapshot({
            dataDir: opts.dataDir,
            workspacePath: abs,
            includePortfolio: true,
            geminiDir: opts.geminiDir,
          })
          return uiOk(snapshot)
        } catch (err) {
          return uiFail(err instanceof Error ? err.message : String(err))
        }
      },
    ),
  )

  appOnlyTools.push(
    registerAppTool(
      server,
      'bmad_ui_remove_workspace',
      {
        title: 'Remove Saved Workspace',
        description: 'Remove a workspace from the plugin saved list (never touches files on disk).',
        inputSchema: {
          workspacePath: z.string(),
        },
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args) => {
        try {
          const nextSettings = removeWorkspace(opts.dataDir, normalizeWorkspaceId(args.workspacePath))
          const snapshot = await loadBoardSnapshot({
            dataDir: opts.dataDir,
            workspacePath: nextSettings.workspaces.selectedWorkspace,
            includePortfolio: true,
            geminiDir: opts.geminiDir,
          })
          return uiOk(snapshot)
        } catch (err) {
          return uiFail(err instanceof Error ? err.message : String(err))
        }
      },
    ),
  )

  appOnlyTools.push(
    registerAppTool(
      server,
      'bmad_ui_select_initiative',
      {
        title: 'Select Initiative Locally',
        description: 'Locally select an initiative to inspect without changing BMAD config.user.toml.',
        inputSchema: {
          workspacePath: z.string().optional(),
          initiative: z.string(),
        },
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args) => {
        try {
          const roots = await refreshMcpRoots()
          const snapshot = await loadBoardSnapshot({
            dataDir: opts.dataDir,
            workspacePath: args.workspacePath ?? opts.defaultWorkspace,
            initiativeSlug: args.initiative,
            mcpRoots: roots,
            includePortfolio: true,
            geminiDir: opts.geminiDir,
          })
          return uiOk(snapshot)
        } catch (err) {
          return uiFail(err instanceof Error ? err.message : String(err))
        }
      },
    ),
  )

  appOnlyTools.push(
    registerAppTool(
      server,
      'bmad_ui_update_settings',
      {
        title: 'Update Plugin Settings',
        description: 'Persist configurable hook, remote GitHub, live-graph, and UI settings under PLUGIN_DATA.',
        inputSchema: {
          hooks: z.object({
            trackWorkspaceOnSessionStart: z.boolean().optional(),
            liveAgentTelemetry: z.boolean().optional(),
            sessionStartBanner: z.enum(['off', 'gaps-only', 'summary']).optional(),
            stopGuardrail: z.enum(['off', 'warn', 'enforce']).optional(),
            stopGuardrailChecks: z.array(z.string()).optional(),
          }).optional(),
          live: z.object({
            pollIntervalMs: z.number().min(0).max(60000).optional(),
            staleAgentTimeoutSec: z.number().min(15).max(3600).optional(),
            autoSyncModelContext: z.boolean().optional(),
          }).optional(),
          remote: z.object({
            enableGitHubProjects: z.boolean().optional(),
            autoDiscoverGitHub: z.boolean().optional(),
            cacheTtlSec: z.number().min(10).max(600).optional(),
          }).optional(),
          ui: z.object({
            defaultAskMode: z.enum(['current', 'new', 'copy']).optional(),
            showIgnoredNotes: z.boolean().optional(),
            defaultGraphFilter: z.enum(['all', 'active', 'open']).optional(),
          }).optional(),
        },
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args) => {
        try {
          const updated = updateSettings(opts.dataDir, args)
          return uiOk({ settings: updated })
        } catch (err) {
          return uiFail(err instanceof Error ? err.message : String(err))
        }
      },
    ),
  )

  appOnlyTools.push(
    registerAppTool(
      server,
      'bmad_ui_read_file_preview',
      {
        title: 'Read-Only Ticket File Preview',
        description: 'Read a BMAD markdown or TOML file inside the selected local or remote GitHub workspace for in-app preview.',
        inputSchema: {
          workspacePath: z.string().optional(),
          filePath: z.string(),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args) => {
        try {
          const settings = loadSettings(opts.dataDir)
          const ws = args.workspacePath ?? settings.workspaces.selectedWorkspace ?? opts.defaultWorkspace
          const preview = await readSafeFilePreview(ws, args.filePath, { settings })
          return uiOk(preview)
        } catch (err) {
          return uiFail(err instanceof Error ? err.message : String(err))
        }
      },
    ),
  )

  // Keep Antigravity CLI model context clean by hiding internal `bmad_ui_*`
  // tools ONLY when the client explicitly identifies as a CLI without UI
  // capabilities. Never disable app-only tools for desktop/unknown hosts whose
  // MCP client may omit the `io.modelcontextprotocol/ui` initialize extension
  // while still rendering MCP Apps iframes.
  server.server.oninitialized = () => {
    const caps = server.server.getClientCapabilities?.()
    const clientInfo = server.server.getClientVersion?.()
    const hasUi = Boolean(
      getUiCapability(caps)
      || caps?.extensions?.['com.google.antigravity/ui']
      || caps?.experimental?.['io.modelcontextprotocol/ui'],
    )
    const isExplicitCli = typeof clientInfo?.name === 'string'
      && /\b(cli|agy)\b|antigravity-cli/i.test(clientInfo.name)
    clientIsExplicitCli = !hasUi && isExplicitCli
    if (clientIsExplicitCli) {
      for (const tool of appOnlyTools) {
        tool?.disable?.()
      }
    }
  }

  return server
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  const server = createBmadServer(opts)
  const transport = new StdioServerTransport()
  await server.connect(transport)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`bmad-sprint-board MCP server error: ${err?.stack ?? err}\n`)
    process.exit(1)
  })
}
