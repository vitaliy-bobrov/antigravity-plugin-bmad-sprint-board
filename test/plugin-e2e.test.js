/**
 * End-to-end tests for:
 * - Persistent plugin settings & workspace registry
 * - Real-time Antigravity agent / subagent / swarm activity overlay & conflict warnings
 * - Bundled lifecycle hook runner (`dist/hook.mjs`) on SessionStart, PreToolUse, Stop
 * - Bundled stdio MCP server (`dist/server.mjs`) with both UI and non-UI (CLI) clients
 * - Plugin manifest, mcp_config.json, hooks.json, skills, and dist drift validation
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import {
  DEFAULT_SETTINGS,
  loadSettings,
  recordWorkspace,
  updateSettings,
} from '../src/state/settings.js'
import {
  applyHookEvent,
  computeLiveOverlay,
  recordHookEvent,
} from '../src/state/activity.js'
import { createNodeIo, scanProject, serializeProject } from '../src/core/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeFile(root, rel, content) {
  const target = path.join(root, rel)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, 'utf8')
}

function createSampleBmadWorkspace() {
  const ws = createTempDir('bmad-v7-ws-')
  writeFile(ws, '_bmad/config.toml', '[core]\noutput_folder = "{project-root}/_bmad-output"\n')
  writeFile(ws, '_bmad/custom/config.user.toml', '[core]\nactive_initiative = "vip-reservations"\n')

  writeFile(ws, '_bmad-output/initiative-vip-reservations/initiative-vip-reservations.md', `---
type: initiative
title: VIP Reservations
status: in-progress
---

## Requirements

- R1 (Product): Priority table holds for VIP tier members.
- R2 (Architecture): Idempotent reservation cancellation webhook.
- R3 (UX): Instant confirmation toast with booking reference.
`)

  writeFile(ws, '_bmad-output/initiative-vip-reservations/tickets/tickets.toml', `[[epic]]
id = 1
slug = "epic-booking-core"
title = "Booking Core"
covers = ["R1"]

[[epic]]
id = 2
slug = "epic-notifications"
title = "Notifications"
`)

  writeFile(ws, '_bmad-output/initiative-vip-reservations/tickets/epic-booking-core/epic-booking-core.md', `---
type: epic
title: Booking Core
parent: initiative-vip-reservations
status: in-progress
---
`)

  writeFile(ws, '_bmad-output/initiative-vip-reservations/tickets/epic-booking-core/tickets/tickets.toml', `[[entry]]
id = 1
type = "story"
title = "Reserve VIP slot"
covers = ["R1"]

[[entry]]
id = 2
type = "story"
title = "Cancel reservation webhook"
after = ["1.1"]
covers = ["R2"]
hitl = true

[[entry]]
id = 3
type = "bug"
title = "Fix duplicate slot lock"
after = ["1.2"]
`)

  writeFile(ws, '_bmad-output/initiative-vip-reservations/tickets/epic-booking-core/tickets/story-reserve-vip-slot.md', `---
type: story
id: 1
title: Reserve VIP slot
status: done
assignee: alice
estimate: 3
---

- [ ] [Review][Patch] Add unique constraint test
`)

  writeFile(ws, '_bmad-output/initiative-vip-reservations/tickets/epic-booking-core/tickets/story-reserve-vip-slot-plan.md', `---
type: plan
ticket: 1
status: done
---

- [ ] [Review][Patch] Add unique constraint test
`)

  writeFile(ws, '_bmad-output/initiative-vip-reservations/tickets/epic-booking-core/tickets/story-cancel-reservation-webhook.md', `---
type: story
id: 2
title: Cancel reservation webhook
status: in-progress
assignee: bob
risk: medium
---
`)

  writeFile(ws, '_bmad-output/initiative-vip-reservations/tickets/epic-booking-core/tickets/bug-fix-duplicate-slot-lock.md', `---
type: bug
id: 3
title: Fix duplicate slot lock
status: backlog
---
`)

  // Second epic intentionally unsliced (triggers E2)
  writeFile(ws, '_bmad-output/initiative-vip-reservations/tickets/epic-notifications/epic-notifications.md', `---
type: epic
title: Notifications
parent: initiative-vip-reservations
---
`)

  return ws
}

test('settings persist atomically and validate values', () => {
  const dataDir = createTempDir('bmad-data-')
  const initial = loadSettings(dataDir)
  assert.deepEqual(initial.hooks.sessionStartBanner, DEFAULT_SETTINGS.hooks.sessionStartBanner)

  const updated = updateSettings(dataDir, {
    hooks: { stopGuardrail: 'enforce', sessionStartBanner: 'summary' },
    live: { pollIntervalMs: 1000, staleAgentTimeoutSec: 90 },
    ui: { defaultAskMode: 'new' },
  })
  assert.equal(updated.hooks.stopGuardrail, 'enforce')
  assert.equal(updated.live.pollIntervalMs, 1000)
  assert.equal(updated.ui.defaultAskMode, 'new')

  const ws = createTempDir('bmad-ws-')
  recordWorkspace(dataDir, ws, { bmadVersion: 'v7', pin: true, selectIfEmpty: true })
  const reloaded = loadSettings(dataDir)
  assert.equal(reloaded.workspaces.selectedWorkspace, path.resolve(ws))
  assert.ok(reloaded.workspaces.pinned.includes(path.resolve(ws)))
})

test('live activity tracks parallel subagents, swarms, file bindings, overlaps, and unsettled deps', async () => {
  const ws = createSampleBmadWorkspace()
  const project = serializeProject(await scanProject(createNodeIo(ws)), ws)
  const init = project.initiatives[0]
  assert.equal(init.slug, 'vip-reservations')

  const t0 = 1_700_000_000_000
  let act = { updatedAt: 0, agents: {}, events: [] }

  // Primary agent opens ticket 1.2 plan file
  act = applyHookEvent(act, {
    hookEventName: 'PreToolUse',
    conversationId: 'conv-main',
    workspacePaths: [ws],
    modelName: 'gemini-4-neon',
    lastUserInput: 'Work on ticket 1.2',
    toolCall: {
      id: 't1',
      name: 'edit_file',
      args: {
        Path: path.join(ws, '_bmad-output/initiative-vip-reservations/tickets/epic-booking-core/tickets/story-cancel-reservation-webhook.md'),
      },
    },
  }, t0)

  // Primary agent launches parallel swarm workers: one ALSO touches 1.2 (overlap!), another starts 1.3 (unsettled dep 1.2!)
  act = applyHookEvent(act, {
    hookEventName: 'PreToolUse',
    conversationId: 'conv-main',
    workspacePaths: [ws],
    modelName: 'gemini-4-neon',
    toolCall: {
      id: 't2',
      name: 'swarm',
      args: {
        action: 'add',
        name: 'builder',
        brief: 'Implement BMAD stories in parallel',
        tasks: ['Finish story 1.2 webhook handler', 'Start bug 1.3 duplicate lock fix'],
      },
    },
  }, t0 + 1000)

  const overlay = computeLiveOverlay(act, init, { workspacePath: ws, staleTimeoutSec: 120, now: t0 + 2000 })
  assert.equal(overlay.activeCount, 3)
  assert.equal(overlay.parallelCount, 2)
  assert.equal(overlay.activeByTicket['1.2'].length, 2)
  assert.equal(overlay.activeByTicket['1.3'].length, 1)

  const warningKinds = overlay.warnings.map((w) => w.kind)
  assert.ok(warningKinds.includes('parallel-overlap'), 'should warn when 2 agents touch 1.2')
  assert.ok(warningKinds.includes('unsettled-dependency'), 'should warn when agent starts 1.3 while 1.2 is unsettled')

  // After stale timeout passes, active agents fade cleanly to idle
  const faded = computeLiveOverlay(act, init, { workspacePath: ws, staleTimeoutSec: 60, now: t0 + 90_000 })
  assert.equal(faded.activeCount, 0)
})

test('bundled dist/hook.mjs handles SessionStart banner, live PreToolUse, and loop-safe Stop guardrail', () => {
  const ws = createSampleBmadWorkspace()
  const dataDir = createTempDir('bmad-hook-data-')
  const hookBin = path.join(ROOT, 'dist', 'hook.mjs')

  const runHook = (payload) => {
    const out = execFileSync(process.execPath, [hookBin], {
      input: JSON.stringify(payload),
      env: { ...process.env, PLUGIN_DATA: dataDir },
      encoding: 'utf8',
    })
    return JSON.parse(out.trim())
  }

  // 1. SessionStart auto-registers workspace and emits user-only markdown banner (gaps exist: REQ R3, B3, E2)
  const startOut = runHook({
    hookEventName: 'SessionStart',
    conversationId: 'conv-hook-1',
    workspacePaths: [ws],
    modelName: 'gemini-4-neon',
  })
  assert.equal(startOut.injectSteps?.length, 1)
  assert.equal(startOut.injectSteps[0].systemMessage.systemMessage, '')
  assert.match(startOut.injectSteps[0].systemMessage.metadata.user_markdown, /BMAD Sprint Board/)

  const saved = loadSettings(dataDir)
  assert.equal(saved.workspaces.selectedWorkspace, path.resolve(ws))

  // 2. Enable Stop guardrail in enforce mode -> catches B3 once, respects continuationActive on second call
  updateSettings(dataDir, { hooks: { stopGuardrail: 'enforce', stopGuardrailChecks: ['B3'] } })

  const stopFirst = runHook({
    hookEventName: 'Stop',
    conversationId: 'conv-hook-1',
    workspacePaths: [ws],
    terminationReason: 'NO_TOOL_CALL',
    continuationActive: false,
    fullyIdle: true,
  })
  assert.equal(stopFirst.decision, 'continue')
  assert.match(stopFirst.reason, /B3/)

  const stopSecond = runHook({
    hookEventName: 'Stop',
    conversationId: 'conv-hook-1',
    workspacePaths: [ws],
    terminationReason: 'NO_TOOL_CALL',
    continuationActive: true,
    fullyIdle: true,
  })
  assert.deepEqual(stopSecond, {})
})

test('bundled dist/server.mjs serves MCP Apps to UI hosts and hides app-only tools from non-UI CLI hosts', async () => {
  const ws = createSampleBmadWorkspace()
  const dataDir = createTempDir('bmad-mcp-data-')
  const serverBin = path.join(ROOT, 'dist', 'server.mjs')

  // Seed one active agent in activity.json
  recordHookEvent(dataDir, {
    hookEventName: 'PreToolUse',
    conversationId: 'conv-live-ui',
    workspacePaths: [ws],
    modelName: 'gemini-4-neon',
    lastUserInput: 'Working on ticket 1.2',
    toolCall: { id: 'c1', name: 'read_file', args: { Path: path.join(ws, '_bmad-output/initiative-vip-reservations/tickets/epic-booking-core/tickets/story-cancel-reservation-webhook.md') } },
  })

  // --- A. UI-capable Antigravity App client ---
  const uiTransport = new StdioClientTransport({
    command: process.execPath,
    args: [serverBin, '--data-dir', dataDir, '--workspace', ws],
  })
  const uiClient = new Client(
    { name: 'antigravity-app-test', version: '2.35.0' },
    { capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } } },
  )
  await uiClient.connect(uiTransport)

  try {
    const { tools } = await uiClient.listTools()
    const toolNames = tools.map((t) => t.name)
    assert.ok(toolNames.includes('bmad_open_board'))
    assert.ok(toolNames.includes('bmad_summary'))
    assert.ok(toolNames.includes('bmad_gaps'))
    assert.ok(toolNames.includes('bmad_next'))
    assert.ok(toolNames.includes('bmad_ticket'))
    assert.ok(toolNames.includes('bmad_live_activity'))
    assert.ok(toolNames.includes('bmad_ui_poll'), 'UI host should see app-only helper tools')

    const boardTool = tools.find((t) => t.name === 'bmad_open_board')
    assert.equal(boardTool._meta.ui.resourceUri, 'ui://bmad-sprint-board/board.html')
    assert.deepEqual(
      boardTool._meta['com.google.antigravity/ui'].entrypoints.map((e) => e.type),
      ['aux_pane', 'global'],
    )

    // Verify ui:// HTML resources load cleanly
    const boardRes = await uiClient.readResource({ uri: 'ui://bmad-sprint-board/board.html' })
    assert.equal(boardRes.contents[0].mimeType, 'text/html;profile=mcp-app')
    assert.match(boardRes.contents[0].text, /BMAD Sprint Board/)

    const inlineRes = await uiClient.readResource({ uri: 'ui://bmad-sprint-board/inline-card.html' })
    assert.equal(inlineRes.contents[0].mimeType, 'text/html;profile=mcp-app')

    // Verify bmad_open_board returns structured BMAD snapshot + live agent overlay
    const openRes = await uiClient.callTool({ name: 'bmad_open_board', arguments: { workspacePath: ws } })
    assert.equal(openRes.structuredContent.project.version, 'v7')
    assert.equal(openRes.structuredContent.selectedInitiative.slug, 'vip-reservations')
    assert.equal(openRes.structuredContent.live.activeCount, 1)
    assert.equal(openRes.structuredContent.live.activeByTicket['1.2'].length, 1)

    // Verify bmad_next, bmad_gaps, bmad_ticket, bmad_ui_read_file_preview
    const nextRes = await uiClient.callTool({ name: 'bmad_next', arguments: { workspacePath: ws } })
    assert.equal(nextRes.structuredContent.next.kind, 'continue')
    assert.equal(nextRes.structuredContent.next.ticketRef, '1.2')

    const gapsRes = await uiClient.callTool({ name: 'bmad_gaps', arguments: { workspacePath: ws } })
    const gapIds = gapsRes.structuredContent.gaps.map((g) => g.id)
    assert.ok(gapIds.includes('REQ'))
    assert.ok(gapIds.includes('B3'))
    assert.ok(gapIds.includes('E2'))

    const ticketRes = await uiClient.callTool({ name: 'bmad_ticket', arguments: { workspacePath: ws, query: '1.2' } })
    assert.equal(ticketRes.structuredContent.found, true)
    assert.equal(ticketRes.structuredContent.activeAgents.length, 1)

    const previewRes = await uiClient.callTool({
      name: 'bmad_ui_read_file_preview',
      arguments: { workspacePath: ws, filePath: '_bmad/config.toml' },
    })
    assert.match(previewRes.structuredContent.content, /output_folder/)
  } finally {
    await uiClient.close()
  }

  // --- B. Non-UI Antigravity CLI client ---
  const cliTransport = new StdioClientTransport({
    command: process.execPath,
    args: [serverBin, '--data-dir', dataDir, '--workspace', ws],
  })
  const cliClient = new Client({ name: 'antigravity-cli-test', version: '1.5.0' }, { capabilities: {} })
  await cliClient.connect(cliTransport)

  try {
    const { tools } = await cliClient.listTools()
    const toolNames = tools.map((t) => t.name)
    assert.ok(toolNames.includes('bmad_open_board'))
    assert.ok(toolNames.includes('bmad_gaps'))
    assert.ok(!toolNames.includes('bmad_ui_poll'), 'Non-UI CLI client must NOT receive internal app-only tools')
    assert.ok(!toolNames.includes('bmad_ui_update_settings'))
  } finally {
    await cliClient.close()
  }
})

test('plugin manifests, hooks.json, skills, and dist/ bundles are valid and in sync', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'))
  assert.equal(manifest.name, 'bmad-sprint-board')
  assert.ok(fs.existsSync(path.join(ROOT, manifest.logo)))

  const mcpCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp_config.json'), 'utf8'))
  assert.equal(mcpCfg.mcpServers['bmad-board'].command, 'node')

  const hooksCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks.json'), 'utf8'))
  assert.ok(Array.isArray(hooksCfg['bmad-sprint-board'].SessionStart))
  assert.ok(Array.isArray(hooksCfg['bmad-sprint-board'].PreToolUse))
  assert.equal(hooksCfg['bmad-sprint-board'].PreToolUse[0].matcher, '*')
  assert.ok(Array.isArray(hooksCfg['bmad-sprint-board'].Stop))

  for (const skill of ['bmad-status', 'bmad-next', 'bmad-triage']) {
    const p = path.join(ROOT, 'skills', skill, 'SKILL.md')
    assert.ok(fs.existsSync(p), `missing skill ${skill}`)
    const txt = fs.readFileSync(p, 'utf8')
    assert.match(txt, /^---\nname:/m)
  }

  assert.ok(fs.existsSync(path.join(ROOT, 'agents', 'bmad-auditor.md')))

  // Verify dist/ has not drifted from src/
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs'), '--check'], { stdio: 'pipe' })
})

test('renderLiveGraphSvg renders ticket DAG, parallel swarm nodes, and animated live edges', async () => {
  const { renderLiveGraphSvg } = await import('../src/ui/graph.js')
  const ws = createSampleBmadWorkspace()
  const project = serializeProject(await scanProject(createNodeIo(ws)), ws)
  const init = project.initiatives[0]

  const t0 = 1_700_000_000_000
  let act = applyHookEvent({ updatedAt: 0, agents: {}, events: [] }, {
    hookEventName: 'PreToolUse',
    conversationId: 'conv-1',
    workspacePaths: [ws],
    modelName: 'gemini-4-neon',
    lastUserInput: 'Work on ticket 1.2',
    toolCall: { id: 'a1', name: 'edit_file', args: { Path: path.join(ws, '_bmad-output/initiative-vip-reservations/tickets/epic-booking-core/tickets/story-cancel-reservation-webhook.md') } },
  }, t0)
  act = applyHookEvent(act, {
    hookEventName: 'PreToolUse',
    conversationId: 'conv-1',
    workspacePaths: [ws],
    modelName: 'gemini-4-neon',
    toolCall: {
      id: 'a2',
      name: 'swarm',
      args: { action: 'add', name: 'worker', brief: 'Parallel build', tasks: ['Ticket 1.2 webhook', 'Ticket 1.3 lock'] },
    },
  }, t0 + 500)

  const live = computeLiveOverlay(act, init, { workspacePath: ws, staleTimeoutSec: 120, now: t0 + 1000 })
  const svg = renderLiveGraphSvg({ initiative: init, live, filter: 'all', zoom: 1 })
  assert.match(svg, /<svg[^>]+class="graph-svg"/)
  assert.match(svg, /data-ticket-ref="1\.1"/)
  assert.match(svg, /data-ticket-ref="1\.2"/)
  assert.match(svg, /data-ticket-ref="1\.3"/)
  assert.match(svg, /graph-edge-live/)
  assert.match(svg, /2 LIVE/)
  assert.match(svg, /SWARM/)
})

