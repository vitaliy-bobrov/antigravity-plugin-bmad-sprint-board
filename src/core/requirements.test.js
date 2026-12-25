/**
 * Requirements and their coverage, against the shape v7 keeps them in.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

import { coverageOf, coverageState, parseParkedIds, parseRequirements } from './requirements.js'

const REAL = '/root/drunk-beaver-storefront/_bmad-output/initiative-vip-reservations/initiative-vip-reservations.md'
const hasReal = existsSync(REAL)

test('reads the requirement bullets, with their source note', () => {
  const reqs = parseRequirements(`## Description

- not a requirement

## Requirements

- R1 (EXPERIENCE Foundation, architecture AD-4): All-Access tier eligibility resolves server-side
- R2: A plain one with no note

## Constraints

- R9 (should not be read): outside the section
`)
  assert.deepEqual(reqs.map((r) => r.id), ['R1', 'R2'])
  assert.equal(reqs[0].source, 'EXPERIENCE Foundation, architecture AD-4')
  assert.match(reqs[0].text, /All-Access tier eligibility/)
  assert.equal(reqs[1].source, '')
})

test('a reference outside the Requirements section is not a declaration', () => {
  assert.deepEqual(parseRequirements('## Notes\n\n- R1 is handled by epic 2\n'), [])
})

test('an absent file declares nothing', () => {
  assert.deepEqual(parseRequirements(null), [])
})

test('coverage state separates uncovered from unfinished', () => {
  assert.equal(coverageState(undefined), 'uncovered')
  assert.equal(coverageState([]), 'uncovered')
  assert.equal(coverageState([{ status: 'done' }]), 'covered')
  assert.equal(coverageState([{ status: 'done' }, { status: 'dropped' }]), 'covered')
  assert.equal(coverageState([{ status: 'done' }, { status: 'backlog' }]), 'partial')
})

test('coverage comes from both containers and tickets', () => {
  const initiative = {
    epics: [{
      slug: 'epic-a',
      status: 'done',
      covers: ['R1'],
      tickets: [{ ref: '1.1', status: 'done', covers: ['R1', 'R2'] }],
    }],
  }
  const coverage = coverageOf(initiative)
  assert.equal(coverage.get('R1').length, 2, 'the epic and the ticket both claim it')
  assert.equal(coverage.get('R2').length, 1)
  assert.equal(coverage.get('R3'), undefined)
})

test('real workspace: the initiative declares requirements and covers them', { skip: !hasReal }, () => {
  const reqs = parseRequirements(readFileSync(REAL, 'utf8'))
  assert.ok(reqs.length > 0, 'requirements are declared')
  assert.equal(new Set(reqs.map((r) => r.id)).size, reqs.length, 'ids are unique')
  for (const req of reqs) {
    assert.match(req.id, /^R\d+$/)
    assert.ok(req.text !== '', `${req.id} has text`)
  }
})

test('reads a requirement written on an epic, in the bold shape', () => {
  // Stable v7 refines each epic with its own requirements, so this is where they
  // live now: `- **E01-REQ-01 -- Title:** sentence`.
  const reqs = parseRequirements(`## Requirements

- **E01-REQ-01 — Shared module promotion:** The electronics library shall export.
- **E01-REQ-02 — Import migration:** Existing callers shall import.
`)
  assert.deepEqual(reqs.map((r) => r.id), ['E01-REQ-01', 'E01-REQ-02'])
  assert.equal(reqs[0].source, 'Shared module promotion')
  assert.match(reqs[0].text, /electronics library shall export/)
})

test('an epic requirement and an initiative requirement are read by the same function', () => {
  const epic = parseRequirements('## Requirements\n\n- **E01-REQ-01 — A name:** A sentence.\n')
  const initiative = parseRequirements('## Requirements\n\n- R1 (brainstorm §1): A sentence.\n')
  assert.equal(epic.length, 1)
  assert.equal(initiative.length, 1)
  assert.notEqual(epic[0].id, initiative[0].id)
})

test('BMAD v7.3: reads plain EARS IDs, Capabilities sections, and skips comments/fences', () => {
  const reqs = parseRequirements(`## Capabilities

- INIT-01: Core sync
- CAP-1 (OKR-1): Sync engine

## Requirements

<!-- - REQ-99: commented out example -->
\`\`\`markdown
- REQ-98: fenced example
\`\`\`
- REQ-01 (OKR-1): WHEN sync finishes, telemetry shall emit sync_ms.
- E01-REQ-02: The parser shall keep existing records intact.
- \`FR-03\` — Legacy plain functional requirement.

## Capabilities Matrix

- CAP-2: Secondary capability
`)
  assert.deepEqual(reqs.map((r) => r.id), ['INIT-01', 'CAP-1', 'REQ-01', 'E01-REQ-02', 'FR-03', 'CAP-2'])
  assert.equal(reqs[1].source, 'OKR-1')
  assert.equal(reqs[2].source, 'OKR-1')
  assert.match(reqs[2].text, /telemetry shall emit/)
})

test('BMAD v7.3: parseParkedIds extracts Parked and Dropped IDs from ## Notes', () => {
  const parked = parseParkedIds(`## Notes

- Parked: REQ-02 and OKR-2 deferred to phase 2.
- Dropped: CAP-3, E01-REQ-09 removed.

## Other

- Parked: REQ-99 ignored outside Notes.
`)
  assert.deepEqual(parked, ['REQ-02', 'OKR-2', 'CAP-3', 'E01-REQ-09'])
})
