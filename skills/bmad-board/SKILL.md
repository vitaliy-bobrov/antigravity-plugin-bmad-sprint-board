---
name: bmad-board
description: 'Opens the BMAD Sprint Board side panel. Use when the user says "open the BMAD board", "show the BMAD kanban", "show the live agent graph", or "open the BMAD board for owner/repo".'
---

# BMAD Sprint Board

Call `bmad_open_board` with `workspacePath` set to the active workspace root (or `owner/repo` / `owner/repo@branch` for a remote GitHub repository) and `view` when the user names a specific tab.

Confirm briefly that the board is open—surfacing the single `NEXT` step when present—instead of repeating the ticket list already rendered in the panel.
