---
name: bmad-triage
description: 'Audits and triages BMAD store gaps and contradictions. Use when the user says "audit BMAD gaps", "fix store contradictions", or "check unticked review patches".'
---

# BMAD Gap & Contradiction Triage

1. Call `bmad_gaps`.
2. Triage findings in `bmad_gaps`'s returned order (`contradiction`, then `unfinished`, then `note`, highest severity first) so store integrity contradictions are reconciled before acting on progress counts.
3. For each finding the user chooses to resolve, inspect the referenced files first and propose the minimal fix backed by actual file state and user confirmation—keeping real unfinished work and requirements intact rather than clearing counts artificially.
4. Re-run `bmad_gaps` after applying fixes to confirm the targeted findings are gone and no new contradictions were introduced.
