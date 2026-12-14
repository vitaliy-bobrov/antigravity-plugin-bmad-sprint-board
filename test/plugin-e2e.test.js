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
  expandUserPath,
  loadSettings,
  recordWorkspace,
  resolveDataDir,
  updateSettings,
} from '../src/state/settings.js'
import {
  applyHookEvent,
  computeLiveOverlay,
  recordHookEvent,
} from '../src/state/activity.js'
import {
  discoverAntigravityWorkspaces,
  scanDirectoryForBmad,
} from '../src/server/discovery.js'
import {
  computeNextStepLiveContext,
  createGitHubIo,
  createNodeIo,
  parseGitHubWorkspace,
  scanProject,
  serializeProject,
} from '../src/core/index.js'
import { readSafeFilePreview } from '../src/server/workspace.js'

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
  assert.equal(mcpCfg.mcpServers.bmad.command, 'node')

  const hooksCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks.json'), 'utf8'))
  assert.ok(Array.isArray(hooksCfg['bmad-sprint-board'].SessionStart))
  assert.ok(Array.isArray(hooksCfg['bmad-sprint-board'].PreToolUse))
  assert.equal(hooksCfg['bmad-sprint-board'].PreToolUse[0].matcher, '*')
  assert.ok(Array.isArray(hooksCfg['bmad-sprint-board'].Stop))

  for (const skill of ['bmad-board', 'bmad-status', 'bmad-next', 'bmad-triage']) {
    const p = path.join(ROOT, 'skills', skill, 'SKILL.md')
    assert.ok(fs.existsSync(p), `missing skill ${skill}`)
    const txt = fs.readFileSync(p, 'utf8')
    assert.match(txt, /^---\nname:/m)
  }

  assert.ok(fs.existsSync(path.join(ROOT, 'agents', 'bmad-auditor.md')))

  // Verify strict Antigravity v1 plugin validation (0 errors, 0 warnings)
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'validate-plugin.mjs'), '--strict'], { stdio: 'pipe' })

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

test('expandUserPath and resolveDataDir handle ~, quotes, file:// URIs, and unexpanded ${PLUGIN_DATA}', () => {
  assert.equal(expandUserPath('~'), os.homedir())
  assert.equal(expandUserPath('~/projects/demo'), path.resolve(path.join(os.homedir(), 'projects/demo')))
  assert.equal(expandUserPath('  "~/projects/demo"  '), path.resolve(path.join(os.homedir(), 'projects/demo')))
  assert.equal(expandUserPath("'~/projects/demo'"), path.resolve(path.join(os.homedir(), 'projects/demo')))
  assert.equal(expandUserPath('file:///tmp/bmad-test'), path.resolve('/tmp/bmad-test'))

  const expectedDefault = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'bmad-sprint-board')
  const prevEnv = process.env.PLUGIN_DATA
  try {
    delete process.env.PLUGIN_DATA
    assert.equal(resolveDataDir('${PLUGIN_DATA}'), expectedDefault)
    assert.equal(resolveDataDir(''), expectedDefault)
    process.env.PLUGIN_DATA = '${PLUGIN_DATA}'
    assert.equal(resolveDataDir(null), expectedDefault)
  } finally {
    if (prevEnv === undefined) delete process.env.PLUGIN_DATA
    else process.env.PLUGIN_DATA = prevEnv
  }
})

test('discoverAntigravityWorkspaces and scanDirectoryForBmad find BMAD v7 projects from configs, storage.json, and subfolders', async () => {
  const wsFromProjects = createSampleBmadWorkspace()
  const wsFromStorage = createSampleBmadWorkspace()
  const fakeGemini = createTempDir('bmad-fake-gemini-')
  const fakeAppSupport = createTempDir('bmad-fake-app-')

  // 1. Registered in ~/.gemini/config/projects/*.json
  writeFile(fakeGemini, 'config/projects/vip.json', JSON.stringify({
    name: 'VIP Project',
    workspaceUri: `file://${wsFromProjects}`,
  }))

  // 2. Opened in Antigravity Desktop storage.json (as an object key under profileAssociations.workspaces)
  writeFile(fakeAppSupport, 'User/globalStorage/storage.json', JSON.stringify({
    profileAssociations: {
      workspaces: {
        [`file://${wsFromStorage}`]: '__default__profile__',
      },
    },
  }))

  const discovered = await discoverAntigravityWorkspaces({
    geminiDir: fakeGemini,
    appSupportDirs: [fakeAppSupport],
  })
  const discoveredPaths = discovered.map((d) => d.path)
  assert.ok(discoveredPaths.includes(path.resolve(wsFromProjects)), 'should discover from config/projects/*.json')
  assert.ok(discoveredPaths.includes(path.resolve(wsFromStorage)), 'should discover from storage.json keys')
  assert.ok(discovered.every((d) => d.bmadVersion === 'v7'))

  // 3. Bounded parent folder scanner finds nested BMAD v7 repos
  const parentDir = createTempDir('bmad-parent-scan-')
  writeFile(parentDir, 'repo-a/_bmad/config.toml', '[core]\noutput_folder = "{project-root}/_bmad-output"\n')
  writeFile(parentDir, 'group/repo-b/_bmad/config.toml', '[core]\noutput_folder = "{project-root}/_bmad-output"\n')
  writeFile(parentDir, 'non-bmad/README.md', '# hello\n')

  const scanned = scanDirectoryForBmad(parentDir)
  assert.equal(scanned.length, 2)
  assert.deepEqual(scanned.map((s) => s.name).sort(), ['repo-a', 'repo-b'])
})

test('bundled dist/server.mjs auto-discovers projects on empty open, keeps UI tools enabled for desktop hosts, and returns clear errors', async () => {
  const ws = createSampleBmadWorkspace()
  const parentDir = createTempDir('bmad-scan-root-')
  writeFile(parentDir, 'nested-app/_bmad/config.toml', '[core]\noutput_folder = "{project-root}/_bmad-output"\n')

  const fakeGemini = createTempDir('bmad-server-gemini-')
  writeFile(fakeGemini, 'config/projects/auto.json', JSON.stringify({
    workspacePath: ws,
  }))

  const dataDir = createTempDir('bmad-server-discover-data-')
  const serverBin = path.join(ROOT, 'dist', 'server.mjs')

  // Simulate Antigravity Desktop host that omits `io.modelcontextprotocol/ui` in initialize
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverBin, '--data-dir', dataDir, '--gemini-dir', fakeGemini],
  })
  const desktopClient = new Client(
    { name: 'antigravity-desktop', version: '2.38.0' },
    { capabilities: {} },
  )
  await desktopClient.connect(transport)

  try {
    const { tools } = await desktopClient.listTools()
    const names = tools.map((t) => t.name)
    assert.ok(names.includes('bmad_ui_select_workspace'), 'Desktop host must keep bmad_ui_select_workspace enabled')
    assert.ok(names.includes('bmad_ui_discover_projects'))
    assert.ok(names.includes('bmad_ui_scan_folder'))

    // 1. Manual launch (`{}`) auto-discovers the BMAD v7 project immediately
    const openEmpty = await desktopClient.callTool({ name: 'bmad_open_board', arguments: {} })
    assert.equal(openEmpty.structuredContent.project.version, 'v7')
    assert.equal(openEmpty.structuredContent.project.workspacePath, path.resolve(ws))

    // 2. bmad_ui_discover_projects returns JSON in BOTH structuredContent and content[0].text
    const discRes = await desktopClient.callTool({ name: 'bmad_ui_discover_projects', arguments: {} })
    assert.equal(discRes.isError, undefined)
    assert.equal(discRes.structuredContent.discovery.discoveredCount, 1)
    assert.equal(JSON.parse(discRes.content[0].text).discovery.discoveredCount, 1)

    // 3. bmad_ui_scan_folder finds nested BMAD v7 repos
    const scanRes = await desktopClient.callTool({
      name: 'bmad_ui_scan_folder',
      arguments: { folderPath: `"${parentDir}"` },
    })
    assert.equal(scanRes.isError, undefined)
    assert.equal(scanRes.structuredContent.folderScan.found.length, 1)
    assert.equal(scanRes.structuredContent.folderScan.found[0].name, 'nested-app')

    // 4. bmad_ui_select_workspace with invalid path returns structured isError with clear text
    const badRes = await desktopClient.callTool({
      name: 'bmad_ui_select_workspace',
      arguments: { workspacePath: '/nonexistent/bmad/path/xyz-123' },
    })
    assert.equal(badRes.isError, true)
    assert.match(badRes.content[0].text, /Directory not found/)

    // 5. Disabling remote.enableGitHubProjects blocks remote GitHub selection with a clear error
    const updRes = await desktopClient.callTool({
      name: 'bmad_ui_update_settings',
      arguments: { remote: { enableGitHubProjects: false } },
    })
    assert.equal(updRes.structuredContent.settings.remote.enableGitHubProjects, false)

    const disabledGhRes = await desktopClient.callTool({
      name: 'bmad_ui_select_workspace',
      arguments: { workspacePath: 'acme/remote-bmad' },
    })
    assert.equal(disabledGhRes.isError, true)
    assert.match(disabledGhRes.content[0].text, /Remote GitHub projects are disabled/)
  } finally {
    await desktopClient.close()
  }
})

test('parseGitHubWorkspace parses remote formats and rejects local paths', () => {
  assert.equal(parseGitHubWorkspace('acme/bmad-app')?.id, 'github:acme/bmad-app')
  assert.equal(parseGitHubWorkspace('acme/bmad-app@dev')?.id, 'github:acme/bmad-app@dev')
  assert.equal(parseGitHubWorkspace('github:acme/bmad-app@main')?.id, 'github:acme/bmad-app@main')
  assert.equal(parseGitHubWorkspace('https://github.com/acme/bmad-app/tree/feat/ui')?.id, 'github:acme/bmad-app@feat/ui')
  assert.equal(parseGitHubWorkspace('git@github.com:acme/bmad-app.git')?.id, 'github:acme/bmad-app')

  assert.equal(parseGitHubWorkspace('/Users/vitaliy/projects/app'), null)
  assert.equal(parseGitHubWorkspace('~/projects/app'), null)
  assert.equal(parseGitHubWorkspace('./relative/app'), null)
  assert.equal(parseGitHubWorkspace('file:///Users/vitaliy/app'), null)
})

test('remote GitHub IO adapter scans BMAD v7 via REST fallback (no gh), discovers GitHub projects, and previews remote files', async () => {
  const remoteFiles = {
    '_bmad/config.toml': '[core]\noutput_folder = "{project-root}/_bmad-output"\n',
    '_bmad-output/initiative-cloud-sync/initiative-cloud-sync.md': '---\ntype: initiative\ntitle: Cloud Sync\nstatus: in-progress\n---\n\n## Requirements\n\n- R1 (Product): Remote board sync.\n',
    '_bmad-output/initiative-cloud-sync/tickets/tickets.toml': '[[epic]]\nid = 1\nslug = "epic-remote"\ntitle = "Remote Adapter"\ncovers = ["R1"]\n',
    '_bmad-output/initiative-cloud-sync/tickets/epic-remote/epic-remote.md': '---\ntype: epic\ntitle: Remote Adapter\nparent: initiative-cloud-sync\nstatus: in-progress\n---\n',
    '_bmad-output/initiative-cloud-sync/tickets/epic-remote/tickets/tickets.toml': '[[entry]]\nid = 1\ntype = "story"\ntitle = "Read GitHub tree"\ncovers = ["R1"]\n',
    '_bmad-output/initiative-cloud-sync/tickets/epic-remote/tickets/story-read-github-tree.md': '---\ntype: story\nid: 1\ntitle: Read GitHub tree\nstatus: in-progress\n---\n',
  }

  const treeEntries = Object.keys(remoteFiles).map((p, idx) => ({
    path: p,
    type: 'blob',
    sha: `sha-${idx}`,
    size: remoteFiles[p].length,
  }))

  // Mock fetch simulating public REST + raw.githubusercontent.com without gh CLI
  const mockFetch = async (url) => {
    const u = String(url)
    if (u.endsWith('/repos/acme/cloud-bmad')) {
      return { ok: true, status: 200, json: async () => ({ default_branch: 'main' }) }
    }
    if (u.includes('/git/trees/main?recursive=1')) {
      return { ok: true, status: 200, json: async () => ({ tree: treeEntries }) }
    }
    if (u.startsWith('https://raw.githubusercontent.com/acme/cloud-bmad/main/')) {
      const rel = decodeURIComponent(u.slice('https://raw.githubusercontent.com/acme/cloud-bmad/main/'.length))
      if (rel in remoteFiles) {
        return { ok: true, status: 200, text: async () => remoteFiles[rel] }
      }
    }
    return { ok: false, status: 404, json: async () => ({ message: 'Not Found' }), text: async () => 'Not Found' }
  }

  // 1. Scan remote GitHub repo via createGitHubIo
  const io = await createGitHubIo('acme/cloud-bmad', {
    transport: 'public-rest',
    fetchImpl: mockFetch,
    forceRefresh: true,
  })
  const scan = await scanProject(io)
  const proj = serializeProject(scan, io.rootDir)
  assert.equal(proj.version, 'v7')
  assert.equal(proj.workspaceKind, 'github')
  assert.equal(proj.workspacePath, 'github:acme/cloud-bmad')
  assert.equal(proj.initiatives[0].slug, 'cloud-sync')
  assert.equal(proj.initiatives[0].counts.tickets, 1)

  // 2. Remote read-only file preview works cleanly
  const preview = await readSafeFilePreview('github:acme/cloud-bmad', '_bmad/config.toml', {
    githubOptions: { transport: 'public-rest', fetchImpl: mockFetch },
  })
  assert.match(preview.content, /output_folder/)
  assert.equal(preview.fileUri, null)
  assert.match(preview.webUrl, /https:\/\/github\.com\/acme\/cloud-bmad\/blob\/main\/_bmad\/config\.toml/)

  // 3. Auto-discovery finds `{ type: "github/repo", resource: "acme/cloud-bmad" }` in Antigravity project configs
  const fakeGemini = createTempDir('bmad-gh-discover-')
  writeFile(fakeGemini, 'config/projects/remote-cloud.json', JSON.stringify({
    name: 'Cloud BMAD',
    resources: [{ type: 'github/repo', resource: 'acme/cloud-bmad' }],
  }))
  const found = await discoverAntigravityWorkspaces({
    geminiDir: fakeGemini,
    includeGitHub: true,
    githubProbeOptions: { transport: 'public-rest', fetchImpl: mockFetch },
  })
  assert.equal(found.length, 1)
  assert.equal(found[0].kind, 'github')
  assert.equal(found[0].path, 'github:acme/cloud-bmad')
  assert.equal(found[0].bmadVersion, 'v7')
})

test('discoverAntigravityWorkspaces merges single-query GitHub GraphQL viewer BMAD v7 repos', async () => {
  const fakeGemini = createTempDir('bmad-graphql-discover-')
  const prevTok = process.env.GITHUB_TOKEN
  process.env.GITHUB_TOKEN = 'test-token-placeholder'

  const mockGraphqlFetch = async (url, init) => {
    assert.equal(url, 'https://api.github.com/graphql')
    assert.equal(init.method, 'POST')
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          viewer: {
            repositories: {
              nodes: [
                {
                  nameWithOwner: 'vitaliy-bobrov/remote-agent-app',
                  isArchived: false,
                  defaultBranchRef: { name: 'main' },
                  bmadConfig: { text: '[core]\noutput_folder = "{project-root}/_bmad-output"\n' },
                },
                {
                  nameWithOwner: 'vitaliy-bobrov/archived-bmad',
                  isArchived: true,
                  defaultBranchRef: { name: 'main' },
                  bmadConfig: { text: '[core]\noutput_folder = "{project-root}/_bmad-output"\n' },
                },
                {
                  nameWithOwner: 'vitaliy-bobrov/plain-repo',
                  isArchived: false,
                  defaultBranchRef: { name: 'main' },
                  bmadConfig: null,
                },
              ],
            },
          },
        },
      }),
    }
  }

  try {
    const found = await discoverAntigravityWorkspaces({
      geminiDir: fakeGemini,
      includeGitHub: true,
      discoverViewer: true,
      force: true,
      githubProbeOptions: { transport: 'env-token', fetchImpl: mockGraphqlFetch },
    })
    assert.equal(found.length, 1)
    assert.equal(found[0].path, 'github:vitaliy-bobrov/remote-agent-app')
    assert.equal(found[0].kind, 'github')
    assert.equal(found[0].bmadVersion, 'v7')
  } finally {
    if (prevTok === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = prevTok
  }
})

test('loadBoardSnapshot loads local BMAD projects immediately while remote GitHub discovery runs in background', async () => {
  const { loadBoardSnapshot } = await import('../src/server/workspace.js')
  const localWs = createSampleBmadWorkspace()
  const dataDir = createTempDir('bmad-fast-local-data-')
  const fakeGemini = createTempDir('bmad-fast-local-gemini-')

  writeFile(fakeGemini, 'config/projects/local.json', JSON.stringify({
    name: 'Local App',
    workspacePath: localWs,
  }))
  writeFile(fakeGemini, 'config/projects/remote.json', JSON.stringify({
    name: 'Remote App',
    resources: [{ type: 'github/repo', resource: 'acme/very-long-remote-bmad-repository-name' }],
  }))

  let releaseRemote
  const remoteGate = new Promise((resolve) => { releaseRemote = resolve })

  const slowRemoteFetch = async (url) => {
    await remoteGate
    const u = String(url)
    if (u.endsWith('/repos/acme/very-long-remote-bmad-repository-name')) {
      return { ok: true, status: 200, json: async () => ({ default_branch: 'main' }) }
    }
    if (u.includes('/git/trees/main?recursive=1')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tree: [{ path: '_bmad/config.toml', type: 'blob', sha: 'sha-1', size: 50 }],
        }),
      }
    }
    if (u.includes('raw.githubusercontent.com/acme/very-long-remote-bmad-repository-name/main/_bmad/config.toml')) {
      return { ok: true, status: 200, text: async () => '[core]\noutput_folder = "{project-root}/_bmad-output"\n' }
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' }
  }

  // 1. Initial load MUST return immediately with local project without waiting for slowRemoteFetch!
  const t0 = Date.now()
  const snap1 = await loadBoardSnapshot({
    dataDir,
    geminiDir: fakeGemini,
    includePortfolio: true,
    githubOptions: { transport: 'public-rest', fetchImpl: slowRemoteFetch },
  })
  const elapsedMs = Date.now() - t0
  assert.equal(snap1.project.version, 'v7')
  assert.equal(snap1.project.workspacePath, path.resolve(localWs))
  assert.equal(snap1.remoteDiscovery.running, true, 'remote discovery should be running asynchronously in background')
  assert.ok(elapsedMs < 2000, `local-first load should return immediately (took ${elapsedMs}ms)`)

  // 2. Release background remote discovery and verify the remote repo is registered automatically
  releaseRemote()
  let snap2 = null
  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 25))
    snap2 = await loadBoardSnapshot({
      dataDir,
      geminiDir: fakeGemini,
      includePortfolio: true,
      githubOptions: { transport: 'public-rest', fetchImpl: slowRemoteFetch },
    })
    if (!snap2.remoteDiscovery.running) break
  }
  assert.equal(snap2.remoteDiscovery.running, false)
  const remoteEntry = snap2.portfolio.find((p) => p.path === 'github:acme/very-long-remote-bmad-repository-name')
  assert.ok(remoteEntry, 'background remote discovery should register GitHub BMAD repo in portfolio')
  assert.equal(remoteEntry.kind, 'github')
  assert.equal(remoteEntry.remoteStatsDeferred, true, 'non-selected remote repo should not block load with full tree scan')
})

test('loadBoardSnapshot with deferRemoteScan returns immediately for cold remote GitHub repo and hydrates on follow-up poll', async () => {
  const { loadBoardSnapshot } = await import('../src/server/workspace.js')
  const dataDir = createTempDir('bmad-defer-remote-data-')
  const fakeGemini = createTempDir('bmad-defer-remote-gemini-')
  const repoId = 'github:acme/cold-remote-sprint-board'
  recordWorkspace(dataDir, repoId, { bmadVersion: 'v7', selectIfEmpty: true })

  let releaseRemote
  const remoteGate = new Promise((resolve) => { releaseRemote = resolve })
  const remoteFiles = {
    '_bmad/config.toml': '[core]\noutput_folder = "{project-root}/_bmad-output"\n',
    '_bmad-output/initiative-fast-open/initiative-fast-open.md': '---\ntype: initiative\ntitle: Fast Open\nstatus: in-progress\n---\n',
    '_bmad-output/initiative-fast-open/tickets/tickets.toml': '[[epic]]\nid = 1\nslug = "epic-shell"\ntitle = "Shell"\n',
    '_bmad-output/initiative-fast-open/tickets/epic-shell/epic-shell.md': '---\ntype: epic\ntitle: Shell\nparent: initiative-fast-open\n---\n',
  }
  const tree = Object.keys(remoteFiles).map((p, i) => ({ path: p, type: 'blob', sha: `s${i}`, size: remoteFiles[p].length }))

  let treeFetches = 0
  const slowFetch = async (url) => {
    await remoteGate
    const u = String(url)
    if (u.endsWith('/repos/acme/cold-remote-sprint-board')) {
      return { ok: true, status: 200, json: async () => ({ default_branch: 'main' }) }
    }
    if (u.includes('/git/trees/main?recursive=1')) {
      treeFetches += 1
      return { ok: true, status: 200, json: async () => ({ tree }) }
    }
    if (u.startsWith('https://raw.githubusercontent.com/acme/cold-remote-sprint-board/main/')) {
      const rel = decodeURIComponent(u.slice('https://raw.githubusercontent.com/acme/cold-remote-sprint-board/main/'.length))
      if (rel in remoteFiles) return { ok: true, status: 200, text: async () => remoteFiles[rel] }
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' }
  }

  // 1. Initial bmad_open_board call (deferRemoteScan: true) MUST return immediately with remoteLoading: true!
  const t0 = Date.now()
  const snap1 = await loadBoardSnapshot({
    dataDir,
    geminiDir: fakeGemini,
    includePortfolio: true,
    deferRemoteScan: true,
    githubOptions: { transport: 'public-rest', fetchImpl: slowFetch },
  })
  assert.ok(Date.now() - t0 < 500, 'deferRemoteScan should return immediately without blocking on GitHub network')
  assert.equal(snap1.remoteLoading, true)
  assert.equal(snap1.project.workspacePath, repoId)

  // 2. Follow-up poll joins the already-in-flight scan and returns the hydrated remote project
  const pollPromise = loadBoardSnapshot({
    dataDir,
    workspacePath: repoId,
    geminiDir: fakeGemini,
    includePortfolio: true,
    deferRemoteScan: false,
    githubOptions: { transport: 'public-rest', fetchImpl: slowFetch },
  })
  releaseRemote()
  const snap2 = await pollPromise
  assert.equal(snap2.remoteLoading, false)
  assert.equal(snap2.project.version, 'v7')
  assert.equal(snap2.selectedInitiative.slug, 'fast-open')
  assert.equal(treeFetches, 1, 'should deduplicate in-flight GitHub tree fetch between warm scan and follow-up poll')
})

test('SessionStart hook posts banner for the selected initiative (not alphabetically first) and handles initiative- prefix in active_initiative', async () => {
  const { handleHookPayload } = await import('../src/hooks/bmad-hook.js')
  const ws = createTempDir('bmad-multi-init-')
  const dataDir = createTempDir('bmad-multi-init-data-')

  writeFile(ws, '_bmad/config.toml', '[core]\noutput_folder = "{project-root}/_bmad-output"\n')
  writeFile(ws, '_bmad/custom/config.user.toml', '[core]\nactive_initiative = "initiative-beta-payments"\n')

  // First alphabetically: alpha-legacy
  writeFile(ws, '_bmad-output/initiative-alpha-legacy/initiative-alpha-legacy.md', '---\ntype: initiative\ntitle: Alpha Legacy\nstatus: in-progress\n---\n\n## Requirements\n\n- R1 (Product): Legacy req\n')
  // Second alphabetically: beta-payments (BMAD active with `initiative-` prefix)
  writeFile(ws, '_bmad-output/initiative-beta-payments/initiative-beta-payments.md', '---\ntype: initiative\ntitle: Beta Payments\nstatus: in-progress\n---\n\n## Requirements\n\n- R1 (Product): Beta req\n')
  // Third alphabetically: gamma-search (user-selected in board settings)
  writeFile(ws, '_bmad-output/initiative-gamma-search/initiative-gamma-search.md', '---\ntype: initiative\ntitle: Gamma Search\nstatus: in-progress\n---\n\n## Requirements\n\n- R1 (Product): Gamma req\n')

  updateSettings(dataDir, { hooks: { sessionStartBanner: 'summary' } })

  // 1. Without a local override, SessionStart uses BMAD's active_initiative (`initiative-beta-payments` -> `beta-payments`)
  const outActive = await handleHookPayload({
    hookEventName: 'SessionStart',
    conversationId: 'conv-init-1',
    workspacePaths: [ws],
  }, dataDir)
  assert.match(outActive.injectSteps[0].systemMessage.metadata.user_markdown, /`beta-payments`/)

  // 2. When user selects `gamma-search` in the board, SessionStart MUST report `gamma-search` (not `alpha-legacy` or `beta-payments`)
  updateSettings(dataDir, {
    workspaces: {
      selectedWorkspace: ws,
      selectedInitiativeByWorkspace: { [ws]: 'gamma-search' },
    },
  })
  const outSelected = await handleHookPayload({
    hookEventName: 'SessionStart',
    conversationId: 'conv-init-2',
    workspacePaths: [ws],
  }, dataDir)
  assert.match(outSelected.injectSteps[0].systemMessage.metadata.user_markdown, /`gamma-search`/)
})

test('live agents and recent actions strictly isolate per selected project (no leaks to other local or remote GitHub projects)', async () => {
  const { loadBoardSnapshot } = await import('../src/server/workspace.js')
  const wsA = createSampleBmadWorkspace()
  const wsB = createSampleBmadWorkspace()
  const dataDir = createTempDir('bmad-iso-data-')
  const fakeGemini = createTempDir('bmad-iso-gemini-')
  const t0 = Date.now()

  // Record active agent in Project A AND a workspace-less chat with no workspacePaths/cwd
  recordHookEvent(dataDir, {
    hookEventName: 'PreToolUse',
    conversationId: 'conv-proj-a',
    workspacePaths: [wsA],
    modelName: 'gemini-4-neon',
    lastUserInput: 'Working on Project A story 1.2',
    toolCall: { id: 'tA', name: 'edit_file', args: { Path: path.join(wsA, 'src/a.js') } },
  }, t0)

  recordHookEvent(dataDir, {
    hookEventName: 'PreToolUse',
    conversationId: 'conv-no-ws',
    modelName: 'gemini-4-neon',
    lastUserInput: 'General chat with no workspace',
    toolCall: { id: 'tN', name: 'search_web', args: { query: 'hello' } },
  }, t0 + 100)

  // 1. Selecting Project A shows ONLY Project A's agent and event (not the workspace-less chat)
  const snapA = await loadBoardSnapshot({ dataDir, workspacePath: wsA, geminiDir: fakeGemini, includePortfolio: false })
  assert.equal(snapA.live.activeCount, 1)
  assert.equal(snapA.live.agents.length, 1)
  assert.equal(snapA.live.agents[0].conversationId, 'conv-proj-a')
  assert.equal(snapA.live.events.length, 1)
  assert.equal(snapA.live.events[0].agentId, 'conv-proj-a')

  // 2. Selecting Project B (another local project) MUST show 0 agents and 0 events
  const snapB = await loadBoardSnapshot({ dataDir, workspacePath: wsB, geminiDir: fakeGemini, includePortfolio: false })
  assert.equal(snapB.live.activeCount, 0)
  assert.equal(snapB.live.agents.length, 0)
  assert.equal(snapB.live.events.length, 0)

  // 3. Selecting a remote GitHub project MUST show 0 local agents and 0 local events
  const mockFetch = async (url) => {
    const u = String(url)
    if (u.endsWith('/repos/acme/remote-iso')) {
      return { ok: true, status: 200, json: async () => ({ default_branch: 'main' }) }
    }
    if (u.includes('/git/trees/main?recursive=1')) {
      return { ok: true, status: 200, json: async () => ({ tree: [{ path: '_bmad/config.toml', type: 'blob', sha: '1', size: 48 }] }) }
    }
    if (u.endsWith('/_bmad/config.toml')) {
      return { ok: true, status: 200, text: async () => '[core]\noutput_folder = "{project-root}/_bmad-output"\n' }
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' }
  }

  const snapRemote = await loadBoardSnapshot({
    dataDir,
    workspacePath: 'github:acme/remote-iso',
    geminiDir: fakeGemini,
    includePortfolio: false,
    githubOptions: { transport: 'public-rest', fetchImpl: mockFetch },
  })
  assert.equal(snapRemote.project.workspaceKind, 'github')
  assert.equal(snapRemote.live.activeCount, 0)
  assert.equal(snapRemote.live.agents.length, 0)
  assert.equal(snapRemote.live.events.length, 0)
})

test('computeNextStepLiveContext and bmad_next report adjacentActiveAgents, nextUncontested, and excludeActive', async () => {
  const ws = createTempDir('bmad-next-ctx-')
  const dataDir = createTempDir('bmad-next-data-')
  writeFile(ws, '_bmad/config.toml', '[core]\noutput_folder = "{project-root}/_bmad-output"\n')
  writeFile(ws, '_bmad-output/initiative-alpha/initiative-alpha.md', '---\ntype: initiative\ntitle: Alpha\nstatus: in-progress\n---\n')
  writeFile(ws, '_bmad-output/initiative-alpha/tickets/tickets.toml', '[[epic]]\nid = 1\nslug = "epic-core"\ntitle = "Core"\n')
  writeFile(ws, '_bmad-output/initiative-alpha/tickets/epic-core/epic-core.md', '---\ntype: epic\ntitle: Core\nstatus: in-progress\n---\n')
  writeFile(
    ws,
    '_bmad-output/initiative-alpha/tickets/epic-core/tickets/tickets.toml',
    [
      '[[entry]]',
      'id = 1',
      'type = "story"',
      'title = "Base schema"',
      '',
      '[[entry]]',
      'id = 2',
      'type = "story"',
      'title = "Auth handler"',
      'after = ["1.1"]',
      '',
      '[[entry]]',
      'id = 3',
      'type = "story"',
      'title = "Downstream consumer"',
      'after = ["1.2"]',
      '',
      '[[entry]]',
      'id = 4',
      'type = "story"',
      'title = "Independent billing story"',
      'after = ["1.1"]',
      '',
    ].join('\n'),
  )
  writeFile(ws, '_bmad-output/initiative-alpha/tickets/epic-core/tickets/story-base-schema.md', '---\ntype: story\nid: 1\nstatus: done\n---\n')
  writeFile(ws, '_bmad-output/initiative-alpha/tickets/epic-core/tickets/story-auth-handler.md', '---\ntype: story\nid: 2\nstatus: in-progress\n---\n')
  writeFile(ws, '_bmad-output/initiative-alpha/tickets/epic-core/tickets/story-downstream-consumer.md', '---\ntype: story\nid: 3\nstatus: ready-for-dev\n---\n')
  writeFile(ws, '_bmad-output/initiative-alpha/tickets/epic-core/tickets/story-independent-billing-story.md', '---\ntype: story\nid: 4\nstatus: ready-for-dev\n---\n')

  const ticketsDir = path.join(ws, '_bmad-output', 'initiative-alpha', 'tickets', 'epic-core', 'tickets')
  const now = Date.now()
  recordHookEvent(dataDir, {
    event: 'PreToolUse',
    conversationId: 'conv-primary',
    workspacePaths: [ws],
    toolName: 'replace_file_content',
    toolInput: { TargetFile: path.join(ticketsDir, 'story-auth-handler.md') },
    lastUserInput: 'Working on ticket 1.2',
  }, now)
  recordHookEvent(dataDir, {
    event: 'PreToolUse',
    conversationId: 'conv-upstream',
    workspacePaths: [ws],
    toolName: 'view_file',
    toolInput: { AbsolutePath: path.join(ticketsDir, 'story-base-schema.md') },
    lastUserInput: 'Double checking ticket 1.1 schema',
  }, now)
  recordHookEvent(dataDir, {
    event: 'PreToolUse',
    conversationId: 'conv-downstream',
    workspacePaths: [ws],
    toolName: 'replace_file_content',
    toolInput: { TargetFile: path.join(ticketsDir, 'story-downstream-consumer.md') },
    lastUserInput: 'Preparing ticket 1.3',
  }, now)

  // Unit check via computeNextStepLiveContext
  const scan = await scanProject(createNodeIo(ws))
  const serialized = serializeProject(scan, ws)
  const init = serialized.initiatives[0]
  const ctx = computeNextStepLiveContext(init, {
    '1.1': [{ id: 'conv-upstream', name: 'Upstream Agent' }],
    '1.2': [{ id: 'conv-primary', name: 'Primary Agent' }],
    '1.3': [{ id: 'conv-downstream', name: 'Downstream Agent' }],
  })
  assert.equal(ctx.next.ticketRef, '1.2')
  assert.equal(ctx.activeAgentsOnNext.length, 1)
  assert.equal(ctx.nextUncontested.ticketRef, '1.4')
  assert.deepEqual(
    ctx.adjacentActiveAgents.map((a) => `${a.ticketRef}:${a.relation}`),
    ['1.1:upstream', '1.3:downstream'],
  )

  const ctxExcluded = computeNextStepLiveContext(init, {
    '1.1': [{ id: 'conv-upstream', name: 'Upstream Agent' }],
    '1.2': [{ id: 'conv-primary', name: 'Primary Agent' }],
    '1.3': [{ id: 'conv-downstream', name: 'Downstream Agent' }],
  }, { excludeActive: true })
  assert.equal(ctxExcluded.next.ticketRef, '1.4')
  assert.equal(ctxExcluded.activeAgentsOnNext.length, 0)
  assert.deepEqual(
    ctxExcluded.adjacentActiveAgents.map((a) => `${a.ticketRef}:${a.relation}`),
    ['1.1:upstream'],
  )

  // End-to-end check via bundled dist/server.mjs bmad_next tool
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'dist', 'server.mjs')],
    env: {
      ...process.env,
      PLUGIN_DATA: dataDir,
      BMAD_BOARD_WORKSPACE: ws,
    },
  })
  const client = new Client({ name: 'test-next-ctx', version: '1.0.0' })
  try {
    await client.connect(transport)
    const res = await client.callTool({
      name: 'bmad_next',
      arguments: { workspacePath: ws },
    })
    assert.equal(res.structuredContent.next.ticketRef, '1.2')
    assert.equal(res.structuredContent.activeAgentsOnNext.length, 1)
    assert.equal(res.structuredContent.nextUncontested.ticketRef, '1.4')
    assert.deepEqual(
      res.structuredContent.adjacentActiveAgents.map((a) => `${a.ticketRef}:${a.relation}`),
      ['1.1:upstream', '1.3:downstream'],
    )
    assert.match(res.content[0].text, /Next uncontested step: Start 1\.4/)
    assert.match(res.content[0].text, /Active agents on adjacent dependencies:/)

    const resUncontested = await client.callTool({
      name: 'bmad_next',
      arguments: { workspacePath: ws, excludeActive: true },
    })
    assert.equal(resUncontested.structuredContent.next.ticketRef, '1.4')
    assert.equal(resUncontested.structuredContent.activeAgentsOnNext.length, 0)
  } finally {
    await client.close()
  }
})

test('all plugin skills ship balanced bmad-eval trigger suites under evals/<skill>/triggers.json', () => {
  for (const skill of ['bmad-board', 'bmad-status', 'bmad-next', 'bmad-triage']) {
    const filePath = path.join(ROOT, 'evals', skill, 'triggers.json')
    assert.ok(fs.existsSync(filePath), `missing ${filePath}`)
    const cases = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    assert.ok(Array.isArray(cases), `${skill} triggers.json must be a JSON array`)
    const positives = cases.filter((c) => c && typeof c.query === 'string' && c.query.trim() && c.should_trigger === true)
    const negatives = cases.filter((c) => c && typeof c.query === 'string' && c.query.trim() && c.should_trigger === false)
    assert.ok(positives.length >= 8, `${skill} needs at least 8 positive trigger queries`)
    assert.ok(negatives.length >= 8, `${skill} needs at least 8 negative near-miss trigger queries`)
    assert.equal(positives.length + negatives.length, cases.length, `${skill} contains malformed trigger entries`)
  }
})







