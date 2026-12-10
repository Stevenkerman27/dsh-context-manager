# DSH Context Editor

Zero-dependency local GUI for inspecting and editing DeepSeek Harness sessions.

Everything that reads and edits DSH session data lives in this folder; there are no
dependencies to install and no code from another project is required.

```
dsh-context-manager\
├─ server.js        HTTP server + session/registry logic (no dependencies)
├─ public\          the browser UI (index.html, app.js, app.css)
└─ README.md        this file
```

## Run

```powershell
npm start
```

Run it from this folder (`cd dsh-context-manager` first); `server.js` resolves
`public\` relative to its own location, so the folder can be moved as a whole.
Open `http://127.0.0.1:37891` in a browser. The server reads the default Harness directory at `C:\Users\<user>\.dsh\sessions`.

Optional overrides:

```powershell
$env:DSH_ROOT = 'C:\path\to\.dsh'
$env:DSH_CONTEXT_EDITOR_PORT = '37892'
npm start
```

The editor keeps Harness's packed Zstandard records intact while editing, which keeps large sessions responsive. A session directory holds one log per session-format generation (`session.jsonl`, `session.v1.jsonl`, …, optionally `.zstd`); the editor lists each session once, from its highest generation, and reports the generations it found. Every save creates a timestamped backup beside the original session file. Keep the backup until the edited session has been tested in Harness.

## Reading a message list

A Harness message is a list of typed parts, not a string: a user turn holds `text` and `image` parts, an assistant turn holds `reasoning`, `tool-call` and `text` parts. Only `text` is prose this editor rewrites, so the other kinds are labelled on the row instead of being dropped or dumped into the editor: a `reasoning` tag with the turn's reasoning in a collapsed read-only block (first 600 characters), one `tool · <name>` tag per distinct tool the turn called, and `image × n` for attachments. A turn without a text part is drawn as a dashed row with those tags and a placeholder, not as an unexplained empty box. That is the normal shape of an agent session — most assistant turns only think and call tools (one measured session: 50 text parts across 356 messages).

The **Show reasoning & tool calls** checkbox in the Context messages header switches that row set to the untruncated content: every reasoning part and every tool call with its arguments, as read-only blocks under the message. It reads the raw events the browser already has, so turning it on sends nothing; blocks longer than 20 000 characters are cut in the display and say so, with the full text still in Raw events. The choice is remembered per session in the browser (and becomes the default for sessions you have not opened with it since). Tool results are not message parts — they are `tool/result` events, in Raw events. Typing in a text-less turn appends a new `text` part to that event, which is how prose gets added to a turn that had none.

A last case the editor cannot invent content for: DSH sometimes logs a turn with `content: []` and `source.kind: "retry"` — a probe written when a step is retried. Those rows are tagged `source · retry` and say so in the placeholder, because there is nothing to show until someone writes prose into them.

## Archive status

Archived means what Harness means by it: the session is listed in the archive set of Harness's own workspace registry, `C:\Users\<user>\.dsh\storages\workspace.json` (`global.archivedSessionIds`). The Harness sidebar hides exactly those sessions, so the editor's Active list matches the sidebar. Override the location with `$env:DSH_WORKSPACE_REGISTRY` when reading another profile.

Resolution order, shown per session as `archiveSource`:

1. `override` — a manual Archive/Unarchive in this editor, kept in `context-editor.json`.
2. `dsh-registry` — the workspace registry's archive set.
3. `heuristic` — only when the registry cannot be read: a log whose last record is `session/end-seed`. That event is Harness's seed/inheritance boundary marker, written when a log is seeded or forked, so it is a weak guess; the UI flags every session where the guess and the registry disagree ("Heuristic disagrees" filter).

The list is the set of sessions whose log exists on disk. Archive entries whose log is already gone are not listed; `GET /api/registry` reports them as `staleArchivedIds`, and the note above the list says the archive set is larger than the list, so the difference stays visible without cluttering it. Manual Archive/Unarchive changes only this editor's state file; it never writes Harness data. "Sync to DSH" drops a local override and follows the registry again. Copy creates a new session UUID in the same workspace. **Delete is permanent**: the whole session directory is removed from disk, every format generation included, with no trash folder and no backup copy anywhere. The delete path only refuses to act when the target is not exactly one level below the sessions root (`<sessions>/<workspace>/<sessionId>`), so a malformed path can never widen into a workspace directory. Editing a session and saving is a different matter: a save still writes a timestamped `.bak-…` copy beside the original first.

## Purge archived and log-missing entries

The button under the archive note does the two archive chores in one action:

- every session the archive state marks archived is **deleted from disk outright** — whole directory, all format generations included, with no trash folder and no backup copy;
- every archive record with no log left — the `staleArchivedIds` this tool does not list, plus the records for the sessions just deleted — is removed from Harness's own `workspace.json`: its archive set, its pin set, and each workspace's `sessionIds`. Removing an id from `sessionIds` as well is what stops a purged session from reappearing in the sidebar as an active session with nothing behind it.

This is the only place where the editor writes Harness data, so the confirmation names both counts and both destinations, and the registry file is copied byte-for-byte to `C:\Users\<user>\.dsh\context-editor-backups` before the rewrite (override with `$env:DSH_CONTEXT_EDITOR_REGISTRY_BACKUPS`). The registry backup is the one backup the cleanup still makes: it protects an edit to a file Harness owns, not the sessions being deleted. The rewrite keeps Harness's own indentation and line endings, and it is compare-and-set: if Harness rewrote the file while the cleanup was scanning, the cleanup stops and writes nothing, leaving Harness's newer state intact. A session whose directory cannot be removed is left in place and keeps its registry entry.

Restart Harness after a purge, and after an aborted one too. Harness holds this registry in memory and can write the removed ids back when it next saves; a retry of the same cleanup then treats those ids as log-missing records and removes them again. `POST /api/cleanup/archived` needs a body of `{"confirm": true}`.

## Deleting registry backups

The `Delete N registry backups` button removes the whole `context-editor-backups` directory — the byte-for-byte copies of `workspace.json` kept before each registry rewrite. It is a separate, explicit action: the ordinary cleanup above keeps making new backups, and the delete button never touches session logs or the current `workspace.json`. The confirmation states how many copies will be deleted and warns that there will be no rollback copy left if a future cleanup goes wrong.

`GET /api/registry-backups` reports the count and file names; `DELETE /api/registry-backups` needs `{"confirm": true}` and refuses to run when the backup directory resolves to the DSH root, the user's home, the filesystem root, or the registry's own parent directory. Deletion is permanent — there is no trash copy.

## Diagnostics

`GET /api/registry` reports the registry as read (archive and pin sets, workspaces, ordering), the editor's local overrides, and a reconciliation: sessions on disk, active and archived counts, archived ids with no log, and logs belonging to no workspace.

Titles come from Harness's projection cache when it covers a session, otherwise from the session's own `session/title` events; results recovered from logs are cached in `context-editor.json` beside the log identity they were read from.

