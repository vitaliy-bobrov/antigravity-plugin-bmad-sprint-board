#!/usr/bin/env node
import { createRequire as __bmadCreateRequire } from "node:module"; const require = __bmadCreateRequire(import.meta.url);

// src/hooks/bmad-hook.js
import fs3 from "node:fs";
import path5 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// src/core/toml.js
var BASIC = /^"((?:[^"\\]|\\.)*)"/;
var LITERAL = /^'([^']*)'/;
var ASSIGNMENT = /^([A-Za-z0-9_"'.-]+)\s*=\s*(.*)$/;
function stripComment(line) {
  let quote = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote !== "") {
      if (ch === "\\" && quote === '"') {
        i += 1;
      } else if (ch === quote) {
        quote = "";
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}
function decode(raw) {
  const text = raw.trim();
  if (text === "true") return true;
  if (text === "false") return false;
  const basic = BASIC.exec(text);
  if (basic !== null) {
    return basic[1].replace(/\\(["\\])/g, "$1").replace(/\\n/g, "\n").replace(/\\t/g, "	");
  }
  const literal = LITERAL.exec(text);
  if (literal !== null) return literal[1];
  if (/^[+-]?\d+$/.test(text)) return Number.parseInt(text, 10);
  if (/^[+-]?\d*\.\d+$/.test(text)) return Number.parseFloat(text);
  if (text.startsWith("[") && text.endsWith("]")) return decodeArray(text);
  return void 0;
}
function decodeArray(text) {
  const inner = text.slice(1, -1).trim();
  if (inner === "") return [];
  const items = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote !== "") {
      if (ch === "\\" && quote === '"') i += 1;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth -= 1;
    else if (ch === "," && depth === 0) {
      items.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  items.push(inner.slice(start));
  const decoded = items.map((item) => decode(item.trim()));
  return decoded.some((item) => item === void 0) ? void 0 : decoded;
}
function tableAt(root, path6) {
  let node = root;
  for (const part of path6.split(".")) {
    const key = part.trim().replace(/^["']|["']$/g, "");
    if (typeof node[key] !== "object" || node[key] === null || Array.isArray(node[key])) {
      node[key] = {};
    }
    node = node[key];
  }
  return node;
}
function parseToml(text) {
  const root = {};
  let current = root;
  for (const raw of String(text).split("\n")) {
    const line = stripComment(raw).trim();
    if (line === "") continue;
    const arrayHeader = /^\[\[\s*([A-Za-z0-9_."'\s-]+?)\s*\]\]$/.exec(line);
    if (arrayHeader !== null) {
      const path6 = arrayHeader[1];
      const parts = path6.split(".");
      const name = parts.pop().trim().replace(/^["']|["']$/g, "");
      const parent = parts.length === 0 ? root : tableAt(root, parts.join("."));
      if (!Array.isArray(parent[name])) parent[name] = [];
      const entry = {};
      parent[name].push(entry);
      current = entry;
      continue;
    }
    const header = /^\[\s*([A-Za-z0-9_."'\s-]+?)\s*\]$/.exec(line);
    if (header !== null) {
      current = tableAt(root, header[1]);
      continue;
    }
    const assignment = ASSIGNMENT.exec(line);
    if (assignment === null) continue;
    const key = assignment[1].replace(/^["']|["']$/g, "");
    const value = decode(assignment[2]);
    if (value === void 0) continue;
    current[key] = value;
  }
  return root;
}
function mergeLayers(layers) {
  const merged = {};
  const merge = (base, override) => {
    const out = { ...base };
    for (const [key, value] of Object.entries(override)) {
      const existing = out[key];
      const bothTables = typeof existing === "object" && existing !== null && !Array.isArray(existing) && typeof value === "object" && value !== null && !Array.isArray(value);
      out[key] = bothTables ? merge(existing, value) : value;
    }
    return out;
  };
  for (const layer of layers) {
    if (typeof layer !== "object" || layer === null) continue;
    Object.assign(merged, merge(merged, layer));
  }
  return merged;
}
function pick(doc, key) {
  let node = doc;
  for (const part of key.split(".")) {
    if (typeof node !== "object" || node === null || Array.isArray(node)) return void 0;
    node = node[part];
  }
  return node;
}

// src/core/frontmatter.js
var FENCE = /^---[ \t]*$/;
var SCALAR = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/;
var LIST_ITEM = /^[ \t]+-[ \t]+(.*)$/;
function scalar(raw) {
  const text = raw.trim();
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1).replace(/\\"/g, '"');
  }
  return text;
}
function bare(text) {
  if (text === "true") return true;
  if (text === "false") return false;
  if (/^[+-]?\d+$/.test(text)) return Number.parseInt(text, 10);
  if (/^[+-]?\d*\.\d+$/.test(text)) return Number.parseFloat(text);
  return text;
}
function readFrontmatter(text) {
  const lines = String(text).split("\n");
  const data = /* @__PURE__ */ new Map();
  if (lines.length === 0 || !FENCE.test(lines[0].replace(/^\uFEFF/, ""))) {
    return { data, body: String(text) };
  }
  let end = lines.length;
  for (let i = 1; i < lines.length; i += 1) {
    if (FENCE.test(lines[i])) {
      end = i;
      break;
    }
  }
  let openList = null;
  for (let i = 1; i < end; i += 1) {
    const line = lines[i];
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const item = LIST_ITEM.exec(line);
    if (item !== null && openList !== null) {
      openList.push(scalar(item[1]));
      continue;
    }
    const entry = SCALAR.exec(line);
    if (entry === null) continue;
    const [, key, value] = entry;
    if (value.trim() === "") {
      openList = [];
      data.set(key, openList);
      continue;
    }
    openList = null;
    const text2 = value.trim();
    const quoted = text2.startsWith("'") || text2.startsWith('"');
    if (!quoted && text2.startsWith("[") && text2.endsWith("]")) {
      const inner = text2.slice(1, -1).trim();
      data.set(key, inner === "" ? [] : inner.split(",").map((item2) => scalar(item2.trim())));
      continue;
    }
    data.set(key, quoted ? scalar(text2) : bare(text2));
  }
  for (const [key, value] of data) {
    if (Array.isArray(value) && value.length === 0) data.delete(key);
  }
  return { data, body: lines.slice(end + 1).join("\n") };
}
function stringOf(data, key) {
  const value = data.get(key);
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}
function idOf(data, key) {
  const value = data.get(key);
  if (typeof value === "string") return value.trim() === "" ? null : value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}
function listOf(data, key) {
  const value = data.get(key);
  return Array.isArray(value) ? value : [];
}

// src/core/config.js
var PROJECT_ROOT = /\{project-root\}\/?/g;
var CONFIG_LAYERS = [
  "_bmad/config.toml",
  "_bmad/custom/config.toml",
  "_bmad/custom/config.user.toml"
];
function resolveProjectPath(value) {
  return String(value).replace(PROJECT_ROOT, "").replace(/^\.?\//, "").replace(/\/+$/, "");
}
function resolveConfig(texts) {
  const layers = [];
  let seen = 0;
  for (const text of texts) {
    if (typeof text !== "string") continue;
    layers.push(parseToml(text));
    seen += 1;
  }
  const merged = mergeLayers(layers);
  const folder = pick(merged, "core.output_folder");
  const active = pick(merged, "core.active_initiative");
  return {
    outputFolder: typeof folder === "string" && folder !== "" ? resolveProjectPath(folder) : null,
    activeInitiative: typeof active === "string" && active !== "" ? active.replace(/\/+$/, "") : null,
    layers: seen
  };
}
function detectedVersion(probe) {
  if (probe.config.outputFolder !== null && probe.initiatives > 0) return "v7";
  if (probe.hasSprintStatus) return "v6";
  if (probe.config.outputFolder !== null) return "v7";
  return "none";
}

// src/core/store.js
function stringList(value) {
  return Array.isArray(value) ? value.map(String) : [];
}
var LEAF_TYPES = /* @__PURE__ */ new Set(["story", "spike", "bug"]);
function slugify(title) {
  return String(title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
function readEpicIndex(text) {
  if (typeof text !== "string") return [];
  const doc = parseToml(text);
  const rows = Array.isArray(doc.epic) ? doc.epic : [];
  return rows.filter((row) => typeof row.slug === "string" && row.slug !== "").map((row) => ({
    id: row.id ?? null,
    slug: row.slug,
    title: row.title ?? "",
    after: stringList(row.after),
    covers: stringList(row.covers),
    invariants: stringList(row.invariants),
    okrs: stringList(row.okrs),
    context: stringList(row.context)
  }));
}
function readInitiativeIndex(text) {
  if (typeof text !== "string") return [];
  const doc = parseToml(text);
  const rows = Array.isArray(doc.initiative) ? doc.initiative : [];
  return rows.filter((row) => typeof row.slug === "string" && row.slug !== "").map((row) => ({
    id: row.id ?? null,
    slug: row.slug,
    title: typeof row.title === "string" ? row.title : "",
    after: stringList(row.after),
    covers: stringList(row.covers),
    invariants: stringList(row.invariants),
    okrs: stringList(row.okrs),
    context: stringList(row.context)
  }));
}
function readStoryIndex(text) {
  if (typeof text !== "string") return [];
  const doc = parseToml(text);
  const rows = Array.isArray(doc.entry) ? doc.entry : [];
  return rows.map((row) => ({
    id: String(row.id ?? ""),
    type: typeof row.type === "string" ? row.type : "story",
    title: typeof row.title === "string" ? row.title : "",
    v6Key: typeof row.v6_key === "string" ? row.v6_key : null,
    // what this ticket waits for, in `<epic id>.<entry id>` refs
    after: stringList(row.after),
    covers: stringList(row.covers),
    invariants: stringList(row.invariants),
    okrs: stringList(row.okrs),
    context: stringList(row.context),
    hitl: row.hitl === true,
    // a ticket the store still has to settle before it can be started
    refine: row.refine === true
  }));
}
function readLeaf(text, path6) {
  const { data } = readFrontmatter(text);
  return {
    path: path6,
    id: idOf(data, "id"),
    type: stringOf(data, "type"),
    title: stringOf(data, "title"),
    // an absent status is the empty string, which the store maps to backlog
    status: stringOf(data, "status") ?? "",
    assignee: stringOf(data, "assignee"),
    risk: stringOf(data, "risk"),
    estimate: stringOf(data, "estimate"),
    review: stringOf(data, "review"),
    blockedReason: stringOf(data, "blocked_reason")
  };
}
function classify(text) {
  const { data } = readFrontmatter(text);
  const type = stringOf(data, "type");
  if (type !== null && LEAF_TYPES.has(type)) return "leaf";
  if (idOf(data, "ticket") !== null) return "plan";
  return "other";
}
function readPlan(text, path6) {
  const { data, body } = readFrontmatter(text);
  return {
    path: path6,
    // Review patches a build wrote down and never ticked off. Counting them is
    // the whole of B3: a ticked box is a patch that was applied.
    openPatches: (body.match(/^[ \t]*[-*][ \t]+\[[ \t]\][ \t]+\[Review\]\[Patch\]/gm) ?? []).length,
    totalPatches: (body.match(/\[Review\]\[Patch\]/g) ?? []).length,
    title: stringOf(data, "title"),
    type: stringOf(data, "type"),
    ticket: idOf(data, "ticket"),
    status: stringOf(data, "status") ?? "",
    blockedReason: stringOf(data, "blocked_reason"),
    baseline: stringOf(data, "baseline_revision") ?? stringOf(data, "baseline_commit"),
    context: listOf(data, "context")
  };
}

// src/core/deferred.js
var SECTION = /^##[ \t]+Deferred from:[ \t]*(.*?)[ \t]*$/;
var BULLET = /^[ \t]*[-*][ \t]+(.*)$/;
var DATE = /\((\d{4}-\d{2}-\d{2})\)[ \t]*$/;
function parseDeferred(text) {
  if (typeof text !== "string") return { sections: [], count: 0 };
  const sections = [];
  let current = null;
  for (const line of text.split("\n")) {
    const heading = SECTION.exec(line);
    if (heading !== null) {
      const raw = heading[1];
      const dated = DATE.exec(raw);
      current = {
        source: dated === null ? raw : raw.slice(0, dated.index).trim(),
        date: dated === null ? null : dated[1],
        items: []
      };
      sections.push(current);
      continue;
    }
    if (/^##[ \t]/.test(line)) {
      current = null;
      continue;
    }
    const bullet = BULLET.exec(line);
    if (bullet === null || current === null) continue;
    const item = bullet[1].trim();
    if (item !== "") current.items.push(item);
  }
  const counted = sections.filter((section) => section.items.length > 0);
  return {
    sections: counted,
    count: counted.reduce((total, section) => total + section.items.length, 0)
  };
}

// src/core/requirements.js
var BOLD = /^[-*+][ \t]+\*\*([A-Za-z0-9][A-Za-z0-9.-]*)[ \t]*[\u2014\u2013-][ \t]*(.+?):\*\*[ \t]*(.*)$/;
var PLAIN = /^[-*+][ \t]+(R\d+)\b[ \t]*(?:\(([^)]*)\))?[ \t]*:?[ \t]*(.*)$/;
var SPEC_SECTIONS = /* @__PURE__ */ new Set(["Requirements", "Capabilities", "Capabilities Matrix"]);
var SECTION_HEADING = /^##[ \t]+(.+?)[ \t]*$/;
var OTHER_SECTION = /^##[ \t]+/;
var FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})/;
var FENCE_CLOSE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
var HTML_COMMENT = /<!--[\s\S]*?-->/g;
var DECLARED_ID_RE = /^(?=[A-Z0-9.-]*[0-9])(?:[A-Z][A-Z0-9]{0,5}(?:-[A-Z0-9]+)+|R[0-9]+[A-Za-z]?|(?!E2E\b)E[0-9]+[A-Za-z]?)(?:\.[0-9]+)?(?![0-9A-Za-z_-]|\.[0-9A-Za-z])/;
var DECL_SEP_RE = /^[`*]*[ \t]*(?:[:(\u2014\u2013]|--(?![A-Za-z0-9])|-[ \t])/;
var SOURCE_PAREN_RE = /^[ \t]*\(([^)]*)\)[ \t]*(?:[:\u2014\u2013-][ \t]*)?(.*)$/;
var REST_SEP_RE = /^[ \t]*(?:[:\u2014\u2013]|--(?![A-Za-z0-9])|-[ \t])[ \t]*(.*)$/;
var PARKED_RE = /^[ \t]*(?:[-*+][ \t]+)?(?:\*\*[ \t]*)?(?:Parked|Dropped)(?:\*\*)?:[ \t]*(.+)$/i;
function stripCommentsAndFences(text) {
  const withoutComments = String(text).replace(/\r\n/g, "\n").replace(HTML_COMMENT, "");
  const out = [];
  let fenceChar = null;
  let fenceLen = 0;
  for (const line of withoutComments.split("\n")) {
    if (fenceChar !== null) {
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      fenceChar = open[1][0];
      fenceLen = open[1].length;
      continue;
    }
    out.push(line);
  }
  return out;
}
function parseRequirements(text) {
  if (typeof text !== "string") return [];
  const found = [];
  let inside = false;
  for (const line of stripCommentsAndFences(text)) {
    const heading = SECTION_HEADING.exec(line);
    if (heading !== null) {
      inside = SPEC_SECTIONS.has(heading[1].trim());
      continue;
    }
    if (!inside) continue;
    if (OTHER_SECTION.test(line)) {
      inside = false;
      continue;
    }
    const trimmed = line.trim();
    const bold = BOLD.exec(trimmed);
    if (bold !== null) {
      const [, id2, name, body] = bold;
      found.push({ id: id2, source: name.trim(), text: body.trim() });
      continue;
    }
    const plain = PLAIN.exec(trimmed);
    if (plain !== null) {
      const [, id2, source, body] = plain;
      found.push({ id: id2, source: (source ?? "").trim(), text: body.trim() });
      continue;
    }
    const strippedBullet = trimmed.replace(/^(?:[-*+]|\d+[.)])[ \t]+/, "");
    if (strippedBullet === trimmed) continue;
    const unwrapped = strippedBullet.replace(/^[`*]+/, "");
    const idMatch = DECLARED_ID_RE.exec(unwrapped);
    if (idMatch === null) continue;
    const id = idMatch[0];
    const afterId = unwrapped.slice(id.length);
    if (!DECL_SEP_RE.test(afterId)) continue;
    const rest = afterId.replace(/^[`*]+/, "");
    const paren = SOURCE_PAREN_RE.exec(rest);
    if (paren !== null) {
      found.push({ id, source: paren[1].trim(), text: paren[2].trim() });
    } else {
      const bodyMatch = REST_SEP_RE.exec(rest);
      found.push({ id, source: "", text: (bodyMatch ? bodyMatch[1] : rest).trim() });
    }
  }
  return found;
}
function parseParkedIds(text) {
  if (typeof text !== "string") return [];
  const parked = /* @__PURE__ */ new Set();
  let insideNotes = false;
  for (const line of stripCommentsAndFences(text)) {
    const heading = SECTION_HEADING.exec(line);
    if (heading !== null) {
      insideNotes = heading[1].trim() === "Notes";
      continue;
    }
    if (!insideNotes) continue;
    const match = PARKED_RE.exec(line);
    if (match === null) continue;
    for (const rawTok of match[1].split(/[\s,;()\u2014\u2013:]+/)) {
      const cleanTok = rawTok.replace(/^[`*]+|[`*.:]+$/g, "");
      if (!cleanTok) continue;
      if (cleanTok.toLowerCase() === "and" || cleanTok === "&") continue;
      if (DECLARED_ID_RE.test(cleanTok)) {
        parked.add(cleanTok);
      } else {
        break;
      }
    }
  }
  return [...parked];
}
function coverageOf(initiative) {
  const coverage = /* @__PURE__ */ new Map();
  const add = (id, entry) => {
    if (!coverage.has(id)) coverage.set(id, []);
    coverage.get(id).push(entry);
  };
  for (const epic of initiative.epics) {
    for (const id of epic.covers ?? []) {
      add(id, { ref: epic.slug, epic: epic.slug, status: epic.status, container: true });
    }
    for (const ticket of epic.tickets) {
      for (const id of ticket.covers ?? []) {
        add(id, { ref: ticket.ref, epic: epic.slug, status: ticket.status, container: false });
      }
    }
  }
  return coverage;
}
function coverageState(covering) {
  if (covering === void 0 || covering.length === 0) return "uncovered";
  const settled = covering.filter((entry) => entry.status === "done" || entry.status === "dropped");
  if (settled.length === covering.length) return "covered";
  return "partial";
}

// src/core/ux.js
var UX_PREFIX = "ux-";
var UX_PATTERNS = /^##[ \t]+Component Patterns[ \t]*$/;
var UX_PATTERN = /^###[ \t]+(.+?)[ \t]*$/;
var UX_OTHER_SECTION = /^##[ \t]+/;
var UX_NOTE = /[\uFF08(].*?[)\uFF09]|\*\(.*?\)\*|\*.*?\*/g;
function normalise(text) {
  return String(text).replace(UX_NOTE, " ").toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}
function parseUxRun(entries) {
  const runs = (entries ?? []).filter((entry) => entry.type === "directory" && entry.name.startsWith(UX_PREFIX)).map((entry) => entry.name).sort();
  return runs.length === 0 ? null : runs[runs.length - 1];
}
function parseComponentPatterns(experience) {
  if (typeof experience !== "string") return [];
  const patterns = [];
  let inside = false;
  for (const line of String(experience).split("\n")) {
    if (UX_PATTERNS.test(line)) {
      inside = true;
      continue;
    }
    if (!inside) continue;
    if (UX_OTHER_SECTION.test(line)) {
      inside = false;
      continue;
    }
    const heading = UX_PATTERN.exec(line);
    if (heading === null) continue;
    const raw = heading[1];
    patterns.push({
      name: raw.replace(UX_NOTE, " ").replace(/\s+/g, " ").trim(),
      deferred: /deferred/i.test(raw)
    });
  }
  return patterns;
}
function deliveredBy(name, tickets) {
  const wanted = normalise(name);
  if (wanted === "") return [];
  const tight = wanted.replace(/ /g, "");
  return tickets.filter((ticket) => {
    const text = normalise(ticket.text);
    return text.includes(wanted) || text.replace(/ /g, "").includes(tight);
  }).map((ticket) => ticket.ref);
}

// src/core/model.js
var STATE_OF = {
  "": "backlog",
  draft: "backlog",
  "ready-for-dev": "backlog",
  "in-progress": "in-progress",
  blocked: "in-progress",
  "in-review": "review",
  built: "review",
  done: "done",
  dropped: "dropped"
};
var STATE_ORDER = ["backlog", "in-progress", "review", "done", "dropped"];
var SETTLED = /* @__PURE__ */ new Set(["done", "dropped"]);
var KNOWN_STATUS = new Set(Object.keys(STATE_OF));
var STATUS_ORDER = [...STATE_ORDER, "unknown"];
function containerState(declared, children) {
  if (declared !== null && declared !== "") return stateOf(declared);
  if (children.length === 0) return "backlog";
  if (children.every((state) => SETTLED.has(state))) return "done";
  return "in-progress";
}
function stateOf(status) {
  const word = String(status ?? "");
  return Object.hasOwn(STATE_OF, word) ? STATE_OF[word] : "unknown";
}
function humanise(slug) {
  return String(slug).replace(/^(initiative|epic)-/, "").split(/[-_]+/).filter(Boolean).map((word) => /\d/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}
function readInitiativeTicket(text) {
  if (typeof text !== "string") return { title: null, status: null, type: null };
  const { data } = readFrontmatter(text);
  return {
    title: stringOf(data, "title"),
    status: stringOf(data, "status"),
    type: stringOf(data, "type")
  };
}
function readProgramTicket(text) {
  if (typeof text !== "string") return { title: null, status: null };
  const { data } = readFrontmatter(text);
  return { title: stringOf(data, "title"), status: stringOf(data, "status") };
}
function readEpicTicket(text) {
  if (typeof text !== "string") return { title: null, status: null, parent: null, after: [], covers: [] };
  const { data } = readFrontmatter(text);
  return {
    title: stringOf(data, "title"),
    status: stringOf(data, "status"),
    parent: stringOf(data, "parent"),
    after: listOf(data, "after").map(String),
    covers: listOf(data, "covers").map(String)
  };
}
function ticketStatus(plan, leaf) {
  const word = plan?.status ?? leaf?.status ?? "";
  return stateOf(word);
}
function buildInitiative({
  slug,
  dir,
  ticket,
  deferred,
  ux,
  epics,
  unreadable = 0,
  standaloneEpic = false,
  isBacklog = false
}) {
  const own = readInitiativeTicket(ticket);
  const ledger = parseDeferred(deferred);
  const requirements = [...parseRequirements(ticket)];
  const parkedSet = new Set(parseParkedIds(ticket));
  const built = epics.map((epic) => {
    const header = readEpicTicket(epic.ticket);
    const entries = readStoryIndex(epic.storyIndex);
    const textByPath = new Map((epic.files ?? []).map((file) => [file.path, file.text]));
    const leaves = [];
    const plans = [];
    const ignored = [];
    for (const file of epic.files ?? []) {
      const role = classify(file.text);
      if (role === "leaf") leaves.push(readLeaf(file.text, file.path));
      else if (role === "plan") plans.push(readPlan(file.text, file.path));
      else ignored.push(file.path);
    }
    const usedLeaves = /* @__PURE__ */ new Set();
    const usedPlans = /* @__PURE__ */ new Set();
    const build = (entry) => {
      const leaf = leaves.find((l) => l.id !== null && l.id === entry.id || l.path === `${entry.type}-${slugify(entry.title)}.md`) ?? null;
      if (leaf !== null) usedLeaves.add(leaf.path);
      const plan = plans.find((pl) => pl.ticket === entry.id) ?? null;
      if (plan !== null) usedPlans.add(plan.path);
      const word = plan?.status ?? leaf?.status ?? "";
      return {
        id: entry.id,
        ref: `${epic.id ?? "?"}.${entry.id}`,
        type: entry.type,
        title: leaf?.title ?? entry.title,
        v6Key: entry.v6Key,
        after: entry.after,
        covers: entry.covers,
        invariants: entry.invariants ?? [],
        okrs: entry.okrs ?? [],
        context: entry.context ?? [],
        hitl: entry.hitl,
        assignee: leaf?.assignee ?? null,
        risk: leaf?.risk ?? null,
        estimate: leaf?.estimate ?? null,
        review: leaf?.review ?? null,
        blockedReason: plan?.blockedReason ?? leaf?.blockedReason ?? null,
        word,
        status: ticketStatus(plan, leaf),
        plan,
        leaf,
        linkedBy: plan === null ? "none" : "ticket"
      };
    };
    const tickets = entries.map(build);
    for (const ticket2 of tickets) {
      ticket2.text = [ticket2.leaf?.path, ticket2.plan?.path].filter((path6) => path6 !== void 0 && path6 !== null).map((path6) => textByPath.get(path6) ?? "").join("\n");
    }
    for (const leaf of leaves) {
      if (usedLeaves.has(leaf.path)) continue;
      const leafBase = leaf.path.slice(leaf.path.lastIndexOf("/") + 1).replace(/\.md$/, "");
      const leafKey = leaf.id ?? (isBacklog ? leafBase : null);
      if (leafKey === null) continue;
      if (entries.some((entry) => entry.id === leafKey)) continue;
      const plan = plans.find((pl) => pl.ticket === leafKey || isBacklog && pl.ticket === leafBase) ?? null;
      if (plan !== null) usedPlans.add(plan.path);
      const ticketObj = {
        id: leafKey,
        ref: isBacklog ? leafBase : `${epic.id ?? "?"}.${leafKey}`,
        type: leaf.type ?? "story",
        title: leaf.title ?? leaf.path,
        v6Key: null,
        after: [],
        covers: [],
        invariants: [],
        okrs: [],
        context: plan?.context ?? [],
        hitl: false,
        assignee: leaf.assignee ?? null,
        risk: leaf.risk ?? null,
        estimate: leaf.estimate ?? null,
        review: leaf.review ?? null,
        blockedReason: plan?.blockedReason ?? leaf.blockedReason ?? null,
        word: plan?.status ?? leaf.status,
        status: ticketStatus(plan, leaf),
        plan,
        leaf,
        linkedBy: plan === null ? "none" : "ticket",
        unlisted: !isBacklog
      };
      ticketObj.text = [leaf.path, plan?.path].filter((p) => p !== void 0 && p !== null).map((p) => textByPath.get(p) ?? "").join("\n");
      tickets.push(ticketObj);
    }
    const orphans = plans.filter((pl) => !usedPlans.has(pl.path));
    const epicCovers = epic.covers?.length > 0 ? epic.covers : header.covers;
    const epicAfter = header.after.length > 0 ? header.after : epic.after ?? [];
    return {
      id: epic.id,
      slug: epic.slug,
      // Everything the epic folder says, which is what the design's vocabulary is
      // matched against. Matching per ticket would miss a plan the store does not
      // link, and the question U2 asks is which epic delivers a component anyway.
      corpus: [epic.ticket ?? "", ...(epic.files ?? []).map((file) => file.text)].join("\n"),
      folder: epic.folder,
      after: epicAfter,
      covers: epicCovers,
      invariants: epic.invariants ?? [],
      okrs: epic.okrs ?? [],
      context: epic.context ?? [],
      title: header.title ?? epic.title ?? epic.slug,
      // A container's status is absent until its first ticket starts, which is a
      // statement about the work rather than a gap in the file: it has not
      // started. Rendering that as "unknown" says the opposite.
      status: containerState(header.status, tickets.map((ticket2) => ticket2.status)),
      rawStatus: header.status,
      tickets,
      orphans,
      ignored,
      leaves: leaves.length
    };
  });
  const byStatus = /* @__PURE__ */ new Map();
  let total = 0;
  let unknown = 0;
  for (const epic of built) {
    for (const ticket2 of epic.tickets) {
      total += 1;
      if (ticket2.status === "unknown") unknown += 1;
      byStatus.set(ticket2.status, (byStatus.get(ticket2.status) ?? 0) + 1);
    }
  }
  const seenRequirement = new Set(requirements.map((requirement) => requirement.id));
  for (const epic of epics) {
    for (const id of parseParkedIds(epic.ticket ?? null)) parkedSet.add(id);
    for (const requirement of parseRequirements(epic.ticket ?? null)) {
      if (seenRequirement.has(requirement.id)) continue;
      seenRequirement.add(requirement.id);
      requirements.push({ ...requirement, epic: epic.slug });
    }
  }
  const components = parseComponentPatterns(ux?.experience ?? null).map((pattern) => ({
    ...pattern,
    deliveredBy: pattern.deferred ? [] : built.filter((epic) => deliveredBy(pattern.name, [{ ref: epic.slug, text: epic.corpus }]).length > 0).map((epic) => epic.slug)
  }));
  const corpus = [
    ticket ?? "",
    ...epics.map((epic) => epic.ticket ?? ""),
    ...built.flatMap((epic) => epic.tickets.map((t) => t.text ?? ""))
  ].join("\n");
  return {
    slug,
    dir,
    standaloneEpic,
    isBacklog,
    ux: ux?.run === null || ux?.run === void 0 ? null : {
      run: ux.run,
      // The run is carried when the plan names the folder: the epics document
      // that turns design into work is the initiative's own tickets here.
      claimed: corpus.includes(ux.run),
      components
    },
    title: own.title ?? (isBacklog ? "Backlog" : humanise(slug)),
    status: containerState(own.status, built.map((epic) => epic.status)),
    rawStatus: own.status,
    epics: built,
    requirements,
    parkedIds: [...parkedSet],
    deferred: ledger.sections,
    counts: {
      deferred: ledger.count,
      epics: built.length,
      tickets: total,
      unknown,
      byStatus,
      settled: [...byStatus].filter(([status]) => SETTLED.has(status)).reduce((n, [, c]) => n + c, 0),
      orphanPlans: built.reduce((n, epic) => n + epic.orphans.length, 0),
      ignoredFiles: built.reduce((n, epic) => n + epic.ignored.length, 0)
    },
    unreadable
  };
}
function statusLanes(initiative) {
  const groups = /* @__PURE__ */ new Map();
  for (const epic of initiative.epics) {
    for (const ticket of epic.tickets) {
      const key = ticket.status;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ ...ticket, epic: epic.slug, epicTitle: epic.title });
    }
  }
  const rank = (status) => {
    const index = STATUS_ORDER.indexOf(status);
    return index === -1 ? STATUS_ORDER.length - 1 : index;
  };
  return [...groups].map(([status, tickets]) => ({ status, tickets })).sort((a, b) => rank(a.status) - rank(b.status));
}
function nextStep(initiative) {
  const tickets = initiative.epics.flatMap((epic) => epic.tickets.map((ticket) => ({ ...ticket, epic })));
  const metRefs = new Set(
    tickets.filter((t) => t.status === "done" || t.status === "review").map((t) => t.ref)
  );
  const doneEpicKeys = /* @__PURE__ */ new Set();
  for (const epic of initiative.epics) {
    if (epic.status !== "done") continue;
    if (epic.slug) {
      doneEpicKeys.add(epic.slug);
      doneEpicKeys.add(epic.slug.replace(/^epic-/, ""));
    }
    if (epic.id !== null && epic.id !== void 0) doneEpicKeys.add(String(epic.id));
  }
  const open = tickets.filter((t) => !SETTLED.has(t.status));
  const running = open.find((t) => t.status === "in-progress" && t.word !== "blocked" || t.status === "review");
  if (running !== void 0) return { kind: "continue", ticket: running };
  const ready = open.find((t) => t.status !== "unknown" && t.word !== "blocked" && (t.epic.after ?? []).every((dep) => doneEpicKeys.has(dep)) && (t.after ?? []).every((dep) => metRefs.has(dep)));
  if (ready !== void 0) return { kind: "start", ticket: ready };
  const unsliced = initiative.epics.find((epic) => epic.tickets.length === 0);
  if (unsliced !== void 0) return { kind: "slice", epic: unsliced };
  return { kind: "none" };
}

// src/core/detect.js
var SEVERITY = ["high", "medium", "low"];
var BUCKETS = {
  REQ: "unfinished",
  B1: "unfinished",
  B3: "unfinished",
  U1: "unfinished",
  U2: "unfinished",
  E2: "unfinished",
  C1: "contradiction",
  C2: "contradiction",
  L2: "contradiction",
  L3: "contradiction",
  L4: "contradiction",
  L1: "note",
  E1: "note"
};
function gap({ id, title, severity, subject, subjectKind, evidence, action, items = 1 }) {
  return { id, title, severity, subject, subjectKind, evidence, action, items, bucket: BUCKETS[id] ?? "note" };
}
function ask(text) {
  return { kind: "prompt", label: "Ask agent", payload: text };
}
function detectInitiative(initiative) {
  const gaps = [];
  const unverifiable = [];
  const where = initiative.slug;
  const parked = new Set(initiative.parkedIds ?? []);
  const coverage = coverageOf(initiative);
  const uncovered = (initiative.requirements ?? []).filter((requirement) => !parked.has(requirement.id) && coverageState(coverage.get(requirement.id)) === "uncovered");
  if (uncovered.length > 0) {
    gaps.push(gap({
      id: "REQ",
      items: uncovered.length,
      title: "requirements nothing covers",
      severity: "medium",
      subject: where,
      subjectKind: "initiative",
      evidence: `${uncovered.length} of ${initiative.requirements.length} declared requirement(s) have no epic and no ticket listing them in \`covers\`.`,
      action: ask(
        `In ${where}, these requirements are declared but nothing covers them: ${uncovered.map((r) => r.id).join(", ")}. Add them to the \`covers\` of the epic or ticket that delivers each, or drop the requirement.`
      )
    }));
  }
  const settledTickets = initiative.epics.flatMap((epic) => epic.tickets).filter((ticket) => SETTLED.has(ticket.status));
  const owing = [];
  for (const section of initiative.deferred ?? []) {
    const named = settledTickets.find((ticket) => {
      const file = (ticket.plan?.path ?? ticket.leaf?.path ?? "").split("/").pop();
      return file !== "" && section.source.includes(file);
    });
    if (named !== void 0) owing.push({ section, ticket: named });
  }
  if (owing.length > 0) {
    const count = owing.reduce((n, entry) => n + entry.section.items.length, 0);
    gaps.push(gap({
      id: "B1",
      items: count,
      title: "finished tickets that still owe work",
      severity: "medium",
      subject: where,
      subjectKind: "initiative",
      evidence: `${count} deferred item(s) were set aside by a ticket the store now calls settled (${owing.map((entry) => entry.ticket.ref).join(", ")}).`,
      action: ask(
        `In ${where}, ${count} deferred item(s) came from tickets that are now settled. Decide for each whether it is still owed: ${owing.flatMap((entry) => entry.section.items).slice(0, 3).join(" | ")}`
      )
    }));
  }
  const patched = initiative.epics.flatMap((epic) => epic.tickets).filter((ticket) => SETTLED.has(ticket.status) && (ticket.plan?.openPatches ?? 0) > 0);
  if (patched.length > 0) {
    const count = patched.reduce((n, ticket) => n + ticket.plan.openPatches, 0);
    gaps.push(gap({
      id: "B3",
      items: count,
      title: "review patches never applied",
      severity: "high",
      subject: where,
      subjectKind: "initiative",
      evidence: `${count} unticked [Review][Patch] item(s) across ${patched.length} settled ticket(s).`,
      action: ask(
        `In ${where}, these settled tickets still have unticked [Review][Patch] items: ${patched.map((ticket) => `${ticket.ref} (${ticket.plan.openPatches})`).join(", ")}. Apply them or tick them off.`
      )
    }));
  }
  if (initiative.ux !== null && initiative.ux !== void 0 && !initiative.ux.claimed) {
    gaps.push(gap({
      id: "U1",
      title: "UX run not carried into the plan",
      severity: "medium",
      subject: initiative.ux.run,
      subjectKind: "area",
      evidence: "the UX design run exists, and no ticket or epic names any part of it.",
      action: ask(
        `The UX design run ${initiative.ux.run} exists, and nothing in ${where}'s ticket store cites it. Tell me whether its decisions are already covered elsewhere, whether it should feed the plan, or whether it is superseded and can be retired.`
      )
    }));
  }
  const undelivered = (initiative.ux?.components ?? []).filter((component) => !component.deferred && component.deliveredBy.length === 0);
  if (undelivered.length > 0) {
    gaps.push(gap({
      id: "U2",
      items: undelivered.length,
      title: "UX components no epic delivers",
      severity: "medium",
      subject: where,
      subjectKind: "initiative",
      evidence: `${undelivered.length} component pattern(s) in ${initiative.ux.run} are named by no epic or ticket, so nothing in the plan builds them.`,
      action: ask(
        `In ${where}, these UX component patterns are named nowhere in the plan: ${undelivered.map((component) => component.name).join(", ")}. Either plan them into an epic, or record in EXPERIENCE.md that they are deferred or dropped.`
      )
    }));
  }
  for (const epic of initiative.epics) {
    const unsliced = detectUnslicedEpic(epic);
    if (unsliced !== null) gaps.push(unsliced);
  }
  const ignored = initiative.epics.flatMap((epic) => epic.ignored.map((path6) => ({ epic, path: path6 })));
  if (ignored.length > 0) {
    const example = ignored[0];
    gaps.push(gap({
      id: "L1",
      items: ignored.length,
      title: "ticket files the store cannot read",
      severity: "high",
      subject: where,
      subjectKind: "initiative",
      evidence: `${ignored.length} file(s) in a ticket folder are neither a leaf ticket nor a plan, so the store ignores them and reports their tickets as backlog.`,
      action: ask(
        `In ${where}, ${ignored.length} ticket file(s) are invisible to the store: ${example.path} and others. Each needs \`type: story\` (or spike/bug) to be a leaf, or a \`ticket: <id>\` key to be a plan. Then re-run \`tickets.py status\`.`
      )
    }));
  }
  const unlisted = initiative.isBacklog ? [] : initiative.epics.flatMap((epic) => epic.tickets.filter((ticket) => ticket.unlisted === true).map((ticket) => ({ epic, ticket })));
  if (unlisted.length > 0) {
    gaps.push(gap({
      id: "L2",
      items: unlisted.length,
      title: "ticket files no index entry lists",
      severity: "medium",
      subject: where,
      subjectKind: "initiative",
      evidence: `${unlisted.length} leaf ticket(s) exist on disk with no entry in any ticket index.`,
      action: ask(
        `These tickets in ${where} have a file but no index entry: ${unlisted.map(({ ticket }) => ticket.ref).join(", ")}. Add the entry or remove the file.`
      )
    }));
  }
  const orphans = initiative.epics.flatMap((epic) => epic.orphans.map((plan) => ({ epic, plan })));
  if (orphans.length > 0) {
    gaps.push(gap({
      id: "L3",
      items: orphans.length,
      title: "plans no ticket claims",
      severity: "medium",
      subject: where,
      subjectKind: "initiative",
      evidence: `${orphans.length} plan file(s) correspond to no entry in any ticket index.`,
      action: ask(
        `These plan files in ${where} belong to no ticket index entry: ${orphans.map(({ plan }) => plan.path).join(", ")}. Add the ticket or delete the file.`
      )
    }));
  }
  const odd = initiative.epics.flatMap((epic) => epic.tickets.filter((ticket) => ticket.status === "unknown").map((ticket) => ({ epic, ticket })));
  if (odd.length > 0) {
    gaps.push(gap({
      id: "L4",
      items: odd.length,
      title: "status words the store does not define",
      severity: "medium",
      subject: where,
      subjectKind: "initiative",
      evidence: `${odd.length} ticket(s) carry a status word the store does not recognise, so they are counted in no lane it defines.`,
      action: ask(`These statuses are unrecognised: ${odd.map(({ ticket }) => `${ticket.ref}=${ticket.word}`).join(", ")}. Confirm what they mean.`)
    }));
  }
  for (const epic of initiative.epics) {
    if (epic.status === null || !SETTLED.has(epic.status)) continue;
    const open = epic.tickets.filter((ticket) => !SETTLED.has(ticket.status));
    if (open.length === 0) continue;
    gaps.push(gap({
      id: "C1",
      title: "epic settled with open tickets",
      severity: "high",
      subject: epic.slug,
      subjectKind: "epic",
      evidence: `the epic says ${epic.status}, but ${open.length} of its tickets are not settled.`,
      action: ask(
        `Epic ${epic.slug} is marked ${epic.status} while ${open.map((t) => t.ref).join(", ")} are not settled. Reopen the epic or close those tickets.`
      )
    }));
  }
  if (initiative.status !== null && SETTLED.has(initiative.status)) {
    const open = initiative.epics.flatMap((epic) => epic.tickets.filter((ticket) => !SETTLED.has(ticket.status)));
    if (open.length > 0) {
      gaps.push(gap({
        id: "C2",
        title: "initiative settled with open tickets",
        severity: "high",
        subject: where,
        subjectKind: "initiative",
        evidence: `the initiative says ${initiative.status}, but ${open.length} tickets inside it are not settled.`,
        action: ask(
          `Initiative ${where} is marked ${initiative.status} while ${open.length} tickets are open. Reopen it or settle the tickets.`
        )
      }));
    }
  }
  const empty = detectEmptyInitiative(initiative);
  if (empty !== null) gaps.push(empty);
  return { gaps, unverifiable };
}
function detectUnslicedEpic(epic) {
  if (epic.tickets.length > 0) return null;
  return gap({
    id: "E2",
    title: "epic has no stories",
    severity: "medium",
    subject: epic.slug,
    subjectKind: "epic",
    evidence: "the epic exists and its ticket store lists no stories, so nothing in it can start.",
    action: ask(
      `/bmad-agent-po Plan epic ${epic.slug} ("${epic.title}"). Its ticket store lists no stories yet: refine it, then write its stories so the work can be started.`
    )
  });
}
function detectEmptyInitiative(initiative) {
  if (initiative.isBacklog || initiative.counts.epics > 0) return null;
  return gap({
    id: "E1",
    title: "initiative declares no epics",
    severity: "low",
    subject: initiative.slug,
    subjectKind: "initiative",
    evidence: "the initiative folder exists and its ticket store lists no epics.",
    action: ask(
      `Initiative ${initiative.slug} has no epics in its ticket store. Either it has not been sliced yet, or it is finished and can be archived.`
    )
  });
}

// src/core/scan.js
var READ_CONCURRENCY = 8;
var INITIATIVE_PREFIX = "initiative-";
var PROGRAM_PREFIX = "program-";
var EPIC_PREFIX = "epic-";
var BACKLOG_DIR = "backlog";
async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (; ; ) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}
function join(dir, name) {
  return dir === "" ? name : `${dir.replace(/\/+$/, "")}/${name}`;
}
async function tryRead(io, path6, signal) {
  try {
    return await io.read(path6, signal);
  } catch {
    return null;
  }
}
async function tryList(io, path6, signal) {
  try {
    return await io.list(path6, signal);
  } catch {
    return [];
  }
}
async function readEpic(io, initiativeDir, row, signal, unreadable) {
  const folder = join(join(initiativeDir, "tickets"), row.slug);
  const [ticket, storyIndex, listing] = await Promise.all([
    tryRead(io, join(folder, `${row.slug}.md`), signal),
    tryRead(io, join(join(folder, "tickets"), "tickets.toml"), signal),
    tryList(io, join(folder, "tickets"), signal)
  ]);
  const names = listing.filter((entry) => entry.type === "file" && entry.name.endsWith(".md")).map((entry) => entry.name).sort();
  const files = await mapLimit(names, READ_CONCURRENCY, async (name) => {
    const path6 = join(join(folder, "tickets"), name);
    const text = await tryRead(io, path6, signal);
    if (text === null) {
      unreadable.push({ path: path6, error: "listed but unreadable" });
      return null;
    }
    return { path: path6, text };
  });
  return { ...row, folder, ticket, storyIndex, files: files.filter(Boolean) };
}
async function readInitiative(io, parentDir, name, signal, unreadable) {
  const dir = join(parentDir, name);
  const slug = name.slice(INITIATIVE_PREFIX.length);
  const before = unreadable.length;
  const [ticket, indexText, deferred, listing] = await Promise.all([
    tryRead(io, join(dir, `${name}.md`), signal),
    tryRead(io, join(join(dir, "tickets"), "tickets.toml"), signal),
    tryRead(io, join(dir, "deferred-work.md"), signal),
    tryList(io, dir, signal)
  ]);
  const uxRun = parseUxRun(listing);
  const experience = uxRun === null ? null : await tryRead(io, join(join(dir, uxRun), "EXPERIENCE.md"), signal);
  const rows = readEpicIndex(indexText);
  const epics = await mapLimit(rows, READ_CONCURRENCY, (row) => readEpic(io, dir, row, signal, unreadable));
  return buildInitiative({
    slug,
    dir,
    ticket,
    deferred,
    ux: { run: uxRun, experience },
    epics,
    unreadable: unreadable.length - before
  });
}
async function readProgram(io, outputFolder, name, signal, unreadable) {
  const dir = join(outputFolder, name);
  const slug = name.slice(PROGRAM_PREFIX.length);
  const before = unreadable.length;
  const [ticket, indexText] = await Promise.all([
    tryRead(io, join(dir, `${name}.md`), signal),
    tryRead(io, join(join(dir, "tickets"), "tickets.toml"), signal)
  ]);
  const rows = readInitiativeIndex(indexText);
  const children = await mapLimit(rows, READ_CONCURRENCY, (row) => readInitiative(io, join(dir, "tickets"), row.slug, signal, unreadable));
  const header = readProgramTicket(ticket);
  return {
    program: {
      slug,
      dir,
      title: header.title ?? humanise(slug),
      status: containerState(header.status, children.map((child) => child.status)),
      rawStatus: header.status,
      initiatives: children.map((child) => child.slug),
      unreadable: unreadable.length - before
    },
    initiatives: children
  };
}
async function readStandaloneEpic(io, outputFolder, name, signal, unreadable) {
  const folder = join(outputFolder, name);
  const slug = name.slice(EPIC_PREFIX.length);
  const before = unreadable.length;
  const [ticket, storyIndex, listing, folderListing, deferred] = await Promise.all([
    tryRead(io, join(folder, `${name}.md`), signal),
    tryRead(io, join(join(folder, "tickets"), "tickets.toml"), signal),
    tryList(io, join(folder, "tickets"), signal),
    tryList(io, folder, signal),
    tryRead(io, join(folder, "deferred-work.md"), signal)
  ]);
  if (ticket === null) return null;
  const uxRun = parseUxRun(folderListing);
  const experience = uxRun === null ? null : await tryRead(io, join(join(folder, uxRun), "EXPERIENCE.md"), signal);
  const names = listing.filter((entry) => entry.type === "file" && entry.name.endsWith(".md")).map((entry) => entry.name).sort();
  const files = await mapLimit(names, READ_CONCURRENCY, async (fileName) => {
    const filePath = join(join(folder, "tickets"), fileName);
    const text = await tryRead(io, filePath, signal);
    if (text === null) {
      unreadable.push({ path: filePath, error: "listed but unreadable" });
      return null;
    }
    return { path: filePath, text };
  });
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
      files: files.filter(Boolean)
    }],
    unreadable: unreadable.length - before,
    standaloneEpic: true
  });
}
async function readBacklog(io, outputFolder, signal, unreadable) {
  const dir = join(outputFolder, BACKLOG_DIR);
  const before = unreadable.length;
  const listing = await tryList(io, dir, signal);
  const names = listing.filter((entry) => entry.type === "file" && entry.name.endsWith(".md")).map((entry) => entry.name).sort();
  if (names.length === 0) return null;
  const files = await mapLimit(names, READ_CONCURRENCY, async (fileName) => {
    const filePath = join(dir, fileName);
    const text = await tryRead(io, filePath, signal);
    if (text === null) {
      unreadable.push({ path: filePath, error: "listed but unreadable" });
      return null;
    }
    return { path: filePath, text };
  });
  const loaded = files.filter(Boolean);
  if (loaded.length === 0) return null;
  return buildInitiative({
    slug: BACKLOG_DIR,
    dir,
    ticket: null,
    deferred: null,
    ux: { run: null, experience: null },
    epics: [{
      id: "backlog",
      slug: BACKLOG_DIR,
      title: "Backlog",
      folder: dir,
      ticket: null,
      storyIndex: null,
      files: loaded
    }],
    unreadable: unreadable.length - before,
    isBacklog: true
  });
}
async function scanProject(io, signal) {
  const unreadable = [];
  const layers = await Promise.all(
    CONFIG_LAYERS.map((path6) => tryRead(io, path6, signal))
  );
  const config = resolveConfig(layers);
  const hasBmad = await io.stat("_bmad/config.toml", signal).then((r) => r.ok).catch(() => false);
  const hasSprintStatus = await io.stat("_bmad-output/implementation-artifacts/sprint-status.yaml", signal).then((r) => r.ok).catch(() => false);
  if (config.outputFolder === null) {
    return { version: hasBmad ? "v6" : "none", config, initiatives: [], unreadable };
  }
  const listing = await tryList(io, config.outputFolder, signal);
  const names = listing.filter((entry) => entry.type === "directory" && entry.name.startsWith(INITIATIVE_PREFIX)).map((entry) => entry.name).sort();
  const programNames = listing.filter((entry) => entry.type === "directory" && entry.name.startsWith(PROGRAM_PREFIX)).map((entry) => entry.name).sort();
  const standaloneEpicNames = listing.filter((entry) => entry.type === "directory" && entry.name.startsWith(EPIC_PREFIX)).map((entry) => entry.name).sort();
  const hasBacklogDir = listing.some((entry) => entry.type === "directory" && entry.name === BACKLOG_DIR);
  const [initiatives, programs, standaloneEpics, backlog] = await Promise.all([
    mapLimit(names, READ_CONCURRENCY, (name) => readInitiative(io, config.outputFolder, name, signal, unreadable)),
    mapLimit(programNames, READ_CONCURRENCY, (name) => readProgram(io, config.outputFolder, name, signal, unreadable)),
    mapLimit(standaloneEpicNames, READ_CONCURRENCY, (name) => readStandaloneEpic(io, config.outputFolder, name, signal, unreadable)),
    hasBacklogDir ? readBacklog(io, config.outputFolder, signal, unreadable) : Promise.resolve(null)
  ]);
  for (const { program, initiatives: children } of programs) {
    for (const child of children) child.program = program.slug;
  }
  const allInitiatives = [
    ...initiatives,
    ...programs.flatMap((entry) => entry.initiatives),
    ...standaloneEpics.filter(Boolean),
    ...backlog ? [backlog] : []
  ];
  return {
    version: detectedVersion({
      config,
      hasSprintStatus,
      initiatives: allInitiatives.length
    }),
    config,
    initiatives: allInitiatives,
    programs: programs.map((entry) => entry.program),
    unreadable
  };
}

// src/core/node-io.js
import fs from "node:fs/promises";
import path from "node:path";
function resolveInside(rootDir, relPath) {
  const root = path.resolve(rootDir);
  const cleaned = String(relPath ?? "").replace(/^[/\\]+/, "");
  const target = path.resolve(root, cleaned);
  const rel = path.relative(root, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path escapes workspace root: ${relPath}`);
  }
  return target;
}
function createNodeIo(rootDir) {
  const root = path.resolve(rootDir);
  return {
    rootDir: root,
    absPath(relPath) {
      return resolveInside(root, relPath);
    },
    async read(relPath, signal) {
      const target = resolveInside(root, relPath);
      return fs.readFile(target, { encoding: "utf8", signal });
    },
    async list(relPath, signal) {
      if (signal?.aborted) throw new Error("Aborted");
      const target = resolveInside(root, relPath);
      const entries = await fs.readdir(target, { withFileTypes: true });
      return entries.map((entry) => ({
        name: entry.name,
        type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other"
      }));
    },
    async stat(relPath, signal) {
      if (signal?.aborted) return { ok: false, code: "ABORTED" };
      try {
        const target = resolveInside(root, relPath);
        const info = await fs.stat(target);
        return { ok: true, isDirectory: info.isDirectory(), isFile: info.isFile(), mtimeMs: info.mtimeMs };
      } catch (err) {
        return { ok: false, code: err?.code ?? "ENOENT" };
      }
    }
  };
}

// src/core/github-io.js
import { execFile } from "node:child_process";
import { promisify } from "node:util";
var execFileAsync = promisify(execFile);
var OWNER_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;
function parseGitHubWorkspace(raw) {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') || s.startsWith("'") && s.endsWith("'")) {
    s = s.slice(1, -1).trim();
  }
  if (!s) return null;
  if (s.startsWith("/") || s.startsWith("~") || s.startsWith(".") || s.startsWith("file://") || /^[A-Za-z]:[\\/]/.test(s)) {
    return null;
  }
  let owner = null;
  let repo = null;
  let ref = null;
  if (s.startsWith("github:")) {
    const rest = s.slice("github:".length).trim();
    const atIdx = rest.indexOf("@");
    const slug = (atIdx >= 0 ? rest.slice(0, atIdx) : rest).replace(/\.git$/i, "").replace(/\/+$/, "");
    ref = atIdx >= 0 ? rest.slice(atIdx + 1).trim() || null : null;
    if (OWNER_REPO_RE.test(slug)) {
      ;
      [owner, repo] = slug.split("/");
    }
  } else if (/^https?:\/\/github\.com\//i.test(s)) {
    try {
      const u = new URL(s);
      const segs = u.pathname.split("/").filter(Boolean);
      if (segs.length >= 2) {
        owner = segs[0];
        repo = segs[1].replace(/\.git$/i, "");
        if (segs[2] === "tree" && segs[3]) {
          ref = segs.slice(3).join("/");
        }
      }
    } catch {
      return null;
    }
  } else if (/^git@github\.com:/i.test(s)) {
    const slug = s.slice("git@github.com:".length).replace(/\.git$/i, "").replace(/\/+$/, "");
    if (OWNER_REPO_RE.test(slug)) {
      ;
      [owner, repo] = slug.split("/");
    }
  } else {
    const atIdx = s.indexOf("@");
    const slug = (atIdx >= 0 ? s.slice(0, atIdx) : s).replace(/\.git$/i, "");
    ref = atIdx >= 0 ? s.slice(atIdx + 1).trim() || null : null;
    if (OWNER_REPO_RE.test(slug)) {
      ;
      [owner, repo] = slug.split("/");
    }
  }
  if (!owner || !repo || !OWNER_REPO_RE.test(`${owner}/${repo}`)) return null;
  const id = `github:${owner}/${repo}${ref ? `@${ref}` : ""}`;
  return {
    owner,
    repo,
    ref,
    id,
    displayName: `${owner}/${repo}${ref ? `@${ref}` : ""}`,
    webUrl: `https://github.com/${owner}/${repo}${ref ? `/tree/${encodeURIComponent(ref)}` : ""}`
  };
}
var VIEWER_BMAD_QUERY = `
query {
  viewer {
    repositories(first: 40, orderBy: { field: PUSHED_AT, direction: DESC }, affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]) {
      nodes {
        nameWithOwner
        isArchived
        defaultBranchRef { name }
        bmadConfig: object(expression: "HEAD:_bmad/config.toml") {
          ... on Blob { text }
        }
        bmadCustom: object(expression: "HEAD:_bmad/custom/config.toml") {
          ... on Blob { text }
        }
        bmadUser: object(expression: "HEAD:_bmad/custom/config.user.toml") {
          ... on Blob { text }
        }
      }
    }
  }
}
`.trim();

// src/core/serialize.js
import path2 from "node:path";
var SEVERITY_RANK = Object.fromEntries(SEVERITY.map((s, i) => [s, i]));
function toFileUrl(absPath) {
  if (!absPath) return null;
  const normalized = absPath.replace(/\\/g, "/");
  return normalized.startsWith("/") ? `file://${encodeURI(normalized)}` : `file:///${encodeURI(normalized)}`;
}
function resolveFile(rootDir, relPath) {
  if (!rootDir || !relPath) return { path: relPath ?? null, absPath: null, fileUri: null };
  const gh = parseGitHubWorkspace(rootDir);
  if (gh) {
    const cleanRel = String(relPath).replace(/^\/+/, "");
    return {
      path: cleanRel,
      absPath: cleanRel,
      fileUri: null,
      webUrl: `https://github.com/${gh.owner}/${gh.repo}/blob/${encodeURIComponent(gh.ref || "HEAD")}/${cleanRel}`
    };
  }
  const absPath = path2.resolve(rootDir, relPath);
  return { path: relPath, absPath, fileUri: toFileUrl(absPath) };
}
function buildNextStepAction(initiative, step) {
  if (!step || step.kind === "none") return null;
  if (step.kind === "continue" && step.ticket) {
    const t = step.ticket;
    const fileHint = t.plan?.path ?? t.leaf?.path ?? "";
    return {
      kind: "continue",
      label: `Continue ${t.ref}: ${t.title}`,
      ticketRef: t.ref,
      epicSlug: t.epic?.slug ?? null,
      status: t.status,
      filePath: fileHint || null,
      prompt: `Continue BMAD ticket ${t.ref} ("${t.title}", currently ${t.status}) in initiative ${initiative.slug}` + (fileHint ? ` (${fileHint})` : "") + ". Inspect the current plan/ticket, finish any remaining work or review patches, and update the ticket status accurately."
    };
  }
  if (step.kind === "start" && step.ticket) {
    const t = step.ticket;
    const fileHint = t.leaf?.path ?? "";
    return {
      kind: "start",
      label: `Start ${t.ref}: ${t.title}`,
      ticketRef: t.ref,
      epicSlug: t.epic?.slug ?? null,
      status: t.status,
      filePath: fileHint || null,
      prompt: `Start BMAD ticket ${t.ref} ("${t.title}") in initiative ${initiative.slug}` + (fileHint ? ` (${fileHint})` : "") + ". Its dependencies are met; build it according to BMAD v7.3 workflow (`/bmad-agent-dev` writing a `*-result.md` receipt, or legacy `*-plan.md`)."
    };
  }
  if (step.kind === "slice" && step.epic) {
    const e = step.epic;
    return {
      kind: "slice",
      label: `Plan stories for "${e.title}"`,
      ticketRef: null,
      epicSlug: e.slug,
      status: e.status,
      filePath: e.folder ? `${e.folder}/${e.slug}.md` : null,
      prompt: `/bmad-agent-po Plan epic ${e.slug} ("${e.title}") in initiative ${initiative.slug}. Its ticket store lists no stories yet: refine it and write its stories.`
    };
  }
  return null;
}
function serializeInitiative(initiative, rootDir = null) {
  const { gaps, unverifiable } = detectInitiative(initiative);
  const sortedGaps = [...gaps].sort((a, b) => {
    const bucketOrder = { contradiction: 0, unfinished: 1, note: 2 };
    const bd = (bucketOrder[a.bucket] ?? 9) - (bucketOrder[b.bucket] ?? 9);
    if (bd !== 0) return bd;
    return (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
  });
  const unfinished = sortedGaps.filter((g) => g.bucket === "unfinished").reduce((sum, g) => sum + (g.items ?? 1), 0);
  const contradictions = sortedGaps.filter((g) => g.bucket === "contradiction").reduce((sum, g) => sum + (g.items ?? 1), 0);
  const notes = sortedGaps.filter((g) => g.bucket === "note");
  const coverageMap = coverageOf(initiative);
  const requirements = (initiative.requirements ?? []).map((req) => {
    const coveredBy = coverageMap.get(req.id) ?? [];
    const state = coverageState(coveredBy);
    return {
      id: req.id,
      source: req.source,
      text: req.text,
      epic: req.epic ?? null,
      state,
      coveredBy
    };
  });
  const reqSummary = {
    total: requirements.length,
    covered: requirements.filter((r) => r.state === "covered").length,
    partial: requirements.filter((r) => r.state === "partial").length,
    uncovered: requirements.filter((r) => r.state === "uncovered").length
  };
  const byStatus = {};
  for (const [k, v] of initiative.counts.byStatus.entries()) {
    byStatus[k] = v;
  }
  const ticketRefSet = /* @__PURE__ */ new Set();
  const epics = initiative.epics.map((epic) => {
    const epicFile = resolveFile(rootDir, `${epic.folder}/${epic.slug}.md`);
    const indexFile = resolveFile(rootDir, `${epic.folder}/tickets/tickets.toml`);
    const tickets = epic.tickets.map((t) => {
      ticketRefSet.add(t.ref);
      const primaryRel = t.plan?.path ?? t.leaf?.path ?? null;
      const leafFile = resolveFile(rootDir, t.leaf?.path ?? null);
      const planFile = resolveFile(rootDir, t.plan?.path ?? null);
      const primaryFile = resolveFile(rootDir, primaryRel);
      return {
        id: t.id,
        ref: t.ref,
        epicSlug: epic.slug,
        epicTitle: epic.title,
        epicId: epic.id,
        type: t.type,
        title: t.title,
        status: t.status,
        word: t.word,
        settled: SETTLED.has(t.status),
        hitl: Boolean(t.hitl) && !SETTLED.has(t.status),
        hitlRaw: Boolean(t.hitl),
        assignee: t.assignee ?? null,
        risk: t.risk ?? null,
        estimate: t.estimate ?? null,
        blockedReason: t.blockedReason ?? null,
        after: t.after ?? [],
        covers: t.covers ?? [],
        invariants: t.invariants ?? [],
        okrs: t.okrs ?? [],
        context: t.context ?? [],
        baseline: t.plan?.baseline ?? null,
        unlisted: Boolean(t.unlisted),
        linkedBy: t.linkedBy,
        untickedReviewPatches: t.plan?.openPatches ?? 0,
        leafFile,
        planFile,
        primaryFile
      };
    });
    const settledCount = tickets.filter((t) => t.settled).length;
    return {
      id: epic.id,
      slug: epic.slug,
      title: epic.title,
      status: epic.status,
      rawStatus: epic.rawStatus,
      folder: epic.folder,
      after: epic.after ?? [],
      covers: epic.covers ?? [],
      invariants: epic.invariants ?? [],
      okrs: epic.okrs ?? [],
      context: epic.context ?? [],
      epicFile,
      indexFile,
      tickets,
      counts: {
        total: tickets.length,
        settled: settledCount,
        open: tickets.length - settledCount,
        orphans: epic.orphans.length,
        ignored: epic.ignored.length
      },
      orphans: epic.orphans.map((p) => resolveFile(rootDir, p.path)),
      ignored: epic.ignored.map((p) => resolveFile(rootDir, p))
    };
  });
  const graphNodes = [];
  const graphEdges = [];
  for (const epic of epics) {
    for (const t of epic.tickets) {
      graphNodes.push({
        ref: t.ref,
        id: t.id,
        title: t.title,
        type: t.type,
        status: t.status,
        settled: t.settled,
        hitl: t.hitl,
        epicId: epic.id,
        epicSlug: epic.slug,
        epicTitle: epic.title,
        assignee: t.assignee,
        blockedReason: t.blockedReason,
        primaryFile: t.primaryFile,
        after: t.after,
        covers: t.covers
      });
      for (const dep of t.after) {
        graphEdges.push({
          from: dep,
          to: t.ref,
          resolved: ticketRefSet.has(dep)
        });
      }
    }
  }
  const step = nextStep(initiative);
  const next = buildNextStepAction(initiative, step);
  const lanes = statusLanes(initiative).map((lane) => ({
    status: lane.status,
    settled: SETTLED.has(lane.status),
    count: lane.tickets.length,
    ticketRefs: lane.tickets.map((t) => t.ref)
  }));
  const initiativeFile = initiative.isBacklog ? resolveFile(rootDir, null) : initiative.standaloneEpic ? resolveFile(rootDir, `${initiative.dir}/${initiative.slug}.md`) : resolveFile(rootDir, `${initiative.dir}/initiative-${initiative.slug}.md`);
  const uxFile = initiative.ux?.run ? resolveFile(rootDir, `${initiative.dir}/${initiative.ux.run}/EXPERIENCE.md`) : null;
  return {
    slug: initiative.slug,
    title: initiative.title,
    program: initiative.program ?? null,
    dir: initiative.dir,
    containerType: initiative.isBacklog ? "backlog" : initiative.standaloneEpic ? "epic" : "initiative",
    status: initiative.status,
    rawStatus: initiative.rawStatus,
    initiativeFile,
    ux: initiative.ux ? { ...initiative.ux, experienceFile: uxFile } : null,
    health: {
      unfinished,
      contradictions,
      notesCount: notes.reduce((s, g) => s + (g.items ?? 1), 0),
      requirements: reqSummary,
      deferred: initiative.counts.deferred
    },
    counts: {
      epics: initiative.counts.epics,
      tickets: initiative.counts.tickets,
      settled: initiative.counts.settled,
      open: initiative.counts.tickets - initiative.counts.settled,
      unknown: initiative.counts.unknown,
      orphanPlans: initiative.counts.orphanPlans,
      ignoredFiles: initiative.counts.ignoredFiles,
      byStatus
    },
    next,
    lanes,
    epics,
    requirements,
    deferred: initiative.deferred ?? [],
    gaps: sortedGaps,
    notes,
    unverifiable,
    graph: {
      nodes: graphNodes,
      edges: graphEdges
    }
  };
}
function matchInitiativeSlug(initiatives, rawRef) {
  if (typeof rawRef !== "string") return null;
  const trimmed = rawRef.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!trimmed) return null;
  const exact = initiatives.find((i) => i.slug === trimmed);
  if (exact) return exact.slug;
  const lastSeg = trimmed.split("/").pop() ?? trimmed;
  const stripped = lastSeg.replace(/^initiative-/, "");
  const byStripped = initiatives.find((i) => i.slug === stripped);
  if (byStripped) return byStripped.slug;
  const byDir = initiatives.find((i) => typeof i.dir === "string" && i.dir.replace(/\\/g, "/").endsWith(trimmed));
  return byDir ? byDir.slug : null;
}
function serializeProject(scanResult, rootDir = null, selectedSlug = null) {
  const initiatives = (scanResult.initiatives ?? []).map((init) => serializeInitiative(init, rootDir));
  const activeSlug = matchInitiativeSlug(initiatives, scanResult.config?.activeInitiative);
  const chosenSlug = matchInitiativeSlug(initiatives, selectedSlug) ?? activeSlug ?? (initiatives[0]?.slug ?? null);
  const summaries = initiatives.map((init) => ({
    slug: init.slug,
    title: init.title,
    program: init.program,
    status: init.status,
    active: init.slug === activeSlug,
    selected: init.slug === chosenSlug,
    epics: init.counts.epics,
    tickets: init.counts.tickets,
    settled: init.counts.settled,
    unfinished: init.health.unfinished,
    contradictions: init.health.contradictions,
    requirements: init.health.requirements,
    nextLabel: init.next?.label ?? null
  }));
  const gh = rootDir ? parseGitHubWorkspace(rootDir) : null;
  const workspacePath = gh ? gh.id : rootDir ? path2.resolve(rootDir) : null;
  const workspaceName = gh ? gh.displayName : rootDir ? path2.basename(path2.resolve(rootDir)) : null;
  return {
    scannedAt: (/* @__PURE__ */ new Date()).toISOString(),
    workspacePath,
    workspaceName,
    workspaceKind: gh ? "github" : "local",
    remoteRef: gh ? gh.ref ?? null : null,
    remoteWebUrl: gh ? gh.webUrl : null,
    version: scanResult.version,
    config: {
      outputFolder: scanResult.config?.outputFolder ?? null,
      activeInitiative: activeSlug
    },
    programs: scanResult.programs ?? [],
    selectedInitiative: chosenSlug,
    summaries,
    initiatives,
    unreadable: scanResult.unreadable ?? [],
    statusOrder: STATUS_ORDER,
    knownStatus: [...KNOWN_STATUS],
    buckets: BUCKETS
  };
}

// src/state/settings.js
import fs2 from "node:fs";
import os from "node:os";
import path3 from "node:path";
import { fileURLToPath } from "node:url";
var DEFAULT_SETTINGS = Object.freeze({
  hooks: {
    trackWorkspaceOnSessionStart: true,
    liveAgentTelemetry: true,
    sessionStartBanner: "gaps-only",
    // 'off' | 'gaps-only' | 'summary'
    stopGuardrail: "off",
    // 'off' | 'warn' | 'enforce'
    stopGuardrailChecks: ["B3", "C1", "C2", "L3"]
  },
  live: {
    pollIntervalMs: 2e3,
    // 1000 | 2000 | 5000 | 0
    staleAgentTimeoutSec: 120,
    autoSyncModelContext: true
  },
  remote: {
    enableGitHubProjects: true,
    autoDiscoverGitHub: true,
    cacheTtlSec: 30
  },
  ui: {
    defaultAskMode: "current",
    // 'current' | 'new' | 'copy'
    showIgnoredNotes: true,
    defaultGraphFilter: "all"
    // 'all' | 'active' | 'open'
  },
  workspaces: {
    pinned: [],
    discovered: [],
    selectedWorkspace: null,
    selectedInitiativeByWorkspace: {}
  }
});
var VALID_BANNERS = /* @__PURE__ */ new Set(["off", "gaps-only", "summary"]);
var VALID_GUARDRAILS = /* @__PURE__ */ new Set(["off", "warn", "enforce"]);
var VALID_ASK_MODES = /* @__PURE__ */ new Set(["current", "new", "copy"]);
var VALID_GRAPH_FILTERS = /* @__PURE__ */ new Set(["all", "active", "open"]);
var VALID_CHECKS = /* @__PURE__ */ new Set(["REQ", "B1", "B3", "U1", "U2", "E2", "C1", "C2", "L2", "L3", "L4"]);
function expandUserPath(rawPath) {
  if (typeof rawPath !== "string") return "";
  let s = rawPath.trim();
  if (s.startsWith('"') && s.endsWith('"') || s.startsWith("'") && s.endsWith("'")) {
    s = s.slice(1, -1).trim();
  }
  if (!s) return "";
  if (s.startsWith("file://")) {
    try {
      return path3.resolve(fileURLToPath(s));
    } catch {
      return s;
    }
  }
  if (s === "~") return os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    return path3.resolve(path3.join(os.homedir(), s.slice(2)));
  }
  return path3.resolve(s);
}
function normalizeWorkspaceId(rawPath) {
  if (typeof rawPath !== "string") return "";
  const gh = parseGitHubWorkspace(rawPath);
  if (gh) return gh.id;
  return expandUserPath(rawPath);
}
function workspaceDisplayName(workspaceId) {
  const gh = parseGitHubWorkspace(workspaceId);
  if (gh) return gh.displayName;
  return path3.basename(path3.resolve(workspaceId));
}
function isUnexpandedPlaceholder(value) {
  return !value || value.includes("${");
}
function resolveDataDir(explicitDir = null) {
  const cleanedExplicit = typeof explicitDir === "string" ? explicitDir.trim() : "";
  if (cleanedExplicit && !isUnexpandedPlaceholder(cleanedExplicit)) {
    return expandUserPath(cleanedExplicit);
  }
  const envDir = typeof process.env.PLUGIN_DATA === "string" ? process.env.PLUGIN_DATA.trim() : "";
  if (envDir && !isUnexpandedPlaceholder(envDir)) {
    return expandUserPath(envDir);
  }
  return path3.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "bmad-sprint-board");
}
function ensureDirSync(dir) {
  fs2.mkdirSync(dir, { recursive: true });
}
function atomicWriteJsonSync(filePath, value) {
  ensureDirSync(path3.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs2.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}
`, "utf8");
  fs2.renameSync(tmp, filePath);
}
function readJsonSafeSync(filePath) {
  try {
    const raw = fs2.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}
function normalizeSettings(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const hooksIn = input.hooks && typeof input.hooks === "object" ? input.hooks : {};
  const liveIn = input.live && typeof input.live === "object" ? input.live : {};
  const remoteIn = input.remote && typeof input.remote === "object" ? input.remote : {};
  const uiIn = input.ui && typeof input.ui === "object" ? input.ui : {};
  const wsIn = input.workspaces && typeof input.workspaces === "object" ? input.workspaces : {};
  const pollRaw = Number(liveIn.pollIntervalMs);
  const pollIntervalMs = Number.isFinite(pollRaw) && pollRaw >= 0 && pollRaw <= 6e4 ? Math.round(pollRaw) : DEFAULT_SETTINGS.live.pollIntervalMs;
  const staleRaw = Number(liveIn.staleAgentTimeoutSec);
  const staleAgentTimeoutSec = Number.isFinite(staleRaw) && staleRaw >= 15 && staleRaw <= 3600 ? Math.round(staleRaw) : DEFAULT_SETTINGS.live.staleAgentTimeoutSec;
  const cacheTtlRaw = Number(remoteIn.cacheTtlSec);
  const cacheTtlSec = Number.isFinite(cacheTtlRaw) && cacheTtlRaw >= 10 && cacheTtlRaw <= 600 ? Math.round(cacheTtlRaw) : DEFAULT_SETTINGS.remote.cacheTtlSec;
  const checks = Array.isArray(hooksIn.stopGuardrailChecks) ? hooksIn.stopGuardrailChecks.filter((c) => typeof c === "string" && VALID_CHECKS.has(c)) : [...DEFAULT_SETTINGS.hooks.stopGuardrailChecks];
  const pinned = Array.isArray(wsIn.pinned) ? [...new Set(wsIn.pinned.filter((p) => typeof p === "string" && p.trim()).map((p) => normalizeWorkspaceId(p)).filter(Boolean))] : [];
  const discovered = Array.isArray(wsIn.discovered) ? wsIn.discovered.filter((d) => d && typeof d.path === "string" && d.path.trim()).map((d) => {
    const normId = normalizeWorkspaceId(d.path);
    return {
      path: normId,
      name: typeof d.name === "string" && d.name.trim() ? d.name.trim() : workspaceDisplayName(normId),
      kind: parseGitHubWorkspace(normId) ? "github" : "local",
      lastSeenAt: typeof d.lastSeenAt === "string" ? d.lastSeenAt : (/* @__PURE__ */ new Date()).toISOString(),
      bmadVersion: typeof d.bmadVersion === "string" ? d.bmadVersion : null
    };
  }).filter((d) => Boolean(d.path)).slice(0, 30) : [];
  const selectedInitMap = {};
  if (wsIn.selectedInitiativeByWorkspace && typeof wsIn.selectedInitiativeByWorkspace === "object") {
    for (const [k, v] of Object.entries(wsIn.selectedInitiativeByWorkspace)) {
      if (typeof k === "string" && typeof v === "string" && v.trim()) {
        const normKey = normalizeWorkspaceId(k);
        if (normKey) selectedInitMap[normKey] = v.trim();
      }
    }
  }
  return {
    hooks: {
      trackWorkspaceOnSessionStart: typeof hooksIn.trackWorkspaceOnSessionStart === "boolean" ? hooksIn.trackWorkspaceOnSessionStart : DEFAULT_SETTINGS.hooks.trackWorkspaceOnSessionStart,
      liveAgentTelemetry: typeof hooksIn.liveAgentTelemetry === "boolean" ? hooksIn.liveAgentTelemetry : DEFAULT_SETTINGS.hooks.liveAgentTelemetry,
      sessionStartBanner: VALID_BANNERS.has(hooksIn.sessionStartBanner) ? hooksIn.sessionStartBanner : DEFAULT_SETTINGS.hooks.sessionStartBanner,
      stopGuardrail: VALID_GUARDRAILS.has(hooksIn.stopGuardrail) ? hooksIn.stopGuardrail : DEFAULT_SETTINGS.hooks.stopGuardrail,
      stopGuardrailChecks: checks.length > 0 ? checks : [...DEFAULT_SETTINGS.hooks.stopGuardrailChecks]
    },
    live: {
      pollIntervalMs,
      staleAgentTimeoutSec,
      autoSyncModelContext: typeof liveIn.autoSyncModelContext === "boolean" ? liveIn.autoSyncModelContext : DEFAULT_SETTINGS.live.autoSyncModelContext
    },
    remote: {
      enableGitHubProjects: typeof remoteIn.enableGitHubProjects === "boolean" ? remoteIn.enableGitHubProjects : DEFAULT_SETTINGS.remote.enableGitHubProjects,
      autoDiscoverGitHub: typeof remoteIn.autoDiscoverGitHub === "boolean" ? remoteIn.autoDiscoverGitHub : DEFAULT_SETTINGS.remote.autoDiscoverGitHub,
      cacheTtlSec
    },
    ui: {
      defaultAskMode: VALID_ASK_MODES.has(uiIn.defaultAskMode) ? uiIn.defaultAskMode : DEFAULT_SETTINGS.ui.defaultAskMode,
      showIgnoredNotes: typeof uiIn.showIgnoredNotes === "boolean" ? uiIn.showIgnoredNotes : DEFAULT_SETTINGS.ui.showIgnoredNotes,
      defaultGraphFilter: VALID_GRAPH_FILTERS.has(uiIn.defaultGraphFilter) ? uiIn.defaultGraphFilter : DEFAULT_SETTINGS.ui.defaultGraphFilter
    },
    workspaces: {
      pinned,
      discovered,
      selectedWorkspace: typeof wsIn.selectedWorkspace === "string" && wsIn.selectedWorkspace.trim() ? normalizeWorkspaceId(wsIn.selectedWorkspace) : null,
      selectedInitiativeByWorkspace: selectedInitMap
    }
  };
}
function settingsPath(dataDir) {
  return path3.join(resolveDataDir(dataDir), "settings.json");
}
function loadSettings(dataDir) {
  return normalizeSettings(readJsonSafeSync(settingsPath(dataDir)));
}
function saveSettings(dataDir, settings) {
  const normalized = normalizeSettings(settings);
  atomicWriteJsonSync(settingsPath(dataDir), normalized);
  return normalized;
}
function recordWorkspace(dataDir, workspacePath, { bmadVersion = null, selectIfEmpty = false, pin = false } = {}) {
  if (!workspacePath || typeof workspacePath !== "string") return loadSettings(dataDir);
  const resolved = normalizeWorkspaceId(workspacePath);
  if (!resolved) return loadSettings(dataDir);
  const current = loadSettings(dataDir);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const existing = current.workspaces.discovered.find((w) => w.path === resolved);
  const rest = current.workspaces.discovered.filter((w) => w.path !== resolved);
  const updatedEntry = {
    path: resolved,
    name: workspaceDisplayName(resolved),
    kind: parseGitHubWorkspace(resolved) ? "github" : "local",
    lastSeenAt: now,
    bmadVersion: bmadVersion ?? existing?.bmadVersion ?? null
  };
  current.workspaces.discovered = [updatedEntry, ...rest].slice(0, 30);
  if (pin && !current.workspaces.pinned.includes(resolved)) {
    current.workspaces.pinned = [resolved, ...current.workspaces.pinned];
  }
  if (selectIfEmpty && !current.workspaces.selectedWorkspace) {
    current.workspaces.selectedWorkspace = resolved;
  }
  return saveSettings(dataDir, current);
}

// src/state/activity.js
import path4 from "node:path";
var MAX_EVENTS = 80;
var MAX_FILES_PER_AGENT = 12;
var PRUNE_IDLE_AFTER_MS = 30 * 60 * 1e3;
var ACTIVE_STATUSES = /* @__PURE__ */ new Set(["starting", "thinking", "working"]);
function activityPath(dataDir) {
  return path4.join(resolveDataDir(dataDir), "activity.json");
}
function loadActivity(dataDir) {
  const raw = readJsonSafeSync(activityPath(dataDir));
  if (!raw || typeof raw !== "object") {
    return { updatedAt: 0, agents: {}, events: [] };
  }
  return {
    updatedAt: Number(raw.updatedAt) || 0,
    agents: raw.agents && typeof raw.agents === "object" ? raw.agents : {},
    events: Array.isArray(raw.events) ? raw.events : []
  };
}
function saveActivity(dataDir, state) {
  atomicWriteJsonSync(activityPath(dataDir), state);
  return state;
}
function normalizeSlash(p) {
  return String(p ?? "").replace(/\\/g, "/");
}
function toRelativePath(rawPath, workspacePath) {
  if (!rawPath || typeof rawPath !== "string") return null;
  const cleaned = rawPath.trim();
  if (!cleaned) return null;
  if (workspacePath && path4.isAbsolute(cleaned)) {
    const rel = path4.relative(path4.resolve(workspacePath), path4.resolve(cleaned));
    if (!rel.startsWith("..") && !path4.isAbsolute(rel)) {
      return normalizeSlash(rel);
    }
  }
  return normalizeSlash(cleaned);
}
function extractHintsFromHook(payload) {
  const workspacePaths = [];
  if (Array.isArray(payload.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      const expanded = expandUserPath(p);
      if (expanded && !workspacePaths.includes(expanded)) workspacePaths.push(expanded);
    }
  }
  if (workspacePaths.length === 0 && typeof payload.cwd === "string" && payload.cwd.trim()) {
    const expanded = expandUserPath(payload.cwd);
    if (expanded) workspacePaths.push(expanded);
  }
  const workspacePath = workspacePaths[0] ?? null;
  const files = [];
  const refs = /* @__PURE__ */ new Set();
  const epics = /* @__PURE__ */ new Set();
  const textBlobs = [];
  const addFile = (value) => {
    if (typeof value !== "string" || !value.trim()) return;
    const rel = toRelativePath(value, workspacePath);
    if (rel) files.push(rel);
    textBlobs.push(rel ?? value);
  };
  const scanText = (text) => {
    if (typeof text !== "string" || !text.trim()) return;
    for (const m of text.matchAll(/(?:^|[\s([`"'])(?:(?:ticket|story|bug|spike|bmad)\s+#?)?(\d+\.\d+)(?=$|[\s)\].,:;`"'/?#])/gi)) {
      refs.add(m[1]);
    }
    for (const m of text.matchAll(/\b(epic-[a-z0-9][a-z0-9-]*)\b/gi)) {
      epics.add(m[1].toLowerCase());
    }
    for (const m of text.matchAll(/\b((?:story|bug|spike)-[a-z0-9][a-z0-9-]*(?:-plan|-result)?\.md)\b/gi)) {
      files.push(m[1].toLowerCase());
    }
  };
  if (typeof payload.lastUserInput === "string") {
    textBlobs.push(payload.lastUserInput);
  }
  const toolCall = payload.toolCall && typeof payload.toolCall === "object" ? payload.toolCall : null;
  const toolName = typeof toolCall?.name === "string" ? toolCall.name : null;
  const args = toolCall?.args && typeof toolCall.args === "object" ? toolCall.args : {};
  for (const key of ["Path", "AbsolutePath", "TargetFile", "path", "file_path", "filePath"]) {
    addFile(args[key]);
  }
  if (typeof args.CommandLine === "string") {
    textBlobs.push(args.CommandLine);
  }
  const mcpArgs = args.Arguments && typeof args.Arguments === "object" ? args.Arguments : args;
  if (typeof mcpArgs.ticketRef === "string") refs.add(mcpArgs.ticketRef.trim());
  if (typeof mcpArgs.ticket === "string") refs.add(mcpArgs.ticket.trim());
  if (typeof mcpArgs.epicSlug === "string") epics.add(mcpArgs.epicSlug.trim().toLowerCase());
  if (typeof mcpArgs.initiativeSlug === "string") textBlobs.push(mcpArgs.initiativeSlug);
  for (const blob of textBlobs) scanText(blob);
  const target = files[0] ?? (typeof args.CommandLine === "string" ? args.CommandLine.slice(0, 80) : null) ?? (typeof args.ToolName === "string" ? args.ToolName : null) ?? null;
  return {
    workspacePath,
    workspacePaths,
    toolName,
    args,
    files: [...new Set(files)],
    refs: [...refs],
    epics: [...epics],
    target
  };
}
function mergeUnique(existing, additions, limit = 20) {
  const out = [...existing ?? []];
  for (const item of additions ?? []) {
    if (!item) continue;
    const idx = out.indexOf(item);
    if (idx !== -1) out.splice(idx, 1);
    out.unshift(item);
  }
  return out.slice(0, limit);
}
function summarizeLabel(conversationId, modelName, lastUserInput) {
  if (typeof lastUserInput === "string" && lastUserInput.trim()) {
    const clean = lastUserInput.trim().replace(/\s+/g, " ");
    return clean.length > 44 ? `${clean.slice(0, 41)}...` : clean;
  }
  const shortId = String(conversationId ?? "agent").slice(-6);
  return modelName ? `${modelName} (${shortId})` : `Agent ${shortId}`;
}
function applyHookEvent(state, payload, now = Date.now()) {
  const next = {
    updatedAt: now,
    agents: { ...state?.agents ?? {} },
    events: Array.isArray(state?.events) ? [...state.events] : []
  };
  const eventName = String(payload?.hookEventName ?? "");
  const conversationId = String(payload?.conversationId ?? "unknown");
  const rootConvId = typeof payload?.rootConversationId === "string" && payload.rootConversationId.trim() ? payload.rootConversationId.trim() : null;
  const isChildConv = Boolean(rootConvId && rootConvId !== conversationId);
  const modelName = typeof payload?.modelName === "string" ? payload.modelName : null;
  const hints = extractHintsFromHook(payload ?? {});
  const prev = next.agents[conversationId] ?? {
    id: conversationId,
    conversationId,
    parentId: isChildConv ? rootConvId : null,
    kind: isChildConv ? "subagent" : "primary",
    name: summarizeLabel(conversationId, modelName, payload?.lastUserInput),
    modelName,
    workspacePath: hints.workspacePath,
    workspacePaths: hints.workspacePaths,
    status: "starting",
    currentTool: null,
    currentTarget: null,
    lastUserInput: null,
    ticketRefs: [],
    epicSlugs: [],
    filesTouched: [],
    lastError: null,
    startedAt: now,
    updatedAt: now,
    toolCount: 0
  };
  const updated = {
    ...prev,
    modelName: modelName ?? prev.modelName,
    workspacePath: hints.workspacePath ?? prev.workspacePath,
    workspacePaths: hints.workspacePaths.length > 0 ? hints.workspacePaths : prev.workspacePaths ?? [],
    lastUserInput: typeof payload?.lastUserInput === "string" && payload.lastUserInput.trim() ? payload.lastUserInput.trim().slice(0, 200) : prev.lastUserInput,
    ticketRefs: mergeUnique(prev.ticketRefs, hints.refs, 12),
    epicSlugs: mergeUnique(prev.epicSlugs, hints.epics, 8),
    filesTouched: mergeUnique(prev.filesTouched, hints.files, MAX_FILES_PER_AGENT),
    updatedAt: now
  };
  if (payload?.lastUserInput && prev.kind === "primary") {
    updated.name = summarizeLabel(conversationId, updated.modelName, payload.lastUserInput);
  }
  let logEvent = null;
  if (eventName === "SessionStart") {
    updated.status = "starting";
    updated.currentTool = null;
    updated.currentTarget = null;
    updated.lastError = null;
    logEvent = { event: "SessionStart", status: "starting" };
  } else if (eventName === "PreInvocation") {
    updated.status = "thinking";
    updated.currentTool = null;
    updated.lastError = null;
    if (Number(payload?.invocationNum) === 0) {
      logEvent = { event: "TurnStart", status: "thinking", target: updated.lastUserInput?.slice(0, 72) ?? null };
    }
  } else if (eventName === "PreToolUse") {
    updated.status = "working";
    updated.currentTool = hints.toolName;
    updated.currentTarget = hints.target;
    updated.toolCount = (prev.toolCount ?? 0) + 1;
    logEvent = { event: "ToolStart", tool: hints.toolName, target: hints.target, status: "working" };
    if (hints.toolName === "invoke_subagent" && Array.isArray(hints.args?.Subagents)) {
      hints.args.Subagents.forEach((sub, idx) => {
        if (!sub || typeof sub !== "object") return;
        const role = String(sub.Role || sub.TypeName || `Subagent ${idx + 1}`).trim();
        const subId = `subagent:${conversationId}:${role.toLowerCase().replace(/[^a-z0-9]+/g, "-")}:${idx}`;
        const subHints = extractHintsFromHook({
          workspacePaths: updated.workspacePath ? [updated.workspacePath] : [],
          lastUserInput: String(sub.Prompt ?? "")
        });
        next.agents[subId] = {
          id: subId,
          conversationId,
          parentId: conversationId,
          kind: "subagent",
          name: role,
          modelName: sub.Model && sub.Model !== "inherit" ? String(sub.Model) : updated.modelName,
          workspacePath: updated.workspacePath,
          workspacePaths: updated.workspacePaths ?? [],
          status: "working",
          currentTool: sub.TypeName ? String(sub.TypeName) : "subagent",
          currentTarget: String(sub.Prompt ?? "").trim().slice(0, 90) || null,
          lastUserInput: String(sub.Prompt ?? "").trim().slice(0, 200) || null,
          ticketRefs: subHints.refs.length > 0 ? subHints.refs : [...updated.ticketRefs],
          epicSlugs: subHints.epics.length > 0 ? subHints.epics : [...updated.epicSlugs],
          filesTouched: subHints.files,
          lastError: null,
          startedAt: now,
          updatedAt: now,
          toolCount: 0
        };
      });
    }
    if (hints.toolName === "swarm") {
      const action = String(hints.args?.action ?? "");
      if (action === "add" && typeof hints.args?.name === "string") {
        const baseName = hints.args.name.trim();
        const tasks = Array.isArray(hints.args.tasks) ? hints.args.tasks : null;
        const count = tasks ? tasks.length : Math.max(1, Number(hints.args.n) || 1);
        const sharedBrief = String(hints.args.brief ?? "");
        for (let i = 0; i < count; i += 1) {
          const workerName = count > 1 || tasks ? `${baseName}-${i + 1}` : baseName;
          const workerPrompt = tasks ? `${sharedBrief}
${tasks[i]}` : sharedBrief;
          const wHints = extractHintsFromHook({
            workspacePaths: updated.workspacePath ? [updated.workspacePath] : [],
            lastUserInput: workerPrompt
          });
          const workerId = `swarm:${conversationId}:${workerName}`;
          next.agents[workerId] = {
            id: workerId,
            conversationId,
            parentId: conversationId,
            kind: "swarm",
            name: workerName,
            modelName: typeof hints.args.model === "string" && hints.args.model ? hints.args.model : updated.modelName,
            workspacePath: updated.workspacePath,
            workspacePaths: updated.workspacePaths ?? [],
            status: "working",
            currentTool: "swarm",
            currentTarget: (tasks ? String(tasks[i]) : sharedBrief).trim().slice(0, 90) || null,
            lastUserInput: workerPrompt.trim().slice(0, 200) || null,
            ticketRefs: wHints.refs.length > 0 ? wHints.refs : [...updated.ticketRefs],
            epicSlugs: wHints.epics.length > 0 ? wHints.epics : [...updated.epicSlugs],
            filesTouched: wHints.files,
            lastError: null,
            startedAt: now,
            updatedAt: now,
            toolCount: 0
          };
        }
      } else if (action === "kill" && typeof hints.args?.name === "string") {
        const targetId = `swarm:${conversationId}:${hints.args.name.trim()}`;
        if (next.agents[targetId]) {
          next.agents[targetId] = { ...next.agents[targetId], status: "done", updatedAt: now };
        }
      }
    }
    if (hints.toolName === "manage_subagents" && (hints.args?.Action === "kill" || hints.args?.Action === "kill_all")) {
      for (const [id, ag] of Object.entries(next.agents)) {
        if (ag.parentId === conversationId && ag.kind === "subagent") {
          next.agents[id] = { ...ag, status: "done", updatedAt: now };
        }
      }
    }
  } else if (eventName === "PostToolUse") {
    const failed = typeof payload?.error === "string" && payload.error.trim().length > 0;
    updated.status = failed ? "error" : "thinking";
    updated.lastError = failed ? payload.error.trim().slice(0, 160) : null;
    if (failed) {
      logEvent = { event: "ToolError", tool: hints.toolName, target: hints.target, status: "error", error: updated.lastError };
    }
  } else if (eventName === "PostInvocation") {
    if (updated.status !== "error") updated.status = "thinking";
  } else if (eventName === "Stop") {
    const reason = String(payload?.terminationReason ?? "NO_TOOL_CALL");
    const failed = reason === "ERROR" || typeof payload?.error === "string" && payload.error.trim().length > 0;
    updated.status = failed ? "error" : payload?.fullyIdle === false ? "working" : "idle";
    updated.currentTool = null;
    updated.lastError = failed ? String(payload?.error || reason).slice(0, 160) : null;
    logEvent = { event: "Stop", status: updated.status, target: reason, error: updated.lastError };
    if (payload?.fullyIdle !== false) {
      for (const [id, ag] of Object.entries(next.agents)) {
        if (ag.parentId === conversationId && ACTIVE_STATUSES.has(ag.status)) {
          next.agents[id] = { ...ag, status: "done", currentTool: null, updatedAt: now };
        }
      }
    }
  }
  next.agents[conversationId] = updated;
  if (logEvent) {
    next.events.unshift({
      ts: now,
      agentId: updated.id,
      agentName: updated.name,
      kind: updated.kind,
      workspacePath: updated.workspacePath,
      workspacePaths: updated.workspacePaths ?? [],
      ticketRefs: updated.ticketRefs,
      ...logEvent
    });
    next.events = next.events.slice(0, MAX_EVENTS);
  }
  for (const [id, ag] of Object.entries(next.agents)) {
    if (!ACTIVE_STATUSES.has(ag.status) && now - (ag.updatedAt || 0) > PRUNE_IDLE_AFTER_MS) {
      delete next.agents[id];
    }
  }
  return next;
}
function recordHookEvent(dataDir, payload, now = Date.now()) {
  const current = loadActivity(dataDir);
  const next = applyHookEvent(current, payload, now);
  return saveActivity(dataDir, next);
}

// src/hooks/bmad-hook.js
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text);
}
function primaryWorkspace(payload) {
  if (Array.isArray(payload.workspacePaths) && payload.workspacePaths.length > 0) {
    return expandUserPath(payload.workspacePaths[0]) || null;
  }
  if (typeof payload.cwd === "string" && payload.cwd.trim()) {
    return expandUserPath(payload.cwd) || null;
  }
  return null;
}
function resolveRememberedInitiative(settings, ws) {
  if (!ws) return null;
  const map = settings?.workspaces?.selectedInitiativeByWorkspace;
  if (!map || typeof map !== "object") return null;
  if (map[ws]) return map[ws];
  try {
    const realWs = fs3.realpathSync(ws);
    if (map[realWs]) return map[realWs];
    for (const [key, slug] of Object.entries(map)) {
      try {
        if (fs3.realpathSync(key) === realWs) return slug;
      } catch {
      }
    }
  } catch {
  }
  return null;
}
function formatBannerMarkdown(project) {
  const init = project.initiatives.find((i) => i.slug === project.selectedInitiative) ?? project.initiatives[0];
  if (!init) return null;
  const parts = [
    `**BMAD Sprint Board** \xB7 \`${init.slug}\``,
    `${init.counts.settled}/${init.counts.tickets} settled`
  ];
  if (init.health.unfinished > 0) parts.push(`**${init.health.unfinished} unfinished**`);
  if (init.health.contradictions > 0) parts.push(`**${init.health.contradictions} does not add up**`);
  if (init.next) parts.push(`Next: ${init.next.label}`);
  return parts.join(" \xB7 ");
}
async function handleHookPayload(payload, dataDir = resolveDataDir()) {
  const eventName = String(payload?.hookEventName ?? "");
  const settings = loadSettings(dataDir);
  const ws = primaryWorkspace(payload ?? {});
  if (settings.hooks.liveAgentTelemetry) {
    recordHookEvent(dataDir, payload);
  }
  if (eventName === "SessionStart") {
    let project = null;
    if (ws && (settings.hooks.trackWorkspaceOnSessionStart || settings.hooks.sessionStartBanner !== "off")) {
      try {
        const io = createNodeIo(ws);
        const scan = await scanProject(io);
        if (settings.hooks.trackWorkspaceOnSessionStart && scan.version !== "none") {
          recordWorkspace(dataDir, ws, { bmadVersion: scan.version, selectIfEmpty: true });
        }
        if (scan.version === "v7") {
          const rememberedSlug = resolveRememberedInitiative(settings, ws);
          project = serializeProject(scan, ws, rememberedSlug);
        }
      } catch {
      }
    }
    if (project && settings.hooks.sessionStartBanner !== "off") {
      const init = project.initiatives.find((i) => i.slug === project.selectedInitiative) ?? project.initiatives[0];
      const hasIssues = init && (init.health.unfinished > 0 || init.health.contradictions > 0);
      if (settings.hooks.sessionStartBanner === "summary" || hasIssues) {
        const md = formatBannerMarkdown(project);
        if (md) {
          return {
            injectSteps: [
              {
                systemMessage: {
                  systemMessage: "",
                  metadata: {
                    user_markdown: md
                  }
                }
              }
            ]
          };
        }
      }
    }
    return {};
  }
  if (eventName === "Stop") {
    const mode = settings.hooks.stopGuardrail;
    if (mode !== "off" && ws && payload?.terminationReason === "NO_TOOL_CALL" && payload?.continuationActive !== true) {
      try {
        const io = createNodeIo(ws);
        const scan = await scanProject(io);
        if (scan.version === "v7") {
          const rememberedSlug = resolveRememberedInitiative(settings, ws);
          const project = serializeProject(scan, ws, rememberedSlug);
          const init = project.initiatives.find((i) => i.slug === project.selectedInitiative) ?? project.initiatives[0];
          const checkSet = new Set(settings.hooks.stopGuardrailChecks);
          const hits = (init?.gaps ?? []).filter((g) => checkSet.has(g.id));
          if (hits.length > 0 && mode === "enforce") {
            const summary = hits.map((g) => `[${g.id}] ${g.title}: ${g.evidence}`).join("; ");
            return {
              decision: "continue",
              reason: `BMAD Sprint Board guardrail (${init.slug}) detected store issue(s) before finishing: ${summary}. Please verify or reconcile the ticket store before stopping.`
            };
          }
        }
      } catch {
      }
    }
    return {};
  }
  return {};
}
var isMain = process.argv[1] && path5.resolve(process.argv[1]) === path5.resolve(fileURLToPath2(import.meta.url));
if (isMain) {
  handleHookPayload(await readStdin().catch(() => ({}))).then((result) => {
    process.stdout.write(`${JSON.stringify(result ?? {})}
`);
  }).catch(() => {
    process.stdout.write("{}\n");
  });
}
export {
  handleHookPayload
};
