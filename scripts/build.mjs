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

const INLINE_CARD_CSS = `
:root {
  color-scheme: light dark;
  --bg: var(--color-background-secondary, #ffffff);
  --bg2: var(--color-background-tertiary, #f2f4f8);
  --bd: var(--color-border-primary, #e2e6ef);
  --fg: var(--color-text-primary, #161922);
  --muted: var(--color-text-secondary, #5c6578);
  --brand: var(--color-text-info, #3b62e8);
  --ok: var(--color-text-success, #15803d);
  --warn: var(--color-text-warning, #b45309);
  --err: var(--color-text-danger, #dc2626);
  --font: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: var(--color-background-secondary, #181b22);
    --bg2: var(--color-background-tertiary, #222632);
    --bd: var(--color-border-primary, #2c3342);
    --fg: var(--color-text-primary, #eceff6);
    --muted: var(--color-text-secondary, #98a2b5);
    --brand: var(--color-text-info, #7d9bff);
    --ok: var(--color-text-success, #4ade80);
    --warn: var(--color-text-warning, #fbbf24);
    --err: var(--color-text-danger, #f87171);
  }
}
:root[data-theme="dark"] { color-scheme: dark; }
:root[data-theme="light"] { color-scheme: light; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: transparent; color: var(--fg); font-family: var(--font); font-size: 13px; line-height: 1.4; }
.inline-wrap { background: var(--bg); border: 1px solid var(--bd); border-radius: 10px; padding: 11px 12px; display: flex; flex-direction: column; gap: 9px; }
.inline-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.inline-title { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.chip { display: inline-flex; align-items: center; border-radius: 999px; padding: 1px 7px; font-size: 10.5px; font-weight: 600; background: var(--bg2); color: var(--muted); }
.chip-live { background: color-mix(in srgb, var(--ok) 18%, transparent); color: var(--ok); }
.chip-err { background: var(--err); color: #fff; }
.chip-warn { background: color-mix(in srgb, var(--warn) 18%, transparent); color: var(--warn); }
.inline-nums { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.num-box { background: var(--bg2); border: 1px solid var(--bd); border-radius: 8px; padding: 7px 10px; display: flex; align-items: baseline; gap: 8px; }
.num-v { font-size: 19px; font-weight: 700; font-variant-numeric: tabular-nums; }
.num-l { font-size: 11px; color: var(--muted); }
.num-box[data-tone="ok"] .num-v { color: var(--ok); }
.num-box[data-tone="warn"] .num-v { color: var(--warn); }
.num-box[data-tone="err"] .num-v { color: var(--err); }
.req-strip { display: flex; flex-direction: column; gap: 4px; }
.req-meta { display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); gap: 8px; flex-wrap: wrap; }
.bar { height: 6px; border-radius: 999px; background: var(--bg2); overflow: hidden; display: flex; }
.bar-ok { background: var(--ok); height: 100%; }
.bar-part { background: var(--brand); height: 100%; }
.next-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding: 7px 9px; border-radius: 8px; background: color-mix(in srgb, var(--brand) 10%, var(--bg2)); border: 1px solid color-mix(in srgb, var(--brand) 28%, var(--bd)); }
.next-txt { font-size: 12px; font-weight: 600; }
.kicker { font-size: 10px; font-weight: 700; color: var(--brand); letter-spacing: 0.05em; margin-right: 4px; }
.acts { display: inline-flex; gap: 5px; }
.btn { appearance: none; border: 1px solid var(--bd); background: var(--bg); color: var(--fg); border-radius: 6px; font: inherit; font-size: 11px; font-weight: 500; padding: 3px 9px; cursor: pointer; }
.btn:hover { background: var(--bg2); }
.btn-primary { background: var(--brand); color: #fff; border-color: transparent; font-weight: 600; }
.gap-list { display: flex; flex-direction: column; gap: 4px; }
.gap-row { display: flex; align-items: center; gap: 6px; font-size: 11.5px; }
.gap-t { color: var(--muted); }
.inline-toast { font-size: 11px; color: var(--ok); font-weight: 600; }
`.trim()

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
  const boardHtml = buildHtmlDocument({
    title: 'BMAD Sprint Board',
    css: boardCss,
    js: boardJs,
    rootId: 'app',
  })
  const inlineHtml = buildHtmlDocument({
    title: 'BMAD Sprint Summary',
    css: INLINE_CARD_CSS,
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
