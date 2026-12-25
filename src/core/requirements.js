/**
 * Requirements, and what covers them.
 *
 * v7 keeps requirements in the initiative's own file, one bullet each:
 *
 *   ## Requirements
 *
 *   - R1 (EXPERIENCE Foundation, architecture AD-4): All-Access tier eligibility...
 *
 * and records coverage on the containers and tickets that deliver them, as a
 * `covers` list of those ids on both epics and entries. So the map v6 built from
 * an FR Coverage Map is still here -- it simply moved into the ticket store.
 *
 * The board's question is the same one: which requirements did the plan claim,
 * and which of them has nothing behind it.
 *
 * @module dsh-plugin-bmad-sprint-board/requirements
 */

/**
 * A requirement bullet, in any shape the v7.0–v7.3 store writes:
 *
 * - Bold epic requirement: `- **E01-REQ-01 — Title:** sentence`
 * - Plain legacy `R<n>`: `- R1 (source): sentence`
 * - Verbatim EARS/capability ID (v7.2/v7.3): `- REQ-01 (OKR-1): sentence`,
 *   `- E01-REQ-01 (OKR-1): ...`, `- CAP-1: ...`, `- INIT-01: ...`, `- FR-01: ...`
 */
const BOLD = /^[-*+][ \t]+\*\*([A-Za-z0-9][A-Za-z0-9.-]*)[ \t]*[\u2014\u2013-][ \t]*(.+?):\*\*[ \t]*(.*)$/
const PLAIN = /^[-*+][ \t]+(R\d+)\b[ \t]*(?:\(([^)]*)\))?[ \t]*:?[ \t]*(.*)$/
const SPEC_SECTIONS = new Set(['Requirements', 'Capabilities', 'Capabilities Matrix'])
const SECTION_HEADING = /^##[ \t]+(.+?)[ \t]*$/
const OTHER_SECTION = /^##[ \t]+/
const FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})/
const FENCE_CLOSE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/
const HTML_COMMENT = /<!--[\s\S]*?-->/g
const DECLARED_ID_RE = /^(?=[A-Z0-9.-]*[0-9])(?:[A-Z][A-Z0-9]{0,5}(?:-[A-Z0-9]+)+|R[0-9]+[A-Za-z]?|(?!E2E\b)E[0-9]+[A-Za-z]?)(?:\.[0-9]+)?(?![0-9A-Za-z_-]|\.[0-9A-Za-z])/
const DECL_SEP_RE = /^[`*]*[ \t]*(?:[:(\u2014\u2013]|--(?![A-Za-z0-9])|-[ \t])/
const SOURCE_PAREN_RE = /^[ \t]*\(([^)]*)\)[ \t]*(?:[:\u2014\u2013-][ \t]*)?(.*)$/
const REST_SEP_RE = /^[ \t]*(?:[:\u2014\u2013]|--(?![A-Za-z0-9])|-[ \t])[ \t]*(.*)$/
const PARKED_RE = /^[ \t]*(?:[-*+][ \t]+)?(?:\*\*[ \t]*)?(?:Parked|Dropped)(?:\*\*)?:[ \t]*(.+)$/i

function stripCommentsAndFences(text) {
  const withoutComments = String(text).replace(/\r\n/g, '\n').replace(HTML_COMMENT, '')
  const out = []
  let fenceChar = null
  let fenceLen = 0
  for (const line of withoutComments.split('\n')) {
    if (fenceChar !== null) {
      const close = FENCE_CLOSE.exec(line)
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        fenceChar = null
        fenceLen = 0
      }
      continue
    }
    const open = FENCE_OPEN.exec(line)
    if (open) {
      fenceChar = open[1][0]
      fenceLen = open[1].length
      continue
    }
    out.push(line)
  }
  return out
}

/**
 * Read the requirements and capabilities a container declares.
 *
 * Reads `## Requirements`, `## Capabilities`, and `## Capabilities Matrix`
 * sections, ignoring HTML comments and fenced code blocks.
 *
 * @param {string|null} text - the initiative or epic markdown contents.
 * @returns {Array<{id: string, source: string, text: string}>} the requirements, in file order.
 */
export function parseRequirements(text) {
  if (typeof text !== 'string') return []

  const found = []
  let inside = false
  for (const line of stripCommentsAndFences(text)) {
    const heading = SECTION_HEADING.exec(line)
    if (heading !== null) {
      inside = SPEC_SECTIONS.has(heading[1].trim())
      continue
    }
    if (!inside) continue
    if (OTHER_SECTION.test(line)) {
      inside = false
      continue
    }
    const trimmed = line.trim()
    const bold = BOLD.exec(trimmed)
    if (bold !== null) {
      const [, id, name, body] = bold
      found.push({ id, source: name.trim(), text: body.trim() })
      continue
    }
    const plain = PLAIN.exec(trimmed)
    if (plain !== null) {
      const [, id, source, body] = plain
      found.push({ id, source: (source ?? '').trim(), text: body.trim() })
      continue
    }
    const strippedBullet = trimmed.replace(/^(?:[-*+]|\d+[.)])[ \t]+/, '')
    if (strippedBullet === trimmed) continue
    const unwrapped = strippedBullet.replace(/^[`*]+/, '')
    const idMatch = DECLARED_ID_RE.exec(unwrapped)
    if (idMatch === null) continue
    const id = idMatch[0]
    const afterId = unwrapped.slice(id.length)
    if (!DECL_SEP_RE.test(afterId)) continue
    const rest = afterId.replace(/^[`*]+/, '')
    const paren = SOURCE_PAREN_RE.exec(rest)
    if (paren !== null) {
      found.push({ id, source: paren[1].trim(), text: paren[2].trim() })
    } else {
      const bodyMatch = REST_SEP_RE.exec(rest)
      found.push({ id, source: '', text: (bodyMatch ? bodyMatch[1] : rest).trim() })
    }
  }
  return found
}

/**
 * Read requirement/capability/OKR IDs marked `Parked:` or `Dropped:` under `## Notes`.
 *
 * Mirrors `_parked_ids` in BMAD v7.3 `tickets.py`.
 *
 * @param {string|null} text - the initiative or epic markdown contents.
 * @returns {string[]} unique parked IDs.
 */
export function parseParkedIds(text) {
  if (typeof text !== 'string') return []
  const parked = new Set()
  let insideNotes = false
  for (const line of stripCommentsAndFences(text)) {
    const heading = SECTION_HEADING.exec(line)
    if (heading !== null) {
      insideNotes = heading[1].trim() === 'Notes'
      continue
    }
    if (!insideNotes) continue
    const match = PARKED_RE.exec(line)
    if (match === null) continue
    for (const rawTok of match[1].split(/[\s,;()\u2014\u2013:]+/)) {
      const cleanTok = rawTok.replace(/^[`*]+|[`*.:]+$/g, '')
      if (!cleanTok) continue
      if (cleanTok.toLowerCase() === 'and' || cleanTok === '&') continue
      if (DECLARED_ID_RE.test(cleanTok)) {
        parked.add(cleanTok)
      } else {
        break
      }
    }
  }
  return [...parked]
}

/**
 * Which requirement ids the containers and tickets claim to cover.
 *
 * @param {object} initiative - from `buildInitiative`.
 * @returns {Map<string, Array<{ref: string, epic: string, status: string}>>} requirement id -> what covers it.
 */
export function coverageOf(initiative) {
  const coverage = new Map()
  const add = (id, entry) => {
    if (!coverage.has(id)) coverage.set(id, [])
    coverage.get(id).push(entry)
  }

  for (const epic of initiative.epics) {
    // An epic's own `covers` is a claim about the epic, not about one ticket, so
    // it is attributed to the epic rather than invented onto a story.
    for (const id of epic.covers ?? []) {
      add(id, { ref: epic.slug, epic: epic.slug, status: epic.status, container: true })
    }
    for (const ticket of epic.tickets) {
      for (const id of ticket.covers ?? []) {
        add(id, { ref: ticket.ref, epic: epic.slug, status: ticket.status, container: false })
      }
    }
  }
  return coverage
}

/**
 * Reduce a requirement to the state its coverage supports.
 *
 * `uncovered` is its own answer, distinct from "not started": a requirement with
 * nothing behind it was never planned, which is a planning gap rather than
 * unfinished work.
 *
 * @param {Array<{status: string, container: boolean}>|undefined} covering - what claims it.
 * @returns {'covered'|'partial'|'uncovered'} the state.
 */
export function coverageState(covering) {
  if (covering === undefined || covering.length === 0) return 'uncovered'
  const settled = covering.filter((entry) => entry.status === 'done' || entry.status === 'dropped')
  if (settled.length === covering.length) return 'covered'
  return 'partial'
}
