/**
 * Read a BMAD v7 project through the workspace face.
 *
 * The file operations arrive as arguments, so the whole scan is exercised by the
 * tests against fixture directories without a Host. Nothing here writes.
 *
 * The read plan mirrors the layout: config, then the initiative folders, then
 * each initiative's epic index, then each epic's ticket index and plan files.
 * Every read that fails contributes an "unreadable" record instead of throwing,
 * because one missing file must not take the whole board down and a board that
 * cannot see a file must say so.
 *
 * @module dsh-plugin-bmad-sprint-board/scan
 */

import { CONFIG_LAYERS, detectedVersion, resolveConfig } from './config.js'
import { buildInitiative, containerState, humanise, readProgramTicket } from './model.js'
import { readEpicIndex, readInitiativeIndex } from './store.js'
import { parseUxRun } from './ux.js'

/** How many reads the scan keeps in flight; the same figure the shell used. */
export const READ_CONCURRENCY = 8

/** The folder-name prefix every v7 initiative carries. */
export const INITIATIVE_PREFIX = 'initiative-'

/** The prefix every v7 program folder carries. */
export const PROGRAM_PREFIX = 'program-'

/** The prefix every v7 epic folder carries. */
export const EPIC_PREFIX = 'epic-'

/** The folder name BMAD v7.2/v7.3 uses for brownfield standalone leaves. */
export const BACKLOG_DIR = 'backlog'

/**
 * Run `mapper` over `items` with at most `limit` in flight, preserving order.
 *
 * @param {Array<*>} items - the work items.
 * @param {number} limit - how many may run at once.
 * @param {function(*, number): Promise<*>} mapper - the async work.
 * @returns {Promise<Array<*>>} the results, in input order.
 */
export async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await mapper(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Join a workspace-directory path with a name.
 *
 * @param {string} dir - the directory, possibly empty for the workspace root.
 * @param {string} name - the child's name.
 * @returns {string} the joined path.
 */
export function join(dir, name) {
  return dir === '' ? name : `${dir.replace(/\/+$/, '')}/${name}`
}

/**
 * Read a file, treating a miss as absence rather than failure.
 *
 * Most files the scan wants are legitimately optional: an initiative with no
 * epics has no `tickets.toml`, and a project with no personal overrides has no
 * `config.user.toml`. Recording those as unreadable would fill the board with
 * alarms about files that are correctly not there.
 *
 * @param {object} io - the workspace face.
 * @param {string} path - the workspace-relative path.
 * @param {AbortSignal|undefined} signal - cancellation.
 * @returns {Promise<string|null>} the text, or null when absent or unreadable.
 */
async function tryRead(io, path, signal) {
  try {
    return await io.read(path, signal)
  } catch {
    return null
  }
}

/**
 * List a directory, treating a miss as an empty listing.
 *
 * @param {object} io - the workspace face.
 * @param {string} path - the workspace-relative path.
 * @param {AbortSignal|undefined} signal - cancellation.
 * @returns {Promise<Array<{name: string, type: string}>>} the entries.
 */
async function tryList(io, path, signal) {
  try {
    return await io.list(path, signal)
  } catch {
    return []
  }
}

/**
 * Read one epic: its ticket index, its own file, and every plan beside them.
 *
 * @param {object} io - the workspace face.
 * @param {string} initiativeDir - the initiative's folder.
 * @param {{id: *, slug: string, title: string}} row - one row of the epic index.
 * @param {AbortSignal|undefined} signal - cancellation.
 * @param {Array<object>} unreadable - the list failures are appended to.
 * @returns {Promise<object>} the epic's raw contents, for `buildInitiative`.
 */
async function readEpic(io, initiativeDir, row, signal, unreadable) {
  const folder = join(join(initiativeDir, 'tickets'), row.slug)
  const [ticket, storyIndex, listing] = await Promise.all([
    tryRead(io, join(folder, `${row.slug}.md`), signal),
    tryRead(io, join(join(folder, 'tickets'), 'tickets.toml'), signal),
    tryList(io, join(folder, 'tickets'), signal),
  ])

  // Every markdown file in the folder: the store tells leaves from plans by
  // their frontmatter, and a file name is not a reliable signal for that. A
  // `*-plan.md` whose type is not a leaf type and which names no ticket is
  // neither, and reading only the plans would hide that instead of reporting it.
  const names = listing
    .filter((entry) => entry.type === 'file' && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort()

  // A file the directory listing named and the reader could not open is a real
  // problem -- it exists and its state is hidden -- so this read is recorded.
  const files = await mapLimit(names, READ_CONCURRENCY, async (name) => {
    const path = join(join(folder, 'tickets'), name)
    const text = await tryRead(io, path, signal)
    if (text === null) {
      unreadable.push({ path, error: 'listed but unreadable' })
      return null
    }
    return { path, text }
  })

  return { ...row, folder, ticket, storyIndex, files: files.filter(Boolean) }
}

/**
 * Read one initiative.
 *
 * @param {object} io - the workspace face.
 * @param {string} outputFolder - the resolved output folder.
 * @param {string} name - the folder name, `initiative-<slug>`.
 * @param {AbortSignal|undefined} signal - cancellation.
 * @param {Array<object>} unreadable - the list failures are appended to.
 * @returns {Promise<object>} the initiative model.
 */
async function readInitiative(io, parentDir, name, signal, unreadable) {
  const dir = join(parentDir, name)
  const slug = name.slice(INITIATIVE_PREFIX.length)
  const before = unreadable.length

  const [ticket, indexText, deferred, listing] = await Promise.all([
    tryRead(io, join(dir, `${name}.md`), signal),
    tryRead(io, join(join(dir, 'tickets'), 'tickets.toml'), signal),
    tryRead(io, join(dir, 'deferred-work.md'), signal),
    tryList(io, dir, signal),
  ])

  // The UX run is a folder beside the initiative ticket, and its EXPERIENCE.md
  // carries the component patterns the design asks for.
  const uxRun = parseUxRun(listing)
  const experience = uxRun === null
    ? null
    : await tryRead(io, join(join(dir, uxRun), 'EXPERIENCE.md'), signal)

  const rows = readEpicIndex(indexText)
  const epics = await mapLimit(rows, READ_CONCURRENCY, (row) =>
    readEpic(io, dir, row, signal, unreadable))

  return buildInitiative({
    slug,
    dir,
    ticket,
    deferred,
    ux: { run: uxRun, experience },
    epics,
    unreadable: unreadable.length - before,
  })
}

/**
 * Read one program and the initiatives under it.
 *
 * A program holds bounded initiatives rather than epics or tickets, and its
 * children live under `tickets/initiative-<slug>/`. They are read with the same
 * loader as a top-level initiative -- a program changes where an initiative
 * lives, not what one is.
 *
 * @param {object} io - the workspace face.
 * @param {string} outputFolder - the resolved output folder.
 * @param {string} name - the folder name, `program-<slug>`.
 * @param {AbortSignal|undefined} signal - cancellation.
 * @param {Array<object>} unreadable - the list failures are appended to.
 * @returns {Promise<{program: object, initiatives: Array<object>}>} the program and its children.
 */
async function readProgram(io, outputFolder, name, signal, unreadable) {
  const dir = join(outputFolder, name)
  const slug = name.slice(PROGRAM_PREFIX.length)
  const before = unreadable.length

  const [ticket, indexText] = await Promise.all([
    tryRead(io, join(dir, `${name}.md`), signal),
    tryRead(io, join(join(dir, 'tickets'), 'tickets.toml'), signal),
  ])

  const rows = readInitiativeIndex(indexText)
  // The index stores the child's *folder name* as `slug` -- `initiative-one`, not
  // `one` -- so it is the directory name as written, not a stem to prefix.
  const children = await mapLimit(rows, READ_CONCURRENCY, (row) =>
    readInitiative(io, join(dir, 'tickets'), row.slug, signal, unreadable))

  const header = readProgramTicket(ticket)
  return {
    program: {
      slug,
      dir,
      title: header.title ?? humanise(slug),
      status: containerState(header.status, children.map((child) => child.status)),
      rawStatus: header.status,
      initiatives: children.map((child) => child.slug),
      unreadable: unreadable.length - before,
    },
    initiatives: children,
  }
}

/**
 * Read a standalone top-level `epic-<slug>/` container (supported in BMAD v7.2.1+
 * sole-container fallback) as a single-epic initiative view.
 */
async function readStandaloneEpic(io, outputFolder, name, signal, unreadable) {
  const folder = join(outputFolder, name)
  const slug = name.slice(EPIC_PREFIX.length)
  const before = unreadable.length

  const [ticket, storyIndex, listing, folderListing, deferred] = await Promise.all([
    tryRead(io, join(folder, `${name}.md`), signal),
    tryRead(io, join(join(folder, 'tickets'), 'tickets.toml'), signal),
    tryList(io, join(folder, 'tickets'), signal),
    tryList(io, folder, signal),
    tryRead(io, join(folder, 'deferred-work.md'), signal),
  ])

  // Match `tickets.py`: a container-named folder lacking `<name>.md` is ignored.
  if (ticket === null) return null

  const uxRun = parseUxRun(folderListing)
  const experience = uxRun === null
    ? null
    : await tryRead(io, join(join(folder, uxRun), 'EXPERIENCE.md'), signal)

  const names = listing
    .filter((entry) => entry.type === 'file' && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort()

  const files = await mapLimit(names, READ_CONCURRENCY, async (fileName) => {
    const filePath = join(join(folder, 'tickets'), fileName)
    const text = await tryRead(io, filePath, signal)
    if (text === null) {
      unreadable.push({ path: filePath, error: 'listed but unreadable' })
      return null
    }
    return { path: filePath, text }
  })

  return buildInitiative({
    slug: name,
    dir: folder,
    ticket: null,
    deferred,
    ux: { run: uxRun, experience },
    epics: [{
      id: 1,
      slug: name,
      title: humanise(slug),
      folder,
      ticket,
      storyIndex,
      files: files.filter(Boolean),
    }],
    unreadable: unreadable.length - before,
    standaloneEpic: true,
  })
}

/**
 * Read a brownfield `{output_folder}/backlog/` folder (BMAD v7.2/v7.3 standalone
 * leaves and receipts/plans directly in `backlog/` without `tickets.toml`).
 */
async function readBacklog(io, outputFolder, signal, unreadable) {
  const dir = join(outputFolder, BACKLOG_DIR)
  const before = unreadable.length
  const listing = await tryList(io, dir, signal)
  const names = listing
    .filter((entry) => entry.type === 'file' && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort()
  if (names.length === 0) return null

  const files = await mapLimit(names, READ_CONCURRENCY, async (fileName) => {
    const filePath = join(dir, fileName)
    const text = await tryRead(io, filePath, signal)
    if (text === null) {
      unreadable.push({ path: filePath, error: 'listed but unreadable' })
      return null
    }
    return { path: filePath, text }
  })
  const loaded = files.filter(Boolean)
  if (loaded.length === 0) return null

  return buildInitiative({
    slug: BACKLOG_DIR,
    dir,
    ticket: null,
    deferred: null,
    ux: { run: null, experience: null },
    epics: [{
      id: 'backlog',
      slug: BACKLOG_DIR,
      title: 'Backlog',
      folder: dir,
      ticket: null,
      storyIndex: null,
      files: loaded,
    }],
    unreadable: unreadable.length - before,
    isBacklog: true,
  })
}

/**
 * Read every initiative (and standalone epic / backlog) in a v7+ project.
 *
 * @param {object} io - `{read, list, stat}` bound to the session's workspace.
 * @param {AbortSignal|undefined} signal - cancellation.
 * @returns {Promise<object>} the version, the resolved config, every initiative, and what could not be read.
 */
export async function scanProject(io, signal) {
  const unreadable = []

  const layers = await Promise.all(
    CONFIG_LAYERS.map((path) => tryRead(io, path, signal)),
  )
  const config = resolveConfig(layers)

  // Without a declared output folder the project is either not BMAD or a v6
  // install, and the files the board would need are not where it looks. Say so
  // rather than showing an empty board.
  const hasBmad = await io.stat('_bmad/config.toml', signal).then((r) => r.ok).catch(() => false)
  const hasSprintStatus = await io
    .stat('_bmad-output/implementation-artifacts/sprint-status.yaml', signal)
    .then((r) => r.ok)
    .catch(() => false)

  if (config.outputFolder === null) {
    return { version: hasBmad ? 'v6' : 'none', config, initiatives: [], unreadable }
  }

  const listing = await tryList(io, config.outputFolder, signal)
  const names = listing
    .filter((entry) => entry.type === 'directory' && entry.name.startsWith(INITIATIVE_PREFIX))
    .map((entry) => entry.name)
    .sort()
  // A program is a container above initiatives. Its children are read as
  // initiatives and flattened in, so no work is invisible for living one folder
  // deeper than the others.
  const programNames = listing
    .filter((entry) => entry.type === 'directory' && entry.name.startsWith(PROGRAM_PREFIX))
    .map((entry) => entry.name)
    .sort()
  // BMAD v7.2.1+ also supports standalone top-level `epic-*` containers and
  // v7.2/v7.3 brownfield `backlog/` folders holding single leaves.
  const standaloneEpicNames = listing
    .filter((entry) => entry.type === 'directory' && entry.name.startsWith(EPIC_PREFIX))
    .map((entry) => entry.name)
    .sort()
  const hasBacklogDir = listing.some((entry) => entry.type === 'directory' && entry.name === BACKLOG_DIR)

  const [initiatives, programs, standaloneEpics, backlog] = await Promise.all([
    mapLimit(names, READ_CONCURRENCY, (name) =>
      readInitiative(io, config.outputFolder, name, signal, unreadable)),
    mapLimit(programNames, READ_CONCURRENCY, (name) =>
      readProgram(io, config.outputFolder, name, signal, unreadable)),
    mapLimit(standaloneEpicNames, READ_CONCURRENCY, (name) =>
      readStandaloneEpic(io, config.outputFolder, name, signal, unreadable)),
    hasBacklogDir ? readBacklog(io, config.outputFolder, signal, unreadable) : Promise.resolve(null),
  ])

  for (const { program, initiatives: children } of programs) {
    for (const child of children) child.program = program.slug
  }

  const allInitiatives = [
    ...initiatives,
    ...programs.flatMap((entry) => entry.initiatives),
    ...standaloneEpics.filter(Boolean),
    ...(backlog ? [backlog] : []),
  ]

  return {
    version: detectedVersion({
      config,
      hasSprintStatus,
      initiatives: allInitiatives.length,
    }),
    config,
    initiatives: allInitiatives,
    programs: programs.map((entry) => entry.program),
    unreadable,
  }
}
