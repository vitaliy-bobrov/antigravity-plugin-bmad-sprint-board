---
name: bmad-triage
description: >-
  Audit and triage BMAD v7+ store gaps and contradictions across all 13 checks
  (REQ, B1, B3, U1, U2, E2, C1, C2, L2, L3, L4, L1, E1). Use when the user asks
  to audit BMAD health, fix store contradictions, check review patches, or invokes /bmad-triage.
---

# BMAD Gap & Contradiction Triage

Systematically reconcile store contradictions and unfinished work in a BMAD v7+ project.

## Steps

1. Call `bmad_gaps` (passing `workspacePath` and optional `initiative`).
2. Triage findings strictly in priority order:
   1. **Does not add up (`contradiction`) — high severity first**:
      - `C1` / `C2` (settled epic/initiative with open tickets)
      - `L2` (unlisted leaf ticket files), `L3` (orphan plan files), `L4` (unrecognized status words)
   2. **Unfinished (`unfinished`)**:
      - `B3` (settled ticket with unticked `[Review][Patch]` items)
      - `B1` (deferred work still owed by a settled ticket)
      - `REQ` (uncovered requirements), `U1`/`U2` (unclaimed UX run or components), `E2` (unsliced epics)
   3. **Notes (`note`)**:
      - `L1` (unclassified files in ticket folders — especially important after migrations) and `E1` (empty initiatives).
3. For each finding the user wants to resolve, inspect the referenced files first and propose the minimal accurate fix. Never fabricate ticket statuses or silently drop requirements.
4. After applying fixes, re-run `bmad_gaps` (and optionally `bmad_open_board`) to verify the counts drop cleanly to zero.
