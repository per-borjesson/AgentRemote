# AgentRemote (codex-mobile)

Mobile-first PWA chat UI served at **agents.industryprojects.se** (port 3002, `agentremote.service`). It bridges AI CLI sessions (Claude, Codex, Gemini) running in tmux on this VM to the browser and to a Telegram bot. Claude sessions working on this project start in `~/agents/AgentRemoteOWA/`, whose CLAUDE.md is a symlink to this file (not an `@` import: that triggers an approval dialog on session start, which swallows the next message typed in AgentRemote). **Source is here — `cd /home/myuser/codex-mobile` before editing.**

## Commands

```bash
npm start                           # run server directly
node --watch server/index.js        # dev with auto-reload
sudo systemctl restart agentremote  # restart production service (passwordless via /etc/sudoers.d/agentremote-restart)
journalctl -u agentremote -f        # live service logs
python3 test_owa.py                 # Playwright smoke test (needs a running server and an active session)
```

Requires a `.env` file (see `.env.example`): auth token, Telegram credentials, PORT. The server exits on startup if `AUTH_TOKEN` is missing.

## Project layout

```
/home/myuser/codex-mobile/
  public/          Vanilla JS PWA (no build step)
    index.html     Shell — login screen + session list + session view
    app.js         All client-side logic
    style.css      Styles
    sw.js          Service worker (install, Web Push, notification taps)
    manifest.json  PWA manifest
  server/
    index.js       Express + WebSocket server; 2s loop (watched sessions) + 30s loop (all)
    sessions.js    tmux session lifecycle, output capture, dialog parsing, raw keys
    providers.js   Per-provider config (claude/codex/gemini)
    telegram.js    Telegram bot — commands, connect mode, approvals
    jsonl.js       Native view: reads Claude transcript (~/.claude/projects/…/*.jsonl) — incremental: parsed once, then only appended bytes (transcripts reach 100+ MB; a full parse blocks the server for seconds — never go back to re-reading whole files)
    archived.js    Archived sessions (archived.json) + auto-archive tracking (tracked.json)
    settings.js    Settings page: provider auth status, .env sections
    tts.js         Read-aloud: Piper TTS → ffmpeg → MP3 stream (tools in ~/.local/share/agentremote-tts/)
    push.js        Web Push: VAPID keys (~/.secrets/agentremote-push.env), device subscriptions (push.json)
  test_owa.py      Playwright smoke test
  .env             Auth token, Telegram credentials, PORT
```

## Key design rules

- No framework, no build step — vanilla JS in `public/`
- Sessions are tmux windows; metadata is in-memory (resets on server restart, tmux survives)
- `sendKeys` uses `-l` (literal) flag to avoid shell interpretation
- Claude sessions auto-receive `/effort auto` 15 s after launch
- Port is set via `PORT` env var (production: 3002)
- tmux server runs inside `agentremote.service`'s cgroup — restarting is only safe because the unit has `KillMode=process`

## Architecture

### Server loops (`index.js`)

- **2s loop — watched sessions only** (some browser has the session open): capture 500 lines of the pane, parse responses/dialogs, read the Claude transcript, push `{type:'output', output, conversation, questionnaire, jsonl}` to that client. Also broadcasts `sessions_update` to everyone (the client treats 10s of silence as a dead socket).
- **30s loop — all sessions**: approval prompts, resume detection, memory, tokens, auto-archive.
- **5s push loop** and **4s grid-preview loop** — see Features.

User messages are added to `conversations` via `addUserMessage` at input time (before the tmux key send). The client merges server conversation with any locally pending user bubbles to avoid race conditions.

### Provider layer (`providers.js`)

Each provider (codex, claude, gemini) defines:
- `launch(task)` — shell command run inside tmux; `task` may be null (session starts empty)
- `extractResponses(output)` — parses TUI output into response text blocks
- `approvalPatterns` — regexes that detect permission prompts
- `noisePatterns` — TUI chrome filtered line-by-line before forwarding to Telegram

Launch commands:
```
codex --no-alt-screen -a untrusted ["<task>"]  # codex
claude --dangerously-skip-permissions ["<task>"] # claude
gemini --skip-trust ["<task>"]                   # gemini (--skip-trust skips workspace trust prompt)
```

Codex responses are `•`-prefixed blocks. Claude responses are `●`-prefixed blocks — tool-call blocks (`● Update(...)`, `● Bash(...)` etc.) are skipped, only prose responses are forwarded. Gemini uses text blocks between `>` prompt lines. All three strip ANSI codes before parsing.

`noisePatterns` are applied line-by-line to extracted responses in the connect-mode poll and on-connect snapshot before anything is sent to Telegram.

### Session layer (`sessions.js`)

Sessions are tmux sessions, created at 220×200 (`checkTmuxSizes()` warns on startup about smaller ones). Each defaults to `~/agents/<name>` as its working directory. Metadata (task, provider, workdir, status, pendingApproval) is in-memory only — resets on server restart, but tmux survives. `detectProvider` recovers the provider after a restart from `#{pane_current_command}`, falling back to the scrollback.

### PWA (`public/`)

Three screens: login, session list (grid on wide screens), session detail. Token in `localStorage`. Session detail cycles through four views with the header button: chat (parsed from the pane), **native** (default; Claude transcript), markdown, terminal. Enter inserts a newline in the input; Ctrl/Cmd+Enter or Send submits. Navigation uses the History API so the Android back button works.

## Telegram bot (`telegram.js`)

- `/new` with no args → inline provider picker; tapping a provider stores `pendingNew.provider` and the next plain-text message is treated as the session name (no initial task).
- `/new [provider] name` → creates session directly (provider optional, defaults to codex).
- After creation, connect mode starts automatically after a 2s delay so responses stream without manual Connect.
- Connect mode: `connectState` holds one active session. Poll interval calls provider's `extractResponses`, filters with `noisePatterns`, tracks sent responses in a `Set`, edits in place if a response grew (partial → complete).
- `guard(fn)` wraps all handlers — catches errors and sends them to the chat.

## Session resume

When Claude exits it prints `claude --resume <uuid>`. The polling loop calls `checkForResume(name)` which scans the last 50 lines for this pattern (via `provider.resumePattern`). On first detection it stores the UUID in `sessionMeta` (`resumeId`), sets status to `done`, and broadcasts `session_resumable`. A `knownResumable` Set prevents repeated broadcasts.

`resumeSession(name)` sends `claude --resume <uuid> --dangerously-skip-permissions` to the tmux shell and clears the stored ID. It's called via `POST /api/sessions/:name/resume`.

The OWA shows a green "Claude session ended / ↺ Resume" banner when `session_resumable` arrives or when opening a session that already has a `resumeId`. Tapping Resume calls the API and hides the banner. Telegram gets a notification when a session becomes resumable.

On WebSocket `connected` (fires on every reconnect), if a session is open the client immediately re-sends `subscribe_output` and calls `fetchOutput` — so output resumes without the user having to re-enter the session. A `visibilitychange` listener fires when the app returns to foreground: if the WebSocket is closed it reconnects; otherwise it re-fetches the current session output. The session list is also refreshed on foreground if no session is open. No client-side polling is needed.

Navigation uses the History API so the Android back button works within the app. `openSession()` calls `history.pushState({screen:'session', name})`. The `popstate` handler navigates back to the session list. Kill and remote-kill use `history.replaceState({screen:'main'})` + direct navigation (no forward entry left for the killed session). The input bar has extra bottom padding (`1.25rem + safe-area-inset-bottom`) to keep the Send button clear of the Android gesture/button bar.

## Features (where to look)

- **Auto-archive** — live Claude sessions are snapshotted to `tracked.json` (name → resume ID); one that vanishes without a kill (2 consecutive 30s checks) moves to the archive + Telegram notice
- **Key bar** (⌘ button) — raw keys/text to tmux via `POST /api/sessions/:name/keys` (whitelisted key names)
- **Folder-trust prompt** — auto-accepted (`acceptTrustPrompt`)
- **Dialogs/questionnaires** — parsed from the pane bottom (`parseQuestionnaire` / `parseSelectDialog`) into tap buttons; blocked session gets a red dot in the list and one Telegram notice
- **Read-aloud (🔊)** — server-generated MP3 (Piper, en_US-lessac / sv_SE-nst voices) in an `<audio>` element, so it keeps playing with the screen off; falls back to browser speech if TTS is unavailable
- **Push notifications (🔔 / 🔕 in the session header)** — per device and session; the server checks subscribed Claude transcripts every 5s and pushes when the last message is a new assistant `end_turn` (also on dialogs). Skipped while a browser has that session open and visible (`presence` WS message). `sw.js` shows the notification; tapping opens `/?session=<name>`
- **Images & uploads** — 📎, paste (clipboard screenshot/file) or drag-and-drop upload to `<workdir>/uploads/` (pasted `image.png` renamed `paste_<timestamp>`); image paths under home and `/api/file` image links in any message get thumbnails (`imageStrip`), served via `/api/file?inline=1` (raster only); tapping opens the in-page viewer (`#lightbox`: prev/next over the view's thumbnails, swipe, back button closes)
- **Grid view (laptop, ≥900px; ▦/☰ toggle, remembered per browser)** — every session as a card: latest message (last ~8 lines), status badge, reply box. Server sends `previews` every 4s only while a browser reports `grid: true` in its `presence` message; Claude previews come from the last 256 KB of the transcript (`readJsonlPreview`, nothing cached), others from the tmux pane. Cards are patched in place, not re-rendered, so a half-typed reply survives updates. Card states (also the sort order, by name within each): needs an answer / new reply / working… / ✓ read — "read" comes from server-side `seenAt` (`seen.json`, shared by all devices): set while any browser shows the session (2s loop, `markSeen`), on reply, or by the card's "✓ Mark read" button (`POST /api/sessions/:name/seen`). Keyboard: arrows move between cards (Up/Down always, Left/Right when the reply box is empty), Enter on an empty box opens the session, Esc leaves the box
- **Markdown tables** (`isMdTable` / `mdTable` in `renderMarkdown`) — real tables, sideways scroll when too wide; under 700px each row becomes a card of "header: value" lines (cells carry `data-label`)
- **Cache-busting** — `/` rewrites `?v=` on js/css to file mtime (Cloudflare caches static files 4h)
- **WebSocket** — one socket per client; server drops frames to lagging clients (>512KB buffered) so stale frames can't overwrite the UI

## Sharing files with the user

To send a file to the user in OWA, write a markdown link in this exact format:

```
[filename.ext](/api/file?path=/absolute/path/to/filename.ext)
```

OWA detects this pattern and renders it as a download card (icon + filename + ↓ button).
The server validates the path is within `$HOME` before serving it.

Example:
```
[moms_Q2_2026.xml](/api/file?path=/home/myuser/agents/DooerBot/uploads/moms_Q2_2026.xml)
```

## Auth

`/api/*` requires `x-token` header or `?token=` query param. WebSocket requires `?token=` in URL. Telegram rejects any `chat_id` not matching `TELEGRAM_CHAT_ID`.

## Operations

_Verbatim from `~/agents/Systemadmin/knowledge_base.md`, which is now a high-level index._

- **AgentRemote / Codex Mobile** (``/home/myuser/codex-mobile/``): Bridge API for remote AI agent sessions (Claude, Codex, Gemini). Runs on port 3002 via `agentremote.service`. Working dir for sessions: `~/agents/AgentRemoteOWA/`. **Restart safety (2026-11-03):** the tmux server hosting all agent sessions runs inside `agentremote.service`'s cgroup — restarting is safe only because the unit has `KillMode=process`; reverting to `mixed`/`control-group` kills every session on restart (happened 2026-10-19/20). **OOM-protected (2026-09-21):** `agentremote.service`, its `openclaw-mistral-proxy.service` dependency, and `cloudflared.service` (user-scope — the tunnel agentremote needs to be externally reachable) all have `ManagedOOMPreference=omit` set via `systemctl set-property`, so `systemd-oomd` will never pick them as kill victims under memory/swap pressure. Drop-ins persisted at `/etc/systemd/system.control/{agentremote,openclaw-mistral-proxy}.service.d/` and `~/.config/systemd/user.control/cloudflared.service.d/` (survive reboot). Note: `agentremote.service` itself already ran in `system.slice`, which isn't in `systemd-oomd`'s monitored tree by default (only `user@1000.service` is) — the `omit` there is defense-in-depth in case that ever changes; `cloudflared.service` genuinely was at risk, since it now runs user-scope under the monitored `user@1000.service`/`app.slice`. **Not covered:** the actual `claude`/`codex`/`gemini` CLI sessions agentremote bridges to (e.g. the AgentRemoteOWA session) — each tmux pane gets its own transient `tmux-spawn-<random-uuid>.scope`, freshly renamed on every restart, so there's no stable unit name to attach a persistent protection rule to; would need an active watcher (e.g. in `monitor.py`) to reapply on each spawn, not yet built.
- **AgentRemote TTS** (``~/.local/share/agentremote-tts/``): Read-aloud engine for AgentRemote's 🔊 button (added 2026-11-26, used by `codex-mobile/server/tts.js`). Piper TTS binary, voices `en_US-lessac-medium` and `sv_SE-nst-medium` (from Hugging Face `rhasspy/piper-voices`), and a standalone ffmpeg 7.0.2 that encodes the stream to MP3. 248 MB, not in git. Separate copy from the Hultebacka MES `video-tools/` (Piper, en voice, ffmpeg), so deleting either doesn't break the other. Override location with `TTS_DIR` in AgentRemote's environment.
