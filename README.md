# BMAD Sprint Board for Google Antigravity

A native **Google Antigravity plugin** (MCP App + MCP tools + Skills + Custom Subagent + Configurable Lifecycle Hooks) for tracking **[BMAD](https://github.com/bmad-code-org/BMAD-METHOD) v7+** projects — including a **real-time parallel Antigravity agent execution graph**.

Built on the same zero-dependency, strictly read-only BMAD v7 core as [`dsh-plugin-bmad-sprint-board`](https://github.com/vitaliy-bobrov/dsh-plugin-bmad-sprint-board), and expanded for Antigravity's native surfaces.

**Read-only on BMAD files.** This plugin never writes to `_bmad/` or `_bmad-output/`. Every write action is handed cleanly to the agent that owns your store.

---

## What You Get

### Three Antigravity MCP App Surfaces (Zero AI Tokens for Browsing)

| Surface | Entrypoint | Best For |
|---|---|---|
| **Side Panel** | `aux_pane` (`bmad_open_board`) | Persistent interactive board right beside your conversation. Updates in place when the agent calls it. |
| **Full-Page Sidebar** | `global` (`bmad_open_board`) | Full-width Kanban board, Requirements Matrix, Live Agent Graph, and multi-workspace BMAD Portfolio under **Plugins** in the left sidebar. |
| **Inline Chat Card** | `_meta.ui.resourceUri` (`bmad_summary`) | Compact sprint health card rendered right inside a chat turn showing `Unfinished`, `Does not add up`, active agents, requirement coverage, and `NEXT`. |
| **Antigravity CLI & IDE** | Plain-text MCP tools + skills | Every tool returns clean plain-text output; internal `visibility: ["app"]` helpers are automatically hidden when the client doesn't advertise `io.modelcontextprotocol/ui`. |

### Seven Interactive Views

1. **Status** — Two unblended headline numbers (**Unfinished** vs. **Does not add up**), requirement coverage bar, single authoritative **NEXT** step, active Antigravity agents strip, foldable status lanes, grouped findings, and quiet footnote for `L1` / `E1`.
2. **Live Graph** — Interactive SVG **BMAD Ticket Dependency DAG (`after`) + Real-Time Antigravity Agent Overlay**:
   - Shows active primary conversations, parallel **subagents** (`invoke_subagent`), and **`/swarm` workers** as live nodes connected with animated edges to the exact BMAD tickets they are reading/editing.
   - Highlights **parallel overlaps** (2+ active agents touching the same ticket) and **unsettled-dependency warnings** (working on a ticket whose `after` prerequisite isn't settled yet).
   - Live activity pulse feed + zoom + `All Tickets` / `Open Only` / `Active & Neighbors` filter + pause toggle.
3. **Kanban** — Responsive multi-column board (adapts from narrow side pane to full-width global canvas) with filters for Epic, ticket type, active agents, and `HITL`.
4. **Requirements** — Responsive traceability matrix (`covered` / `partial` / `uncovered`) showing every declared requirement and the epics/tickets claiming it in `covers`.
5. **Epics** — Per-epic progress bar, status, direct file opener, and ticket list.
6. **Initiatives & Portfolio** — Local initiative switcher (never mutates `config.user.toml`), program badges, and a multi-workspace BMAD Portfolio showing all auto-discovered projects with live active-agent badges.
7. **Settings** — Configure every hook, guardrail, live polling cadence, stale-agent timeout, context sync, and default Ask mode live without restarting.

### Native Antigravity Actions

- **Split "Ask agent" controls** on `NEXT`, every gap, and every ticket:
  - **Ask here** (`app.sendMessage`) — sends directly into the active conversation.
  - **New chat** (`com.google.antigravity/message: { target: "new" }`) — spins up a dedicated background conversation in the same project.
  - **Copy** — copies the prompt to clipboard.
- **Silent model context sync** (`app.updateModelContext`) — clicking a ticket or switching initiatives silently keeps the agent aware of what you're inspecting.
- **One-click file opening** — opens ticket/plan/epic files directly in Antigravity's side panel (`com.google.antigravity/toggle-aux-pane`), with automatic fallback to a read-only in-app file preview drawer in full-page global mode.
- **Remote GitHub-backed Antigravity projects** (enabled by default, configurable in **Settings**) — auto-discovers GitHub repositories from Antigravity project configs (`~/.gemini/config/projects/*.json`) or opens any `owner/repo`, `owner/repo@branch`, or `https://github.com/owner/repo` directly without a local clone. Uses `gh` CLI when signed in (supporting private + public repos) and automatically falls back to `GITHUB_TOKEN` or public GitHub REST/raw APIs when `gh` is unavailable.

---

## Bundled Components

| Component | Included |
|---|---|
| **MCP Tools** | `bmad_open_board`, `bmad_summary`, `bmad_gaps`, `bmad_next`, `bmad_ticket`, `bmad_live_activity` (+ UI-only `bmad_ui_*` helpers) |
| **Skills (Slash Commands)** | `/bmad-status`, `/bmad-next`, `/bmad-triage` |
| **Custom Subagent** | `bmad-auditor` (read-only background/main sprint auditor) |
| **Lifecycle Hooks (`hooks.json`)** | `SessionStart` (workspace auto-discovery + configurable zero-token `metadata.user_markdown` banner), `PreInvocation`/`PreToolUse`/`PostToolUse`/`PostInvocation` (live agent & parallel subagent/swarm telemetry), `Stop` (configurable loop-safe contradiction guardrail) |

---

## BMAD v7+ Checks (All 13)

| Code | Bucket | Fires when |
|---|---|---|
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

## Install

Prebuilt zero-dependency bundles (`dist/`) are committed to the repository, and `mcp_config.json` uses `"command": "node"` (which falls back to Antigravity's bundled Node.js runtime). No build step or `npm install` is needed to install.

### From GitHub (Antigravity CLI)

```bash
agy plugin install https://github.com/vitaliy-bobrov/antigravity-plugin-bmad-sprint-board
```

### From a Local Clone

```bash
git clone https://github.com/vitaliy-bobrov/antigravity-plugin-bmad-sprint-board.git
cd antigravity-plugin-bmad-sprint-board
npm run install-plugin   # symlinks into ~/.gemini/config/plugins/bmad-sprint-board
```

Or copy/clone directly into a single project's `.agents/plugins/bmad-sprint-board/`.

### Validate Locally

```bash
agy plugin validate --strict .
```

---

## Development

```bash
npm install
npm run build         # rebuild dist/server.mjs, dist/hook.mjs, dist/board.html, dist/inline-card.html
npm run build:check   # fail if dist/ has drifted from src/
npm test              # run all BMAD v7 core + hook + live overlay + MCP server E2E tests
```

## License

MIT — see [LICENSE](LICENSE).
