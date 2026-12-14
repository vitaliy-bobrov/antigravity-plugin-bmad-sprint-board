---
name: bmad-status
description: >-
  Inspect a BMAD v7+ project's sprint health, requirement coverage, live active
  agents, and next step. Use when the user asks about sprint status, BMAD
  progress, project health, or invokes /bmad-status.
---

# BMAD Sprint Status

Check the active BMAD v7+ initiative without manually grepping TOML or Markdown files.

## Steps

1. Call the `bmad_summary` MCP tool (pass `workspacePath` if working in a specific directory, and `initiative` if the user named one).
   - In the Antigravity App, this renders a compact interactive sprint card inline in chat.
   - In Antigravity CLI / IDE, it returns a concise plain-text report.
2. If the user asks for the full interactive board, live agent graph, Kanban board, requirements matrix, or wants to inspect multiple initiatives/workspaces, call `bmad_open_board` (optionally with `view`: `"status"`, `"live"`, `"kanban"`, `"requirements"`, `"epics"`, `"initiatives"`, or `"settings"`).
3. Keep the summary faithful to BMAD v7's two-number model:
   - Never blend **Unfinished** (committed work not delivered) with **Does not add up** (store contradictions).
   - Highlight the single authoritative **NEXT** step and any active parallel Antigravity agents if `live.activeCount > 0`.
