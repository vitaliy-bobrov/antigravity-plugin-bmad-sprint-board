---
name: bmad-board
description: >-
  Open the interactive BMAD Sprint Board side panel for the active project or a
  remote GitHub repository (owner/repo). Use when the user invokes /bmad-board
  or asks to open the BMAD board, Kanban, or live agent execution graph in this
  session.
---

# Open BMAD Sprint Board

Open the interactive BMAD v7+ Sprint Board directly inside the current session's side panel (`aux_pane`).

## Steps

1. Call the `bmad_open_board` MCP tool:
   - Pass `workspacePath` set to the active workspace root directory (or a remote GitHub repo like `owner/repo` / `owner/repo@branch` if the user specified one).
   - If the user asked for a specific tab, pass `view` (`"status"`, `"live"`, `"kanban"`, `"requirements"`, `"epics"`, `"initiatives"`, or `"settings"`).
2. Confirm briefly that the board is open (and summarize the single `NEXT` step if helpful) without repeating the full ticket list already rendered in the panel.
