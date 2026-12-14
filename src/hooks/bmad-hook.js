#!/usr/bin/env node
/**
 * Antigravity lifecycle hook runner for BMAD Sprint Board.
 *
 * Reads camelCase protojson hook input from stdin and emits strictly valid
 * camelCase protojson on stdout. Always fails open (exits 0 with `{}`) on any
 * error so it can never disrupt an Antigravity conversation.
 *
 * Responsibilities (all configurable via `${PLUGIN_DATA}/settings.json`):
 * - SessionStart: auto-discover BMAD workspaces, record session start, and
 *   optionally render a zero-token `metadata.user_markdown` BMAD status banner.
 * - PreInvocation / PreToolUse / PostToolUse / PostInvocation: update live
 *   agent/subagent/swarm telemetry in `${PLUGIN_DATA}/activity.json`.
 * - Stop: settle agent telemetry and optionally run BMAD store contradiction
 *   guardrails (guarded by `continuationActive` so it never loops).
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createNodeIo, scanProject, serializeProject } from '../core/index.js'
import { expandUserPath, loadSettings, recordWorkspace, resolveDataDir } from '../state/settings.js'
import { recordHookEvent } from '../state/activity.js'

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text)
}

function primaryWorkspace(payload) {
  if (Array.isArray(payload.workspacePaths) && payload.workspacePaths.length > 0) {
    return expandUserPath(payload.workspacePaths[0]) || null
  }
  if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
    return expandUserPath(payload.cwd) || null
  }
  return null
}

function resolveRememberedInitiative(settings, ws) {
  if (!ws) return null
  const map = settings?.workspaces?.selectedInitiativeByWorkspace
  if (!map || typeof map !== 'object') return null
  if (map[ws]) return map[ws]
  try {
    const realWs = fs.realpathSync(ws)
    if (map[realWs]) return map[realWs]
    for (const [key, slug] of Object.entries(map)) {
      try {
        if (fs.realpathSync(key) === realWs) return slug
      } catch {
        // Ignore stale path
      }
    }
  } catch {
    // Ignore realpath failure
  }
  return null
}

function formatBannerMarkdown(project) {
  const init = project.initiatives.find((i) => i.slug === project.selectedInitiative) ?? project.initiatives[0]
  if (!init) return null
  const parts = [
    `**BMAD Sprint Board** · \`${init.slug}\``,
    `${init.counts.settled}/${init.counts.tickets} settled`,
  ]
  if (init.health.unfinished > 0) parts.push(`**${init.health.unfinished} unfinished**`)
  if (init.health.contradictions > 0) parts.push(`**${init.health.contradictions} does not add up**`)
  if (init.next) parts.push(`Next: ${init.next.label}`)
  return parts.join(' · ')
}

export async function handleHookPayload(payload, dataDir = resolveDataDir()) {
  const eventName = String(payload?.hookEventName ?? '')
  const settings = loadSettings(dataDir)
  const ws = primaryWorkspace(payload ?? {})

  // Record live agent telemetry across all hook events when enabled
  if (settings.hooks.liveAgentTelemetry) {
    recordHookEvent(dataDir, payload)
  }

  if (eventName === 'SessionStart') {
    let project = null
    if (ws && (settings.hooks.trackWorkspaceOnSessionStart || settings.hooks.sessionStartBanner !== 'off')) {
      try {
        const io = createNodeIo(ws)
        const scan = await scanProject(io)
        if (settings.hooks.trackWorkspaceOnSessionStart && scan.version !== 'none') {
          recordWorkspace(dataDir, ws, { bmadVersion: scan.version, selectIfEmpty: true })
        }
        if (scan.version === 'v7') {
          const rememberedSlug = resolveRememberedInitiative(settings, ws)
          project = serializeProject(scan, ws, rememberedSlug)
        }
      } catch {
        // Non-BMAD or unreadable folder: stay silent
      }
    }

    if (project && settings.hooks.sessionStartBanner !== 'off') {
      const init = project.initiatives.find((i) => i.slug === project.selectedInitiative) ?? project.initiatives[0]
      const hasIssues = init && (init.health.unfinished > 0 || init.health.contradictions > 0)
      if (settings.hooks.sessionStartBanner === 'summary' || hasIssues) {
        const md = formatBannerMarkdown(project)
        if (md) {
          return {
            injectSteps: [
              {
                systemMessage: {
                  systemMessage: '',
                  metadata: {
                    user_markdown: md,
                  },
                },
              },
            ],
          }
        }
      }
    }
    return {}
  }

  if (eventName === 'Stop') {
    const mode = settings.hooks.stopGuardrail
    if (
      mode !== 'off'
      && ws
      && payload?.terminationReason === 'NO_TOOL_CALL'
      && payload?.continuationActive !== true
    ) {
      try {
        const io = createNodeIo(ws)
        const scan = await scanProject(io)
        if (scan.version === 'v7') {
          const rememberedSlug = resolveRememberedInitiative(settings, ws)
          const project = serializeProject(scan, ws, rememberedSlug)
          const init = project.initiatives.find((i) => i.slug === project.selectedInitiative) ?? project.initiatives[0]
          const checkSet = new Set(settings.hooks.stopGuardrailChecks)
          const hits = (init?.gaps ?? []).filter((g) => checkSet.has(g.id))
          if (hits.length > 0 && mode === 'enforce') {
            const summary = hits.map((g) => `[${g.id}] ${g.title}: ${g.evidence}`).join('; ')
            return {
              decision: 'continue',
              reason: `BMAD Sprint Board guardrail (${init.slug}) detected store issue(s) before finishing: ${summary}. Please verify or reconcile the ticket store before stopping.`,
            }
          }
        }
      } catch {
        // Fail open
      }
    }
    return {}
  }

  return {}
}

// Execute when invoked directly as a hook command
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  handleHookPayload(await readStdin().catch(() => ({})))
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result ?? {})}\n`)
    })
    .catch(() => {
      process.stdout.write('{}\n')
    })
}
