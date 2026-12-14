---
name: bmad-next
description: 'Finds the next BMAD ticket or epic. Use when the user says "what is the next BMAD ticket", "pick up the next BMAD story", or "what should I work on next in BMAD".'
---

# BMAD Next Step

1. Call `bmad_next`.
   - If `activeAgentsOnNext` is non-empty, alert the user before editing so parallel agents do not collide on the same ticket, and offer `nextUncontested` when present.
   - If `adjacentActiveAgents` is non-empty, note which upstream or downstream dependency has an active agent so edits stay coordinated.
2. When `next.kind` is `continue` or `start`, call `bmad_ticket` with `query` set to `next.ticketRef` and read the returned ticket and plan files.
3. Close by reporting the selected step along with any blockers, HITL flags, or active-agent overlaps (or the unsliced epic / settled status when no ticket is recommended), then confirm with the user—or hand off to the corresponding BMAD workflow if they asked to execute immediately.
