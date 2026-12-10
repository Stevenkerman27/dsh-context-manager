const state = { sessions: [], registry: null, config: null, backups: null, selectedId: null, session: null, selectedEvent: null, dirty: false, showAll: false, archiveFilter: "all", expandParts: false };
const EXPAND_STORE = "dsh-context-editor-expand-parts";

// The toggle is per session, and the last choice becomes the default for sessions
// with no recorded choice yet.
function expandPreference() {
  try {
    return JSON.parse(localStorage.getItem(EXPAND_STORE)) || {};
  } catch {
    return {};
  }
}

function expandWanted(id) {
  const map = expandPreference();
  return id in map ? map[id] === true : map.__default === true;
}

function rememberExpand(id, on) {
  const map = expandPreference();
  map[id] = on;
  map.__default = on;
  try {
    localStorage.setItem(EXPAND_STORE, JSON.stringify(map));
  } catch {
    /* private browsing: the toggle still works for this page load */
  }
}
const $ = (id) => document.getElementById(id);

function archiveMatches(session, filter) {
  if (filter === "all") return true;
  if (filter === "active") return !session.archived;
  if (filter === "archived") return Boolean(session.archived);
  if (filter === "override") return Boolean(session.localOverride);
  if (filter === "mismatch") return Boolean(session.archiveMismatch);
  return true;
}

function archiveTagFor(session) {
  const tag = document.createElement("span");
  if (session.localOverride) {
    tag.className = `archive-tag ${session.localOverride === "archived" ? "local-archived" : "local-active"}`;
    tag.textContent = session.localOverride === "archived" ? "Archived (local)" : "Active (local)";
    tag.title = `Editor override. DSH archive set: ${session.archivedByDsh ? "archived" : "not archived"}`;
    return tag;
  }
  if (session.archived) {
    tag.className = "archive-tag dsh";
    tag.textContent = "Archived";
    tag.title = session.archiveReason || "In DSH's archive set";
    return tag;
  }
  return null;
}

function renderRegistryStatus() {
  const box = $("registry-status");
  if (!box) return;
  const registry = state.registry;
  if (!registry) { box.textContent = ""; return; }
  const r = registry.registry;
  if (!r.available) {
    box.className = "registry-status error";
    box.textContent = `DSH archive set unavailable (${r.error}). Showing the end-seed heuristic, which is not DSH's archive state.`;
    return;
  }
  const notes = [];
  if (registry.counts.mismatched) notes.push(`${registry.counts.mismatched} disagree with the old end-seed heuristic`);
  if (r.staleArchivedIds.length) notes.push(`${r.staleArchivedIds.length} archived id(s) whose log is gone are not listed`);
  if (r.unlistedIds.length) notes.push(`${r.unlistedIds.length} log(s) are in no workspace`);
  box.className = "registry-status";
  box.textContent = `DSH archive set: ${r.archivedCount} archived · ${registry.counts.active} active of ${registry.counts.onDisk} logs on disk. ${notes.join(" · ")}`;
}

/**
 * What the one-click cleanup would touch: archived sessions listed here, plus
 * archive records whose log is already gone and only DSH's registry still knows.
 */
function cleanupPlan() {
  const registry = state.registry?.registry;
  if (!registry || !registry.available) return { archived: 0, stale: 0 };
  return { archived: state.sessions.filter((session) => session.archived).length, stale: registry.staleArchivedIds.length };
}

function updateCleanupButton() {
  const button = $("cleanup-archived");
  if (!button) return;
  const plan = cleanupPlan();
  button.hidden = plan.archived + plan.stale === 0;
  button.textContent = `Delete ${plan.archived} archived + ${plan.stale} log-missing`;
}

function escapeTitle(session) {
  const match = session.title;
  if (match) return match;
  const tail = (session.cwd || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop();
  return tail || session.id;
}

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatDate(timestamp) {
  return timestamp ? new Date(timestamp).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
}

function showToast(message, isError = false) {
  const toast = $("toast");
  toast.textContent = message;
  toast.style.borderColor = isError ? "#efb0aa" : "#a9d8df";
  toast.style.background = isError ? "#fff5f4" : "#f4fcfd";
  toast.classList.add("visible");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove("visible"), 3600);
}

async function api(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

function markDirty(dirty = true) {
  state.dirty = dirty;
  $("dirty-state").textContent = dirty ? "Unsaved changes" : "Saved";
  $("dirty-state").className = `status ${dirty ? "dirty" : "clean"}`;
  $("save").disabled = !dirty;
}

function renderSessions() {
  const query = $("session-search").value.trim().toLowerCase();
  const archiveFilter = $("archive-filter").value;
  const list = $("session-list");
  const sessions = state.sessions.filter((session) => {
    const haystack = `${session.cwd} ${session.id} ${session.title || ""} ${session.workspace || ""}`.toLowerCase();
    return haystack.includes(query) && archiveMatches(session, archiveFilter);
  });
  $("session-count").textContent = `${sessions.length} shown / ${state.sessions.length} total`;
  renderRegistryStatus();
  updateCleanupButton();
  list.replaceChildren();
  for (const session of sessions) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `session-item ${session.id === state.selectedId ? "active" : ""} ${session.archived ? "is-archived" : ""}`;
    const title = document.createElement("span"); title.className = "session-item-title"; title.textContent = escapeTitle(session);
    const cwd = document.createElement("span"); cwd.className = "session-item-path"; cwd.textContent = session.workspace ? `${session.workspace}  ·  ${session.cwd || session.id}` : (session.cwd || session.error || session.id);
    const foot = document.createElement("span"); foot.className = "session-item-foot";
    const date = document.createElement("span"); date.textContent = formatDate(session.lastPromptAt || session.modifiedAt);
    const size = document.createElement("span"); size.textContent = formatBytes(session.size);
    foot.append(date, size);
    button.append(title, cwd, foot);
    const tags = [];
    if (session.pinned) { const pin = document.createElement("span"); pin.className = "archive-tag pin"; pin.textContent = "Pinned"; tags.push(pin); }
    const tag = archiveTagFor(session);
    if (tag) tags.push(tag);
    if (tags.length) { const row = document.createElement("span"); row.className = "archive-tags"; row.append(...tags); button.insertBefore(row, foot); }
    button.addEventListener("click", () => selectSession(session.id));
    list.append(button);
  }
}

function updateSessionTitleFromEvents() {
  const titleEvent = state.session.events.find((event) => event?.type === "session/title");
  const title = titleEvent?.data?.title;
  $("session-title").textContent = title || state.session.title || escapeTitle({ ...state.sessions.find((s) => s.id === state.selectedId), title: "" });
}

function updateSessionActions() {
  const session = state.session;
  $("archive").textContent = session?.archived ? "Unarchive (local)" : "Archive (local)";
  $("archive").title = "Stored only in the editor's state file; DSH's own archive set is read, never written, by this tool.";
  $("reset-archive").hidden = !session?.localOverride;
}

function renderMessages() {
  const list = $("message-list");
  list.replaceChildren();
  const messages = state.session.messages;
  const proseless = messages.filter((message) => !String(message.text || "").trim()).length;
  $("message-count").textContent = proseless
    ? `${messages.length} editable messages · ${proseless} without prose`
    : `${messages.length} editable messages`;
  if (messages.length === 0) {
    const empty = document.createElement("p"); empty.className = "muted"; empty.textContent = "No text message events in this session. Use Raw events to edit its context."; list.append(empty); return;
  }
  for (const message of messages) {
    const hasProse = String(message.text || "").trim() !== "";
    const row = document.createElement("div"); row.className = hasProse ? "message-row" : "message-row no-prose";
    const label = document.createElement("div"); label.className = "message-label";
    const kind = document.createElement("span"); kind.textContent = message.type;
    const seq = document.createElement("span"); seq.textContent = `seq ${message.seq ?? "-"}`;
    const badges = document.createElement("span"); badges.className = "message-badges";
    badges.append(...partTagsFor(message));
    label.append(kind, badges, seq);
    row.append(label);
    const area = document.createElement("textarea"); area.value = message.text; area.dataset.eventIndex = message.eventIndex;
    if (!hasProse) {
      area.placeholder = message.source === "retry"
        ? "Empty retry probe: DSH logged this turn with no parts when a step was retried. Typing here adds a text part."
        : "This turn has no text part — typing here adds one.";
    }
    area.addEventListener("input", () => { setEventText(Number(area.dataset.eventIndex), area.value); markDirty(true); });
    row.append(area);
    row.append(...partBlocks(message));
    list.append(row);
  }
}

// Collapsed: one read-only preview of the turn's reasoning. Expanded: the full
// reasoning and every tool call with its arguments, read back from the raw event the
// browser already holds, so the toggle costs no extra request. Nothing here is
// editable — the textareas above stay the only write path.
function partBlocks(message) {
  if (!state.expandParts) {
    return message.reasoning ? [partBlock("reasoning (preview)", message.reasoning + (message.truncatedReasoning ? " …" : ""), false, "reasoning")] : [];
  }
  const detail = partDetail(state.session?.events?.[message.eventIndex]);
  const blocks = detail.reasonings.map((text) => partBlock("reasoning", text, true, "reasoning"));
  for (const call of detail.calls) blocks.push(partBlock(`tool call · ${call.name}`, call.args, true, "tool"));
  return blocks;
}

function partBlock(title, body, open, kind) {
  const text = String(body || "");
  const cap = 20000;
  const details = document.createElement("details"); details.className = `part-block ${kind}${open ? " is-open" : ""}`; details.open = Boolean(open);
  const summary = document.createElement("summary");
  summary.textContent = text.length > cap ? `${title} · ${(text.length / 1000).toFixed(1)}k characters (display capped)` : title;
  details.append(summary);
  if (text.trim()) {
    const pre = document.createElement("pre");
    pre.textContent = text.length > cap ? `${text.slice(0, cap)}\n… ${text.length - cap} more characters — the raw event holds the whole thing.` : text;
    details.append(pre);
  } else {
    const empty = document.createElement("p"); empty.className = "muted"; empty.textContent = "empty"; details.append(empty);
  }
  return details;
}

function partDetail(event) {
  const data = event?.data;
  const parts = Array.isArray(data?.content) ? data.content : Array.isArray(data?.message?.content) ? data.message.content : undefined;
  const reasonings = [];
  const calls = [];
  if (!Array.isArray(parts)) return { reasonings, calls };
  for (const part of parts) {
    if (part?.type === "reasoning") {
      const text = String(part.text || "");
      if (text.trim()) reasonings.push(text);
    } else if (part?.type === "tool-call") {
      calls.push({ name: toolNameOf(part), args: formatToolArgs(part) });
    }
  }
  return { reasonings, calls };
}

// Both log generations are in the wild: older parts carry `arguments` as a JSON
// string, newer ones carry `input` as an object.
function formatToolArgs(part) {
  const raw = part?.arguments ?? part?.input ?? part?.args;
  if (typeof raw === "string") {
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return raw;
    }
  }
  if (raw && typeof raw === "object") {
    try {
      return JSON.stringify(raw, null, 2);
    } catch {
      return String(raw);
    }
  }
  return "";
}

// Part types other than text carry the content of an assistant turn. They are
// labelled rather than dumped into the editor: this list stays a prose editor.
function partTagsFor(message) {
  const tags = [];
  if (message.partTypes?.includes("reasoning")) tags.push(partTag("reasoning", "reasoning"));
  for (const tool of message.tools || []) tags.push(partTag(`tool · ${tool}`, "tool"));
  if (message.images) tags.push(partTag(`image ×${message.images}`, "image"));
  for (const type of (message.partTypes || []).filter((part) => !["text", "reasoning", "tool-call", "image"].includes(part))) tags.push(partTag(type, "other"));
  // A turn with no parts at all still says where it came from: `source.kind` is
  // "retry" for the empty probe messages DSH logs when a step is retried.
  if (message.source && (message.partTypes || []).length === 0) tags.push(partTag(`source · ${message.source}`, "other"));
  return tags;
}

function partTag(text, modifier) {
  const span = document.createElement("span"); span.className = `part-tag ${modifier}`; span.textContent = text; return span;
}

function setEventText(index, text) {
  const event = state.session.events[index];
  const data = event.data || (event.data = {});
  if (Array.isArray(data.content)) {
    const parts = data.content.filter((part) => part?.type === "text");
    if (parts.length) parts[0].text = text;
    else data.content.push({ type: "text", text });
  } else if (Array.isArray(data.message?.content)) {
    const parts = data.message.content.filter((part) => part?.type === "text");
    if (parts.length) parts[0].text = text;
    else data.message.content.push({ type: "text", text });
  } else data.content = text;
  state.session.messages = state.session.messages.map((message) => message.eventIndex === index ? { ...message, text } : message);
}

function eventSummary(event) {
  if (!event || typeof event !== "object") return "invalid";
  if (event.type === "user/message" || event.type === "assistant/message" || event.type === "steering/message") return "message";
  if (event.type === "assistant/chunk") return event.data?.chunk?.type || "chunk";
  if (event.type === "tool/result") return event.data?.toolName || "tool result";
  if (event.type === "request/header") return "request header";
  return Object.keys(event.data || {}).slice(0, 3).join(", ") || "event";
}

function renderEvents() {
  const list = $("event-list"); list.replaceChildren();
  const all = state.session.events;
  const chunkTypes = ["assistant/chunk", "text-chunks", "reasoning-chunks", "tool-call-chunks"];
  const indexes = all.map((event, index) => ({ event, index })).filter(({ event }) => state.showAll || !chunkTypes.includes(event?.type));
  const visible = state.showAll ? indexes.slice(-2000) : indexes.slice(-500);
  for (const item of visible) {
    const button = document.createElement("button"); button.type = "button"; button.className = `event-row ${state.selectedEvent === item.index ? "selected" : ""}`;
    const seq = document.createElement("span"); seq.className = "event-seq"; seq.textContent = item.event.seq ?? item.index;
    const type = document.createElement("span"); type.className = "event-type"; type.textContent = `${item.event.type}  ${eventSummary(item.event)}`;
    button.append(seq, type); button.addEventListener("click", () => selectEvent(item.index)); list.append(button);
  }
  if (!visible.length) { const empty = document.createElement("p"); empty.className = "muted"; empty.style.padding = "12px"; empty.textContent = "No events"; list.append(empty); }
}

function selectEvent(index) {
  state.selectedEvent = index;
  $("selected-event-label").textContent = `Event ${index} / ${state.session.events[index]?.type || ""}`;
  $("event-json").value = JSON.stringify(state.session.events[index], null, 2);
  $("event-json").disabled = false; $("apply-json").disabled = false; $("json-error").textContent = "";
  renderEvents();
}

function applyJson() {
  if (state.selectedEvent === null) return;
  try {
    const parsed = JSON.parse($("event-json").value);
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") throw new Error("Event must be an object with a string type");
    state.session.events[state.selectedEvent] = parsed;
    state.session.messages = state.session.events.map((event, eventIndex) => ["user/message", "assistant/message", "steering/message"].includes(event?.type) ? { eventIndex, type: event.type, seq: event.seq, ...describeParts(event) } : null).filter(Boolean);
    $("json-error").textContent = ""; markDirty(true); renderMessages(); renderEvents(); updateSessionTitleFromEvents(); showToast("Event updated in memory");
  } catch (error) { $("json-error").textContent = error.message; }
}

function toolNameOf(part) {
  const name = part?.name ?? part?.toolName ?? part?.tool ?? part?.function?.name;
  return typeof name === "string" && name.trim() ? name.trim() : "tool";
}

// Mirror of describeParts() in server.js: a message is a list of typed parts, and
// only `text` parts are editable. Recomputed here after a raw-event edit.
function describeParts(event) {
  const data = event?.data;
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
  const collapsed = reasoning.replace(/\s+/g, " ").trim();
  return {
    text: texts.join("\n"),
    partTypes: [...types],
    tools: [...new Set(tools)],
    images,
    reasoning: collapsed.slice(0, 600),
    truncatedReasoning: collapsed.length > 600,
    source
  };
}

function sessionMetaLine(session) {
  const parts = [session.header.cwd, `${session.eventCount} events`];
  if (session.workspace) parts.push(`workspace ${session.workspace}`);
  parts.push(`format v${session.logVersion}${session.generations?.length > 1 ? ` of ${session.generations.length}` : ""}`);
  parts.push(session.localOverride ? `archive: editor override (${session.localOverride}) · DSH says ${session.archivedByDsh ? "archived" : "active"}` : `archive: ${session.archiveReason}`);
  parts.push(session.file);
  return parts.join("  ·  ");
}

async function selectSession(id) {
  if (state.dirty && !window.confirm("Discard unsaved changes and open another session?")) return;
  try {
    const session = await api(`/api/sessions/${encodeURIComponent(id)}`);
    state.selectedId = id; state.session = session; state.selectedEvent = null; state.showAll = false;
    state.expandParts = expandWanted(id);
    $("show-all").checked = false; $("expand-parts").checked = state.expandParts;
    $("empty-state").classList.add("hidden"); $("editor").classList.remove("hidden");
    $("session-meta").textContent = sessionMetaLine(session);
    updateSessionTitleFromEvents(); updateSessionActions(); renderSessions(); renderMessages(); renderEvents(); markDirty(false);
    $("event-json").value = ""; $("event-json").disabled = true; $("apply-json").disabled = true; $("selected-event-label").textContent = "No event selected";
  } catch (error) { showToast(error.message, true); }
}

async function loadSessions() {
  try {
    const [config, data, registry, backups] = await Promise.all([api("/api/config"), api("/api/sessions"), api("/api/registry"), api("/api/registry-backups")]);
    state.sessions = data.sessions; state.registry = registry; state.config = config; state.backups = backups;
    $("root-label").textContent = config.sessionsRoot; renderSessions(); updateBackupButton();
    if (!state.selectedId && state.sessions[0]) await selectSession(state.sessions[0].id);
    else if (state.selectedId) renderSessions();
  } catch (error) { showToast(error.message, true); }
}

function updateBackupButton() {
  const button = $("delete-backups");
  if (!button) return;
  const count = state.backups?.count || 0;
  button.hidden = count === 0;
  button.textContent = `Delete ${count} registry backup${count === 1 ? "" : "s"}`;
}

async function deleteBackups() {
  const count = state.backups?.count || 0;
  const root = state.backups?.root || state.config?.registryBackupRoot || "the backups directory";
  if (!window.confirm([
    `Permanently delete ${count} registry backup${count === 1 ? "" : "s"}?`,
    "",
    `· ${root}`,
    "",
    "These are the byte-for-byte copies of DSH's workspace.json kept before each registry rewrite.",
    "Deleting them is permanent: there will be no copy to restore workspace.json from if a future cleanup goes wrong.",
    "",
    "Session logs are not touched, and the current workspace.json is left as-is.",
    "",
    "Continue?"
  ].join("\n"))) return;
  const button = $("delete-backups");
  button.disabled = true;
  try {
    const result = await api("/api/registry-backups", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: true }) });
    showToast(`${result.deleted} registry backup(s) deleted permanently`);
    await loadSessions();
  } catch (error) { showToast(error.message, true); }
  finally { button.disabled = false; }
}

async function saveSession() {
  if (!state.session || !state.dirty) return;
  $("save").disabled = true;
  try {
    const result = await api(`/api/sessions/${encodeURIComponent(state.selectedId)}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ header: state.session.header, events: state.session.events }) });
    markDirty(false); await loadSessions(); showToast(`Saved. Backup created: ${result.backup}`);
  } catch (error) { markDirty(true); showToast(error.message, true); }
}

async function toggleArchive() {
  if (!state.session) return;
  try {
    const archived = !state.session.archived;
    const result = await api(`/api/sessions/${encodeURIComponent(state.selectedId)}?archived=${archived}`, { method: "PATCH" });
    state.session.archived = archived;
    state.session.localOverride = result.localOverride;
    state.session.archivedByDsh = result.archivedByDsh;
    const item = state.sessions.find((session) => session.id === state.selectedId);
    if (item) Object.assign(item, { archived, localOverride: result.localOverride, archivedByDsh: result.archivedByDsh });
    updateSessionActions(); renderSessions();
    showToast(archived ? "Marked as archived in this editor" : "Marked as active in this editor; DSH's own archive set is unchanged");
  } catch (error) { showToast(error.message, true); }
}

async function resetArchiveOverride() {
  if (!state.session) return;
  try {
    const result = await api(`/api/sessions/${encodeURIComponent(state.selectedId)}?resetArchive=1`, { method: "PATCH" });
    state.selectedId = null; state.session = null;
    await loadSessions();
    showToast(result.removed ? `Local override cleared; DSH archive state: ${result.archived ? "archived" : "active"}` : "No local override was stored");
  } catch (error) { showToast(error.message, true); }
}

async function copyCurrentSession() {
  if (!state.session) return;
  if (state.dirty) { showToast("Save changes before copying", true); return; }
  try {
    const result = await api(`/api/sessions/${encodeURIComponent(state.selectedId)}?action=copy`, { method: "POST" });
    state.selectedId = null; state.session = null; markDirty(false); await loadSessions(); await selectSession(result.id); showToast("Session copied");
  } catch (error) { showToast(error.message, true); }
}

async function deleteCurrentSession() {
  if (!state.session) return;
  if (!window.confirm("Permanently delete this session?\n\nIts whole directory — every log generation it holds — is removed from disk. There is no trash folder and no backup, so this cannot be undone.")) return;
  try {
    const result = await api(`/api/sessions/${encodeURIComponent(state.selectedId)}`, { method: "DELETE" });
    state.selectedId = null; state.session = null; state.selectedEvent = null; markDirty(false);
    $("editor").classList.add("hidden"); $("empty-state").classList.remove("hidden"); await loadSessions(); showToast(`Session deleted permanently: ${result.removedDir}`);
  } catch (error) { showToast(error.message, true); }
}

async function cleanupArchivedAndMissing() {
  const plan = cleanupPlan();
  if (plan.archived + plan.stale === 0) return;
  if (state.dirty && !window.confirm("The open session has unsaved edits. Run the cleanup anyway?")) return;
  const config = state.config || {};
  const lines = [
    `Permanently delete ${plan.archived + plan.stale} entr${plan.archived + plan.stale === 1 ? "y" : "ies"}?`,
    "",
    `· ${plan.archived} archived session(s) -> deleted from disk, whole directory`,
    `  ${config.sessionsRoot || "DSH sessions folder"}`,
    `· ${plan.stale} archive record(s) whose log is gone -> removed from DSH's workspace registry`,
    `  ${config.workspaceRegistryPath || "DSH workspace registry"}`,
    "  (that file is still backed up byte-for-byte first)",
    "",
    "There is no trash folder and no backup for the deleted sessions: this cannot be undone.",
    "",
    "Restart Harness afterwards: while it runs it holds this registry in memory and can write the removed ids back.",
    "",
    "Continue?"
  ];
  if (!window.confirm(lines.join("\n"))) return;
  const button = $("cleanup-archived");
  button.disabled = true;
  try {
    const result = await api("/api/cleanup/archived", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: true }) });
    state.selectedId = null; state.session = null; state.selectedEvent = null;
    markDirty(false);
    $("editor").classList.add("hidden"); $("empty-state").classList.remove("hidden");
    await loadSessions();
    const details = [];
    if (result.registry.attempted) details.push(`${result.registry.removed.archived} archive / ${result.registry.removed.listed} workspace entries removed`);
    if (result.registry.backup) details.push(`backup ${result.registry.backup}`);
    if (result.failed.length) details.push(`${result.failed.length} could not be deleted and were left alone`);
    showToast(`${result.removed.length} session(s) deleted permanently · ${result.staleIds.length} log-missing record(s) purged${details.length ? ` · ${details.join(" · ")}` : ""}`);
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
  }
}

$("reload").addEventListener("click", () => loadSessions());
$("refresh-sessions").addEventListener("click", () => loadSessions());
$("save").addEventListener("click", saveSession);
$("archive").addEventListener("click", toggleArchive);
$("reset-archive").addEventListener("click", resetArchiveOverride);
$("copy").addEventListener("click", copyCurrentSession);
$("delete").addEventListener("click", deleteCurrentSession);
$("cleanup-archived").addEventListener("click", cleanupArchivedAndMissing);
$("delete-backups").addEventListener("click", deleteBackups);
$("apply-json").addEventListener("click", applyJson);
$("show-all").addEventListener("change", (event) => { state.showAll = event.target.checked; renderEvents(); });
$("expand-parts").addEventListener("change", (event) => {
  state.expandParts = event.target.checked;
  if (state.selectedId) rememberExpand(state.selectedId, state.expandParts);
  renderMessages();
});
$("session-search").addEventListener("input", renderSessions);
$("archive-filter").addEventListener("change", renderSessions);
loadSessions();
