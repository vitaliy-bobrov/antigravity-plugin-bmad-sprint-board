/**
 * BMAD Sprint Summary — Compact Inline Chat Card MCP App.
 *
 * Designed to fit cleanly inside a conversation thread (auto-resizing <= 380px)
 * with zero nested scrollboxes, two unblended health numbers, live active agent
 * badge, requirement coverage bar, and one-click NEXT / Open Board actions.
 */

import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps'

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const app = new App({ name: 'BMAD Sprint Summary Card', version: '1.0.0' })
let data = null
let toastText = null

function notifySize() {
  requestAnimationFrame(() => {
    const h = Math.min(440, Math.max(120, Math.ceil(document.body.scrollHeight)))
    try {
      app.sendSizeChanged?.({ height: h })
    } catch {
      // ignore outside host
    }
  })
}

async function sendPrompt(prompt, mode = 'current') {
  if (mode === 'copy') {
    try { await navigator.clipboard?.writeText(prompt) } catch {}
    toastText = 'Copied'
    render()
    return
  }
  try {
    const params = { role: 'user', content: [{ type: 'text', text: prompt }] }
    if (mode === 'new') {
      params._meta = { 'com.google.antigravity/message': { target: 'new' } }
    }
    await app.sendMessage(params)
    toastText = mode === 'new' ? 'Started background chat' : 'Sent to chat'
    render()
  } catch {
    try { await navigator.clipboard?.writeText(prompt) } catch {}
    toastText = 'Copied prompt'
    render()
  }
}

function render() {
  const root = document.getElementById('card')
  if (!root) return

  if (!data) {
    root.innerHTML = `<div class="inline-wrap inline-skeleton" aria-busy="true" aria-label="Loading BMAD summary">
      <div class="inline-head">
        <span class="sk-bar sk-title"></span>
        <span class="sk-chip"></span>
      </div>
      <div class="inline-nums">
        <div class="num-box"><span class="sk-num"></span><span class="sk-bar sk-lbl"></span></div>
        <div class="num-box"><span class="sk-num"></span><span class="sk-bar sk-lbl"></span></div>
      </div>
      <span class="sk-bar sk-track"></span>
    </div>`
    notifySize()
    return
  }

  const proj = data.project ?? {}
  const init = data.selectedInitiative
  const live = data.live ?? { activeCount: 0, parallelCount: 0, warnings: [] }

  if (!init) {
    root.innerHTML = `<div class="inline-wrap">
      <strong>BMAD Sprint Board</strong> · ${esc(proj.version === 'v6' ? 'BMAD v6 detected (v7+ required)' : 'No BMAD v7 initiative found')}
    </div>`
    notifySize()
    return
  }

  const h = init.health
  const r = h.requirements
  const covPct = r.total > 0 ? Math.round((r.covered / r.total) * 100) : 0
  const partPct = r.total > 0 ? Math.round((r.partial / r.total) * 100) : 0
  const topGaps = init.gaps.filter((g) => g.bucket !== 'note').slice(0, 2)

  root.innerHTML = `<div class="inline-wrap">
    <div class="inline-head">
      <div class="inline-title">
        <strong>${esc(init.title)}</strong>
        <span class="chip">${esc(init.status ?? 'unstarted')}</span>
        <span class="chip">${init.counts.settled}/${init.counts.tickets} settled</span>
        ${live.activeCount > 0 ? `<span class="chip chip-live">● ${live.activeCount} live${live.parallelCount > 0 ? ` (${live.parallelCount} parallel)` : ''}</span>` : ''}
      </div>
      <button type="button" class="btn btn-sm" data-open-board="1">Open Board</button>
    </div>

    <div class="inline-nums">
      <div class="num-box" data-tone="${h.unfinished > 0 ? 'warn' : 'ok'}">
        <span class="num-v">${h.unfinished}</span>
        <span class="num-l">Unfinished</span>
      </div>
      <div class="num-box" data-tone="${h.contradictions > 0 ? 'err' : 'ok'}">
        <span class="num-v">${h.contradictions}</span>
        <span class="num-l">Does not add up</span>
      </div>
    </div>

    ${r.total > 0 ? `<div class="req-strip">
      <div class="req-meta"><span>Requirements (${r.total})</span><span>${r.covered} covered · ${r.partial} partial · ${r.uncovered} uncovered</span></div>
      <div class="bar"><span class="bar-ok" style="width:${covPct}%"></span><span class="bar-part" style="width:${partPct}%"></span></div>
    </div>` : ''}

    ${init.next ? `<div class="next-row">
      <div class="next-txt"><span class="kicker">NEXT</span> ${esc(init.next.label)}</div>
      <div class="acts">
        <button type="button" class="btn btn-primary btn-sm" data-ask="current" data-prompt="${esc(init.next.prompt)}">Ask</button>
        <button type="button" class="btn btn-sm" data-ask="new" data-prompt="${esc(init.next.prompt)}">New chat</button>
      </div>
    </div>` : ''}

    ${topGaps.length > 0 ? `<div class="gap-list">
      ${topGaps.map((g) => `<div class="gap-row">
        <span class="chip ${g.severity === 'high' ? 'chip-err' : 'chip-warn'}">${esc(g.id)}</span>
        <span class="gap-t">${esc(g.title)} (${g.items})</span>
      </div>`).join('')}
    </div>` : ''}

    ${toastText ? `<div class="inline-toast">${esc(toastText)}</div>` : ''}
  </div>`

  notifySize()
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('button')
  if (!btn) return
  if (btn.dataset.ask && btn.dataset.prompt) {
    void sendPrompt(btn.dataset.prompt, btn.dataset.ask)
    return
  }
  if (btn.dataset.openBoard) {
    void sendPrompt('Open the BMAD Sprint Board side panel using bmad_open_board.', 'current')
  }
})

function applyHostTheme(ctx) {
  if (!ctx) return
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme)
    document.documentElement.dataset.theme = ctx.theme
  }
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts)
  if (ctx.safeAreaInsets) {
    const { top = 0, right = 0, bottom = 0, left = 0 } = ctx.safeAreaInsets
    document.body.style.padding = `${top}px ${right}px ${bottom}px ${left}px`
  }
}

async function boot() {
  if (window.__BMAD_DEMO_DATA__) {
    data = window.__BMAD_DEMO_DATA__
    render()
    return
  }
  app.ontoolresult = (result) => {
    if (result?.structuredContent) {
      data = result.structuredContent
      render()
      return
    }
    const textItem = Array.isArray(result?.content)
      ? result.content.find((c) => c?.type === 'text' && typeof c.text === 'string')
      : null
    if (textItem?.text) {
      try {
        const parsed = JSON.parse(textItem.text)
        if (parsed && typeof parsed === 'object') {
          data = parsed
          render()
        }
      } catch {
        // Plain text fallback — ignore
      }
    }
  }
  app.onhostcontextchanged = applyHostTheme
  try {
    await app.connect()
    applyHostTheme(app.getHostContext())
  } catch {
    render()
  }
}

render()
void boot()
