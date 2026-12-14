---
name: bmad-next
description: >-
  Find the single authoritative next BMAD v7+ ticket or unsliced epic to work on,
  check for parallel agent overlaps, and begin execution cleanly. Use when the
  user asks "what's next", wants to pick up the next BMAD story, or invokes /bmad-next.
---

# BMAD Next Step

Follow the exact BMAD v7 `tickets.py next` precedence without guessing.

## Steps

1. Call `bmad_next` (passing `workspacePath` and optional `initiative`).
2. Call `bmad_live_activity` to check whether another Antigravity conversation, subagent, or swarm worker is already editing the recommended ticket or an adjacent dependency.
   - If another agent is actively working on the same ticket, alert the user before editing to prevent parallel collisions, or suggest the next uncontested ready ticket from `bmad_open_board`.
3. If a ticket is recommended (`continue` or `start`), call `bmad_ticket` with its `ticketRef` to read its exact `after` dependencies, `covers` requirements, `blockedReason`, `hitl` status, and file paths.
4. Read the ticket/plan files and proceed with implementation or planning according to the project's BMAD v7 workflow.
