# Claude Code Web UI

A local web page that runs **Claude Code** with `--dangerously-skip-permissions`
in your browser, so you don't have to open PowerShell and type the command every
time.

## Install (first time on a PC)

Double-click **`Install.bat`**. It uses Windows' built-in **winget** to install
**Node.js** and **Git** *only if they're missing*, then installs the **Claude Code
CLI**, installs this app's dependencies, and creates **Desktop + Start Menu
shortcuts** ("Claude Code"). You may see a Windows UAC prompt for the Node/Git
installs — that's normal. It's safe to re-run; anything already present is skipped.

> Needs an internet connection the first time (to download Node/Git/Claude).
> After that everything runs locally.

## Run it

Double-click the **Claude Code** Desktop shortcut (or **`Start Claude Web.bat`**).

It starts a small local server, opens `http://127.0.0.1:4280` in your browser a
couple of seconds later, and runs Claude Code already pointed at your working
folder. **Closing the black console window stops the server.**

If you instead launch it via **`Start Claude Web (Background).vbs`** (no
console window at all — useful for keeping it running unattended), there's
nothing to close. Use the **Stop Claude Code** Desktop shortcut (or
**`Stop Claude Web.bat`**) to shut it down — it finds the running server (via
a `server.pid` file the server writes on startup) and closes it the same way
Ctrl+C would, so open Claude sessions get cleaned up properly instead of just
being killed.

## Run it on Linux

The `.bat`/`.vbs` launchers above are Windows-only. On Linux use the shell
equivalents in this folder:

```bash
./start-claude-web.sh    # or just: npm start
./stop-claude-web.sh     # the "Stop Claude Web.bat" equivalent
```

`start-claude-web.sh` installs dependencies and builds the UI on first run,
opens the UI once the server is actually answering, then runs the server in
that terminal — close the window or press Ctrl+C to stop it. Started while a
server is already up, it just reopens the window instead of fighting for the
port. `stop-claude-web.sh` sends SIGTERM via `server.pid` (the same graceful
path as Ctrl+C), falling back to whatever is listening on the port.

The UI opens in a dedicated Chrome/Brave **app window** (`--app=`) — no tab
strip, no URL bar, its own icon and alt-tab entry — so it behaves like a desktop
app instead of a tab that gets lost among twenty others. If no Chromium-family
browser is installed it falls back to your default browser. To force an ordinary
tab instead:

```bash
CLAUDE_WEB_BROWSER=tab ./start-claude-web.sh
```

Note that a browser still intercepts a few keys before the terminal sees them
(`Ctrl+R`, `Ctrl+D`, `Ctrl+P`), which an app window doesn't change.

There's no `Install.bat` equivalent — winget is Windows-only — so install the
prerequisites yourself: **Node.js LTS**, **git**, and the **Claude Code CLI**. A
user-local Node unpacked into `~/.local` works fine; the launcher prepends
`~/.local/bin` to `PATH`, which matters because a desktop launcher otherwise
starts with a minimal environment that omits it.

For a menu entry, create `~/.local/share/applications/claude-web-ui.desktop`:

```ini
[Desktop Entry]
Type=Application
Name=Claude Code
Comment=Run Claude Code in your browser
Exec=/full/path/to/claude-web-ui/start-claude-web.sh
Path=/full/path/to/claude-web-ui
Icon=claude-web-ui
Terminal=true
Categories=Development;
```

Point `Exec`/`Path` at wherever you cloned this repo, copy
`web/public/favicon.svg` to
`~/.local/share/icons/hicolor/scalable/apps/claude-web-ui.svg` for the icon,
then run `update-desktop-database ~/.local/share/applications`. Copying that
same `.desktop` file to `~/Desktop` and marking it executable gives you a
desktop shortcut (GNOME/Zorin may ask you to *Allow Launching* on first click).

### Installed from the .deb

Installing puts a **Claude Code Web UI** icon on your desktop and in the app
menu. Clicking it starts the server if it isn't running, then opens the window.
The icon is placed once, so if you delete it, it stays deleted after upgrades.
GNOME and XFCE may ask you to trust the launcher on the first click if you weren't
logged in while it was installed.

The package can also run the server as a systemd **user** service and open the
UI for you when you log in. Both are opt-in:

```bash
claude-web-ui autostart on       # enable the service + open the UI at login
claude-web-ui autostart status
claude-web-ui autostart off      # stop opening the UI (the service stays on)
claude-web-ui open               # open the UI now, once the server answers
```

The service already starts before your desktop does, so at login the window
opens straight away. The first session you open after a reboot still takes a
few seconds, because Claude itself starts then. Only the tab you open resumes,
not all of them at once.

## Features

- **Chat view** — each session as a conversation, like claude.ai's Remote
  Control: your messages and Claude's replies as chat, with formatted text,
  tables and code; each tool call collapsed to one line (**Ran** `npm test`,
  **Edited** `server/index.js` **+12 −3**) that opens to show the command, its
  output or the diff; screenshots inline where they were taken; and the reply
  streaming in as Claude writes it. A message box at the bottom sends to the
  session (Enter sends, Shift+Enter is a new line; on a phone the ↑ button
  sends), a ■ button stops Claude, and the 📎 attaches files. Paste, drop or
  pick a picture and it waits in the box as a thumbnail, then goes with your
  message as a real image Claude can see (not a file path it has to open) —
  in the terminal view too. Type **/** for the session's commands (built-ins,
  your skills, plugins), filtered as you type; ↑/↓ and Tab pick one, and a
  command that opens a menu (`/config`, `/model`, …) switches to the terminal
  for it. A slim bar on top shows the model, effort, how full the context is
  and the cost, with **Compact** and **Clear** buttons. When Claude keeps a
  task list, it shows as a checklist pinned at the top of the chat instead of
  a line per update. Work Claude runs in the background — subagents,
  background commands, monitors — shows above the message box as
  "1 subagent working · 4 finished"; tap it for the list, with how long each
  has run and what it reported. When Claude asks a
  question, its options appear as buttons you can tap; a plan to review or
  anything else interactive gets an **Open terminal** button, and the view
  comes back to chat by itself once it's answered. Switch between **Chat** and
  **Terminal** at the top (or Ctrl+Shift+E); the terminal keeps running
  underneath, so slash-command menus like `/config` or `/model` are always one
  click away. Stopped sessions still show their conversation. This reads the
  conversation file Claude Code already keeps, so a resumed session shows its
  earlier history too. It needs the built-in mod (Claude Code 2.1.287+);
  sessions started before this version need a restart (or resume) first.
- **Plan usage** — the bottom of the sidebar shows how much of your 5-hour and
  weekly limits is used, and when each resets. The figures come from Claude's
  own replies in your sessions, so they're current while anything is working.
- **↺ Checkpoints / rewind** — every time Claude starts working on a message,
  the app quietly snapshots the session's folder. Under each of your messages
  in the chat, **↺ Rewind files** puts the files back the way they were before
  it: a dialog lists exactly what will be restored, brought back or removed,
  and afterwards **Undo** puts Claude's version back. It's a separate snapshot
  store kept next to the app's settings, so your own git repo (branches,
  commits, staging) is never touched, and folders that aren't repos get
  checkpoints too. Ignored files (`.gitignore`, `node_modules` and the like),
  nested repos and files over 25 MB are left alone. Claude's conversation
  isn't rewound, so the message box is prefilled with a note telling Claude.
  The newest 60 per session are kept. Set `CLAUDE_WEB_UI_NO_CHECKPOINTS=1` to
  turn it off.
- **Download files** — every file Claude writes gets a ⬇ button in the chat,
  and **Files** in the top bar browses the session's folder: tap a file to
  download it, or a folder's ⬇ to get it as a .zip. Works the same from your
  phone through remote access. Only the session's own folder is reachable,
  and hidden files (`.env`, `.git`, …) are never shared.
- **Kimi Code too** — if Kimi Code is installed, **New session** offers
  *Run with: Claude Code / Kimi Code* (it remembers your last choice). A Kimi
  session runs `kimi` in the same terminal (started in its "Ask When Needed"
  mode: routine work runs, risky actions still ask), with a **Kimi** badge on
  its tab, and gets the chat view, live status, "finished"/"needs you"
  notifications, the task checklist and checkpoints — read from Kimi's own
  session log. The first time Kimi opens a folder it asks whether to trust
  it; the chat shows that as a card with a **Trust and continue** button.
  Kimi's approval prompts are answered in the terminal (the chat
  shows them and opens it for you). Not for Kimi: the "/" menu, plan usage
  bars, and pictures as real image attachments (they're named as files).
- **Real terminal** — the full Claude Code TUI, right in the browser.
- **Persistent sessions** — the running Claude lives on the server, not in the
  browser tab. Reload the page, close the laptop lid, reconnect later — your
  session (and its scrollback) is still there. No more "had to restart after a
  reload."
- **Session memory across restarts** — even if you fully close the app (the black
  console window) or reboot, the list of folders/sessions you had open comes back
  the next time you launch. Each restored session shows a **"Pick up where you
  left off"** card: **↩ Resume last conversation** relaunches Claude with
  `--continue`, reopening that folder's most recent conversation *with its full
  prior context*, or **Start fresh** begins a clean one. (Resume is offered only
  when Claude actually has saved history for that folder.) Also available in the
  ⌘K palette as **Resume last conversation**. The open-session list is stored in
  `sessions.json` in the app folder.
- **Live session status** — each session's dot says what Claude is actually
  doing: **working** (pulsing), **waiting for you** (amber, when Claude has asked
  a question or has a plan for you to review) or **idle** (green). The sidebar
  shows how full each session's **context** is (amber from 60%, red from 80%,
  so you know when to compact) and the overview shows each conversation's
  estimated **cost**. With notifications on, you hear about a finished turn and,
  separately, about a question that is blocking a session. This comes from a
  small built-in Claude Code mod in `mod/` that every session loads; it needs
  Claude Code 2.1.287 or newer, and older versions fall back to guessing from
  terminal output, as before. Set `CLAUDE_WEB_UI_NO_MOD=1` to turn it off.
- **🖼 Images panel** — screenshots Claude takes while testing your app or game
  (Playwright and other browser tools), and images it opens with Read, show up
  in the **Images** panel next to **Diff**, newest first; click one for full
  size and use ←/→ to step through. The browser terminal can't draw pictures
  the way claude.ai does, so the built-in mod passes them over. A new one pops
  up in the corner while the panel is closed. The last 20 per session are kept
  in memory until the app restarts.
- **Use it from anywhere, installed as an app** — put the server behind a
  Cloudflare Tunnel with a Cloudflare Access login in front, then fill in
  **Settings → Remote access** (hostname, Zero Trust team domain, and the Access
  app's AUD tag). The server checks Cloudflare's signed login on every request
  and refuses anything remote it can't verify — including when remote access
  isn't set up — so a mistake in the Cloudflare setup fails closed rather than
  exposing a shell. Visits from the machine itself always work. The page is an
  installable app (Chrome/Edge: the install icon in the address bar; iPhone:
  Share → Add to Home Screen), and on a touch screen a key bar adds the keys a
  phone keyboard lacks: Esc, Tab, Shift+Tab, arrows, Ctrl+C and Enter.
  **Settings → Remote access → Recent remote access** lists who connected
  remotely (the Access login's email, IP address, country, browser, and how
  long they stayed) and anything that reached the tunnel without a valid login
  ("Refused"). Use from the machine itself isn't listed. The log is kept in
  `access.log` next to the app's settings (1 MB, then rotated once). Logins
  Cloudflare turned away never reach the machine; see those in Cloudflare
  Zero Trust → Logs → Access.
- **📲 Push notifications** — **Settings → Notifications → Turn on push on
  this device**, once per device. Then "Claude needs you" and "Claude
  finished" alerts arrive even with the app closed, including on your phone;
  tapping one opens that session. On iPhone/iPad this works in the installed
  app only (Share → Add to Home Screen first). Alert text is encrypted end to
  end, so the push service (Google/Apple/Mozilla/Microsoft) can't read it.
- **Multiple projects at once** — a **sidebar** of projects/sessions and a **tab
  bar** let you run several Claude sessions in different folders side by side and
  switch instantly.
- **⌘K / Ctrl+K command palette** — fuzzy-search every action (new session,
  change folder, restart, sync, settings, theme, jump to a session).
- **Light / dark / system theme** and adjustable terminal **font size**, in
  Settings.
- **📁 Change folder** — browse your drives/folders or paste a full path, opening
  it in a new session or the current one. Pin and reuse **recent folders** from
  the sidebar. The first time Claude opens a new folder it asks a "do you trust
  this folder?" question — just answer it like normal.
- **📋 Copy** — select text inside Claude and it is copied for you. To select
  terminal text yourself, **Shift+drag** (a plain drag goes to Claude, which
  captures the mouse), then **Ctrl+Shift+C** — or **Ctrl+C**, which copies when
  something is selected and interrupts as usual when nothing is.
- **🖼 Paste image** — press **Ctrl+V** anywhere on the page with an image in
  your clipboard (e.g. a screenshot), or click the button to pick a file. The
  image is saved into `.claude-web-images/` inside the current folder and its
  path is typed into the prompt for you. Add your question and press Enter.
- **📎 Attach file** — attach a **PDF, Excel, Word, CSV, or any file** (button or
  **drag & drop** anywhere on the page). It's saved into `.claude-web-files/` in the
  current folder and its path is typed into the prompt. Claude reads PDFs directly
  and writes a quick script to parse Excel/Word/CSV. Add your question and press Enter.
- **Make PowerPoint** — just ask (e.g. *"turn this Excel into a 6-slide deck"*). The
  Node library **`pptxgenjs`** is pre-installed and made available to any script Claude
  runs (via `NODE_PATH`), so the `.pptx` is generated straight into your working folder —
  no setup, no Python needed.
- **↻ Restart** — restarts Claude in the same folder (per session).
- **⚙ Settings** — GitHub repo URL/branch + auto-sync, theme, and font size.
- **⟳ Sync from GitHub** — clones the repo if the working folder has no repo
  yet, otherwise does a `pull --ff-only`. The output streams live in a panel.
- **Auto-sync on open** — when enabled in Settings, the configured repo is
  cloned/pulled into the working folder every time the page opens, *before*
  Claude starts.

## GitHub authentication

- **Public repos** work with no setup.
- **Private repos** use your existing **Git Credential Manager** or **SSH** keys
  — nothing extra to configure here.
- Git runs with `GIT_TERMINAL_PROMPT=0`, so if credentials are missing it
  **fails clearly instead of hanging** waiting for input.

## Use on another PC (portability)

Copy the whole `claude-web-ui` folder (to another Windows PC or a USB stick).

On the target PC you'll want:

- **Node.js (LTS)** — https://nodejs.org
- **The Claude CLI** — `npm install -g @anthropic-ai/claude-code`
- **Git** — https://git-scm.com (only needed for sync)

On first launch the `.bat` automatically runs `npm install` if `node_modules`
is missing, so it self-heals on a fresh machine.

> The Desktop shortcut is machine-specific and won't copy across. Recreate it on
> the new PC: right-click `Start Claude Web.bat` → *Send to* →
> *Desktop (create shortcut)*.

## Notes

- Everything stays on your machine (**localhost only**). Nothing leaves the
  machine except the traffic to Claude itself.
- `--dangerously-skip-permissions` is **always on by design** — that was the
  whole point. Only use it on folders/projects you trust.
- Default port is **4280**. To change it, set the `PORT` environment variable
  before launching.
- A **`config.json`** is created in the app folder to remember your repo URL,
  branch, auto-sync setting, and recent/pinned folders.

## How it works (for the curious)

- **Backend** (`server/`, plain Node/CommonJS): a `sessionManager` keeps each
  Claude CLI process alive inside a ConPTY, independent of any browser socket,
  with a scrollback buffer it replays on reconnect — that's what makes sessions
  survive reloads. `git.js` shells out for sync, `fs.js` powers the folder
  browser, `config.js` persists settings. Everything is streamed to the browser
  over a single WebSocket (`/ws`).
- **Frontend** (`web/`, Vite + Svelte 5 + TypeScript): a reconnecting WebSocket
  client, Svelte stores for sessions/config/theme, and [xterm.js](https://xtermjs.org/)
  for each terminal. `npm run build` emits `web/dist`, which the Node server
  serves in production.

## Develop

```bash
npm install          # deps
npm run dev          # Node server (:4280) + Vite dev server (:5173) with HMR
# open http://127.0.0.1:5173  (Vite proxies /api and /ws to the Node server)

npm run build        # emit web/dist for production
npm start            # serve the built app from the Node server on :4280
```

> The previous single-file version (`server.js` + `public/index.html`) is kept in
> the repo for reference. Once you've confirmed the new UI works in your browser,
> those two files can be deleted.
