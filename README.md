<p align="center">
  <img src="assets/logo.svg" alt="BMAD Sprint Board logo" width="84" height="84" />
</p>

<h1 align="center">BMAD Sprint Board for Google Antigravity</h1>

<p align="center">
  Track <strong><a href="https://github.com/bmad-code-org/BMAD-METHOD">BMAD</a> v7+</strong> projects natively inside <strong>Google Antigravity</strong> — with interactive side-panel, full-page, and inline MCP App views, a real-time parallel agent execution graph, remote GitHub repo support, all 13 deterministic store checks, and configurable lifecycle hooks.
</p>

<p align="center">
  <img alt="BMAD v7+" src="https://img.shields.io/badge/BMAD-v7%2B-3B62E8?style=flat-square" />
  <img alt="Read-only on BMAD files" src="https://img.shields.io/badge/BMAD%20Store-Read--Only-188038?style=flat-square" />
  <img alt="Zero-token UI" src="https://img.shields.io/badge/UI%20Browsing-0%20LLM%20Tokens-7B4CE2?style=flat-square" />
  <img alt="License MIT" src="https://img.shields.io/badge/License-MIT-5C6370?style=flat-square" />
</p>

> **Strictly read-only on your BMAD store.** This plugin never edits `_bmad/` or `_bmad-output/`. Every write action is handed cleanly to the agent that owns your project via one-click prompts.

---

## Quick Install

Prebuilt zero-dependency bundles (`dist/`) are committed to this repository, and `mcp_config.json` uses `"command": "node"` (which falls back to Antigravity's bundled Node.js runtime). No `npm install` or build step is required.

```bash
# Install directly from GitHub via Antigravity CLI (syncs automatically with Antigravity App)
agy plugin install https://github.com/vitaliy-bobrov/antigravity-plugin-bmad-sprint-board
```

Or install from a local clone:

```bash
git clone https://github.com/vitaliy-bobrov/antigravity-plugin-bmad-sprint-board.git
cd antigravity-plugin-bmad-sprint-board
npm run install-plugin   # symlinks into ~/.gemini/config/plugins/bmad-sprint-board
```

---

## Visual Tour

All views automatically adapt to Antigravity's native Light and Dark design tokens (`getHostContext()`).

### Live Parallel Agent Execution Graph
See your BMAD ticket dependency DAG (`after`) organized into Epic swimlanes with a live overlay of active primary conversations, background subagents, and `/swarm` workers — including automatic alerts for **parallel ticket overlaps** and **unsettled dependencies**.

![BMAD Sprint Board — Live Parallel Agent Execution Graph](assets/screenshots/live-graph.png)

### Sprint Status & Health Dashboard
Track BMAD v7's two unblended headline metrics (**Unfinished** vs. **Does not add up**), requirement coverage, the single authoritative **NEXT** step, active Antigravity agents, foldable status lanes, and actionable gap cards.

![BMAD Sprint Board — Status Dashboard](assets/screenshots/status-board.png)

### Responsive Kanban Board (Native Light & Dark Themes)
Filter across Epics, ticket types, active agents, and `HITL` (human-in-the-loop) stories. Adapts smoothly from the narrow side panel (`aux_pane`) to the full-width sidebar (`global`) view.

![BMAD Sprint Board — Kanban View in Light Theme](assets/screenshots/kanban-board.png)

### Inline Chat Summary Card (`/bmad-status`)
Ask for sprint status inside any conversation to get a compact interactive card with live agent count, coverage progress bar, top gaps, and one-click **Ask**, **New chat**, or **Open Board** actions.

<p align="center">
  <img src="assets/screenshots/inline-card.png" alt="BMAD Sprint Summary Inline Chat Card" width="600" />
</p>

---

## Key Capabilities

### Three Antigravity MCP App Surfaces (Zero AI Tokens for Browsing)

| Surface | Entrypoint | Best For |
| --- | --- | --- |
| **Side Panel** | `aux_pane` (`bmad_open_board`) | Persistent interactive board right beside your active conversation (or invoke `/bmad-board`). |
| **Full-Page Sidebar** | `global` (`bmad_open_board`) | Full-width Live Graph, Kanban board, Requirements Matrix, and multi-workspace Portfolio under **Plugins** in the left sidebar. |
| **Inline Chat Card** | `_meta.ui.resourceUri` (`bmad_summary`) | Compact health card rendered inline in chat with `Unfinished`, `Does not add up`, active agents, coverage, and `NEXT`. |
| **Antigravity CLI & IDE** | Plain-text MCP tools + skills | Every tool returns crisp plain-text output; internal UI-only `bmad_ui_*` tools are automatically hidden from non-UI CLI clients. |

### Seven Interactive Views

1. **Status** — Unblended **Unfinished** vs. **Does not add up** counters, requirement coverage bar, authoritative **NEXT** banner, active agents strip, collapsible status lanes, grouped gap cards, and quiet `L1` / `E1` footnotes.
2. **Live Graph** — Interactive SVG ticket DAG + real-time Antigravity agent/subagent/`/swarm` overlay with agent focus highlighting, zoom controls, `All Tickets` / `Open Only` / `Active & Neighbors` filters, live activity pulse, and pause toggle.
3. **Kanban** — Multi-column board (`backlog`, `in-progress`, `review`, `done`) with Epic, ticket type, active-only, and `HITL`-only filters.
4. **Requirements** — Traceability matrix (`covered` / `partial` / `uncovered`) linking every requirement to the epics and tickets claiming it in `covers`.
5. **Epics** — Per-epic completion bars, statuses, one-click epic file opening, and ticket drill-downs.
6. **Initiatives & Portfolio** — Local initiative switcher (never mutates `config.user.toml`) and multi-workspace portfolio across both local folders and remote GitHub repositories.
7. **Settings** — Configure lifecycle hooks, Stop guardrails, polling cadence, stale-agent timeout, remote GitHub discovery, context sync, and default Ask mode live without restarting.

### Fast Local-First Discovery + Remote GitHub Repos

- **Instant local startup:** Local BMAD v7+ workspaces load immediately from Antigravity project configs, conversation history, and opened workspaces with zero network wait.
- **Background remote GitHub discovery:** Enabled by default (configurable in **Settings**). Discovers GitHub-backed Antigravity cloud repos (`owner/repo`, `owner/repo@branch`, or `https://github.com/owner/repo`) in the background without blocking initial load — using your signed-in `gh` CLI for private + public repos, with automatic fallback to `GITHUB_TOKEN` or public GitHub REST/raw APIs.
- **Native Antigravity actions:** Split **Ask agent / New chat / Copy** controls on `NEXT`, every gap, and every ticket; silent model context sync (`app.updateModelContext`); and native side-panel file opening (`com.google.antigravity/toggle-aux-pane`) with an in-app read-only file preview fallback.

---

## Bundled Components

| Component | Included |
| --- | --- |
| **Skills (Slash Commands)** | `/bmad-board` (open side panel), `/bmad-status` (inline health card), `/bmad-next` (authoritative next ticket + overlap check), `/bmad-triage` (guided 13-check gap triage) |
| **MCP Tools** | `bmad_open_board`, `bmad_summary`, `bmad_gaps`, `bmad_next`, `bmad_ticket`, `bmad_live_activity` (+ zero-token `visibility: ["app"]` UI helpers) |
| **Custom Subagent** | `bmad-auditor` — read-only BMAD v7+ sprint auditor usable as a background subagent or primary agent (`agy --agent bmad-auditor`) |
| **Lifecycle Hooks** | `SessionStart` (auto-discovery + configurable zero-token `metadata.user_markdown` banner), `PreInvocation`/`PreToolUse`/`PostToolUse`/`PostInvocation` (live agent & `/swarm` telemetry), `Stop` (configurable loop-safe store contradiction guardrail) |

---

## All 13 BMAD v7+ Health Checks

| Code | Bucket | Fires when |
| --- | --- | --- |
| **REQ** | Unfinished | A declared requirement has no epic and no ticket listing it in `covers` |
| **B1** | Unfinished | Work was deferred off a ticket the store now calls settled |
| **B3** | Unfinished | A settled ticket still has unticked `[Review][Patch]` items |
| **U1** | Unfinished | A UX design run exists and nothing in the plan names it |
| **U2** | Unfinished | A component pattern in `EXPERIENCE.md` is named by no epic or ticket |
| **E2** | Unfinished | An epic exists and its ticket store lists no stories |
| **C1** | Does not add up | An epic says `done` while tickets inside it are not |
| **C2** | Does not add up | An initiative says `done` while tickets inside it are not |
| **L2** | Does not add up | A leaf ticket exists on disk with no entry in the ticket index |
| **L3** | Does not add up | A plan file corresponds to no index entry |
| **L4** | Does not add up | A ticket carries a status word the store does not define |
| **L1** | Note | A file in a ticket folder is neither a leaf ticket nor a plan |
| **E1** | Note | An initiative's ticket store lists no epics |

---

## Compatibility Notes

- **Supported BMAD versions:** BMAD **v7.0–v7.3+** (`_bmad/config.toml` + `tickets.toml`). Supports v7.3 `*-result.md` compact receipts (and legacy `*-plan.md` plans), `baseline_revision` (and legacy `baseline_commit`), EARS requirement IDs (`REQ-NN`, `E0X-REQ-xx`, `CAP-N`, `INIT-NN`, `FR-NN`, `R<n>`), `## Capabilities` / `## Capabilities Matrix`, `Parked:` / `Dropped:` exclusions under `## Notes`, `invariants` / `okrs` / `context` index fields, standalone top-level `epic-*` containers, brownfield `backlog/` folders, and `tickets.py` v7.3 `after` dependency rules (`done`/`review` meet ticket prerequisites, `dropped` still blocks, epic `after` waits for `done`). BMAD v6 projects are detected cleanly with an informational message.
- **Supported surfaces:** **Antigravity App**, **Antigravity CLI**, and **Antigravity IDE** (runs as a cross-platform local `stdio` Node MCP server). Remote GitHub repositories can be inspected read-only directly from your local Antigravity App or CLI.

---

## Development & Validation

```bash
npm install
npm run build             # rebuild dist/server.mjs, dist/hook.mjs, dist/board.html, dist/inline-card.html
npm run build:check       # verify dist/ matches src/ byte-for-byte
npm run validate:strict   # validate plugin.json, mcp_config.json, hooks.json, skills, agents & MCP App bundles
npm test                  # run full BMAD v7 core + hook + live graph + MCP server E2E test suite
```

Validate with the native Antigravity CLI:

```bash
agy plugin validate --strict .
```

Built on the zero-dependency BMAD v7 core originally created for [`dsh-plugin-bmad-sprint-board`](https://github.com/vitaliy-bobrov/dsh-plugin-bmad-sprint-board), expanded for Google Antigravity's native MCP Apps, skills, subagents, and lifecycle hooks.

## License

MIT — see [LICENSE](LICENSE).
