#!/usr/bin/env node
/**
 * Local developer installer: links this repository into
 * `~/.gemini/config/plugins/bmad-sprint-board` so Antigravity App & CLI pick it
 * up immediately.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const TARGET_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins')
const TARGET = path.join(TARGET_DIR, 'bmad-sprint-board')

fs.mkdirSync(TARGET_DIR, { recursive: true })

if (fs.existsSync(TARGET)) {
  const stat = fs.lstatSync(TARGET)
  if (stat.isSymbolicLink()) {
    fs.unlinkSync(TARGET)
  } else {
    console.error(`Refusing to overwrite non-symlink directory at ${TARGET}. Remove it first.`)
    process.exit(1)
  }
}

fs.symlinkSync(ROOT, TARGET, process.platform === 'win32' ? 'junction' : 'dir')
console.log(`Linked ${ROOT} -> ${TARGET}`)
console.log('Restart Antigravity (or refresh MCP servers in Customizations > Installed) to load the plugin.')
