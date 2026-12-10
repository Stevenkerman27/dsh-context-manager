const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const os = require("node:os");
const zlib = require("node:zlib");
const http = require("node:http");
const crypto = require("node:crypto");

const HOST = "127.0.0.1";
const PORT = Number(process.env.DSH_CONTEXT_EDITOR_PORT || 37891);
const DSH_ROOT = process.env.DSH_ROOT || path.join(os.homedir(), ".dsh");
const SESSIONS_ROOT = process.env.DSH_SESSIONS_ROOT || path.join(DSH_ROOT, "sessions");
const EDITOR_META_PATH = process.env.DSH_CONTEXT_EDITOR_META || path.join(DSH_ROOT, "context-editor.json");
const PROJECTION_PATH = path.join(DSH_ROOT, "storages", "session_projcache.json");
const WORKSPACE_REGISTRY_PATH = process.env.DSH_WORKSPACE_REGISTRY || path.join(DSH_ROOT, "storages", "workspace.json");
const REGISTRY_BACKUP_ROOT = process.env.DSH_CONTEXT_EDITOR_REGISTRY_BACKUPS || path.join(DSH_ROOT, "context-editor-backups");
const PUBLIC_ROOT = path.join(__dirname, "public");
const ZSTD_MAGIC = 0xfd2fb528;

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store"
  });
  res.end(body);
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

async function walk(dir, files = []) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return files;
    throw error;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, files);
    else if (entry.isFile() && SESSION_LOG_NAME.test(entry.name)) files.push(full);
  }
  return files;
}

/**
 * Every raw log DSH writes for one format generation: `session.jsonl` is
 * generation 0, later generations carry a `.vN` component, and each may be
 * compressed. DSH keeps the older generations beside the current one, so a
 * session directory can hold several of these at once.
 */
const SESSION_LOG_NAME = /^session(\.v(\d+))?\.jsonl(\.zstd)?$/;

/**
 * The format generation one session log basename carries.
 * @param {string} name - basename of a session log file.
 * @returns generation number, or -1 when the name is not a session log.
 */
function sessionLogGeneration(name) {
  const match = SESSION_LOG_NAME.exec(name);
  if (!match) return -1;
  return match[2] === undefined ? 0 : Number(match[2]);
}

function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 5 || buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`Invalid Zstandard frame at byte ${offset}`);
    }
    offset += 4;
    const descriptor = buffer.readUInt8(offset++);
    if ((descriptor & 24) !== 0) throw new Error("Invalid Zstandard frame descriptor");
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const headerBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < headerBytes) throw new Error("Truncated Zstandard frame header");
    offset += headerBytes;
    let lastBlock = false;
    while (!lastBlock) {
      if (buffer.length - offset < 3) throw new Error("Truncated Zstandard block header");
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) throw new Error("Invalid Zstandard block type");
      offset += blockType === 1 ? 1 : blockSize;
      if (offset > buffer.length) throw new Error("Truncated Zstandard block");
    }
    if (checksum) {
      if (buffer.length - offset < 4) throw new Error("Truncated Zstandard checksum");
      offset += 4;
    }
    frames.push({ start, end: offset });
    if (frames.length >= maxFrames) break;
  }
  return frames;
}

function decodeZstd(buffer) {
  return Buffer.concat(scanZstdFrames(buffer).map(({ start, end }) => zlib.zstdDecompressSync(buffer.subarray(start, end))));
}

function decodePlainOrZstd(buffer, isZstd) {
  return isZstd ? decodeZstd(buffer) : buffer;
}

function parseHeader(buffer, isZstd) {
  const plain = isZstd
    ? (() => { const frame = scanZstdFrames(buffer, 1)[0]; return zlib.zstdDecompressSync(buffer.subarray(frame.start, frame.end)); })()
    : buffer;
  const firstLine = plain.toString("utf8").split("\n", 1)[0];
  const header = JSON.parse(firstLine);
  if (!header || header.type !== "session" || typeof header.id !== "string") throw new Error("Session log has no valid header");
  return header;
}

function parseSessionEnvelope(buffer, isZstd) {
  const frames = isZstd ? scanZstdFrames(buffer) : [{ start: 0, end: buffer.length }];
  const first = isZstd ? zlib.zstdDecompressSync(buffer.subarray(frames[0].start, frames[0].end)) : buffer;
  const header = JSON.parse(first.toString("utf8").split("\n", 1)[0]);
  if (!header || header.type !== "session" || typeof header.id !== "string") throw new Error("Session log has no valid header");
  const lastFrame = isZstd ? zlib.zstdDecompressSync(buffer.subarray(frames.at(-1).start, frames.at(-1).end)) : buffer;
  const lines = lastFrame.toString("utf8").split("\n").filter((line) => line.trim().length > 0);
  const lastRecord = lines.length > 0 ? JSON.parse(lines.at(-1)) : header;
  return { header, lastRecordType: lastRecord.type || "" };
}

/**
 * The newest `session/title` event recorded in one decoded session log.
 * DSH's projection cache only covers sessions it has recently listed, so the
 * log itself is the reliable title source; the line scan is a substring
 * pre-filter and only matching lines are parsed.
 * @param {string} text - fully decoded JSONL text of one session log.
 * @returns the last recorded title, or an empty string.
 */
function titleFromLog(text) {
  let title = "";
  for (const line of text.split("\n")) {
    if (!line.includes("session/title")) continue;
    try {
      const record = JSON.parse(line);
      if (record.type === "session/title" && typeof record.data?.title === "string") title = record.data.title;
    } catch {
      // A line that is not a valid record cannot carry a title.
    }
  }
  return title;
}

async function readEditorMeta() {
  try {
    const parsed = JSON.parse(await fsp.readFile(EDITOR_META_PATH, "utf8"));
    return parsed && typeof parsed === "object"
      ? {
          version: 1,
          archived: parsed.archived && typeof parsed.archived === "object" ? parsed.archived : {},
          states: parsed.states && typeof parsed.states === "object" ? parsed.states : {},
          titles: parsed.titles && typeof parsed.titles === "object" ? parsed.titles : {}
        }
      : { version: 1, archived: {}, states: {}, titles: {} };
  } catch (error) {
    if (error.code === "ENOENT") return { version: 1, archived: {}, states: {}, titles: {} };
    throw error;
  }
}

async function writeEditorMeta(meta) {
  await fsp.mkdir(path.dirname(EDITOR_META_PATH), { recursive: true });
  const temp = `${EDITOR_META_PATH}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  await fsp.writeFile(temp, JSON.stringify({ version: 1, archived: meta.archived || {}, states: meta.states || {}, titles: meta.titles || {} }, null, 2) + "\n", { flag: "wx" });
  await fsp.rename(temp, EDITOR_META_PATH);
}

async function readProjectionMeta() {
  try {
    const parsed = JSON.parse(await fsp.readFile(PROJECTION_PATH, "utf8"));
    return parsed?.tables?.sessions || {};
  } catch (error) {
    if (error.code === "ENOENT") return {};
    return {};
  }
}

/**
 * DSH's own view of its sessions: the Workspace registry storage unit.
 * `global.archivedSessionIds` is the only authoritative archive set — the
 * Harness sidebar hides exactly these sessions — and `pinnedSessionIds` plus
 * `tables.workspaces` give the grouping and order the sidebar shows. The
 * registry keeps an archived session inside its workspace's `sessionIds`, so
 * archive state is never visible in the session log itself.
 * @returns registry state, with `available` false when it cannot be read.
 */
async function readWorkspaceRegistry() {
  const empty = { available: false, path: WORKSPACE_REGISTRY_PATH, error: "", archivedSessionIds: [], pinnedSessionIds: [], workspaces: [] };
  let parsed;
  try {
    parsed = JSON.parse(await fsp.readFile(WORKSPACE_REGISTRY_PATH, "utf8"));
  } catch (error) {
    return { ...empty, error: error.code === "ENOENT" ? "workspace registry storage not found" : errorMessage(error) };
  }
  const global = parsed?.global && typeof parsed.global === "object" ? parsed.global : {};
  const table = parsed?.tables?.workspaces && typeof parsed.tables.workspaces === "object" ? parsed.tables.workspaces : {};
  const order = Array.isArray(global.workspaceIds) ? global.workspaceIds.map(String) : Object.keys(table);
  const workspaces = [];
  for (const id of order) {
    const entry = table[id];
    if (!entry || typeof entry !== "object") continue;
    workspaces.push({
      id,
      title: typeof entry.title === "string" ? entry.title : "",
      path: typeof entry.path === "string" ? entry.path : "",
      sessionIds: Array.isArray(entry.sessionIds) ? entry.sessionIds.map(String) : [],
      updatedAt: entry.updatedAt || ""
    });
  }
  return {
    available: true,
    path: WORKSPACE_REGISTRY_PATH,
    error: "",
    archivedSessionIds: Array.isArray(global.archivedSessionIds) ? global.archivedSessionIds.map(String) : [],
    pinnedSessionIds: Array.isArray(global.pinnedSessionIds) ? global.pinnedSessionIds.map(String) : [],
    workspaces
  };
}

/**
 * The textual style DSH used when it wrote the workspace registry, so a rewrite
 * by this tool keeps DSH's own layout instead of reflowing the file.
 */
function registryStyle(raw) {
  const indent = /^( +|\t+)/m.exec(raw)?.[1] || "";
  return { indent, eol: raw.includes("\r\n") ? "\r\n" : "\n", trailingNewline: raw.endsWith("\n") };
}

function renderRegistry(parsed, style) {
  const text = JSON.stringify(parsed, null, style.indent || undefined);
  const body = style.eol === "\n" ? text : text.replace(/\n/g, style.eol);
  return style.trailingNewline ? body + style.eol : body;
}

/**
 * Remove session ids from DSH's own workspace registry: its archive set, its
 * pin set, and every workspace's `sessionIds`. This is the only place where
 * this tool writes DSH state, so it keeps a byte-for-byte backup of the file it
 * replaces and aborts when DSH rewrote that file in the meantime rather than
 * silently discarding the newer state.
 * @param {Iterable<string>} ids - session ids that no longer point at a session.
 * @param {string} [expected] - registry text the caller computed `ids` from.
 * @returns what was removed, where the backup went, and whether anything changed.
 */
async function purgeFromWorkspaceRegistry(ids, expected) {
  const wanted = ids instanceof Set ? ids : new Set(ids);
  const none = { attempted: false, changed: false, removed: { archived: 0, pinned: 0, listed: 0 }, backup: "", path: WORKSPACE_REGISTRY_PATH };
  if (wanted.size === 0) return none;
  let current;
  try {
    current = await fsp.readFile(WORKSPACE_REGISTRY_PATH, "utf8");
  } catch (error) {
    throw new Error(`Cannot update DSH's workspace registry: ${errorMessage(error)}`);
  }
  if (expected !== undefined && current !== expected) {
    throw new Error("DSH rewrote its workspace registry while this cleanup was running, so nothing was written. Reload, then retry the cleanup.");
  }
  const style = registryStyle(current);
  const parsed = JSON.parse(current);
  const global = parsed?.global && typeof parsed.global === "object" ? parsed.global : null;
  const keep = (list) => list.filter((id) => !wanted.has(String(id)));
  const removed = { archived: 0, pinned: 0, listed: 0 };
  for (const [field, name] of [["archivedSessionIds", "archived"], ["pinnedSessionIds", "pinned"]]) {
    if (!global || !Array.isArray(global[field])) continue;
    const before = global[field].length;
    global[field] = keep(global[field]);
    removed[name] = before - global[field].length;
  }
  const table = parsed?.tables?.workspaces;
  if (table && typeof table === "object") {
    for (const entry of Object.values(table)) {
      if (!entry || !Array.isArray(entry.sessionIds)) continue;
      const before = entry.sessionIds.length;
      entry.sessionIds = keep(entry.sessionIds);
      removed.listed += before - entry.sessionIds.length;
    }
  }
  const changed = removed.archived + removed.pinned + removed.listed > 0;
  if (!changed) return { ...none, attempted: true };
  await fsp.mkdir(REGISTRY_BACKUP_ROOT, { recursive: true });
  const backup = path.join(REGISTRY_BACKUP_ROOT, `workspace.${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await fsp.writeFile(backup, current, { flag: "wx" });
  const temp = `${WORKSPACE_REGISTRY_PATH}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  await fsp.writeFile(temp, renderRegistry(parsed, style), { flag: "wx" });
  await fsp.rename(temp, WORKSPACE_REGISTRY_PATH);
  return { attempted: true, changed: true, removed, backup, path: WORKSPACE_REGISTRY_PATH };
}

/**
 * Whether one session log looks archived to the old heuristic: its last
 * record is a `session/end-seed`. That event is the seed/inheritance boundary
 * DSH writes when a log is seeded or forked, so it only says the log is not
 * open-ended — it has nothing to do with the archive set. Kept only as a
 * fallback when the registry is unreadable, and reported as `heuristic`.
 */
function heuristicArchived(envelope) {
  return envelope.lastRecordType === "session/end-seed";
}

function parseSessionText(buffer, isZstd) {
  const text = decodePlainOrZstd(buffer, isZstd).toString("utf8");
  const rows = text.split("\n").filter((line) => line.trim().length > 0).map((line) => JSON.parse(line));
  if (rows.length === 0 || rows[0].type !== "session") throw new Error("Session log has no valid header");
  return { header: rows[0], events: rows.slice(1), storedRecordCount: rows.length - 1 };
}

function makeFrames(events, compressed) {
  if (!compressed) {
    return Buffer.from([JSON.stringify(events.header), ...events.events.map((event) => JSON.stringify(event))].join("\n") + "\n", "utf8");
  }
  const checksumOptions = zlib.constants.ZSTD_c_checksumFlag === undefined
    ? undefined
    : { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
  const frames = [];
  const addFrame = (text) => frames.push(zlib.zstdCompressSync(Buffer.from(text, "utf8"), checksumOptions));
  const header = events.header;
  addFrame(`${JSON.stringify(header)}\n`);
  const rows = events.events;
  const linesPerFrame = 100;
  for (let start = 0; start < rows.length; start += linesPerFrame) {
    addFrame(rows.slice(start, start + linesPerFrame).map((row) => JSON.stringify(row)).join("\n") + "\n");
  }
  return Buffer.concat(frames);
}

async function sessionFiles() {
  const files = await walk(SESSIONS_ROOT);
  const projection = await readProjectionMeta();
  const editorMeta = await readEditorMeta();
  const registry = await readWorkspaceRegistry();
  const overrides = { ...(editorMeta.archived || {}), ...(editorMeta.states || {}) };
  const archivedSet = new Set(registry.archivedSessionIds);
  const pinnedSet = new Set(registry.pinnedSessionIds);
  const workspaceOf = new Map();
  registry.workspaces.forEach((workspace) => {
    workspace.sessionIds.forEach((id, index) => {
      if (!workspaceOf.has(id)) workspaceOf.set(id, { workspace, index });
    });
  });

  // One session can hold several format generations; DSH's current log is the
  // highest generation, so list the session once, from that file.
  const byDirectory = new Map();
  for (const file of files) {
    const dir = path.dirname(file);
    if (!byDirectory.has(dir)) byDirectory.set(dir, []);
    byDirectory.get(dir).push(file);
  }

  const result = [];
  const recoveredTitles = {};
  for (const [dir, group] of byDirectory) {
    const ranked = [];
    for (const file of group) {
      try {
        const stat = await fsp.stat(file);
        ranked.push({ file, generation: sessionLogGeneration(path.basename(file)), modifiedAt: stat.mtimeMs, size: stat.size });
      } catch (error) {
        ranked.push({ file, generation: -1, modifiedAt: 0, size: 0, error: errorMessage(error) });
      }
    }
    ranked.sort((a, b) => b.generation - a.generation || b.modifiedAt - a.modifiedAt);
    const head = ranked[0];
    const generations = ranked.filter((entry) => entry.generation >= 0);
    try {
      const stat = await fsp.stat(head.file);
      const buffer = await fsp.readFile(head.file);
      const envelope = parseSessionEnvelope(buffer, head.file.endsWith(".zstd"));
      const header = envelope.header;
      const projected = projection[header.id]?.rows || {};
      const id = String(header.id);
      // Title: DSH's projection cache is cheapest but only covers sessions it
      // has listed recently, so fall back to the session's own `session/title`
      // events and remember what was recovered, keyed to the log's identity.
      const cachedTitle = editorMeta.titles?.[id];
      const cacheIsValid = cachedTitle && cachedTitle.file === path.basename(head.file) && cachedTitle.size === stat.size && cachedTitle.title;
      let title = projected.title?.val || "";
      let titleSource = "projection";
      if (!title) {
        if (cacheIsValid) {
          title = cachedTitle.title;
          titleSource = "log-cache";
        } else {
          title = titleFromLog(decodePlainOrZstd(buffer, head.file.endsWith(".zstd")).toString("utf8"));
          titleSource = title ? "log" : "";
          if (title) recoveredTitles[id] = { title, file: path.basename(head.file), size: stat.size, capturedAt: new Date().toISOString() };
        }
      }
      const placement = workspaceOf.get(id);
      const inArchiveSet = archivedSet.has(id);
      const override = Object.hasOwn(overrides, id) ? overrides[id] : undefined;
      const detected = heuristicArchived(envelope);
      // Editor overrides win because they are the user's explicit local choice;
      // otherwise DSH's registry decides, and the log heuristic only fills in
      // for a registry DSH has not written yet.
      const archived = override !== undefined ? override === true : registry.available ? inArchiveSet : detected;
      const source = override !== undefined ? "override" : registry.available ? "dsh-registry" : "heuristic";
      result.push({
        id,
        cwd: header.cwd,
        createdAt: header.createdAt,
        agentPreset: header.agentPreset || "",
        title,
        titleSource,
        lastPromptAt: projected.sessionListMetadata?.val?.lastPromptAt || 0,
        archived,
        archivedByDsh: inArchiveSet,
        archiveSource: source,
        archiveHeuristic: detected,
        archiveMismatch: registry.available && override === undefined && detected !== inArchiveSet,
        archiveReason: source === "override" ? (archived ? "editor override: archived" : "editor override: active") : source === "dsh-registry" ? (archived ? "DSH archive set" : "not in DSH archive set") : detected ? "session/end-seed heuristic" : "heuristic: no archive set available",
        localOverride: override !== undefined ? (override === true ? "archived" : "active") : "",
        pinned: pinnedSet.has(id),
        workspace: placement ? placement.workspace.title || path.basename(placement.workspace.path || "") : "",
        workspacePath: placement ? placement.workspace.path : "",
        workspaceOrder: placement ? placement.index : -1,
        listedInWorkspace: Boolean(placement),
        logVersion: head.generation,
        generations: generations.map((entry) => ({ version: entry.generation, file: path.basename(entry.file), size: entry.size })),
        lastRecordType: envelope.lastRecordType,
        size: stat.size,
        modifiedAt: stat.mtimeMs,
        path: head.file
      });
    } catch (error) {
      const message = errorMessage(error);
      const id = path.basename(dir);
      const override = Object.hasOwn(overrides, id) ? overrides[id] : undefined;
      const inArchiveSet = archivedSet.has(id);
      result.push({
        id,
        cwd: "",
        archived: override !== undefined ? override === true : inArchiveSet,
        archivedByDsh: inArchiveSet,
        archiveSource: override !== undefined ? "override" : "dsh-registry",
        archiveReason: message,
        logVersion: -1,
        generations: generations.map((entry) => ({ version: entry.generation, file: path.basename(entry.file), size: entry.size })),
        eventCount: 0,
        size: 0,
        modifiedAt: 0,
        path: head.file,
        error: message
      });
    }
  }

  // Archive entries whose log is no longer on disk are deliberately not listed:
  // the editor's list is the set of sessions that exist as logs. `/api/registry`
  // still reports them as `staleArchivedIds`, and the sidebar note says the
  // archive set is larger than the list, so the difference stays explainable.
  if (Object.keys(recoveredTitles).length > 0) {
    try {
      const latest = await readEditorMeta();
      latest.titles = { ...(latest.titles || {}), ...recoveredTitles };
      await writeEditorMeta(latest);
    } catch {
      // A cold-title cache is an optimisation; the list is still correct without it.
    }
  }

  return result.sort((a, b) => b.modifiedAt - a.modifiedAt);
}

async function findSession(id) {
  if (typeof id !== "string" || id.length === 0 || id.length > 200) throw new Error("Invalid session id");
  const files = await sessionFiles();
  const match = files.find((file) => file.id === id);
  if (!match) throw new Error("Session not found");
  return match;
}

// A message in a Harness log is a list of typed parts, not a string: user turns
// carry `text`/`image`, assistant turns carry `reasoning`/`tool-call`/`text`. Only
// `text` parts are prose this editor can rewrite, so they become `text` and the
// rest are summarised — otherwise an assistant turn that only thought or called a
// tool would render as an unexplained empty message. Keep in sync with
// describeParts() in public/app.js, which recomputes it after an event is edited.
// Harness logs carry two generations of tool-call parts: `name`/`arguments` and
// `toolName`/`input`. Read the name from whichever is present.
function toolNameOf(part) {
  const name = part?.name ?? part?.toolName ?? part?.tool ?? part?.function?.name;
  return typeof name === "string" && name.trim() ? name.trim() : "tool";
}

function describeParts(event) {
  const data = event?.data;
  // A few logged user turns carry `content: []` on purpose: they are retry probes
  // whose `source.kind` is "retry", not prose the user typed. Surface the source so
  // the row can say what it is instead of looking like a lost message.
  const source = typeof data?.source?.kind === "string" ? data.source.kind : "";
  const parts = Array.isArray(data?.content) ? data.content : Array.isArray(data?.message?.content) ? data.message.content : undefined;
  if (!Array.isArray(parts)) {
    return { text: typeof data?.content === "string" ? data.content : "", partTypes: [], tools: [], images: 0, reasoning: "", truncatedReasoning: false, source };
  }
  const texts = [];
  const tools = [];
  const types = new Set();
  let images = 0;
  let reasoning = "";
  for (const part of parts) {
    types.add(String(part?.type));
    if (part?.type === "text") texts.push(String(part.text || ""));
    else if (part?.type === "tool-call") tools.push(toolNameOf(part));
    else if (part?.type === "image") images += 1;
    else if (part?.type === "reasoning" && !reasoning) reasoning = String(part.text || "");
  }
  return {
    text: texts.join("\n"),
    partTypes: [...types],
    tools: [...new Set(tools)],
    images,
    reasoning: reasoning.replace(/\s+/g, " ").trim().slice(0, 600),
    truncatedReasoning: reasoning.trim().length > 600,
    source
  };
}

function sessionView(parsed, file) {
  const messages = parsed.events.map((event, index) => {
    if (!["user/message", "assistant/message", "steering/message"].includes(event?.type)) return null;
    return { eventIndex: index, type: event.type, seq: event.seq, ...describeParts(event) };
  }).filter(Boolean);
  return {
    header: parsed.header,
    title: file.title || "",
    archived: file.archived === true,
    archivedByDsh: file.archivedByDsh === true,
    archiveSource: file.archiveSource || "",
    archiveReason: file.archiveReason || "",
    archiveHeuristic: file.archiveHeuristic === true,
    archiveMismatch: file.archiveMismatch === true,
    localOverride: file.localOverride || "",
    pinned: file.pinned === true,
    workspace: file.workspace || "",
    logVersion: file.logVersion ?? -1,
    generations: file.generations || [],
    events: parsed.events,
    messages,
    file: file.path,
    eventCount: parsed.events.length,
    storedRecordCount: parsed.storedRecordCount
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 40 * 1024 * 1024) reject(new Error("Request body is too large"));
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

async function saveSession(id, payload) {
  const file = await findSession(id);
  if (!Array.isArray(payload?.events) || payload.events.length > 500000) throw new Error("events must be an array");
  const original = parseSessionText(await fsp.readFile(file.path), file.path.endsWith(".zstd"));
  const header = payload.header && typeof payload.header === "object" ? payload.header : original.header;
  if (header.id !== original.header.id || header.type !== "session" || header.version !== original.header.version) throw new Error("Session header identity cannot be changed");
  const events = payload.events;
  for (const [index, event] of events.entries()) {
    if (!event || typeof event !== "object" || typeof event.type !== "string") throw new Error(`Invalid event at index ${index}`);
  }
  const output = makeFrames({ header, events }, file.path.endsWith(".zstd"));
  const backup = `${file.path}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const temp = `${file.path}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  await fsp.copyFile(file.path, backup);
  await fsp.writeFile(temp, output, { flag: "wx" });
  await fsp.rename(temp, file.path);
  return { backup, file: file.path, eventCount: events.length, bytes: output.length };
}

async function setArchived(id, archived) {
  await findSession(id);
  const meta = await readEditorMeta();
  meta.states = meta.states || {};
  meta.states[id] = Boolean(archived);
  delete meta.archived[id];
  await writeEditorMeta(meta);
  const registry = await readWorkspaceRegistry();
  return {
    id,
    archived: Boolean(archived),
    localOverride: Boolean(archived) ? "archived" : "active",
    archivedByDsh: registry.archivedSessionIds.includes(id),
    scope: "editor-local",
    note: "Stored in the editor's own state file. DSH keeps its own archive set in the workspace registry, which this tool reads but never writes.",
    file: EDITOR_META_PATH
  };
}

/**
 * Drop the editor's local archive choice for one session so its archived state
 * comes from DSH's registry again.
 */
async function resetArchiveOverride(id) {
  await findSession(id);
  const meta = await readEditorMeta();
  let removed = false;
  for (const key of ["states", "archived"]) {
    if (meta[key] && Object.hasOwn(meta[key], id)) { delete meta[key][id]; removed = true; }
  }
  if (removed) await writeEditorMeta(meta);
  const [session] = (await sessionFiles()).filter((file) => file.id === id);
  return { id, removed, archived: session?.archived === true, archiveSource: session?.archiveSource || "", file: EDITOR_META_PATH };
}

async function copySession(id) {
  const source = await findSession(id);
  const parsed = parseSessionText(await fsp.readFile(source.path), source.path.endsWith(".zstd"));
  const newId = `session-${crypto.randomUUID()}`;
  const sourceDir = path.dirname(source.path);
  const projectDir = path.dirname(sourceDir);
  const targetDir = path.join(projectDir, newId);
  const targetPath = path.join(targetDir, path.basename(source.path));
  const header = { ...parsed.header, id: newId, createdAt: Date.now() };
  try {
    await fsp.mkdir(targetDir, { recursive: true });
    await fsp.writeFile(targetPath, makeFrames({ header, events: parsed.events }, source.path.endsWith(".zstd")), { flag: "wx" });
  } catch (error) {
    await fsp.rm(targetDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return { sourceId: id, id: newId, file: targetPath };
}

/**
 * Remove one session's whole directory, with every format generation it holds.
 * This is unrecoverable: nothing is copied to a trash folder and no `.bak-…`
 * copy is made, because the session directory itself is what is being deleted.
 * Saves (rewrites of an existing log) still make their own `.bak-…` copy.
 */
async function removeSessionDirectory(source) {
  const dir = path.dirname(source.path);
  // Guard: the target must be exactly one level below SESSIONS_ROOT
  // (<sessions>/<workspace>/<sessionId>), so a malformed path can never widen
  // into a workspace directory or the sessions root itself.
  const relative = path.relative(SESSIONS_ROOT, dir);
  const depth = relative.split(path.sep).filter(Boolean).length;
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || depth !== 2) {
    throw new Error(`Refusing to delete ${dir}: it is not a session directory under ${SESSIONS_ROOT}`);
  }
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  return dir;
}

/** Forget the editor's local state — archive overrides and cached titles — for sessions that are gone. */
async function clearEditorState(ids) {
  const meta = await readEditorMeta();
  let changed = false;
  for (const id of ids) {
    for (const key of ["archived", "states", "titles"]) {
      if (meta[key] && Object.hasOwn(meta[key], id)) {
        delete meta[key][id];
        changed = true;
      }
    }
  }
  if (changed) await writeEditorMeta(meta);
  return changed;
}

async function deleteSession(id) {
  const source = await findSession(id);
  const removedDir = await removeSessionDirectory(source);
  await clearEditorState([id]);
  return { id, removedDir, permanent: true };
}

/**
 * The one-action cleanup: every session the archive state marks archived is
 * deleted outright, and every archive entry that no longer has a log — the part
 * of DSH's archive set this tool does not list — is dropped from DSH's own
 * workspace registry, together with the entries for the sessions just deleted. A
 * session whose directory cannot be removed is left untouched and keeps its
 * registry entry, so a locked or half-removed session is never forgotten by DSH
 * either. Nothing is copied to a trash folder first.
 */
/**
 * Count the registry backup files currently kept in REGISTRY_BACKUP_ROOT.
 * Read-only; used to label the UI button and its confirmation.
 */
async function registryBackups() {
  let entries = [];
  try {
    entries = await fsp.readdir(REGISTRY_BACKUP_ROOT, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return { count: 0, files: [], root: REGISTRY_BACKUP_ROOT };
    throw error;
  }
  const files = entries.filter((entry) => entry.isFile() && /^workspace\..*\.json$/.test(entry.name)).map((entry) => entry.name).sort();
  return { count: files.length, files, root: REGISTRY_BACKUP_ROOT };
}

/** Delete every registry backup, permanently, with no further copy. */
async function deleteRegistryBackups() {
  const dir = REGISTRY_BACKUP_ROOT;
  // Guard: the target must be a direct child of DSH_ROOT (the default location)
  // or at least a standalone absolute path — never the user's home, DSH_ROOT
  // itself, or the sessions/registry files that live beside it.
  const resolved = path.resolve(dir);
  const forbidden = new Set([path.parse(resolved).root, os.homedir(), DSH_ROOT, path.dirname(WORKSPACE_REGISTRY_PATH)]);
  if (forbidden.has(resolved)) throw new Error(`Refusing to delete ${resolved}: it is not a dedicated backup directory`);
  const before = await registryBackups();
  const result = await fsp.rm(resolved, { recursive: true, force: true, maxRetries: 3 });
  return { deleted: before.count, files: before.files, root: resolved, permanent: true };
}

async function cleanupArchived() {
  const registryRaw = await fsp.readFile(WORKSPACE_REGISTRY_PATH, "utf8").catch(() => undefined);
  const registry = await readWorkspaceRegistry();
  if (!registry.available) throw new Error(`Cleanup needs DSH's workspace registry (${WORKSPACE_REGISTRY_PATH}): ${registry.error}`);
  const sessions = await sessionFiles();
  const onDisk = new Set(sessions.map((session) => session.id));
  const staleIds = registry.archivedSessionIds.filter((id) => !onDisk.has(id));
  const removed = [];
  const failed = [];
  for (const session of sessions) {
    if (session.archived !== true) continue;
    try {
      removed.push({ id: session.id, title: session.title || "", removedDir: await removeSessionDirectory(session) });
    } catch (error) {
      failed.push({ id: session.id, error: errorMessage(error) });
    }
  }
  if (removed.length > 0) await clearEditorState(removed.map((session) => session.id));
  const registryWrite = await purgeFromWorkspaceRegistry([...staleIds, ...removed.map((session) => session.id)], registryRaw);
  return {
    removed,
    failed,
    staleIds,
    registry: registryWrite,
    note: "Restart Harness after this cleanup: while it runs, Harness holds the workspace registry in memory and can write the removed ids back."
  };
}

function contentType(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".js")) return "text/javascript; charset=utf-8";
  return "application/octet-stream";
}

async function serveStatic(req, res, pathname) {
  const relative = pathname === "/" ? "index.html" : pathname.slice(1);
  const target = path.resolve(PUBLIC_ROOT, relative);
  if (target !== PUBLIC_ROOT && !target.startsWith(`${PUBLIC_ROOT}${path.sep}`)) return json(res, 403, { error: "Forbidden" });
  try {
    const stat = await fsp.stat(target);
    if (!stat.isFile()) return json(res, 404, { error: "Not found" });
    res.writeHead(200, { "content-type": contentType(target), "cache-control": "no-cache" });
    fs.createReadStream(target).pipe(res);
  } catch (error) {
    json(res, error.code === "ENOENT" ? 404 : 500, { error: errorMessage(error) });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${HOST}:${PORT}`);
    if (url.pathname === "/api/config" && req.method === "GET") return json(res, 200, { dshRoot: DSH_ROOT, sessionsRoot: SESSIONS_ROOT, editorMetaPath: EDITOR_META_PATH, workspaceRegistryPath: WORKSPACE_REGISTRY_PATH, registryBackupRoot: REGISTRY_BACKUP_ROOT, deletesPermanently: true });
    if (url.pathname === "/api/registry-backups" && req.method === "GET") return json(res, 200, await registryBackups());
    if (url.pathname === "/api/registry-backups" && req.method === "DELETE") {
      let payload;
      try {
        payload = JSON.parse(await readBody(req) || "{}");
      } catch {
        throw new Error('Deleting backups needs a JSON body: {"confirm": true}');
      }
      if (payload?.confirm !== true) throw new Error('Deleting backups needs an explicit confirmation: {"confirm": true}');
      return json(res, 200, await deleteRegistryBackups());
    }
    if (url.pathname === "/api/sessions" && req.method === "GET") return json(res, 200, { sessions: await sessionFiles() });
    if (url.pathname === "/api/registry" && req.method === "GET") {
      const registry = await readWorkspaceRegistry();
      const sessions = await sessionFiles();
      // Every listed session has a log on disk, so the difference between the
      // archive set and the list is exactly the ids whose log is gone.
      const onDisk = new Set(sessions.map((session) => session.id));
      const listed = new Set();
      registry.workspaces.forEach((workspace) => workspace.sessionIds.forEach((id) => listed.add(id)));
      return json(res, 200, {
        registry: {
          ...registry,
          archivedCount: registry.archivedSessionIds.length,
          pinnedCount: registry.pinnedSessionIds.length,
          listedCount: listed.size,
          staleArchivedIds: registry.archivedSessionIds.filter((id) => !onDisk.has(id)),
          unlistedIds: [...onDisk].filter((id) => !listed.has(id))
        },
        editor: {
          localOverrides: await readEditorMeta().then((meta) => ({ ...(meta.archived || {}), ...(meta.states || {}) })),
          heuristicOnly: !registry.available,
          heuristicArchivedIds: sessions.filter((session) => session.archiveHeuristic).map((session) => session.id)
        },
        counts: {
          onDisk: onDisk.size,
          active: sessions.filter((session) => !session.archived).length,
          archived: sessions.filter((session) => session.archived).length,
          mismatched: sessions.filter((session) => session.archiveMismatch).length
        }
      });
    }
    if (url.pathname === "/api/cleanup/archived" && req.method === "POST") {
      let payload;
      try {
        payload = JSON.parse(await readBody(req) || "{}");
      } catch {
        throw new Error('Cleanup needs a JSON body: {"confirm": true}');
      }
      if (payload?.confirm !== true) throw new Error('Cleanup needs an explicit confirmation: {"confirm": true}');
      return json(res, 200, await cleanupArchived());
    }
    const sessionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
    if (sessionMatch && req.method === "GET") {
      const file = await findSession(decodeURIComponent(sessionMatch[1]));
      const parsed = parseSessionText(await fsp.readFile(file.path), file.path.endsWith(".zstd"));
      return json(res, 200, sessionView(parsed, file));
    }
    if (sessionMatch && req.method === "PUT") {
      const payload = JSON.parse(await readBody(req));
      return json(res, 200, await saveSession(decodeURIComponent(sessionMatch[1]), payload));
    }
    if (sessionMatch && req.method === "PATCH" && url.searchParams.has("resetArchive")) {
      return json(res, 200, await resetArchiveOverride(decodeURIComponent(sessionMatch[1])));
    }
    if (sessionMatch && req.method === "PATCH" && url.searchParams.has("archived")) {
      return json(res, 200, await setArchived(decodeURIComponent(sessionMatch[1]), url.searchParams.get("archived") === "true"));
    }
    if (sessionMatch && req.method === "POST" && url.searchParams.get("action") === "copy") {
      return json(res, 201, await copySession(decodeURIComponent(sessionMatch[1])));
    }
    if (sessionMatch && req.method === "DELETE") {
      return json(res, 200, await deleteSession(decodeURIComponent(sessionMatch[1])));
    }
    if (req.method === "GET") return serveStatic(req, res, url.pathname);
    return json(res, 404, { error: "Not found" });
  } catch (error) {
    json(res, 400, { error: errorMessage(error) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`DSH Context Editor: http://${HOST}:${PORT}`);
  console.log(`Sessions: ${SESSIONS_ROOT}`);
});
