# Claude Web UI

Local web app that runs the Claude Code CLI inside a real PTY, streamed into a
browser tab over WebSocket. Multi-session, survives page reloads and server
restarts. Windows-first (spawns via `@lydell/node-pty`'s Windows backend), but
most of the backend is platform-agnostic.

`README.md` is the user-facing doc (features, install, how to run). This file
is for whoever (human or Claude) is editing the code.

## Architecture

- `server/` — backend, plain Node CommonJS (no build step).
  - `index.js` — express + `ws` wiring. Serves `web/dist` in production, mounts
    `GET /api/dirs`, `GET /api/plan-usage` and `GET /api/claude` (is the CLI
    installed? — drives the "Claude Code isn't installed" banner), and owns the single `/ws`
    WebSocket endpoint. Every ws connection is a *subscriber* to `sessionManager`
    — see the message protocol table in `REWRITE_SPEC.md` for the full
    client↔server message list.
  - `sessionManager.js` — the core of the app. Holds `Map<id, session>` where
    each session owns a live `node-pty` process, independent of any WebSocket.
    That's what makes sessions survive a page reload (the pty just keeps
    running; a new ws just re-subscribes and replays the scrollback buffer).
    Session metadata (id/cwd/title, not the pty) is persisted to
    `sessions.json` on every change and rehydrated as "stopped" ghosts on
    server restart — the user resumes them with `--continue`.
  - `claude.js` — locates the Claude CLI launcher (`findClaude()`) and spawns
    it (`spawnClaude()`). **Windows gotcha:** `where claude` can return an
    extensionless POSIX shell shim (`#!/bin/sh`, dropped by npm global installs
    for cross-platform use) before `claude.cmd`/`claude.exe`. Windows
    `CreateProcess` cannot execute that shim (fails with error 193, which
    crashes the whole server via an unhandled async exception in node-pty).
    `findClaude()` therefore filters `where` output to `.cmd`/`.exe`/`.bat`
    only on `win32`. If Claude ever fails to launch with error 193 again,
    check this first — `node -e "console.log(require('./server/claude.js').CLAUDE)"`.
  - `git.js` — shells out to `git` for the per-session "Sync from GitHub"
    feature (clone into an empty folder, or `pull --ff-only`), streaming
    output. Also `gitDiff()` for the diff panel.
  - `fs.js` — folder browser (`listDir`), used by the picker UIs. `opts.fileExt`
    (e.g. `.zip`) additionally lists matching *files*, which is what lets the
    backup/restore fields offer an archive and not just a folder; `files` is
    always present, empty when nothing was asked for, so callers never guard on
    it. `/api/dirs` only forwards a short dot-prefixed extension — it reaches a
    filesystem listing, so it takes an extension, never a pattern.
  - `git.js` also has `scanRepos(dir)`, which backs the "Scan folder for repos"
    button: it lists the checkouts one level inside `dir` with their origin and
    branch, so the workspace repo list can be filled from a machine that already
    has the projects. One level deep on purpose — the workspace model is a root
    with a project per subfolder, and recursing wanders into node_modules and
    vendored checkouts. It uses `branch --show-current` rather than
    `rev-parse --abbrev-ref HEAD`, which fails on a clone with no commits yet and
    would report no branch at all. A checkout with no origin is listed with
    `noRemote`, not dropped: it cannot be cloned back so it is no use in a
    provisioning list, but hiding it leaves the count disagreeing with the rows
    on screen. Note the list is curated, never a live view of the disk — nothing
    rescans, so adding a repo later means scanning again or typing it in.

  - `backup.js` — backup/restore for moving to another machine. Two things
    travel together and only one is ours: app state (`config.json`,
    `sessions.json`) and the CLI's transcripts under
    `~/.claude/projects/<slug>/`. Every path in both is absolute, and the slug
    is *derived from* the folder's path, so a restore at a different path needs
    remapping or the transcript is present but unreachable. `restoreBackup()`
    rewrites the slug, the session/config paths, and the `cwd` field inside
    each transcript record — and deliberately does **not** rewrite
    `trackingPath` or paths embedded in conversation content, which are a
    historical record of the old machine rather than something used to locate
    anything. Restoring rewrites files the running `sessionManager` owns, so
    it needs a restart to take effect; backing up is read-only and safe live.
    In practice it doesn't need one: a restore is only meaningful when nothing
    is running, so `index.js` calls `sessionManager.reloadFromDisk()`
    afterwards, which refuses while any pty is live and otherwise re-reads
    `sessions.json` and broadcasts the new list to every tab. Without that
    reload the next `_persist()` would overwrite the restore with the stale
    in-memory list.

    The project **folders** are not in the backup — they're git checkouts, and
    cloning is cheaper than copying `node_modules` to a USB stick. So a v2
    manifest records each project's `repo` (`{url, branch}`, or `null` for a
    folder that isn't a checkout) plus the `commonRoot` every project path
    shares. That's what makes the simple restore possible: the user names one
    `workDir`, the remap is derived as `commonRoot -> workDir`, and
    `restoreBackup()` *provisions* each folder first — `git clone` via the same
    `syncRepo()` the Sync button uses, or `mkdir` for a non-repo — before
    remapping anything. Cloning happens shallowest-path first, because
    `syncRepo()` refuses to clone into a non-empty folder and a nested project
    would otherwise block its own parent. Provisioning runs only for the
    `workDir` flow; an explicit `remap` means the user is pointing at folders
    they already have, so cloning over them isn't ours to do.

    The consequence is that **only pushed work survives a restore**, so
    `planBackup()` reports `atRisk`: per-repo `dirty`/`unpushed` counts (no
    upstream at all counts as unpushed — a clone can't bring that branch back).
    The UI warns and lets the user proceed, same posture as the busy-session
    warning before an update restart; nothing here blocks a backup. Note the
    session-dropping rule interacts with this: in a real run the filesystem is
    the only check, so a clone that *failed* correctly leaves its session
    dropped rather than pointing at a folder that was never created. Only
    `dryRun` predicts, since it creates nothing — otherwise every preview would
    report every session as skipped. `gitInfo` and `cloneOrPull` are injectable
    so the tests need neither a real repo nor a network; `e2e` coverage against
    real `git` with a local bare remote is the thing that actually proves the
    clone path, since a mock can't.

    A `workDir` restore takes minutes, so `index.js` streams progress as
    `{type:'restorelog', data}` between `restorestart` and `restoredone`,
    mirroring `update`. v1 backups are still readable (`SUPPORTED_VERSIONS`)
    but have no recorded root or remotes, so they need the manual old→new
    root pair — which the restore modal keeps behind a toggle.

    A destination ending in `.zip` writes one file instead of a tree, and
    `restoreBackup()` takes either (a zip is extracted to a temp dir, used, then
    removed — so everything past `openBackup()` only ever sees a directory).
    Both outputs are rendered from one entry list, so they can't drift apart.
    `yazl`/`yauzl` rather than a hand-rolled writer: zip needs deflate, a CRC32
    per entry and a central directory, which is a different proposition from the
    ~40-line `ar` writer in `build-deb.js`. They stream, which matters — a 1 GB
    backup must never have to fit in memory, and `addFile()` reads lazily so no
    staging copy is needed. Compression is dramatic because transcripts are
    repetitive JSON text. Note `createBackup()` is therefore **async**.

    Path comparison follows the platform the backup came FROM, not the one it
    is being restored on: `manifest.platform` decides whether `pathStartsWith`
    folds case. Folding unconditionally was wrong on Linux, where `Proj` and
    `proj` are different directories — and quietly so, because
    `normalizeRules()` discards a rule whose two sides compare equal, which
    silently threw away any remap that only changed a folder's capitalisation.

    Archive entry names are treated as untrusted (`safeEntryPath` rejects `..`
    and absolute escapes): a backup arrives from another machine on removable
    media and is trivially editable, so "we wrote it" isn't a safety argument.

    `resolveDest()` decides what a destination means: `*.zip` is that exact file,
    an **existing folder** gets a dated `.zip` inside it, and a path that isn't
    there yet is written as a folder tree. The middle case exists because the
    original rule — empty or absent — rejected the most natural action a person
    has: a folder picker can only return folders that exist, and those normally
    have things in them, so "already exists and is not empty" fired on a correct
    user action and left them stuck. Since the filename is then ours rather than
    theirs, `createBackup()` returns `dest` and names it in the message; don't
    reduce that to "backup complete".
  - `bridge.js` + `mod/` — live session state. Everything else here sees a
    session only as terminal output, which can't tell "thinking quietly
    through a 20-second build" from "done", or "done" from "asked you a
    question". So every session is launched with `--plugin-dir <app>/mod`, a
    Claude Code *mod* (hooks module running inside the CLI, 2.1.287+) that
    POSTs `turn.start` / `turn.complete` / `ask` / `answered` / `measure`
    (context fill + cost) to `/api/bridge`. `sessionManager.bridgeEvent()` takes
    over `busy` from the output timer once the first event arrives (and kills
    any idle timer still counting down from startup output, or it would flip a
    live turn idle); `_spawn` and pty exit reset it, since the state describes
    one process. A CLI without mods never reports, so the old timer stays in
    charge — that fallback is the reason the timer code is still there.

    Auth is a per-run token passed in the pty's env
    (`CLAUDE_WEB_UI_BRIDGE`/`_SESSION`/`_TOKEN`); a page can't send the custom
    header without a CORS preflight we never answer. Bash children inherit the
    token, so `parseEvent()` still treats bodies as input. Only the main loop
    reports (`agentId` undefined) — a subagent finishing is not the session
    going idle. "Waiting" counts as busy for the update warning: a restart
    throws away the question and its turn.

    The mod also forwards **images** a tool returned (`type: 'image'`), because
    the CLI only draws pictures in kitty/Ghostty/iTerm2 and xterm.js is none of
    them — so a Playwright screenshot showed on claude.ai (Remote Control) but
    never here. Two shapes exist: the built-in Read gives `{type:'image',
    file:{base64, type}}`, MCP tools give content blocks `{type:'image',
    source:{media_type, data}}`; `findImages()` walks for both. The server keeps
    the last 20 per session in memory (40 MB cap), outside `blankBridge()` so a
    respawn keeps them, lists metadata in `_wire().images`, and serves bytes at
    `GET /api/sessions/:id/images/:img`. Only png/jpeg/gif/webp are accepted —
    never SVG, which a browser would run script in. Image ids are random because
    that URL is cached immutable and a counter restarts with the server.

    Testing the mod: `claude plugin validate ./mod`, then a real run — `claude
    -p "…" --plugin-dir ./mod` with the three env vars pointed at a throwaway
    listener shows every post. A Claude started from inside a session inherits
    `CLAUDE_CODE_CHILD_SESSION` and saves no transcript; unset it for isolated
    server tests or "resume" finds nothing. The CLI writes `types/` and
    `tsconfig.json` into the mod folder when it loads it (gitignored, and
    filtered out by `package.js`); from a read-only `/opt` it just doesn't.
  - `chat.js` — the **chat view** (`ChatView.svelte`): a session as messages
    instead of terminal cells. The source is the CLI's own JSONL transcript,
    not the mod: the mod only says *which file* (`classic.SessionStart` carries
    `transcript_path`; it fires again on /clear, resume and compaction), and a
    `ChatLog` tails it (`sessionManager` polls live sessions every 400 ms, and
    reads at once on `ask`, `turn.complete` and a finished stream). A file gives
    history for free (a resumed or stopped session shows its conversation;
    `transcript` is persisted in sessions.json), and keeps big tool results off
    the bridge. Only complete lines are consumed, so a row mid-write waits. A
    fresh load reads the last 8 MB; 300 items are kept; tool output and inputs
    are clipped (it's a view, the transcript has the rest). The path is checked
    to be a `.jsonl` inside `~/.claude/projects` or `$CLAUDE_CONFIG_DIR/projects`,
    because Bash children inherit the bridge token. Row shapes worth knowing:
    assistant rows hold one block each; tool results ride in *user* rows
    (`tool_result` blocks, structured extras in `toolUseResult`, e.g. Edit's
    `structuredPatch`); `isMeta`/`isSidechain` rows aren't conversation; slash
    commands and `!` lines are tagged text (`<command-name>`, `<bash-input>`,
    …); prompts typed mid-turn are `queue-operation` rows. Those usually reach
    the model *inside* the running turn: `remove` with reason
    `absorbed_mid_turn`, then an `attachment` row (`type: queued_command`,
    `prompt` = text or content blocks) and **no user row** — so that
    attachment is the message (missing it made mid-turn messages vanish). Pictures in the
    transcript go into the same per-session image store as the bridge's, which
    dedupes by SHA-1, so one screenshot is one entry.

    What a file can't give is text while it streams: the mod's `turn.step` hook
    (a streaming hook: an async generator that re-yields every chunk) posts the
    text so far as `partial` at most every 200 ms, fire-and-forget so the stream
    never waits on us, with a `seq` (`await $.clock.now()`, which is async) so
    late posts are dropped. The streamed text stays up until its row lands —
    clearing it on "done" blanked the reply for up to a poll interval.

    Everything the chat does goes through the real pty: `chatsend` types the
    message as one bracketed paste (so newlines don't submit and a leading `?`
    is text) then Enter 150 ms later; `/…` and `!…` single lines are typed
    plainly so the CLI treats them as commands. **Pictures** are pasted first,
    each on its own as a quoted path in a bracketed paste: that is what a file
    dropped on a terminal looks like, and the CLI turns it into a real image
    attachment ("[Image #1]", an image block in the transcript). The same path
    inside a longer paste is just text, and Claude then opens it with Read —
    which is what the old `"path" ` typing did. Each gets 800 ms ("Pasting…")
    before the next keystrokes. Spaces in the path are fine (verified). The
    terminal view's image paste uses the same trick (`pasteImage`). In the
    chat, attachments wait in the box (`incomingFiles` carries page-level
    drops/pastes and the toolbar buttons to it) and travel with `chatsend`.
    Dialog answers are keys:
    AskUserQuestion and permission dialogs take the option's number (verified
    against a real CLI), Esc denies. Several questions in one call, or a
    multiSelect one, are a tabbed dialog: a single-choice digit picks *and*
    moves to the next question, multiSelect digits toggle boxes and Tab moves
    on, and the final "Review your answers" step takes "1" (Submit answers).
    The chat card collects every answer first and then types that sequence
    (350 ms apart); without it such questions could only be answered in the
    terminal. Not every dialog takes numbers (the trust
    dialog is arrow-driven), so plans and anything else get "Open terminal"
    (`peekTerminal`), which returns to chat when `waiting` clears. Note
    `classic.PermissionRequest` also fires for AskUserQuestion/ExitPlanMode
    (they *are* permission dialogs), so the mod skips those there; and the app
    launches every session with `--dangerously-skip-permissions`, so the
    permission card only matters if that ever becomes optional. A permission
    ask has no "answered" event: the next transcript row clears it.

    The terminal stays mounted and laid out under the chat (`covered`), so the
    pty keeps its real size; it just doesn't take focus.

    The "/" menu comes from the mod: `$.command.list()` at session start,
    posted as `commands`, kept on the session (not in `_wire`, it's ~200
    entries) and served by `{type:'commands'}`. The header's model/effort come
    from the mod too (`model` events: classic SessionStart's `model`, then each
    main-loop `turn.step`'s model/effort when they change). The header only
    *shows* them, deliberately: `/model` and `/effort` in Claude Code save a
    new default for future sessions, and `/model` saves it to the **account**
    (the model catalog's `state.model`, `selection_source: user_setting`), so it
    follows the user to every machine — a dropdown here would be a global
    change dressed as a local one. Found the hard way: testing `/model sonnet`
    switched the account default; `/model default` interactively put it back.
    Never send `/model` or `/effort` from tests.

    **Background work** (the "1 subagent working · 4 finished" bar above the
    message box): a tool result's `toolUseResult` says the call started
    something — `{isAsync, agentId}` for an async Agent, `backgroundTaskId`
    for a backgrounded Bash, `taskId` for Monitor — and chat.js puts `bg:
    {id, kind, label, state}` on that tool item. It ends with the
    `<task-notification>` naming it (`<tool-use-id>`, `<task-id>`,
    `<status>`, `<summary>`), which arrives as a queue `enqueue` (the task is
    over even while the report waits for the turn), then a queued_command
    attachment or a user row; a Monitor's interim events carry no `<status>`.
    A successful TaskStop also ends it. The page (`backgroundTasks()`) only
    lists work from the current process (`session.startedAt`, set in
    `_spawn`) and calls anything still "running" from a dead process
    stopped — the transcript never says those ended. Foreground Agent calls
    count too, while their result is outstanding.

    The task checklist is derived on the page from the tool calls already in
    the chat (`taskList()`): TaskCreate/TaskUpdate (TaskCreate's id comes from
    `toolUseResult.task.id`, which chat.js keeps as `taskId`) or the older
    TodoWrite, whose every call is the whole list. Those calls are hidden from
    the flow. Claude Code 2.1.335 offers none of these tools in a session, so
    in practice it shows for older conversations and any version that brings
    them back.
  - `checkpoints.js` — per-turn snapshots and rewind (the file's header has
    the details). Shadow git repo per folder in STATE_DIR/`checkpoints/`
    (gitignored — in a dev checkout STATE_DIR is the repo), driven with
    GIT_DIR/GIT_WORK_TREE so the user's repo is never touched. `/api/bridge`
    holds its reply to `turn.start` until the snapshot is written (15 s cap),
    and the mod awaits that reply, so Claude can't edit before it exists.
    Checkpoints are **not** labelled with their message: Claude Code may write
    the prompt row to the transcript after `turn.start`, so "the latest user
    item" at that moment was the *previous* message — the page matches by time
    instead (first turn checkpoint at/after the message, before the next).
    Rewind is refused while the session is working or waiting, deletes only
    regular files/symlinks that were added since, and snapshots first so it
    can be undone. Nested repos are excluded from snapshots: one with no
    commits makes `git add` fail outright.
  - `kimi.js` — Kimi Code as a second agent (`session.agent`, persisted;
    `create` takes `agent`). Stage 1 is the pty (`kimi --yolo`, `--continue`
    to resume). Stage 2 reads Kimi's per-session event log
    (`~/.kimi-code/sessions/wd_*/session_*/agents/main/wire.jsonl`, or
    `$KIMI_CODE_HOME`): `KimiModel` (a ChatModel subclass, passed to
    `ChatLog`) makes the same chat items **plus events** (turn.start/complete,
    ask/answered from `interaction.request/resolved`, model, measure) that
    `_pollChat` feeds to `bridgeEvent()` — so status, push and checkpoints work
    unchanged. Events from a *loaded history* are not replayed, except when a
    fresh session's log appears for the first time: Kimi only creates it with
    the first message, so that first read *is* live (`_liveFromStart`).
    There's no hook telling us which log is this pty's: `_locateKimi` matches
    `state.json`'s `cwd`, takes the newest log (a resume), or for a fresh
    session waits for one written after the spawn. Kimi's checkpoint is taken
    when its turn.start is *read* (≤0.4 s late), not before the turn, since
    nothing holds Kimi's turn. Tool args say `path` where Claude's say
    `file_path`; Kimi records no patch, so an Edit's diff is built from its
    old/new strings.

    The log's row types change between Kimi versions under the same
    protocol number: 2.4 wrote `agent.turn.started/ended` and `llm.request`;
    2.9 writes neither — the turn starts with `turn.prompt`, ends with
    `turn.ended` (`reason: completed`), and the model is in `profile.bind` /
    `usage.record` (`kimi-code/kimi-for-coding`). KimiModel reads both and
    keeps one start/complete per turn (`inTurn`). If status, checkpoints or
    the header go quiet after a Kimi update, dump a fresh wire.jsonl's row
    types first. Kimi's first start in a folder asks "Trust this project?"
    in the terminal; `_kimiTrust` watches the output for it and makes it a
    `waiting: {kind:'trust'}` card (Enter accepts). It stops looking at the
    first Enter or bare Esc — not any escape sequence, since the page's xterm
    answers Kimi's terminal queries with those on attach.

    Testing: a stand-in `kimi` script under a temporary `KIMI_CODE_HOME` that
    writes real-format rows exercises the whole path without an account; a
    real run needs `kimi` logged in (done with Kimi 2.9.0: chat, status,
    trust card, checkpoint, rewind and undo all verified).
  - `files.js` — downloading from a session's folder, which is how a file
    made on this machine reaches a phone or laptop over the tunnel.
    `GET /api/sessions/:id/files?dir=` lists one level, `GET
    /api/sessions/:id/download?path=` streams a file (attachment) or a folder
    as a zip (yazl, streamed; skips symlinks, hidden entries and
    node_modules/venv/__pycache__; 1 GB / 20k files cap). Confinement is on
    the **real** path (realpath of the target vs. the session folder), so a
    symlink can't lead out, and any hidden segment — in the real path *or*
    the one asked for — is refused, which keeps `.env`/`.git` and, for a
    session in the home folder, `~/.ssh`/`~/.config`/`~/.claude` out of reach.
    No extra auth: remote requests already need Access, like every route.
    Page side: `FilesPanel.svelte` (the side-panel slot shared with Diff and
    Images) and a ⬇ on a chat tool line that wrote a file (`writtenFile()`
    in stores/files.ts — only for paths the server will actually serve).
  - `remoteAccess.js` — remote use through a Cloudflare Tunnel + Access. The
    server still only listens on 127.0.0.1, but a tunnelled request is a
    loopback connection too, so "connected to 127.0.0.1" stopped meaning "came
    from this machine". Every HTTP request (static files included, first
    middleware) and every ws handshake is sorted: **local** = Host is our own
    loopback address (or Vite's :5173) *and* no `cf-*` headers; anything else is
    **remote** and needs a valid Access JWT (`Cf-Access-Jwt-Assertion` or the
    `CF_Authorization` cookie): RS256 only, signature against
    `https://<team>/cdn-cgi/access/certs` (cached, one rate-limited refetch on an
    unknown `kid`), `aud` = the configured AUD tag, `iss` = the team, not expired.
    Not configured => remote is refused. This fails closed on purpose: a session
    is a shell, and a deleted or misconfigured Access app would otherwise hand
    the tunnel straight to it. The Host check also closes DNS rebinding for plain
    HTTP, which the old Origin-only check (ws only) didn't cover. A remote ws
    must additionally have Origin = `https://<hostname>`. Settings live in
    `config.json` `remote: {hostname, teamDomain, aud}` (Settings → Remote access).
    The bridge mod posts to 127.0.0.1, so it is always local.

    `accessLog.js` records remote use: one entry per remote *ws connection*
    (open to close; every HTTP request would be a page of asset fetches), with
    the JWT's email and Cloudflare's `cf-connecting-ip`/`cf-ipcountry` (display
    only, never used to decide anything), plus every refusal (same IP+reason
    within 10 min just bumps a count). `verifyClient` hangs its result on
    `req.remoteAccess`; ws hands the same `req` to `'connection'`, which is how
    the visit gets its email. In memory (newest 200) and appended to
    STATE_DIR/`access.log` (mode 600, gitignored, rotated to `.1` past 1 MB);
    each connection is two lines (open, then `{id, end}`), merged by id on load,
    and one left open by a restart shows "until a restart". Settings reads it
    with `{type:'accesslog'}`. Local use is not logged.

    PWA: `web/public/manifest.webmanifest` + `sw.js` (caches nothing — the page
    is a live view, and index.html is no-store). The manifest `<link>` has
    `crossorigin="use-credentials"`: without it the browser fetches the manifest
    cookie-less, Access redirects it to the login page, and the app is silently
    "not installable". Icons were rendered from `favicon.svg`; regenerate them
    the same way if it changes. `KeyBar.svelte` shows on `(pointer: coarse)`
    only and sends on pointerdown with preventDefault so the terminal keeps
    focus (otherwise each tap closes the phone keyboard).
  - `push.js` — Web Push, so "needs you" / "finished" reach a phone with the
    app closed. Uses `web-push` (pinned 3.6.7; 4.0 was days old) for RFC 8291
    encryption + VAPID — the payload is end-to-end encrypted, so push vendors
    never see titles or replies. `push.json` in STATE_DIR holds the key pair
    (made once: new keys orphan every subscription) and the subscriptions.
    Endpoints are allowlisted to the four real push services, because we POST
    wherever a browser says and an open list would be an SSRF primitive. 404/410
    from a service drops that subscription. The VAPID subject is the remote
    origin, never the user's email (it goes to every push vendor). `index.js`
    pushes on the sessionManager `idle`/`attention` events, server-wide.

    Client side (`web/src/lib/push.ts`, Settings → Notifications) is per device
    and per origin. `public/sw.js` skips a non-test push while a window is
    focused (the page shows its own toast), except on Safari/iOS, which may
    revoke a subscription whose pushes show nothing. While push is on, the
    page's own `new Notification` is skipped (`pushIsOn()`), or a hidden tab
    would double every alert. Tapping an alert opens `/?session=<id>` or
    messages an open window. Testing: headless/automated Chrome usually can't
    *receive* from FCM (the server send still returns 201), so drive the
    service worker with CDP `ServiceWorker.deliverPushMessage` instead.
  - `planUsage.js` — the sidebar's 5-hour / weekly bars. Two sources: the
    bridge mod's `session.measure` carries `rateLimits` (the plan windows from
    the rate-limit headers of Claude's own API replies — free, current while
    anything works, never throttled), and Anthropic's internal
    `/api/oauth/usage` endpoint as the fallback. That endpoint began answering
    429 to the app polling it from every tab on every machine each minute, and
    there was no backoff, so the sidebar just said "unavailable". Now it's
    skipped while a live reading is under 10 min old, called at most every
    5 min otherwise, and left alone as long as a 429's Retry-After (else 15 min)
    says; a failure keeps the last reading rather than erroring. Readings are
    account-wide, so the newest from any session wins. The page rolls a window
    to 0% once its `resetsAt` has passed.
  - `config.js` — load/save `config.json` (repo URL/branch/autoSync,
    recent/pinned folders). Normalizes shape on load.
- `web/` — frontend, Vite + Svelte 5 (runes mode) + TypeScript.
  - `src/lib/connection.ts` — the reconnecting WebSocket client singleton.
    Every new server→client message type needs a case here.
  - `src/stores/` — Svelte stores (`sessions`, `config`, `theme`, `ui`)
    fed by `connection.ts`.
  - `src/components/` — `Terminal.svelte` (xterm.js), `Sidebar.svelte`,
    `Tabs.svelte`, `TopBar.svelte`, `Settings.svelte`, `CommandPalette.svelte`
    (⌘K), `FolderPicker.svelte`, `PathPicker.svelte`, `DiffPanel.svelte`,
    `Toasts.svelte`.

    Two pickers, deliberately: `FolderPicker` *is* the session working-folder
    flow — wired to the `showFolderPicker` store and calling
    `createSession`/`setSessionCwd` itself — while `PathPicker` is prop-driven
    and just hands a path back to whoever opened it. Settings needs the latter
    because one panel has three destinations (backup target, restore source,
    restore working folder) and none of them touch sessions. `mode` is
    `folder` | `file` | `either`, and a typed path always beats the browsed one
    so you can name somewhere that doesn't exist yet — which the restore working
    folder relies on.
  - `npm run build` emits `web/dist`, which `server/index.js` serves statically
    in production. In dev, Vite serves the UI directly and proxies `/api`+`/ws`.

`server.js` + `public/index.html` at the repo root are the **old pre-rewrite
single-file version**, kept only for behavioral reference (`REWRITE_SPEC.md`
documents the port). Don't modify them; new code lives in `server/` and `web/`.

## Where state lives

`server/paths.js` resolves two directories: `APP_DIR` (the code) and
`STATE_DIR` (`config.json`, `sessions.json`, `server.pid`). They are the same
directory whenever it is writable — which is every Windows install and every dev
checkout, so nothing migrates — and `STATE_DIR` falls back to
`$XDG_STATE_HOME`/`~/.local/state/claude-web-ui` when it is not.

That fallback exists because the .deb installs to `/opt/claude-web-ui` owned by
root while the app runs as *you*, so every state write was denied — silently,
since `saveConfig()` and `_persist()` both swallow errors. The server started,
served the UI, and remembered nothing: no pidfile for the stop script, no
sessions across a restart, no settings, and nothing for a backup to collect.
Only running it on Linux as a non-root user surfaced that.

The choice is a write probe rather than a platform check, because whether the
install directory is writable depends on how it was packaged and who is running
it, not on the OS. When state does move, `index.js` prints a `State:` line at
startup — otherwise people go hunting for a config.json that is not there.

Anything else written at runtime (`.claude-web-files/`, `.claude-web-images/`)
belongs to a *session's* folder, not here, so it is unaffected.

## Local runtime state (gitignored, machine-specific — never commit)

`config.json`, `sessions.json`, `server.pid`, `push.json` (holds the private
VAPID key), `.claude-web-images/`,
`.claude-web-files/`, `node_modules/`, `web/dist/`. These hold this machine's
folder paths, open sessions, and installed deps — none of it is portable
across machines and none of it belongs in the repo.

## Commands

```bash
npm install          # deps
npm run dev           # server (:4280) + Vite dev server (:5173) with HMR
npm run build         # emit web/dist for production
npm start             # serve the built app from the Node server on :4280
npm run check         # svelte-check (TypeScript/Svelte type checking)
npm test              # vitest — server-side unit tests (see server/*.test.js)
```

## Testing

Vitest (`vitest.config.ts` at the repo root — deliberately separate from
`vite.config.mts`, which sets `root: 'web'` for the frontend build; a
`vitest.config.*` file replaces rather than merges with `vite.config.mts`, so
this one is self-contained and scoped to `server/**/*.test.js`) with
`globals: true`, because Vitest 4's CJS entry point throws if a test file
does `require('vitest')` directly. Two mocking gotchas that bit the first
round of tests, worth knowing before adding more:
- `vi.mock()` rewrites ESM import graphs — it does **not** intercept plain
  CommonJS `require()` calls. Server files that destructure a collaborator at
  module load time (`const { execSync } = require('child_process')`, `const
  { spawnClaude } = require('./claude')`) need that dependency replaced
  *before* the first `require()` of the file under test: either monkey-patch
  the real module's method directly (`cp.execSync = vi.fn()`, see
  `claude.test.js`) or stub the module in `require.cache` (see
  `sessionManager.test.js`, `update.test.js`).
- Don't mock `fs.readFileSync` globally before requiring an app module for
  the first time — Node's own module loader uses `fs.readFileSync` to read
  the `.js` source off disk, so a throw-on-everything mock installed too
  early breaks the `require()` itself. Require first, mock after.

There's no end-to-end browser test harness. Before committing a change:
1. `npm run check` (types) and `npm test` (unit tests) must pass.
2. `npm run build` must succeed.
3. Manually exercise the actual behavior you changed — the ws protocol is
   easy to drive headlessly with the `ws` package (see `ws-life.js` for an
   example of scripting create → stream → restart → close over the socket)
   rather than trusting types/build alone to prove a runtime behavior works.

## Packaging (.exe / .deb)

`scripts/package.js` stages a self-contained, runnable tree for one platform
(`--target win32-x64|linux-x64|…`); both installers just wrap its output, so
the layout can be built and run locally without either toolchain. What ships is
`server/` (minus tests), `web/dist` and whatever is in package.json
`dependencies` — copied verbatim, so a new runtime dep needs no change in
`package.js`. Vite/Svelte/Rollup are devDependencies that produce `web/dist`
and never travel.

Cross-building works because the one native dep, `@lydell/node-pty`, publishes
per-platform prebuilds as optional deps: `npm install --os=linux --cpu=x64`
fetches the Linux binding from Windows, so a Linux tree needs no compiler, no
Docker and no WSL. The script fails loudly if the prebuild that landed doesn't
match the target — otherwise the mistake only surfaces as a failed spawn on the
user's machine.

`scripts/build-deb.js` turns a staged Linux tree into a .deb. A .deb is an
`ar` archive of `debian-binary` + `control.tar.gz` + `data.tar.gz`, in that
order; the tarballs come from GNU tar (`--force-local`, because GNU tar
otherwise reads `C:…` as `host:path`) and the ~40-line `ar` writer is here,
so no dpkg-deb is needed. Installs to `/opt/claude-web-ui` with a
`/usr/bin/claude-web-ui` wrapper and a systemd **user** service — user, not
system, because the app runs as you and reads your `~/.claude`.

Upgrades need help that Windows does not. Linux replaces an open file happily,
so `dpkg -i` over a running server succeeds and changes nothing the user can
see — they keep talking to the old code, with no error anywhere. So `postinst`
restarts it. Reaching the service means `runuser` into each user with a live
systemd instance plus their `XDG_RUNTIME_DIR`: maintainer scripts run as root,
and a bare `systemctl --user` there addresses *root's* instance, which is why
the original `prerm` stop was a no-op. `prerm` now only stops on real removal —
during an upgrade the service should stay up and be restarted afterwards, so a
failed upgrade does not leave it down.

`packaging/windows/claude-web-ui.iss` is the Inno Setup script. Per-user
install (`PrivilegesRequired=lowest`) so there's no UAC prompt.

It stops the running server itself, in `PrepareToInstall` (and again on
uninstall), by taskkilling the pid in `{app}\server.pid`. `CloseApplications`
alone was not enough for two compounding reasons: Restart Manager only inspects
the extensions in `CloseApplicationsFilter`, whose default `*.exe,*.dll,*.chm`
never looked at the files this app actually holds open — node-pty's native
`.node` bindings — and even with those listed it can only *ask* an app to
close, which a detached windowless Node process never answers. The failure mode
is worse than a refusal: the small files get replaced and the locked ones don't,
leaving a `package.json` that claims the new version over old code, which then
reports itself up to date forever. Verified by installing over a running server
and checking a sentinel line in `server/index.js` was actually gone.

Don't call `Stop Claude Web.bat` from the installer (or from any script): it
ends with `pause`, so run hidden it waits forever for a keypress nobody can
give it. The old `[UninstallRun]` entry did exactly that.

`.github/workflows/release.yml` builds both on a v-tag and attaches them to a
GitHub Release — which doubles as the update feed (see below).

## Self-update

The Settings panel has an "Update app" action (confirm dialog -> streamed
progress panel). Client sends `{type:'update', force}`; server replies
`{type:'updatestart'}`, zero-or-more `{type:'updatelog', data}`, then one
`{type:'updatedone', ok, message, restarting}`.

Because the restart kills every live pty, the confirm dialog names the sessions
it would disrupt, split by cost: `sessionManager.activeSessions()` returns
`{busy, idle}`, where **busy** means output is still streaming (that session
can lose the reply mid-turn) and **idle** means a live pty that only loses its
scrollback. `force: true` means "the user saw the busy warning and chose to go
ahead"; the server re-checks `activeSessions()` on arrival and refuses without
it, which catches a session that started working while the dialog sat open.
Note `busy` is inferred from output plus an idle timer, so it *under*-reports —
a session parked on a permission prompt emits nothing and reads as idle. That's
why this warns rather than blocks.

`server/update.js` (`runUpdate()`) does `git pull --ff-only` + `npm install` +
`npm run build` in the app's own directory (`path.join(__dirname, '..')`, never
a session's cwd), stopping at the first failure so a broken pull/install/build never
triggers a restart. On full success, `server/index.js`'s `case 'update':`
spawns a new detached process running the same entrypoint, then calls the
existing `shutdown()`. Because the new process may race the old one for port
4280, `index.js` retries `server.listen()` on `EADDRINUSE` a few times before
giving up — expected, not exceptional, given how the restart works.

**That retry silently didn't work for a long time.** Attaching a
`WebSocketServer` to an existing http server makes `ws` re-emit that server's
`'error'` on the `WebSocketServer` too. With no listener there the duplicate is
an unhandled `'error'` event, so the process died instantly and the retry never
ran — every restart was a coin flip on whether the outgoing server had already
released the port, and when it hadn't the app came back *down*. Hence
`wss.on('error')` in `index.js`, which exists purely to make the copy non-fatal
and leave the decision to `server.on('error')`. Don't remove it. The budget is
20 × 250ms = **5 seconds total**, so anything automating a restart has to stop
the old process promptly after spawning the replacement, or the replacement
gives up and you are left with nothing listening.

**Windows gotcha for any child process:** Node defaults `windowsHide` to
`false`, so every `spawn`/`execFile` pops a console window. One is a flicker;
`planBackup()` fanning ~3 git calls across a dozen projects is a screenful, and
creating the windows costs far more than the commands. Every git spawn here sets
`windowsHide: true` (`backup.js`, `git.js`'s `runGit` and `collectGit`,
`update.js`'s shelled npm) — match that in anything new. Note this can't be
caught by measuring from a test harness: node attached to a console creates no
windows either way, so it only shows up when the server runs windowless.

**Under a systemd user unit, respawn-and-exit does not work**, and for a long
time the Linux dev box updated, built, and then stayed down. The replacement is
spawned into the unit's cgroup, and when the main process exits 0 systemd stops
the unit and kills everything left in it; `Restart=on-failure` doesn't fire for
a clean exit. So when `systemdUserUnit()` (in `update.js`, from
`/proc/self/cgroup` + `INVOCATION_ID`) names a unit *and* this process is that
unit's `MainPID`, the restart is `systemctl --user --no-block restart <unit>`
instead. The MainPID check matters: anything started from inside a session (a
test server, say) inherits the unit's cgroup and environment, and without it an
update there would restart the real service and every session in it. The .deb
never reaches this path, because packaged installs only check the release feed.

Restarting drops every live PTY (sessions come back as resumable "stopped"
ghosts, same as any server restart — no Claude conversation history is lost,
that's stored by the CLI itself under `~/.claude/projects`). Because this app
may be hosting the very Claude Code session used to edit it, treat testing the
restart path with the same care as `git push --force`: don't trigger it from
inside a session you care about staying connected.
