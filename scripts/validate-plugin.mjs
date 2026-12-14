#!/usr/bin/env node
/**
 * Antigravity Plugin Validator (mirrors `agy plugin validate [--strict] [--json]`).
 *
 * Validates a plugin directory against:
 * - Official Antigravity plugin manifest JSON Schema:
 *     https://antigravity.google/schemas/v1/plugin.json
 * - Component & pre-publish rules from:
 *     https://antigravity.google/docs/build-plugins.md
 *     https://antigravity.google/docs/mcp-apps.md
 *     https://antigravity.google/docs/hooks.md
 *     https://antigravity.google/docs/subagents.md
 *
 * Usage:
 *   node scripts/validate-plugin.mjs [pluginDir] [--strict] [--json]
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_PLUGIN_DIR = path.resolve(__dirname, '..')

const ALLOWED_MANIFEST_KEYS = new Set([
  '$schema',
  'name',
  'displayName',
  'display_name',
  'description',
  'version',
  'disabled',
  'logo',
  'suggestedPrompts',
  'suggested_prompts',
  'skills',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'extensions',
  'source',
  'sourcePath',
  'source_path',
])

const DEPRECATED_MANIFEST_KEYS = new Set(['source', 'sourcePath', 'source_path'])
const FORBIDDEN_BRAND_PREFIX = /^(antigravity|gemini|claude|cursor)\b/i
const KEBAB_CASE_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/
const NAME_SCHEMA_RE = /^[a-zA-Z0-9_-]+$/
const LOGO_RELATIVE_RE = /^(?![A-Za-z][A-Za-z0-9+.-]*:)(?!\/)\S.*\.([Pp][Nn][Gg]|[Ss][Vv][Gg]|[Jj][Pp][Ee]?[Gg]|[Ww][Ee][Bb][Pp])$/
const LOGO_GOOGLE_URL_RE = /^https:\/\/([A-Za-z0-9-]+\.)*(google\.com|gstatic\.com|googleusercontent\.com)(:[0-9]+)?([/?#].*)?$/

const FLAT_HOOK_EVENTS = new Set(['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop'])
const MATCHER_HOOK_EVENTS = new Set(['PreToolUse', 'PostToolUse'])
const ALL_HOOK_EVENTS = new Set([...FLAT_HOOK_EVENTS, ...MATCHER_HOOK_EVENTS])

const IGNORED_OTHER_TOOL_FILES = [
  '.mcp.json',
  'mcp.json',
  'AGENTS.md',
  'GEMINI.md',
  'hooks/hooks.json',
  'commands',
]

const MAX_HTML_BYTES = 10 * 1024 * 1024 // 10 MiB MCP App limit

function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return null
  const raw = match[1]
  const fields = {}
  const lines = raw.split(/\r?\n/)
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim() || line.trim().startsWith('#')) {
      i += 1
      continue
    }
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!kv) {
      i += 1
      continue
    }
    const key = kv[1]
    let val = kv[2].trim()
    if (val === '>' || val === '>-' || val === '|' || val === '|-') {
      const folded = val.startsWith('>')
      const blockLines = []
      i += 1
      while (i < lines.length && (/^\s+/.test(lines[i]) || lines[i].trim() === '')) {
        blockLines.push(lines[i].trim())
        i += 1
      }
      val = blockLines.filter(Boolean).join(folded ? ' ' : '\n')
      fields[key] = val
      continue
    }
    if (val === '') {
      const list = []
      i += 1
      while (i < lines.length && /^\s+-\s+/.test(lines[i])) {
        list.push(lines[i].replace(/^\s+-\s+/, '').trim())
        i += 1
      }
      fields[key] = list.length > 0 ? list : ''
      continue
    }
    if (val === 'true') fields[key] = true
    else if (val === 'false') fields[key] = false
    else fields[key] = val.replace(/^["']|["']$/g, '')
    i += 1
  }
  return fields
}

export async function validatePlugin(pluginDir = DEFAULT_PLUGIN_DIR, { checkMcpServer = true } = {}) {
  const root = path.resolve(pluginDir)
  const findings = []
  const add = (severity, file, rule, message) => {
    findings.push({ severity, file, rule, message })
  }

  // 1. Locate manifest (`.antigravity-plugin/plugin.json` takes precedence over `plugin.json`)
  const nestedManifest = path.join(root, '.antigravity-plugin', 'plugin.json')
  const rootManifest = path.join(root, 'plugin.json')
  let manifestRel = null
  if (fs.existsSync(nestedManifest)) {
    manifestRel = '.antigravity-plugin/plugin.json'
    if (fs.existsSync(rootManifest)) {
      add('warning', 'plugin.json', 'shadowed-manifest', 'Root plugin.json is shadowed by .antigravity-plugin/plugin.json.')
    }
  } else if (fs.existsSync(rootManifest)) {
    manifestRel = 'plugin.json'
  } else {
    add('error', 'plugin.json', 'missing-manifest', 'Missing plugin.json at plugin root (or .antigravity-plugin/plugin.json).')
  }

  // Check ignored/other-tool files that trigger warnings in `agy plugin validate --strict`
  for (const rel of IGNORED_OTHER_TOOL_FILES) {
    if (fs.existsSync(path.join(root, rel))) {
      add('warning', rel, 'ignored-other-tool-file', `"${rel}" is ignored by native Antigravity plugins.`)
    }
  }

  // 2. Validate plugin.json against https://antigravity.google/schemas/v1/plugin.json
  let manifest = null
  if (manifestRel) {
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(root, manifestRel), 'utf8'))
    } catch (err) {
      add('error', manifestRel, 'invalid-json', `Failed to parse JSON: ${err.message}`)
    }
  }

  if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
    for (const key of Object.keys(manifest)) {
      if (!ALLOWED_MANIFEST_KEYS.has(key)) {
        add('error', manifestRel, 'additionalProperties', `Unrecognized manifest key "${key}" is not allowed by https://antigravity.google/schemas/v1/plugin.json.`)
      } else if (DEPRECATED_MANIFEST_KEYS.has(key)) {
        add('warning', manifestRel, 'deprecated-key', `Manifest key "${key}" is deprecated and should not be set manually.`)
      }
    }

    // name (required, kebab-case for --strict & Marketplace)
    if (typeof manifest.name !== 'string' || !manifest.name.trim()) {
      add('error', manifestRel, 'required-name', 'Manifest must define a non-empty string "name".')
    } else {
      if (!NAME_SCHEMA_RE.test(manifest.name)) {
        add('error', manifestRel, 'name-pattern', `Manifest "name" ("${manifest.name}") must match ${NAME_SCHEMA_RE}.`)
      } else if (!KEBAB_CASE_RE.test(manifest.name)) {
        add('warning', manifestRel, 'name-kebab-case', `Manifest "name" ("${manifest.name}") should be lowercase kebab-case (${KEBAB_CASE_RE}).`)
      }
      if (FORBIDDEN_BRAND_PREFIX.test(manifest.name)) {
        add('warning', manifestRel, 'name-branding', `Manifest "name" ("${manifest.name}") must not lead with Antigravity/Gemini/Claude/Cursor.`)
      }
    }

    // displayName
    const displayName = manifest.displayName ?? manifest.display_name
    if (typeof displayName !== 'string' || !displayName.trim()) {
      add('warning', manifestRel, 'missing-displayName', 'Recommended Marketplace field "displayName" is missing.')
    } else {
      if (FORBIDDEN_BRAND_PREFIX.test(displayName)) {
        add('warning', manifestRel, 'displayName-branding', `"displayName" ("${displayName}") should not lead with Antigravity/Gemini/Claude/Cursor.`)
      }
      if (/\b(plugin|mcp)\s*$/i.test(displayName)) {
        add('warning', manifestRel, 'displayName-suffix', `"displayName" ("${displayName}") should omit trailing "Plugin" or "MCP" suffixes.`)
      }
    }

    // version
    if (typeof manifest.version !== 'string' || !manifest.version.trim()) {
      add('warning', manifestRel, 'missing-version', 'Recommended field "version" is missing.')
    } else if (!/^\d+\.\d+\.\d+([-.+].+)?$/.test(manifest.version)) {
      add('warning', manifestRel, 'version-semver', `"version" ("${manifest.version}") should use SemVer (MAJOR.MINOR.PATCH).`)
    }

    // description
    if (typeof manifest.description !== 'string' || !manifest.description.trim()) {
      add('warning', manifestRel, 'missing-description', 'Recommended field "description" is missing.')
    } else if (manifest.description.length > 180) {
      add('warning', manifestRel, 'description-length', `"description" is ${manifest.description.length} chars; docs recommend 120–160 characters for Marketplace listings.`)
    }

    // logo
    if (manifest.logo !== undefined) {
      if (typeof manifest.logo !== 'string') {
        add('error', manifestRel, 'logo-type', '"logo" must be a string.')
      } else if (!LOGO_RELATIVE_RE.test(manifest.logo) && !LOGO_GOOGLE_URL_RE.test(manifest.logo)) {
        add('error', manifestRel, 'logo-pattern', `"logo" ("${manifest.logo}") must be a relative path to an image (.svg/.png/.jpg/.jpeg/.webp) or an allowed Google HTTPS URL.`)
      } else if (!manifest.logo.startsWith('https://')) {
        const logoAbs = path.join(root, manifest.logo)
        if (!fs.existsSync(logoAbs)) {
          add('error', manifestRel, 'logo-missing', `Bundled logo file "${manifest.logo}" does not exist.`)
        } else if (manifest.logo.toLowerCase().endsWith('.svg')) {
          const svg = fs.readFileSync(logoAbs, 'utf8')
          const wMatch = svg.match(/\bwidth="(\d+(?:\.\d+)?)"/)
          const hMatch = svg.match(/\bheight="(\d+(?:\.\d+)?)"/)
          const w = wMatch ? Number(wMatch[1]) : 0
          const h = hMatch ? Number(hMatch[1]) : 0
          if (w && h && w !== h) {
            add('warning', manifest.logo, 'logo-aspect', `SVG logo should be 1:1 square (found ${w}x${h}).`)
          }
          if ((w && w < 128) || (h && h < 128)) {
            add('warning', manifest.logo, 'logo-size', `SVG logo dimensions (${w}x${h}) are below the recommended >= 128x128px Marketplace size.`)
          }
        }
      }
    } else {
      add('note', manifestRel, 'missing-logo', 'No "logo" specified; Antigravity will show a generic icon.')
    }

    // suggestedPrompts (maxItems: 3)
    const prompts = manifest.suggestedPrompts ?? manifest.suggested_prompts
    if (prompts !== undefined) {
      if (!Array.isArray(prompts)) {
        add('error', manifestRel, 'suggestedPrompts-type', '"suggestedPrompts" must be an array of strings.')
      } else {
        if (prompts.length > 3) {
          add('error', manifestRel, 'suggestedPrompts-maxItems', `"suggestedPrompts" has ${prompts.length} items; schema allows at most 3 (maxItems: 3).`)
        }
        prompts.forEach((p, idx) => {
          if (typeof p !== 'string' || !/\S/.test(p)) {
            add('error', manifestRel, 'suggestedPrompts-item', `suggestedPrompts[${idx}] must be a non-empty string.`)
          }
        })
      }
    }

    // skills (extra folders only; omit default `skills/`)
    if (manifest.skills !== undefined) {
      const skillPaths = typeof manifest.skills === 'string'
        ? [manifest.skills]
        : Array.isArray(manifest.skills)
          ? manifest.skills
          : null
      if (!skillPaths) {
        add('error', manifestRel, 'skills-type', '"skills" must be a string or array of strings.')
      } else {
        for (const sp of skillPaths) {
          if (typeof sp !== 'string' || !/\S/.test(sp)) {
            add('error', manifestRel, 'skills-item', '"skills" entries must be non-empty strings.')
            continue
          }
          const normalized = sp.replace(/^\.\//, '').replace(/\/+$/, '')
          if (normalized === 'skills') {
            add('warning', manifestRel, 'skills-redundant-default', 'Omit "skills": ["./skills"] when using the default skills/ directory (Antigravity loads skills/ automatically).')
          }
          if (!fs.existsSync(path.join(root, sp))) {
            add('error', manifestRel, 'skills-path-missing', `Skill folder "${sp}" does not exist.`)
          }
        }
      }
    }

    // author
    if (manifest.author !== undefined) {
      if (typeof manifest.author === 'object' && manifest.author !== null && !Array.isArray(manifest.author)) {
        for (const ak of Object.keys(manifest.author)) {
          if (!['name', 'email', 'url'].includes(ak)) {
            add('error', manifestRel, 'author-additionalProperties', `Unrecognized key "author.${ak}" in manifest.`)
          }
        }
        if (manifest.author.url && !/^https:\/\//.test(manifest.author.url)) {
          add('warning', manifestRel, 'author-url-https', '"author.url" should use https://.')
        }
      } else if (typeof manifest.author !== 'string') {
        add('error', manifestRel, 'author-type', '"author" must be a string or { name, email, url } object.')
      }
    }

    // homepage & repository URLs
    for (const urlKey of ['homepage', 'repository']) {
      if (manifest[urlKey] !== undefined) {
        if (typeof manifest[urlKey] !== 'string') {
          add('error', manifestRel, `${urlKey}-type`, `"${urlKey}" must be a string.`)
        } else if (!/^https:\/\//.test(manifest[urlKey])) {
          add('warning', manifestRel, `${urlKey}-https`, `"${urlKey}" should use https://.`)
        }
      }
    }

    // keywords
    if (manifest.keywords !== undefined) {
      if (!Array.isArray(manifest.keywords) || manifest.keywords.some((k) => typeof k !== 'string')) {
        add('error', manifestRel, 'keywords-type', '"keywords" must be an array of strings.')
      }
    }

    // disabled
    if (manifest.disabled !== undefined && typeof manifest.disabled !== 'boolean') {
      add('error', manifestRel, 'disabled-type', '"disabled" must be a boolean.')
    }
  } else if (manifest !== null) {
    add('error', manifestRel, 'manifest-object', 'Manifest root must be a JSON object.')
  }

  // 3. Validate mcp_config.json
  const mcpConfigPath = path.join(root, 'mcp_config.json')
  let mcpConfig = null
  if (fs.existsSync(mcpConfigPath)) {
    try {
      mcpConfig = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'))
    } catch (err) {
      add('error', 'mcp_config.json', 'invalid-json', `Failed to parse JSON: ${err.message}`)
    }
    if (mcpConfig) {
      if ('variables' in mcpConfig) {
        add('error', 'mcp_config.json', 'root-variables', '"variables" must be declared inside mcpServers.<server>.variables, not at root.')
      }
      if (!mcpConfig.mcpServers || typeof mcpConfig.mcpServers !== 'object') {
        add('error', 'mcp_config.json', 'missing-mcpServers', 'mcp_config.json must define an "mcpServers" object.')
      } else {
        for (const [serverKey, cfg] of Object.entries(mcpConfig.mcpServers)) {
          if (!cfg || typeof cfg !== 'object') {
            add('error', 'mcp_config.json', 'server-object', `mcpServers.${serverKey} must be an object.`)
            continue
          }
          if (manifest?.name) {
            const prefix = `mcp_${manifest.name}_${serverKey}_`
            const remaining = 64 - prefix.length
            if (prefix.length > 32) {
              add('warning', 'mcp_config.json', 'mcp-tool-prefix-length', `Server "${serverKey}": tools with names longer than ${remaining} characters won't load because prefix "${prefix}" is ${prefix.length} chars (max tool name 64). Shorten the plugin or server name.`)
            }
          }
          const isStdio = typeof cfg.command === 'string'
          const isHttp = typeof cfg.url === 'string' || typeof cfg.serverUrl === 'string'
          if (!isStdio && !isHttp) {
            add('error', 'mcp_config.json', 'server-transport', `mcpServers.${serverKey} must declare either "command" (stdio) or "url"/"serverUrl" (HTTP).`)
          }
          if (cfg.env && typeof cfg.env === 'object') {
            if ('PLUGIN_ROOT' in cfg.env || 'PLUGIN_DATA' in cfg.env) {
              add('warning', 'mcp_config.json', 'duplicate-plugin-env', `mcpServers.${serverKey}.env should not duplicate PLUGIN_ROOT or PLUGIN_DATA (Antigravity sets them automatically).`)
            }
          }
          if (cfg.oauth?.clientSecret) {
            add('error', 'mcp_config.json', 'plaintext-client-secret', `mcpServers.${serverKey}.oauth must never contain a plaintext clientSecret.`)
          }
          if (Array.isArray(cfg.args)) {
            for (const arg of cfg.args) {
              if (typeof arg === 'string' && arg.startsWith('${PLUGIN_ROOT}/')) {
                const target = path.join(root, arg.slice('${PLUGIN_ROOT}/'.length))
                if (!fs.existsSync(target)) {
                  add('error', 'mcp_config.json', 'missing-entrypoint', `Referenced script "${arg}" does not exist at ${target}.`)
                }
              }
            }
          }
        }
      }
    }
  }

  // 4. Validate hooks.json
  const hooksPath = path.join(root, 'hooks.json')
  if (fs.existsSync(hooksPath)) {
    let hooksCfg = null
    try {
      hooksCfg = JSON.parse(fs.readFileSync(hooksPath, 'utf8'))
    } catch (err) {
      add('error', 'hooks.json', 'invalid-json', `Failed to parse JSON: ${err.message}`)
    }
    if (hooksCfg && typeof hooksCfg === 'object' && !Array.isArray(hooksCfg)) {
      for (const [groupName, group] of Object.entries(hooksCfg)) {
        if (ALL_HOOK_EVENTS.has(groupName)) {
          add('error', 'hooks.json', 'hooks-missing-group-wrapper', `Top-level event "${groupName}" must be wrapped inside a named hook group object.`)
          continue
        }
        if (!group || typeof group !== 'object' || Array.isArray(group)) {
          add('error', 'hooks.json', 'hooks-group-object', `Hook group "${groupName}" must be an object.`)
          continue
        }
        for (const [eventName, entries] of Object.entries(group)) {
          if (eventName === 'enabled') continue
          if (!ALL_HOOK_EVENTS.has(eventName)) {
            add('warning', 'hooks.json', 'hooks-unknown-event', `Unrecognized hook event "${groupName}.${eventName}".`)
            continue
          }
          if (!Array.isArray(entries)) {
            add('error', 'hooks.json', 'hooks-event-array', `"${groupName}.${eventName}" must be an array.`)
            continue
          }
          const validateHandler = (handler, loc) => {
            if (!handler || typeof handler !== 'object') {
              add('error', 'hooks.json', 'hooks-handler-object', `${loc} must be a handler object.`)
              return
            }
            if (handler.type !== undefined && handler.type !== 'command') {
              add('error', 'hooks.json', 'hooks-handler-type', `${loc}.type must be "command" (got "${handler.type}").`)
            }
            if (typeof handler.command !== 'string' || !handler.command.trim()) {
              add('error', 'hooks.json', 'hooks-handler-command', `${loc}.command must be a non-empty string.`)
              return
            }
            if (handler.command.includes('${PLUGIN_ROOT}')) {
              add('warning', 'hooks.json', 'hooks-plugin-root-var', `${loc}.command uses \${PLUGIN_ROOT}; hooks run with cwd=<plugin-root> and should use relative paths (e.g. ./dist/hook.mjs).`)
            }
            // Check local ./script references exist
            const relMatch = handler.command.match(/(?:^|\s)(\.\/[^\s"']+)/)
            if (relMatch) {
              const scriptAbs = path.join(root, relMatch[1])
              if (!fs.existsSync(scriptAbs)) {
                add('error', 'hooks.json', 'hooks-missing-script', `${loc}.command references missing file "${relMatch[1]}".`)
              }
            }
            if (handler.timeout !== undefined && (!Number.isInteger(handler.timeout) || handler.timeout <= 0)) {
              add('error', 'hooks.json', 'hooks-timeout', `${loc}.timeout must be a positive integer.`)
            }
          }

          if (FLAT_HOOK_EVENTS.has(eventName)) {
            entries.forEach((h, idx) => {
              if (h && typeof h === 'object' && ('matcher' in h || 'hooks' in h)) {
                add('error', 'hooks.json', 'hooks-flat-array', `"${groupName}.${eventName}[${idx}]" must be a flat handler object (not a { matcher, hooks } wrapper).`)
              } else {
                validateHandler(h, `${groupName}.${eventName}[${idx}]`)
              }
            })
          } else if (MATCHER_HOOK_EVENTS.has(eventName)) {
            entries.forEach((rule, idx) => {
              const loc = `${groupName}.${eventName}[${idx}]`
              if (!rule || typeof rule !== 'object' || !Array.isArray(rule.hooks)) {
                add('error', 'hooks.json', 'hooks-matcher-group', `${loc} must be a { matcher, hooks: [...] } object.`)
                return
              }
              if (rule.matcher !== undefined && typeof rule.matcher !== 'string') {
                add('error', 'hooks.json', 'hooks-matcher-string', `${loc}.matcher must be a string.`)
              } else if (rule.matcher && rule.matcher !== '*') {
                try {
                  new RegExp(rule.matcher)
                } catch (err) {
                  add('error', 'hooks.json', 'hooks-matcher-regex', `${loc}.matcher ("${rule.matcher}") is not a valid regex: ${err.message}`)
                }
              }
              rule.hooks.forEach((h, hIdx) => validateHandler(h, `${loc}.hooks[${hIdx}]`))
            })
          }
        }
      }
    }
  }

  // 5. Validate skills/<name>/SKILL.md
  const skillsRoot = path.join(root, 'skills')
  const discoveredSkills = []
  if (fs.existsSync(skillsRoot)) {
    for (const entry of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const skillRel = path.posix.join('skills', entry.name, 'SKILL.md')
      const skillFile = path.join(skillsRoot, entry.name, 'SKILL.md')
      if (!fs.existsSync(skillFile)) {
        add('warning', path.posix.join('skills', entry.name), 'skill-missing-md', `Directory skills/${entry.name}/ has no SKILL.md.`)
        continue
      }
      const md = fs.readFileSync(skillFile, 'utf8')
      const fm = parseFrontmatter(md)
      if (!fm) {
        add('error', skillRel, 'skill-frontmatter', 'SKILL.md must start with YAML frontmatter.')
        continue
      }
      if (typeof fm.name !== 'string' || !fm.name.trim()) {
        add('error', skillRel, 'skill-name-required', 'SKILL.md frontmatter must declare "name".')
      } else {
        if (fm.name !== entry.name) {
          add('error', skillRel, 'skill-name-mismatch', `SKILL.md name "${fm.name}" does not match folder name "${entry.name}".`)
        }
        if (!KEBAB_CASE_RE.test(fm.name) || fm.name.length > 64) {
          add('error', skillRel, 'skill-name-format', `SKILL.md name "${fm.name}" must be lowercase kebab-case (1–64 chars).`)
        }
      }
      if (typeof fm.description !== 'string' || !fm.description.trim()) {
        add('error', skillRel, 'skill-description-required', 'SKILL.md frontmatter must declare a non-empty "description".')
      } else if (fm.description.length > 1024) {
        add('error', skillRel, 'skill-description-length', `SKILL.md description exceeds 1,024 chars (${fm.description.length}).`)
      }
      discoveredSkills.push(entry.name)
    }
  }

  // 6. Validate agents/<name>.md
  const agentsRoot = path.join(root, 'agents')
  const discoveredAgents = []
  if (fs.existsSync(agentsRoot)) {
    for (const entry of fs.readdirSync(agentsRoot, { withFileTypes: true })) {
      let agentFile = null
      let agentRel = null
      if (entry.isFile() && entry.name.endsWith('.md')) {
        agentFile = path.join(agentsRoot, entry.name)
        agentRel = path.posix.join('agents', entry.name)
      } else if (entry.isDirectory() && fs.existsSync(path.join(agentsRoot, entry.name, 'agent.md'))) {
        agentFile = path.join(agentsRoot, entry.name, 'agent.md')
        agentRel = path.posix.join('agents', entry.name, 'agent.md')
      }
      if (!agentFile) continue
      const md = fs.readFileSync(agentFile, 'utf8')
      const fm = parseFrontmatter(md)
      if (!fm) {
        add('error', agentRel, 'agent-frontmatter', 'Agent markdown file must start with YAML frontmatter.')
        continue
      }
      if (typeof fm.name !== 'string' || !KEBAB_CASE_RE.test(fm.name)) {
        add('error', agentRel, 'agent-name', `Agent frontmatter "name" ("${fm.name ?? ''}") must be lowercase kebab-case.`)
      }
      if (typeof fm.description !== 'string' || !fm.description.trim()) {
        add('error', agentRel, 'agent-description', 'Agent frontmatter must include a non-empty "description".')
      }
      if (fm.model !== undefined && !['inherit', 'flash_lite', 'flash', 'pro'].includes(fm.model)) {
        add('error', agentRel, 'agent-model', `Invalid agent model tier "${fm.model}".`)
      }
      discoveredAgents.push(fm.name)
    }
  }

  // 7. Validate rules/<rule>.md (if present)
  const rulesRoot = path.join(root, 'rules')
  if (fs.existsSync(rulesRoot)) {
    for (const entry of fs.readdirSync(rulesRoot, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      if (entry.name === 'AGENTS.md' || entry.name === 'GEMINI.md') continue
      const ruleRel = path.posix.join('rules', entry.name)
      const fm = parseFrontmatter(fs.readFileSync(path.join(rulesRoot, entry.name), 'utf8'))
      if (fm?.trigger === 'glob' && Array.isArray(fm.globs)) {
        add('error', ruleRel, 'rule-globs-string', 'Rule "globs" must be a comma-separated string, not a YAML array.')
      }
    }
  }

  // 8. Live MCP server & MCP Apps protocol inspection
  const mcpServersSummary = []
  if (checkMcpServer && mcpConfig?.mcpServers) {
    for (const [serverKey, cfg] of Object.entries(mcpConfig.mcpServers)) {
      if (typeof cfg.command !== 'string') continue
      const resolvedArgs = (cfg.args ?? []).map((a) =>
        String(a)
          .replaceAll('${PLUGIN_ROOT}', root)
          .replaceAll('${PLUGIN_DATA}', path.join(root, '.tmp-validate-data')),
      )
      const cmd = cfg.command === 'node' ? process.execPath : cfg.command
      const transport = new StdioClientTransport({ command: cmd, args: resolvedArgs, cwd: root })
      const client = new Client(
        { name: 'antigravity-plugin-validator', version: '1.0.0' },
        {
          capabilities: {
            extensions: {
              'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
              'com.google.antigravity/ui': { entrypoints: ['aux_pane', 'global', 'file'] },
            },
          },
        },
      )
      try {
        await client.connect(transport)
        const [{ tools }, { resources }] = await Promise.all([
          client.listTools(),
          client.listResources(),
        ])
        const resourceByUri = new Map(resources.map((r) => [r.uri, r]))

        for (const res of resources) {
          if (res.uri.startsWith('ui://')) {
            if (res.mimeType !== 'text/html;profile=mcp-app') {
              add('error', 'mcp_config.json', 'mcp-app-mimetype', `UI resource "${res.uri}" must use mimeType "text/html;profile=mcp-app" (got "${res.mimeType}").`)
            }
            const read = await client.readResource({ uri: res.uri })
            const content = read.contents?.[0]
            const bytes = Buffer.byteLength(content?.text ?? '', 'utf8')
            if (bytes === 0) {
              add('error', 'mcp_config.json', 'mcp-app-empty-html', `UI resource "${res.uri}" returned empty HTML.`)
            } else if (bytes > MAX_HTML_BYTES) {
              add('error', 'mcp_config.json', 'mcp-app-html-limit', `UI resource "${res.uri}" is ${bytes} bytes (exceeds 10 MiB limit).`)
            }
          }
        }

        const entrypoints = []
        for (const tool of tools) {
          const uiMeta = tool._meta?.ui
          const agyMeta = tool._meta?.['com.google.antigravity/ui']
          if (uiMeta?.resourceUri) {
            if (!uiMeta.resourceUri.startsWith('ui://')) {
              add('error', 'mcp_config.json', 'mcp-app-uri-scheme', `Tool "${tool.name}" resourceUri "${uiMeta.resourceUri}" must use the ui:// scheme.`)
            } else if (!resourceByUri.has(uiMeta.resourceUri)) {
              add('error', 'mcp_config.json', 'mcp-app-uri-missing', `Tool "${tool.name}" references unregistered resourceUri "${uiMeta.resourceUri}".`)
            }
          }
          if (agyMeta?.entrypoints) {
            if (!uiMeta?.resourceUri) {
              add('error', 'mcp_config.json', 'mcp-app-entrypoint-resource', `Tool "${tool.name}" declares Antigravity entrypoints without _meta.ui.resourceUri.`)
            }
            for (const ep of agyMeta.entrypoints) {
              if (!['aux_pane', 'global', 'file'].includes(ep.type)) {
                add('error', 'mcp_config.json', 'mcp-app-entrypoint-type', `Tool "${tool.name}" declares invalid entrypoint type "${ep.type}".`)
              }
              if (ep.type === 'file' && (!Array.isArray(ep.extensions) || ep.extensions.length === 0)) {
                add('error', 'mcp_config.json', 'mcp-app-file-extensions', `File entrypoint on tool "${tool.name}" requires a non-empty extensions array.`)
              }
              entrypoints.push({ tool: tool.name, ...ep })
            }
          }
        }

        mcpServersSummary.push({
          key: serverKey,
          tools: tools.length,
          resources: resources.length,
          entrypoints,
        })
      } catch (err) {
        add('error', 'mcp_config.json', 'mcp-server-connect', `Failed to start/inspect MCP server "${serverKey}": ${err.message}`)
      } finally {
        await client.close().catch(() => {})
        fs.rmSync(path.join(root, '.tmp-validate-data'), { recursive: true, force: true })
      }
    }
  }

  const errors = findings.filter((f) => f.severity === 'error')
  const warnings = findings.filter((f) => f.severity === 'warning')
  const notes = findings.filter((f) => f.severity === 'note')

  return {
    pluginDir: root,
    manifest: manifestRel,
    name: manifest?.name ?? null,
    version: manifest?.version ?? null,
    components: {
      skills: discoveredSkills,
      agents: discoveredAgents,
      mcpServers: mcpServersSummary,
      hasHooks: fs.existsSync(hooksPath),
    },
    counts: {
      errors: errors.length,
      warnings: warnings.length,
      notes: notes.length,
    },
    findings,
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const args = process.argv.slice(2)
  const strict = args.includes('--strict')
  const json = args.includes('--json')
  const targetDir = args.find((a) => !a.startsWith('-')) ?? DEFAULT_PLUGIN_DIR

  const report = await validatePlugin(targetDir)

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    const icon = { error: '✗ ERROR', warning: '⚠ WARN ', note: 'ℹ NOTE ' }
    console.log(`Antigravity Plugin Validation: ${report.name ?? '(unnamed)'} v${report.version ?? '?'} (${report.manifest ?? 'no manifest'})`)
    console.log(`Components: ${report.components.skills.length} skills, ${report.components.agents.length} agent(s), ${report.components.mcpServers.length} MCP server(s), hooks=${report.components.hasHooks ? 'yes' : 'no'}`)
    for (const s of report.components.mcpServers) {
      const eps = s.entrypoints.map((e) => `${e.type}:"${e.title ?? e.tool}"`).join(', ')
      console.log(`  MCP [${s.key}]: ${s.tools} tools, ${s.resources} resources${eps ? `, entrypoints=[${eps}]` : ''}`)
    }
    if (report.findings.length === 0) {
      console.log('✓ 0 errors, 0 warnings, 0 notes — strictly compliant with Antigravity v1 plugin schema.')
    } else {
      console.log('')
      for (const f of report.findings) {
        console.log(`${icon[f.severity] ?? f.severity}  [${f.file}] (${f.rule}) ${f.message}`)
      }
      console.log(`\nSummary: ${report.counts.errors} error(s), ${report.counts.warnings} warning(s), ${report.counts.notes} note(s).`)
    }
  }

  const failed = report.counts.errors > 0 || (strict && report.counts.warnings > 0)
  process.exit(failed ? 1 : 0)
}
