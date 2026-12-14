---
name: bmad-status
description: 'Reports BMAD sprint status and health. Use when the user says "BMAD sprint status", "how is the BMAD sprint going", or "check BMAD progress".'
---

# BMAD Sprint Status

Get sprint status from `bmad_summary`, or call `bmad_open_board` if the user wants the full interactive board or wants to inspect multiple initiatives or workspaces.

Report **Unfinished** (remaining committed scope) and **Does not add up** (store contradictions) as separate figures so store integrity errors never masquerade as remaining work. Highlight the single `NEXT` step and any active parallel agents when `live.activeCount > 0`.
