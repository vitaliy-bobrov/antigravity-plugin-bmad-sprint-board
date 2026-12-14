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
 * - Zero-token app-only UI helper tools (`visibility: ["app"]`, automatically
 *   disabled for non-UI CLI clients that don't advertise `io.modelcontextprotocol/ui`).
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
import { formatTextReport } from '../core/index.js'
import {
  loadSettings,
  recordWorkspace,
  removeWorkspace,
  resolveDataDir,
  updateSettings,
} from '../state/settings.js'
import { loadBoardSnapshot, readSafeFilePreview } from './workspace.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const BOARD_UI_URI = 'ui://bmad-sprint-board/board.html'
export const INLINE_UI_URI = 'ui://bmad-sprint-board/inline-card.html'

export function parseCliArgs(argv) {
  let dataDir = null
  let uiDir = null
  let defaultWorkspace = null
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
    }
  }
  return {
    dataDir: resolveDataDir(dataDir),
    uiDir,
    defaultWorkspace,
  }
}

function readBundledHtml(filename, explicitUiDir) {
  const candidates = [
    explicitUiDir ? path.resolve(explicitUiDir, filename) : null,
    path.resolve(__dirname, filename),
    path.resolve(__dirname, '../dist', filename),
    path.resolve(__dirname, '../../dist', filename),
  ].filter(Boolean)

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return fs.readFileSync(candidate, 'utf8')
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
  if (ticket.untickedReviewPatches > 0) lines.push(`Unticked [Review][Patch] items: ${ticket.untickedReviewPatches}`)
  if (ticket.leafFile?.path) lines.push(`Leaf file: ${ticket.leafFile.path}`)
  if (ticket.planFile?.path) lines.push(`Plan file: ${ticket.planFile.path}`)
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
  }

  const server = new McpServer({
    name: 'bmad-sprint-board',
    version: '1.0.0',
  })

  let cachedRoots = []

  async function refreshMcpRoots() {
    try {
      const caps = server.server.getClientCapabilities?.()
      if (!caps?.roots) return cachedRoots
      const res = await server.server.listRoots?.()
      if (Array.isArray(res?.roots)) {
        cachedRoots = res.roots
          .map((r) => r.uri)
          .filter((u) => typeof u === 'string' && u.startsWith('file://'))
          .map((u) => decodeURIComponent(new URL(u).pathname))
      }
    } catch {
      // Ignore if client doesn't implement roots/list
    }
    return cachedRoots
  }

  // Register UI resources (default-deny CSP — zero external network origins needed!)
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
        workspacePath: z.string().optional().describe('Absolute path to a BMAD v7+ project workspace. Optional: auto-resolves active workspace.'),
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
      })
      return {
        content: [{ type: 'text', text: formatTextReport(snapshot.project, args.initiative ?? null) }],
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
      description: 'Return the single deterministic next step for the active BMAD v7 initiative (following tickets.py order: continue open in-progress/review -> start ready ticket whose `after` deps are settled -> slice unsliced epic).',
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
      })
      const init = snapshot.selectedInitiative
      const next = init?.next ?? null
      const activeOnNext = next?.ticketRef ? (snapshot.live.activeByTicket[next.ticketRef] ?? []) : []
      const text = !init
        ? formatTextReport(snapshot.project)
        : next
          ? `NEXT (${init.slug}): ${next.label}\nPrompt: ${next.prompt}`
            + (activeOnNext.length > 0 ? `\nCurrently worked on by: ${activeOnNext.map((a) => a.name).join(', ')}` : '')
          : `No next action remaining in ${init.slug} (${init.counts.settled}/${init.counts.tickets} tickets settled).`
      return {
        content: [{ type: 'text', text }],
        structuredContent: {
          workspacePath: snapshot.project.workspacePath,
          initiative: init?.slug ?? null,
          next,
          activeAgentsOnNext: activeOnNext,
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
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args = {}) => {
        const roots = await refreshMcpRoots()
        const snapshot = await loadBoardSnapshot({
          dataDir: opts.dataDir,
          workspacePath: args.workspacePath ?? opts.defaultWorkspace,
          initiativeSlug: args.initiative ?? null,
          mcpRoots: roots,
          includePortfolio: args.includePortfolio !== false,
        })
        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: snapshot,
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
        description: 'Switch or add/pin a BMAD project workspace in the UI.',
        inputSchema: {
          workspacePath: z.string(),
          pin: z.boolean().optional(),
        },
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args) => {
        const abs = path.resolve(args.workspacePath.trim())
        if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
          throw new Error(`Directory not found: ${abs}`)
        }
        recordWorkspace(opts.dataDir, abs, { pin: Boolean(args.pin) })
        updateSettings(opts.dataDir, { workspaces: { selectedWorkspace: abs } })
        const snapshot = await loadBoardSnapshot({
          dataDir: opts.dataDir,
          workspacePath: abs,
          includePortfolio: true,
        })
        return {
          content: [{ type: 'text', text: `Switched workspace to ${abs}` }],
          structuredContent: snapshot,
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
        const nextSettings = removeWorkspace(opts.dataDir, args.workspacePath)
        const snapshot = await loadBoardSnapshot({
          dataDir: opts.dataDir,
          workspacePath: nextSettings.workspaces.selectedWorkspace,
          includePortfolio: true,
        })
        return {
          content: [{ type: 'text', text: 'Removed workspace from saved list.' }],
          structuredContent: snapshot,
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
        const roots = await refreshMcpRoots()
        const snapshot = await loadBoardSnapshot({
          dataDir: opts.dataDir,
          workspacePath: args.workspacePath ?? opts.defaultWorkspace,
          initiativeSlug: args.initiative,
          mcpRoots: roots,
          includePortfolio: true,
        })
        return {
          content: [{ type: 'text', text: `Selected initiative ${args.initiative}` }],
          structuredContent: snapshot,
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
        description: 'Persist configurable hook, live-graph, and UI settings under PLUGIN_DATA.',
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
          ui: z.object({
            defaultAskMode: z.enum(['current', 'new', 'copy']).optional(),
            showIgnoredNotes: z.boolean().optional(),
            defaultGraphFilter: z.enum(['all', 'active', 'open']).optional(),
          }).optional(),
        },
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args) => {
        const updated = updateSettings(opts.dataDir, args)
        return {
          content: [{ type: 'text', text: 'Settings saved.' }],
          structuredContent: { settings: updated },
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
        description: 'Read a BMAD markdown or TOML file inside the selected workspace for in-app preview.',
        inputSchema: {
          workspacePath: z.string().optional(),
          filePath: z.string(),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args) => {
        const settings = loadSettings(opts.dataDir)
        const ws = args.workspacePath ?? settings.workspaces.selectedWorkspace ?? opts.defaultWorkspace
        const preview = await readSafeFilePreview(ws, args.filePath)
        return {
          content: [{ type: 'text', text: preview.content }],
          structuredContent: preview,
        }
      },
    ),
  )

  // Keep CLI/non-UI model context clean by hiding app-only tools when client
  // does not advertise io.modelcontextprotocol/ui support.
  server.server.oninitialized = () => {
    const caps = server.server.getClientCapabilities?.()
    const hasUi = Boolean(getUiCapability(caps))
    if (!hasUi) {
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
