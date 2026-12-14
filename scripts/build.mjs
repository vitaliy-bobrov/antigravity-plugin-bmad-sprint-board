#!/usr/bin/env node
/**
 * Build zero-dependency distribution artifacts under `dist/`:
 * - `dist/server.mjs`      (self-contained Node ESM MCP server)
 * - `dist/hook.mjs`        (self-contained Node ESM lifecycle hook runner)
 * - `dist/board.html`      (single-file MCP App HTML for side panel & global views)
 * - `dist/inline-card.html`(single-file MCP App HTML for inline chat cards)
 *
 * Supports `--check` to verify committed `dist/` matches `src/` byte-for-byte.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DIST = path.join(ROOT, 'dist')
const CHECK_MODE = process.argv.includes('--check')

function escapeInlineScript(js) {
  return js.replace(/<\/script/gi, '<\\/script')
}

async function bundleNode(entry, outfile) {
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    write: false,
    minify: false,
    banner: {
      js: 'import { createRequire as __bmadCreateRequire } from "node:module"; const require = __bmadCreateRequire(import.meta.url);',
    },
  })
  return { outfile, content: result.outputFiles[0].text }
}

async function bundleUiScript(entry) {
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    write: false,
    minify: true,
  })
  return result.outputFiles[0].text
}

function buildHtmlDocument({ title, css, js, rootId }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light dark" />
<title>${title}</title>
<style>
${css}
</style>
</head>
<body>
<div id="${rootId}"></div>
<script type="module">
${escapeInlineScript(js)}
</script>
</body>
</html>
`
}

async function main() {
  const [serverOut, hookOut, boardJs, inlineJs] = await Promise.all([
    bundleNode('src/server/index.js', 'server.mjs'),
    bundleNode('src/hooks/bmad-hook.js', 'hook.mjs'),
    bundleUiScript('src/ui/board.js'),
    bundleUiScript('src/ui/inline-card.js'),
  ])

  const boardCss = fs.readFileSync(path.join(ROOT, 'src/ui/styles.css'), 'utf8')
  const inlineCss = fs.readFileSync(path.join(ROOT, 'src/ui/inline-card.css'), 'utf8')
  const boardHtml = buildHtmlDocument({
    title: 'BMAD Sprint Board',
    css: boardCss,
    js: boardJs,
    rootId: 'app',
  })
  const inlineHtml = buildHtmlDocument({
    title: 'BMAD Sprint Summary',
    css: inlineCss,
    js: inlineJs,
    rootId: 'card',
  })

  const outputs = [
    { name: serverOut.outfile, content: serverOut.content },
    { name: hookOut.outfile, content: hookOut.content },
    { name: 'board.html', content: boardHtml },
    { name: 'inline-card.html', content: inlineHtml },
  ]

  if (CHECK_MODE) {
    let drifted = false
    for (const item of outputs) {
      const target = path.join(DIST, item.name)
      const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null
      if (existing !== item.content) {
        console.error(`DRIFT: dist/${item.name} is out of date. Run "npm run build".`)
        drifted = true
      }
    }
    if (drifted) process.exit(1)
    console.log('OK: all dist/ artifacts match src/.')
    return
  }

  fs.mkdirSync(DIST, { recursive: true })
  for (const item of outputs) {
    const target = path.join(DIST, item.name)
    fs.writeFileSync(target, item.content, 'utf8')
    const kb = (Buffer.byteLength(item.content, 'utf8') / 1024).toFixed(1)
    console.log(`Built dist/${item.name} (${kb} KiB)`)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
