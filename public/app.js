(() => {
  const TOKEN_KEY = 'codex_token';
  let token = localStorage.getItem(TOKEN_KEY) || '';
  let ws = null;
  let currentSession = null;
  // viewMode: 'chat' | 'markdown' | 'terminal'
  let viewMode = 'chat';
  let conversation = [];
  let lastChatKey = '';
  let lastMarkdownKey = '';
  let lastOutputText = '';
  let lastJsonlData = null;

  // --- Screens ---
  const screens = {
    login: document.getElementById('login-screen'),
    main: document.getElementById('main-screen'),
    session: document.getElementById('session-screen'),
  };

  let _screen = 'login';
  function showScreen(name) {
    Object.values(screens).forEach(s => { if (s) s.classList.add('hidden'); });
    if (screens[name]) screens[name].classList.remove('hidden');
    _screen = name;
    sendPresence();
    if (name === 'main') restoreGridFocus();
  }

  // Tells the server which session is on screen, so it skips push
  // notifications for a reply you're already looking at.
  function sendPresence() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'presence', session: _screen === 'session' ? currentSession : null, visible: document.visibilityState === 'visible', grid: _screen === 'main' && gridOn() }));
  }
  document.addEventListener('visibilitychange', sendPresence);

  // --- Auth ---
  document.getElementById('login-btn').addEventListener('click', tryLogin);
  document.getElementById('token-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') tryLogin();
  });

  async function tryLogin() {
    const input = document.getElementById('token-input').value.trim();
    if (!input) return;
    const res = await fetch('/api/sessions', { headers: { 'x-token': input } });
    if (res.ok) {
      token = input;
      localStorage.setItem(TOKEN_KEY, token);
      document.getElementById('login-error').classList.add('hidden');
      initApp();
    } else {
      document.getElementById('login-error').textContent = 'Invalid token';
      document.getElementById('login-error').classList.remove('hidden');
    }
  }

  // --- WebSocket ---
  let _wsReconnectTimer = null;
  let _wsLastMsgAt = Date.now();
  // The server sends sessions_update every 2s; silence means a half-dead socket
  // (common after a phone wakes up) — drop it and reconnect.
  setInterval(() => {
    if (document.hidden || !ws || ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - _wsLastMsgAt > 10000) {
      const stale = ws; ws = null; stale.close();
      connectWS();
    }
  }, 5000);
  function connectWS() {
    // One socket at a time: an old socket left open keeps delivering stale
    // (late, queued) frames that overwrite fresh state in the UI.
    if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
    clearTimeout(_wsReconnectTimer);
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const sock = new WebSocket(`${proto}://${location.host}?token=${encodeURIComponent(token)}`);
    ws = sock;
    _wsLastMsgAt = Date.now();

    sock.addEventListener('message', (e) => {
      if (sock !== ws) { sock.close(); return; } // superseded socket — ignore its frames
      _wsLastMsgAt = Date.now();
      const msg = JSON.parse(e.data);
      handleMessage(msg);
    });

    sock.addEventListener('close', () => {
      if (sock !== ws) return;
      clearTimeout(_wsReconnectTimer);
      _wsReconnectTimer = setTimeout(connectWS, 3000);
    });
  }

  function handleMessage(msg) {
    if (msg.type === 'connected') {
      const el = document.getElementById('server-version');
      if (el) el.textContent = `v20261017-1 · srv${msg.version || '?'}`;
      sendPresence();
      // Re-subscribe after reconnect so output resumes without re-entering the session
      if (currentSession) {
        ws.send(JSON.stringify({ type: 'subscribe_output', session: currentSession }));
        fetchOutput(currentSession);
      }
    }
    if (msg.type === 'connected' || msg.type === 'sessions_update') {
      renderSessionList(msg.sessions, msg.archived);
    }
    if (msg.type === 'previews') {
      _previews = msg.previews || {};
      if (gridOn()) renderGrid();
    }
    if (msg.type === 'session_created') {
      renderSessionList(msg.sessions || null, msg.archived || null);
    }
    if (msg.type === 'session_archived') {
      renderSessionList(msg.sessions, msg.archived);
      // If user is looking at the archived session, navigate back to main
      if (msg.entry?.name === currentSession) {
        history.replaceState({ screen: 'main' }, '');
        currentSession = null;
        showScreen('main');
      }
    }
    if (msg.type === 'output' && msg.session === currentSession) {
      if (msg.conversation) {
        // Merge: server is authoritative for AI entries; preserve any pending
        // user messages that haven't been persisted on the server yet.
        const pending = conversation.filter(e =>
          e.role === 'user' && !msg.conversation.some(s => s.role === 'user' && s.text === e.text)
        );
        conversation = [...msg.conversation, ...pending];
        if (viewMode === 'chat') renderChat();
      }
      if (msg.jsonl) { lastJsonlData = msg.jsonl; if (viewMode === 'jsonl') scheduleJsonlRender(msg.jsonl, false); }
      if (viewMode === 'markdown') renderMarkdownView(msg.output);
      renderOutput(msg.output);
      if (msg.questionnaire) showQuestionnaireBanner(msg.questionnaire);
      else hideQuestionnaireBanner();
    }
    if (msg.type === 'user_input' && msg.session === currentSession) {
      // Optimistic bubble already added locally; server broadcast is for other clients
    }
    if (msg.type === 'approval_needed' && msg.session === currentSession) {
      showApprovalBanner(msg.prompt);
    }
    if (msg.type === 'approval_response' && msg.session === currentSession) {
      hideApprovalBanner();
    }
    if (msg.type === 'session_resumable' && msg.session === currentSession) {
      showResumeBanner();
    }
    if (msg.type === 'session_resumed' && msg.session === currentSession) {
      hideResumeBanner();
    }
    if (msg.type === 'session_killed') {
      if (msg.name === currentSession) {
        history.replaceState({ screen: 'main' }, '');
        currentSession = null;
        showScreen('main');
      }
      refreshSessions();
    }
  }

  // --- Session list ---
  let _sessions = [];
  let _archived = [];

  function renderSessionList(sessions, archived) {
    if (sessions) _sessions = sessions;
    if (archived) _archived = archived;
    const list = document.getElementById('session-list');
    const empty = document.getElementById('empty-state');

    if (!_sessions.length && !_archived.length) {
      list.innerHTML = '';
      empty.classList.remove('hidden');
      return;
    }

    empty.classList.add('hidden');
    list.classList.toggle('grid', gridOn());
    if (gridOn()) { renderGrid(); return; }
    const sorted = [..._sessions].sort((a, b) => b.activity - a.activity);

    const activeHtml = sorted.map(s => `
      <div class="session-card" data-name="${s.name}">
        <div class="status-dot ${s.dialog ? 'blocked' : s.status}"${s.dialog ? ` title="${esc(s.dialog)}"` : ''}></div>
        <div class="info">
          <div class="name">${esc(s.name)} <span class="provider-badge">${esc(providerIcon(s.provider))}</span></div>
          <div class="task">${esc(s.task || '—')}</div>
        </div>
        <div class="session-right">
          <div class="session-age">${timeAgo(s.activity)}</div>
          ${s.memory ? `<div class="session-mem">${s.memory} MB</div>` : ''}
          ${s.tokens ? `<div class="session-tokens">${esc(s.tokens)}</div>` : ''}
        </div>
      </div>
    `).join('');

    list.innerHTML = activeHtml + archivedHtml();

    list.querySelectorAll('.session-card:not(.archived)').forEach(card => {
      card.addEventListener('click', () => openSession(card.dataset.name));
    });
    bindArchived(list);
  }

  function archivedHtml() {
    return _archived.length ? `
      <div class="archived-section-title">Archived</div>
      ${_archived.map(a => `
        <div class="session-card archived">
          <div class="status-dot"></div>
          <div class="info">
            <div class="name">${esc(a.name)} <span class="provider-badge">${esc(providerIcon(a.provider))}</span></div>
            <div class="task">${esc(a.task || '—')}</div>
          </div>
          <div class="session-right">
            <div class="session-age">${timeAgo(a.archivedAt)}</div>
            <div style="display:flex;gap:.3rem;margin-top:.1rem">
              ${a.resumeId ? `<button class="archived-resume-btn" data-name="${esc(a.name)}">▶ Resume</button>` : ''}
              <button class="archived-delete-btn" data-name="${esc(a.name)}" title="Delete">✕</button>
            </div>
          </div>
        </div>
      `).join('')}
    ` : '';
  }

  function bindArchived(list) {
    list.querySelectorAll('.archived-resume-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        btn.textContent = '…';
        btn.disabled = true;
        const res = await api('POST', `/api/archived/${encodeURIComponent(btn.dataset.name)}/resume`);
        if (res) {
          await refreshSessions();
          openSession(btn.dataset.name);
        } else {
          btn.textContent = '▶ Resume';
          btn.disabled = false;
        }
      });
    });
    list.querySelectorAll('.archived-delete-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const name = btn.dataset.name;
        openKillSheet({
          title: name,
          confirmLabel: 'Delete permanently',
          showArchive: false,
          onConfirm: () => api('DELETE', `/api/archived/${encodeURIComponent(name)}`),
        });
      });
    });
  }

  // --- Grid view (wide screens): every session as a card with its latest
  // message and a reply box. Cards are kept and patched in place (never
  // re-rendered wholesale) so typing in a card survives the 2s list updates.
  const LAYOUT_KEY = 'sessionLayout';
  const wideMq = window.matchMedia('(min-width: 900px)');
  let _previews = {};
  function layoutPref() { try { return localStorage.getItem(LAYOUT_KEY) || 'grid'; } catch { return 'grid'; } }
  function gridOn() { return wideMq.matches && layoutPref() === 'grid'; }
  function updateLayoutBtn() {
    const btn = document.getElementById('layout-btn');
    btn.textContent = gridOn() ? '☰' : '▦';
    btn.title = gridOn() ? 'Show as list' : 'Show as grid';
  }
  function relayout() { updateLayoutBtn(); renderSessionList(); sendPresence(); }
  document.getElementById('layout-btn').addEventListener('click', () => {
    try { localStorage.setItem(LAYOUT_KEY, gridOn() ? 'list' : 'grid'); } catch {}
    relayout();
  });
  wideMq.addEventListener('change', relayout);
  updateLayoutBtn();

  // Last few lines of the reply as plain text (code fences dropped, markdown
  // markers stripped) — the card is a glance, the session view has the rest.
  function previewText(text) {
    return text.replace(/```[^\n]*\n?/g, '').replace(/\*\*|__|`/g, '').replace(/^#+\s*/gm, '')
      .split('\n').filter((l, i, a) => l.trim() || (i && a[i - 1].trim())).slice(-8).join('\n').trim();
  }

  function newGridCard(name) {
    const card = document.createElement('div');
    card.className = 'grid-card';
    card.dataset.name = name;
    card.innerHTML = `
      <div class="gc-head"><span class="status-dot"></span><span class="gc-name"></span><span class="provider-badge"></span><span class="gc-badge"></span><button type="button" class="gc-mark" title="Mark as read">✓ Mark read</button><span class="gc-age"></span></div>
      <div class="gc-preview"><div class="gc-text"></div></div>
      <form class="gc-input"><input type="text" placeholder="Reply…" autocomplete="off"><button type="submit" title="Send">➤</button></form>`;
    card.querySelector('.gc-name').textContent = name;
    card.addEventListener('click', e => { if (!e.target.closest('.gc-input, .gc-mark')) openSession(name); });
    card.querySelector('.gc-mark').addEventListener('click', () => {
      if (_previews[name]) _previews[name] = { ..._previews[name], seen: Date.now() }; // optimistic
      renderGrid();
      api('POST', `/api/sessions/${encodeURIComponent(name)}/seen`);
    });
    card.querySelector('.gc-input').addEventListener('submit', async e => {
      e.preventDefault();
      const input = card.querySelector('input');
      const text = input.value.trim();
      if (!text) { openSession(name); return; } // Enter on an empty reply box opens the session
      input.value = '';
      card._sent = { text, key: card._key }; // shown until the preview moves on
      patchGridCard(card, _sessions.find(s => s.name === name));
      const ok = await api('POST', `/api/sessions/${encodeURIComponent(name)}/input`, { text, enter: true });
      if (!ok) { input.value = text; card._sent = null; patchGridCard(card, _sessions.find(s => s.name === name)); }
    });
    return card;
  }

  function patchGridCard(card, s) {
    if (!s) return;
    const p = _previews[s.name];
    const key = p ? `${p.ts}|${p.status}|${p.text}|${p.user || ''}` : '';
    if (card._sent && card._sent.key !== key) card._sent = null;
    card._key = key;
    const dot = card.querySelector('.status-dot');
    dot.className = `status-dot ${s.dialog ? 'blocked' : s.status}`;
    card.querySelector('.provider-badge').textContent = providerIcon(s.provider);
    card.querySelector('.gc-age').textContent = timeAgo((p?.ts && Date.parse(p.ts)) || s.activity);
    const badge = card.querySelector('.gc-badge');
    const status = card._sent ? 'thinking' : p?.status;
    // waiting = Claude finished; unread until some device showed the session
    // (or you replied) after that reply — the server tracks it as `seen`
    const unread = p?.ts && Date.parse(p.ts) > (p.seen || 0);
    const [label, cls] = s.dialog ? ['needs an answer', 'blocked']
      : status === 'waiting' ? (unread ? ['new reply', 'new'] : ['read', 'read'])
      : status === 'working' || status === 'thinking' ? ['working…', 'busy'] : ['', ''];
    badge.textContent = label;
    badge.className = `gc-badge ${cls}`;
    card.dataset.state = cls;
    const user = card._sent?.text ?? p?.user;
    const html = user != null
      ? `<span class="gc-you">You: ${esc(user)}</span>`
      : p ? esc(previewText(p.text)) || '<span class="gc-muted">—</span>' : '<span class="gc-muted">…</span>';
    const textEl = card.querySelector('.gc-text');
    if (textEl._html !== html) { textEl._html = html; textEl.innerHTML = html; }
  }

  function renderGrid() {
    const list = document.getElementById('session-list');
    let cards = list.querySelector(':scope > .grid-cards');
    if (!cards) {
      list.innerHTML = '<div class="grid-cards"></div><div class="grid-archived"></div>';
      cards = list.querySelector('.grid-cards');
    }
    const byName = new Map([...cards.children].map(c => [c.dataset.name, c]));
    for (const [name, card] of byName) if (!_sessions.some(s => s.name === name)) { card.remove(); byName.delete(name); }
    for (const s of _sessions) {
      if (!byName.has(s.name)) byName.set(s.name, newGridCard(s.name));
      patchGridCard(byName.get(s.name), s);
    }
    // Needs you first (question, new reply), then working, then read; by name within a group
    const rank = c => ({ blocked: 0, new: 1, busy: 2, read: 3 })[c.dataset.state] ?? 4;
    const order = [...byName.values()].sort((a, b) => rank(a) - rank(b) || a.dataset.name.localeCompare(b.dataset.name));
    if (order.some((c, i) => cards.children[i] !== c)) {
      // Moving a node drops its focus — put the cursor back where it was
      const active = document.activeElement;
      const keep = active?.matches?.('.gc-input input') && [active, active.selectionStart, active.selectionEnd];
      order.forEach(c => cards.appendChild(c));
      if (keep && document.activeElement !== keep[0]) { keep[0].focus({ preventScroll: true }); keep[0].setSelectionRange(keep[1], keep[2]); }
    }
    const arch = list.querySelector('.grid-archived');
    const ah = archivedHtml();
    if (arch._html !== ah) { arch._html = ah; arch.innerHTML = ah; bindArchived(arch); }
  }

  // Keyboard: arrows move between cards (focus lands in the card's reply box,
  // so you can type straight away). Up/Down always move; Left/Right only while
  // the box is empty. Enter on an empty box opens the session, Esc leaves the box.
  let _gridLast = null;
  function gridCards() { return [...document.querySelectorAll('#session-list .grid-cards .grid-card')]; }
  function focusGridCard(card) {
    if (!card) return;
    _gridLast = card.dataset.name;
    card.querySelector('.gc-input input').focus({ preventScroll: true });
    card.scrollIntoView({ block: 'nearest' });
  }
  function restoreGridFocus() {
    if (!gridOn() || !_gridLast) return;
    setTimeout(() => focusGridCard(gridCards().find(c => c.dataset.name === _gridLast)), 50);
  }
  document.addEventListener('focusin', e => {
    const card = e.target.closest?.('.grid-card');
    if (card) _gridLast = card.dataset.name;
  });
  document.addEventListener('keydown', e => {
    if (_screen !== 'main' || !gridOn() || e.altKey || e.ctrlKey || e.metaKey) return;
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Escape'].includes(e.key)) return;
    const inCard = e.target.closest?.('.gc-input');
    if (!inCard && e.target.matches?.('input, textarea, select, [contenteditable]')) return; // other forms/modals
    if (e.key === 'Escape') { if (inCard) e.target.blur(); return; }
    if (inCard && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && e.target.value) return;
    const cards = gridCards();
    if (!cards.length) return;
    e.preventDefault();
    const cur = cards.indexOf(e.target.closest?.('.grid-card'));
    if (cur === -1) {
      focusGridCard(cards.find(c => c.dataset.name === _gridLast) || cards.find(c => c.dataset.state === 'new') || cards[0]);
      return;
    }
    const cols = getComputedStyle(cards[0].parentElement).gridTemplateColumns.split(' ').length || 1;
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols }[e.key];
    focusGridCard(cards[cur + step]);
  });

  async function refreshSessions() {
    const [sessions, archived] = await Promise.all([
      api('GET', '/api/sessions'),
      api('GET', '/api/archived'),
    ]);
    renderSessionList(sessions, archived);
  }

  // --- Open session ---
  function openSession(name) {
    history.pushState({ screen: 'session', name }, '');
    currentSession = name;
    conversation = [];
    lastChatKey = '';
    lastOutputText = '';
    _jsonlHistory = [];
    _jsonlHasMore = false;
    _jsonlHistoryFrom = 0;
    const session = _sessions.find(s => s.name === name);
    document.getElementById('session-title').textContent = name;
    const wdEl = document.getElementById('session-workdir');
    if (wdEl) wdEl.textContent = session?.workdir || '';
    document.getElementById('chat-view').innerHTML = '';
    document.getElementById('jsonl-view').innerHTML = '';
    document.getElementById('markdown-view').innerHTML = '';
    document.getElementById('output').textContent = '';
    lastJsonlData = null;
    showScreen('session');
    setViewMode('jsonl');
    updatePushBtn();

    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'subscribe_output', session: name }));
    }

    fetchOutput(name);

    if (session?.pendingApproval) {
      showApprovalBanner(session.pendingApproval.text);
    } else {
      hideApprovalBanner();
    }
    if (session?.resumeId) {
      showResumeBanner();
    } else {
      hideResumeBanner();
    }
  }

  async function fetchOutput(name) {
    const res = await api('GET', `/api/sessions/${name}/output?lines=500`);
    if (!res) return;
    if (res.conversation) {
      conversation = res.conversation;
      if (viewMode === 'chat') renderChat();
    }
    if (res.jsonl) {
      lastJsonlData = res.jsonl;
      // Initialize history pagination state (only on fresh open; history stays if already loaded)
      if (_jsonlHistory.length === 0) {
        _jsonlHasMore = res.jsonl.hasMore || false;
        _jsonlHistoryFrom = (res.jsonl.total || res.jsonl.conv.length) - res.jsonl.conv.length;
      }
      if (viewMode === 'jsonl') scheduleJsonlRender(res.jsonl);
    }
    if (viewMode === 'markdown') renderMarkdownView(res.output);
    renderOutput(res.output);
  }

  // --- View mode: chat | markdown | terminal ---
  const VIEW_CYCLE = ['chat', 'jsonl', 'markdown', 'terminal'];
  const VIEW_ICONS = { chat: '⌨', jsonl: '✦', markdown: 'M↓', terminal: '💬' };
  const VIEW_TITLES = { chat: 'Switch to native view', jsonl: 'Switch to markdown view', markdown: 'Switch to terminal view', terminal: 'Switch to chat view' };

  function setViewMode(mode) {
    viewMode = mode;
    document.getElementById('chat-view').classList.toggle('hidden', mode !== 'chat');
    document.getElementById('jsonl-view').classList.toggle('hidden', mode !== 'jsonl');
    document.getElementById('markdown-view').classList.toggle('hidden', mode !== 'markdown');
    document.getElementById('output').classList.toggle('hidden', mode !== 'terminal');
    const btn = document.getElementById('view-toggle-btn');
    btn.textContent = VIEW_ICONS[mode];
    btn.title = VIEW_TITLES[mode];
    if (mode === 'chat') renderChat();
    if (mode === 'jsonl') { renderJsonlView(lastJsonlData); }
    if (mode === 'markdown' && lastOutputText) renderMarkdownView(lastOutputText);
  }

  document.getElementById('view-toggle-btn').addEventListener('click', () => {
    const next = VIEW_CYCLE[(VIEW_CYCLE.indexOf(viewMode) + 1) % VIEW_CYCLE.length];
    setViewMode(next);
  });

  function renderChat() {
    const key = conversation.map(e => e.role + e.text.length).join(',');
    if (key === lastChatKey) return;
    if (window.getSelection()?.toString()) return;
    lastChatKey = key;
    clearHtmlPreviews();
    const el = document.getElementById('chat-view');
    const c = document.getElementById('output-container');
    const atBottom = c.scrollHeight - c.scrollTop - c.clientHeight < 60;

    el.innerHTML = conversation.map((entry, i) => {
      const ts = entry.ts ? `<span class="bubble-time">${formatMsgTime(entry.ts)}</span>` : '';
      if (entry.role === 'user') {
        return `<div class="bubble user"><div class="bubble-text">${userText(entry.text)}${ts}</div></div>`;
      }
      return `<div class="bubble ai"><div class="bubble-text">${renderMarkdown(entry.text)}${ts}</div><button class="tts-btn" data-idx="${i}" data-view="chat">🔊</button></div>`;
    }).join('');

    if (atBottom) c.scrollTop = c.scrollHeight;
  }

  function renderMarkdown(text) {
    // Split on fenced code blocks first
    const parts = text.split(/(```[\s\S]*?```)/g);
    const html = parts.map((part, i) => {
      if (i % 2 === 1) {
        const langMatch = part.slice(3).match(/^([^\n]*)\n/);
        const lang = langMatch ? langMatch[1].trim().toLowerCase() : '';
        const inner = part.slice(3, -3).replace(/^[^\n]*\n/, '');
        if (lang === 'html') {
          const id = `hp-${++_htmlPreviewCounter}`;
          _htmlPreviewMap.set(id, inner);
          return `<div class="html-preview-block"><div class="html-preview-bar"><span class="html-lang-badge">HTML</span><button class="copy-btn" data-preview-id="${id}" title="Copy">⎘</button><button class="html-preview-btn" data-preview-id="${id}">▶ Preview</button></div><pre class="code-block"><code>${esc(inner)}</code></pre></div>`;
        }
        return `<div class="code-block-wrap"><button class="copy-btn" title="Copy">⎘</button><pre class="code-block"><code>${esc(inner)}</code></pre></div>`;
      }
      // Process prose: split into paragraphs, then handle block-level elements.
      // Table rows get blank lines around them so a table is its own paragraph.
      return part.replace(/((?:^[ \t]*\|.*\|[ \t]*$\n?)+)/gm, '\n\n$1\n\n').split(/\n\n+/).map(para => {
        const lines = para.split('\n').filter(l => l.trim());
        if (!lines.length) return '';
        if (isMdTable(lines)) return mdTable(lines);
        // Heading
        const hm = lines[0].match(/^(#{1,3})\s+(.+)/);
        if (hm && lines.length === 1) {
          const tag = 'h' + (hm[1].length + 2); // ## → h4, ### → h5
          return `<${tag} class="md-h">${esc(hm[2])}</${tag}>`;
        }
        // List (all lines start with - or * or number.)
        const isList = lines.every(l => /^\s*[-*]\s/.test(l) || /^\s*\d+\.\s/.test(l));
        if (isList) {
          const ordered = /^\s*\d+\.\s/.test(lines[0]);
          const tag = ordered ? 'ol' : 'ul';
          const items = lines.map(l => `<li>${inlineMarkdown(l.replace(/^\s*(?:[-*]|\d+\.)\s+/, ''))}</li>`).join('');
          return `<${tag} class="md-list">${items}</${tag}>`;
        }
        // Normal paragraph
        return `<p>${lines.map(inlineMarkdown).join('<br>')}</p>`;
      }).join('');
    }).join('');
    return html + imageStrip(text);
  }

  // Markdown table: header row, |---|---| separator, body rows. Each cell
  // carries its header as data-label, so narrow screens can show every row
  // as a card of "header: value" lines (CSS) instead of a squeezed grid.
  const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
  function isMdTable(lines) {
    return lines.length >= 2 && lines.every(l => l.trim().startsWith('|')) && TABLE_SEP_RE.test(lines[1]);
  }
  function mdCells(line) {
    return line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
  }
  function mdTable(lines) {
    const head = mdCells(lines[0]);
    const align = mdCells(lines[1]).map(c => c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : '');
    const td = (c, i, tag) => `<${tag}${align[i] ? ` style="text-align:${align[i]}"` : ''}${tag === 'td' ? ` data-label="${esc(head[i] ?? '')}"` : ''}>${inlineMarkdown(c)}</${tag}>`;
    const rows = lines.slice(2).map(l => `<tr>${mdCells(l).map((c, i) => td(c, i, 'td')).join('')}</tr>`).join('');
    return `<div class="md-table-wrap"><table class="md-table"><thead><tr>${head.map((c, i) => td(c, i, 'th')).join('')}</tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  // Thumbnails for images a message mentions: absolute/~ paths under home
  // (uploads, screenshots Claude saved) and /api/file?path= links. Tap = full size.
  const IMG_PATH_RE = /(?:\/api\/file\?path=)?((?:\/home\/[^\s\/]+|~)\/[^\s<>"'`()\[\]]+?\.(?:png|jpe?g|gif|webp))(?=$|[\s<>"'`()\[\],;:!?]|\.(?:\s|$))/gi;
  function imageStrip(text) {
    const paths = [...new Set([...String(text).matchAll(IMG_PATH_RE)].map(m => decodeURIComponent(m[1])))];
    if (!paths.length) return '';
    return '<div class="img-strip">' + paths.slice(0, 6).map(p => {
      const url = `/api/file?path=${encodeURIComponent(p)}&inline=1&token=${encodeURIComponent(token)}`;
      return `<a href="${url}" target="_blank" rel="noopener" class="img-thumb"><img src="${url}" alt="${esc(p.split('/').pop())}" loading="lazy" onerror="this.parentNode.remove()"></a>`;
    }).join('') + '</div>';
  }

  function userText(text) {
    return escNl(text) + imageStrip(text);
  }

  // --- Image viewer: tap a thumbnail → full-screen overlay with prev/next
  // over all thumbnails in the current view. Back button / Esc / backdrop close;
  // swipe or arrow keys step.
  const lb = document.createElement('div');
  lb.id = 'lightbox';
  lb.className = 'hidden';
  lb.innerHTML = '<img class="lb-img" alt=""><button class="lb-btn lb-prev" aria-label="Previous">‹</button><button class="lb-btn lb-next" aria-label="Next">›</button><button class="lb-btn lb-close" aria-label="Close">✕</button><div class="lb-bar"><span class="lb-name"></span><span class="lb-count"></span><a class="lb-dl" title="Download" download>↓</a></div>';
  document.body.appendChild(lb);
  const lbImg = lb.querySelector('.lb-img');
  let _lbList = [], _lbIdx = 0, _lbOpen = false;

  function lbShow(i) {
    _lbIdx = (i + _lbList.length) % _lbList.length;
    const url = _lbList[_lbIdx];
    lbImg.src = url;
    const path = new URL(url, location.href).searchParams.get('path') || '';
    lb.querySelector('.lb-name').textContent = path.split('/').pop();
    lb.querySelector('.lb-count').textContent = _lbList.length > 1 ? `${_lbIdx + 1} / ${_lbList.length}` : '';
    lb.querySelector('.lb-dl').href = url.replace('&inline=1', '');
    lb.classList.toggle('single', _lbList.length < 2);
  }
  function lbOpen(thumb) {
    const view = thumb.closest('#output-container') || document;
    // Unique URLs in page order (the same image can be mentioned twice)
    _lbList = [...new Set([...view.querySelectorAll('.img-thumb')].map(a => a.getAttribute('href')))];
    _lbOpen = true;
    lb.classList.remove('hidden');
    history.pushState({ ...(history.state || {}), lightbox: true }, '');
    lbShow(Math.max(0, _lbList.indexOf(thumb.getAttribute('href'))));
  }
  function lbClose(fromPop) {
    if (!_lbOpen) return;
    _lbOpen = false;
    lb.classList.add('hidden');
    lbImg.removeAttribute('src');
    if (!fromPop) history.back();
  }
  document.addEventListener('click', e => {
    const thumb = e.target.closest('.img-thumb');
    if (!thumb) return;
    e.preventDefault();
    lbOpen(thumb);
  });
  lb.addEventListener('click', e => {
    if (e.target.closest('.lb-prev')) lbShow(_lbIdx - 1);
    else if (e.target.closest('.lb-next')) lbShow(_lbIdx + 1);
    else if (e.target.closest('.lb-close') || e.target === lb) lbClose();
  });
  document.addEventListener('keydown', e => {
    if (!_lbOpen) return;
    if (e.key === 'Escape') lbClose();
    else if (e.key === 'ArrowLeft') lbShow(_lbIdx - 1);
    else if (e.key === 'ArrowRight') lbShow(_lbIdx + 1);
  });
  let _lbTouchX = null;
  lb.addEventListener('touchstart', e => { _lbTouchX = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
  lb.addEventListener('touchend', e => {
    if (_lbTouchX === null || _lbList.length < 2) return;
    const dx = e.changedTouches[0].clientX - _lbTouchX;
    _lbTouchX = null;
    if (Math.abs(dx) > 50) lbShow(_lbIdx + (dx < 0 ? 1 : -1));
  });

  function inlineMarkdown(text) {
    const fileLinkRe = /\[([^\]]+)\]\(\/api\/file\?path=([^)]+)\)/g;
    const segments = [];
    let last = 0, match;
    while ((match = fileLinkRe.exec(text)) !== null) {
      if (match.index > last) segments.push({ t: 'text', v: text.slice(last, match.index) });
      segments.push({ t: 'file', name: match[1], path: match[2] });
      last = match.index + match[0].length;
    }
    if (last < text.length) segments.push({ t: 'text', v: text.slice(last) });
    return segments.map(seg => {
      if (seg.t === 'file') {
        const ext = seg.name.split('.').pop().toLowerCase();
        const icon = ({ pdf: '📄', xml: '📋', csv: '📊', xlsx: '📊', xls: '📊', json: '📋', zip: '🗜️', png: '🖼️', jpg: '🖼️', jpeg: '🖼️' })[ext] || '📎';
        const href = `/api/file?path=${encodeURIComponent(seg.path)}&token=${encodeURIComponent(token)}`;
        return `<a href="${href}" class="file-card" download="${esc(seg.name)}">${icon} <span class="file-card-name">${esc(seg.name)}</span><span class="file-card-dl">↓</span></a>`;
      }
      return linkify(esc(seg.v)
        .replace(/`([^`\n]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
        .replace(/\*([^*\n]+)\*/g, '<em>$1</em>'));
    }).join('');
  }

  // Turns [label](https://…) and bare http(s) URLs in already-escaped HTML into
  // links that open in a new tab. Trailing punctuation stays outside the link.
  function linkify(html) {
    return html.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)"<]+)\)|\bhttps?:\/\/[^\s"'`<]+/g, (m, label, url) => {
      if (label) return `<a class="md-link" href="${url}" target="_blank" rel="noopener">${label}</a>`;
      const trail = m.match(/(?:[.,;:!?)\]]|&gt;)+$/)?.[0] || '';
      const u = m.slice(0, m.length - trail.length);
      return `<a class="md-link" href="${u}" target="_blank" rel="noopener">${u}</a>${trail}`;
    });
  }

  // --- Terminal view ---
  function renderOutput(text) {
    if (text === lastOutputText) return;
    if (window.getSelection()?.toString()) return;
    lastOutputText = text;
    const el = document.getElementById('output');
    const c = document.getElementById('output-container');
    const atBottom = c.scrollHeight - c.scrollTop - c.clientHeight < 40;
    el.textContent = text;
    if (viewMode === 'terminal' && atBottom) c.scrollTop = c.scrollHeight;
  }

  // --- Markdown view ---
  // Extracts ● response blocks from raw tmux output, strips noise, renders as
  // markdown, and interleaves user messages from the conversation array.
  function renderMarkdownView(rawOutput) {
    const key = rawOutput.length + rawOutput.slice(-40);
    if (key === lastMarkdownKey) return;
    if (window.getSelection()?.toString()) return;
    lastMarkdownKey = key;

    const el = document.getElementById('markdown-view');
    const c = document.getElementById('output-container');
    const atBottom = c.scrollHeight - c.scrollTop - c.clientHeight < 60;

    const clean = rawOutput.replace(/\x1b\[[0-9;]*[mGKHF]/g, '');

    const NOISE = [
      /^\s*❯/, /Claude Code v[\d.]+/, /(?:Sonnet|Opus|Haiku).*·/, /▐▛|▝▜|▘▘/,
      /[✻✽✢✶✸]/, /^\s*[*·] \S[\S ]*[….]? \(\d+[ms]/,
      /^\s*[*·] [A-Z]\S*ing[\.…]?(\s*\(\d[^)]*\))?\s*$/,
      /⏵⏵ bypass permissions/, /^─{5,}/, /⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏/,
      /\b(low|medium|high)\s*·\s*\/effort/, /^\s*⎿/,
      /^\s+(?:Read|Ran|Listed|Wrote|Written|Edited|Created|Deleted|Fetched|Searched|Committed|Updated|Removed|Copied|Moved)\s+\d/,
      /^\s+Committed\s+[0-9a-f]{6,}/, /ctrl\+b.*background/, /\/clear to start fresh/,
      /^\s+(?:Fetch|Web Search|WebSearch)\(/, /^\s{2,}[A-Z][a-z]+ing (?:for )?\d/,
      /^main\s{5,}/, /◯\s+general-purpose/, /↑\/↓ to select/,
      /·\s*↓\s*\d+\.?\d*k tokens/, /%\s*until auto-compact/,
    ];

    // Collect prose blocks from tmux output
    const blocks = []; // { text: string }
    let blockLines = null;

    for (const line of clean.split('\n')) {
      if (/^\s*●\s/.test(line)) {
        if (blockLines !== null) blocks.push(blockLines.join('\n').trim());
        const text = line.replace(/^\s*●\s*/, '').replace(/\s*…\s*\(\d[^)]*\)\s*$/, '');
        if (/^(?:[A-Z][a-zA-Z]+[·(]|How is Claude doing)/.test(text) || /^main\s{5,}/.test(text)) {
          blockLines = null;
        } else {
          blockLines = text.trim() ? [text] : [];
        }
        continue;
      }
      if (/^❯/.test(line) || /^─{5,}/.test(line)) {
        if (blockLines !== null) blocks.push(blockLines.join('\n').trim());
        blockLines = null;
        continue;
      }
      if (blockLines === null) continue;
      if (NOISE.some(p => p.test(line))) continue;
      blockLines.push(line.replace(/\s*…\s*\(\d[^)]*\)\s*$/, ''));
    }
    if (blockLines !== null) blocks.push(blockLines.join('\n').trim());

    // Use conversation array for correct ordering (user + ai interleaved).
    // For AI entries, prefer the tmux-extracted block at the same position
    // (latest capture, noise-stripped) — fall back to conversation text.
    const aiBlocks = blocks.filter(Boolean);
    let aiIdx = 0;
    const sections = conversation.map(entry => {
      const ts = entry.ts ? `<span class="md-ts">${formatMsgTime(entry.ts)}</span>` : '';
      if (entry.role === 'user') {
        return `<div class="md-user">${userText(entry.text)}${ts}</div>`;
      }
      const text = aiBlocks[aiIdx] || entry.text;
      aiIdx++;
      return `<div class="md-ai">${renderMarkdown(text)}${ts}</div>`;
    });

    el.innerHTML = `<div class="md-content">${sections.join('')}</div>`;
    if (atBottom) c.scrollTop = c.scrollHeight;
  }

  // --- HTML preview (sandboxed iframe for ```html blocks) ---
  let _htmlPreviewCounter = 0;
  const _htmlPreviewMap = new Map();

  function clearHtmlPreviews() {
    _htmlPreviewCounter = 0;
    _htmlPreviewMap.clear();
  }

  function toggleHtmlPreview(btn) {
    const id = btn.dataset.previewId;
    const block = btn.closest('.html-preview-block');
    if (!block) return;
    if (block.classList.contains('showing-preview')) {
      const iframe = block.querySelector('.html-preview-frame');
      const pre = document.createElement('pre');
      pre.className = 'code-block';
      const code = document.createElement('code');
      code.textContent = _htmlPreviewMap.get(id) || '';
      pre.appendChild(code);
      iframe.replaceWith(pre);
      block.classList.remove('showing-preview');
      btn.textContent = '▶ Preview';
    } else {
      const html = _htmlPreviewMap.get(id);
      if (!html) return;
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-same-origin allow-forms');
      iframe.className = 'html-preview-frame';
      iframe.srcdoc = html;
      iframe.onload = () => {
        try {
          const h = iframe.contentDocument.body.scrollHeight;
          if (h > 0) iframe.style.height = (h + 20) + 'px';
        } catch {}
      };
      block.querySelector('.code-block').replaceWith(iframe);
      block.classList.add('showing-preview');
      btn.textContent = '◀ Source';
    }
  }

  // --- JSONL view (native Claude conversation from ~/.claude/projects/) ---
  let _jsonlFp = null;
  let _jsonlIdlePending = false;
  // After an optimistic render, block stale data from reverting it.
  let _jsonlMinLen = 0;
  let _jsonlMinLenExpiry = 0;
  // Lazy pagination: history loaded by tapping "↑ Load earlier"
  let _jsonlHistory = [];      // older entries prepended by user action
  let _jsonlHasMore = false;   // server has entries before the current tail
  let _jsonlHistoryFrom = 0;   // conv index of the oldest entry we've loaded (for next fetch)

  function scheduleJsonlRender(data, resetFp = false) {
    if (_jsonlMinLen > 0) {
      if (Date.now() > _jsonlMinLenExpiry) {
        _jsonlMinLen = 0; // guard expired (safety valve)
      } else if (data && data.conv.length < _jsonlMinLen) {
        return; // JSONL file hasn't caught up with optimistic render yet
      } else {
        _jsonlMinLen = 0; // file caught up — lift the guard
      }
    }
    lastJsonlData = data;
    if (resetFp) _jsonlFp = null; // force re-render (e.g. after loading history)
    if (_jsonlIdlePending) return;
    _jsonlIdlePending = true;
    requestIdleCallback(() => {
      _jsonlIdlePending = false;
      renderJsonlView(lastJsonlData);
    }, { timeout: 500 });
  }

  function renderJsonlView(data) {
    const el = document.getElementById('jsonl-view');

    // Skip re-render while user has text selected inside this view — avoids
    // the 2-second polling loop destroying the selection mid-copy.
    const sel = window.getSelection();
    if (sel && sel.toString().length > 0 && el.contains(sel.anchorNode)) return;

    // Skip if data hasn't meaningfully changed since last render.
    const fp = data
      ? `${_jsonlHistory.length}:${data.conv.length}:${data.status}:${data.conv.at(-1)?.text?.length ?? 0}`
      : 'null';
    if (fp === _jsonlFp) return;
    _jsonlFp = fp;
    clearHtmlPreviews();

    const c = document.getElementById('output-container');
    const atBottom = c.scrollHeight - c.scrollTop - c.clientHeight < 60;

    if (!data) {
      el.innerHTML = '<div class="jsonl-unavail">No JSONL data — Claude sessions only</div>';
      return;
    }

    const { status } = data;
    const fullConv = _jsonlHistory.concat(data.conv);

    const loadEarlierHtml = _jsonlHasMore
      ? '<button class="jsonl-load-earlier" id="jsonl-load-earlier-btn">↑ Load earlier messages</button>'
      : '';

    const bubbles = fullConv.map((entry, i) => {
      const ts = entry.ts ? `<span class="bubble-time">${formatMsgTime(entry.ts)}</span>` : '';
      if (entry.role === 'user') {
        return `<div class="bubble user"><div class="bubble-text">${userText(entry.text)}${ts}</div></div>`;
      }
      const toolsHtml = entry.tools?.length
        ? `<div class="jsonl-tools">${entry.tools.map(t => `<span class="jsonl-tool">${esc(t.name)}</span>`).join('')}</div>`
        : '';
      return `<div class="bubble ai"><div class="bubble-text">${renderMarkdown(entry.text)}${toolsHtml}${ts}</div><button class="tts-btn" data-idx="${i}" data-view="jsonl">🔊</button></div>`;
    }).join('');

    const statusHtml = status === 'thinking'
      ? '<div class="jsonl-status">Thinking…</div>'
      : status === 'working'
        ? '<div class="jsonl-status">Working…</div>'
        : '';

    el.innerHTML = loadEarlierHtml + bubbles + statusHtml;
    if (atBottom) c.scrollTop = c.scrollHeight;
  }

  async function loadJsonlHistory() {
    const btn = document.getElementById('jsonl-load-earlier-btn');
    if (btn) { btn.textContent = '↑ Loading…'; btn.disabled = true; }

    const res = await api('GET', `/api/sessions/${currentSession}/jsonl/history?before=${_jsonlHistoryFrom}&limit=50`);
    if (!res || !res.conv.length) {
      if (btn) { btn.textContent = '↑ Load earlier messages'; btn.disabled = false; }
      return;
    }

    // Preserve scroll position when prepending
    const c = document.getElementById('output-container');
    const oldScrollHeight = c.scrollHeight;
    const oldScrollTop = c.scrollTop;

    _jsonlHistory = res.conv.concat(_jsonlHistory);
    _jsonlHistoryFrom = Math.max(0, _jsonlHistoryFrom - res.conv.length);
    _jsonlHasMore = res.hasMore;

    scheduleJsonlRender(lastJsonlData, true);

    // Restore scroll position after render (requestIdleCallback delays apply)
    requestAnimationFrame(() => {
      c.scrollTop = oldScrollTop + (c.scrollHeight - oldScrollHeight);
    });
  }

  document.getElementById('jsonl-view').addEventListener('click', e => {
    if (e.target.id === 'jsonl-load-earlier-btn') loadJsonlHistory();
  });

  // --- Questionnaire banner ---
  const qBanner = document.getElementById('questionnaire-banner');
  const qQuestion = document.getElementById('questionnaire-question');
  const qOptions = document.getElementById('questionnaire-options');

  let activeQuestionnaire = null;

  function showQuestionnaireBanner(q) {
    activeQuestionnaire = q;
    qQuestion.textContent = q.question || '';
    if (q.kind === 'dialog') {
      // Claude single-choice dialog (Resume conversation?, folder trust, …)
      qOptions.innerHTML =
        (q.body ? `<div class="q-body">${escNl(q.body)}</div>` : '') +
        q.items.map((item, idx) =>
          `<button class="q-opt-btn" data-idx="${idx}">${esc(item.label)}` +
          (item.hint ? `<small>${esc(item.hint)}</small>` : '') + `</button>`
        ).join('') +
        (q.canDismiss ? `<button class="q-opt-btn q-sep" data-dismiss="1">Dismiss (Esc)</button>` : '');
      qBanner.classList.remove('hidden');
      return;
    }
    // Only render numbered/checkbox options — not Next/navigation items
    qOptions.innerHTML = q.items
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => !item.isNext && !item.afterSep)
      .map(({ item, idx }) => {
        const cls = ['q-opt-btn', item.hasCheckbox && item.checked ? 'q-checked' : ''].filter(Boolean).join(' ');
        const prefix = item.hasCheckbox ? (item.checked ? '✔ ' : '○ ') : '';
        return `<button class="${cls}" data-idx="${idx}">${prefix}${item.label}</button>`;
      }).join('') +
      `<button class="q-opt-btn q-next" data-submit="1">Submit</button>`;
    qBanner.classList.remove('hidden');
  }

  function hideQuestionnaireBanner() {
    activeQuestionnaire = null;
    qBanner.classList.add('hidden');
  }

  qOptions.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-idx], [data-submit], [data-dismiss]');
    if (!btn) return;
    if (btn.dataset.dismiss) {
      await api('POST', `/api/sessions/${currentSession}/keys`, { keys: ['Escape'] });
    } else if (btn.dataset.submit) {
      // Find the Next item index (for navigation) or default past all items
      const nextIdx = activeQuestionnaire
        ? activeQuestionnaire.items.findIndex(item => item.isNext)
        : -1;
      const targetIdx = nextIdx >= 0 ? nextIdx : (activeQuestionnaire ? activeQuestionnaire.items.length : 5);
      await api('POST', `/api/sessions/${currentSession}/questionnaire`, { targetIdx });
    } else {
      await api('POST', `/api/sessions/${currentSession}/questionnaire`, { targetIdx: parseInt(btn.dataset.idx) });
    }
  });

  // --- Approval banner ---
  function showApprovalBanner(promptText) {
    const banner = document.getElementById('approval-banner');
    document.getElementById('approval-text').textContent = promptText.slice(-400);
    banner.classList.remove('hidden');
  }

  function hideApprovalBanner() {
    document.getElementById('approval-banner').classList.add('hidden');
  }

  // --- Resume banner ---
  function showResumeBanner() {
    document.getElementById('resume-banner').classList.remove('hidden');
  }
  function hideResumeBanner() {
    document.getElementById('resume-banner').classList.add('hidden');
  }
  document.getElementById('resume-btn').addEventListener('click', async () => {
    hideResumeBanner();
    await api('POST', `/api/sessions/${currentSession}/resume`);
  });

  document.getElementById('approve-btn').addEventListener('click', () => sendApproval(true));
  document.getElementById('reject-btn').addEventListener('click', () => sendApproval(false));

  async function sendApproval(approved) {
    await api('POST', `/api/sessions/${currentSession}/approve`, { approved });
    hideApprovalBanner();
  }

  // --- Input bar ---
  const inputEl = document.getElementById('input-text');
  document.getElementById('send-btn').addEventListener('click', sendInput);
  inputEl.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendInput(); }
  });
  inputEl.addEventListener('input', () => {
    inputEl.style.height = 'auto';
    inputEl.style.height = inputEl.scrollHeight + 'px';
  });

  async function sendInput() {
    const input = document.getElementById('input-text');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    input.style.height = 'auto';

    // Optimistic: add user bubble immediately
    if (viewMode === 'chat') {
      conversation.push({ role: 'user', text });
      renderChat();
    }
    if (viewMode === 'jsonl' && lastJsonlData) {
      const optimistic = { ...lastJsonlData, conv: [...lastJsonlData.conv, { role: 'user', text, ts: Date.now() }], status: 'thinking' };
      _jsonlMinLen = optimistic.conv.length;
      _jsonlMinLenExpiry = Date.now() + 10000;
      renderJsonlView(optimistic);
    }

    const ok = await api('POST', `/api/sessions/${currentSession}/input`, { text, enter: true });
    if (!ok) {
      // Don't lose the message (server restarting, network drop): put it back
      if (!input.value) input.value = text;
      input.dispatchEvent(new Event('input'));
      alert('Message not sent — the server could not be reached. Your text is back in the box; try again.');
    }
  }

  // --- Key bar: raw keystrokes straight to the tmux pane ---
  const KEYBAR_KEY = 'keybarOpen';
  const keyBar = document.getElementById('key-bar');
  const keysToggleBtn = document.getElementById('keys-toggle-btn');
  function setKeyBar(open) {
    keyBar.classList.toggle('hidden', !open);
    keysToggleBtn.classList.toggle('active', open);
    try { localStorage.setItem(KEYBAR_KEY, open ? '1' : ''); } catch {}
  }
  try { setKeyBar(!!localStorage.getItem(KEYBAR_KEY)); } catch {}
  keysToggleBtn.addEventListener('click', () => setKeyBar(keyBar.classList.contains('hidden')));

  async function sendRawKeys(body) {
    if (!currentSession) return;
    await api('POST', `/api/sessions/${currentSession}/keys`, body);
    setTimeout(() => currentSession && fetchOutput(currentSession), 250);
  }
  // preventDefault on pointerdown keeps the textarea focused (and the keyboard up)
  keyBar.addEventListener('pointerdown', e => { if (e.target.closest('button')) e.preventDefault(); });
  keyBar.addEventListener('click', e => {
    const btn = e.target.closest('button[data-keys]');
    if (btn) sendRawKeys({ keys: btn.dataset.keys.split(' ') });
  });
  document.getElementById('key-type-btn').addEventListener('click', () => {
    const text = inputEl.value;
    if (!text) return;
    inputEl.value = '';
    inputEl.style.height = 'auto';
    sendRawKeys({ text });
  });

  // --- File upload ---
  const uploadBtn = document.getElementById('upload-btn');
  const uploadInput = document.getElementById('upload-input');

  uploadBtn.addEventListener('click', () => {
    if (!currentSession) return;
    uploadInput.click();
  });

  uploadInput.addEventListener('change', () => {
    const files = [...uploadInput.files];
    uploadInput.value = '';
    uploadFiles(files);
  });

  // Paste (screenshot / copied file) into the message box uploads it like 📎
  document.getElementById('input-text').addEventListener('paste', e => {
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length || !currentSession) return;
    e.preventDefault();
    uploadFiles(files);
  });

  // Drag & drop onto the session screen (desktop)
  const sessionScreen = document.getElementById('session-screen');
  sessionScreen.addEventListener('dragover', e => {
    if ([...e.dataTransfer.types].includes('Files')) e.preventDefault();
  });
  sessionScreen.addEventListener('drop', e => {
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length || !currentSession) return;
    e.preventDefault();
    uploadFiles(files);
  });

  // Clipboard images arrive as "image.png" — give each a unique name so a
  // second paste doesn't overwrite the first in uploads/.
  function uniqueUploadName(file, i) {
    if (file.name && !/^image\.\w+$/i.test(file.name)) return file;
    const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
    return new File([file], `paste_${stamp}${i ? '_' + i : ''}.${ext}`, { type: file.type });
  }

  async function uploadFiles(files) {
    if (!files.length || !currentSession) return;
    files = files.map(uniqueUploadName);
    const paths = [];
    const errors = [];
    for (const file of files) {
      const mb = (file.size / 1048576).toFixed(1);
      if (file.size > 50 * 1048576) { errors.push(`${file.name}: ${mb} MB — over the 50 MB limit`); continue; }
      // Read the file before sending: on Android, cloud-only files (Drive,
      // Photos not on the device) fail here, and fetch would only say "network error".
      let bytes;
      try {
        bytes = await file.arrayBuffer();
      } catch (err) {
        errors.push(`${file.name}: the phone couldn't read the file (${err.name}). If it's in Google Drive/Photos, download it to the device first.`);
        continue;
      }
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: file.type }), file.name);
      try {
        const res = await fetch(`/api/sessions/${currentSession}/upload`, {
          method: 'POST',
          headers: { 'x-token': token },
          body: form,
        });
        if (res.ok) {
          const data = await res.json();
          paths.push(data.path);
        } else {
          const data = await res.json().catch(() => ({}));
          errors.push(`${file.name}: ${data.error || res.status}`);
        }
      } catch (err) {
        errors.push(`${file.name} (${mb} MB): network error — ${err.message}`);
      }
    }

    if (errors.length) {
      api('POST', '/api/client-log', { kind: 'upload', errors, ua: navigator.userAgent, files: files.map(f => ({ name: f.name, size: f.size, type: f.type })) });
      alert('Upload failed:\n' + errors.join('\n'));
    }

    const input = document.getElementById('input-text');
    const sep = input.value.trim() ? '\n' : '';
    input.value = input.value.trimEnd() + sep + paths.join('\n');
    input.style.height = 'auto';
    input.style.height = input.scrollHeight + 'px';
    input.focus();
  }

  // --- Session action sheet (archive / kill / delete-archived) ---
  const killSheet = document.getElementById('kill-sheet');
  const archiveBtn = document.getElementById('archive-confirm-btn');
  const killConfirmBtn = document.getElementById('kill-confirm-btn');

  // Overridable confirm action — null means default "kill active session" behaviour.
  let _killConfirmAction = null;

  function openKillSheet({ title, confirmLabel, showArchive, onConfirm }) {
    document.getElementById('kill-sheet-name').textContent = title;
    killConfirmBtn.textContent = confirmLabel;
    archiveBtn.classList.toggle('hidden', !showArchive);
    _killConfirmAction = onConfirm || null;
    killSheet.classList.remove('hidden');
  }

  function closeKillSheet() {
    killSheet.classList.add('hidden');
    _killConfirmAction = null;
    killConfirmBtn.textContent = 'Kill session';
    archiveBtn.classList.remove('hidden');
  }

  document.getElementById('kill-btn').addEventListener('click', () => {
    openKillSheet({
      title: currentSession,
      confirmLabel: 'Kill session',
      showArchive: true,
      onConfirm: null, // handled below as default
    });
  });

  document.getElementById('kill-cancel-btn').addEventListener('click', closeKillSheet);

  archiveBtn.addEventListener('click', async () => {
    closeKillSheet();
    const name = currentSession;
    history.replaceState({ screen: 'main' }, '');
    currentSession = null;
    showScreen('main');
    await api('POST', `/api/sessions/${name}/archive`);
  });

  killConfirmBtn.addEventListener('click', async () => {
    if (_killConfirmAction) {
      const action = _killConfirmAction;
      closeKillSheet();
      await action();
      return;
    }
    // Default: kill the active session
    closeKillSheet();
    await api('DELETE', `/api/sessions/${currentSession}`);
    history.replaceState({ screen: 'main' }, '');
    currentSession = null;
    showScreen('main');
    refreshSessions();
  });

  killSheet.addEventListener('click', (e) => {
    if (e.target === killSheet) closeKillSheet();
  });

  // --- Back ---
  document.getElementById('back-btn').addEventListener('click', () => history.back());

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && _ttsBtn && window.speechSynthesis.speaking) {
      window.speechSynthesis.pause();
      window.speechSynthesis.resume();
    }
  });

  document.getElementById('output-container').addEventListener('click', e => {
    const previewBtn = e.target.closest('.html-preview-btn');
    if (previewBtn) { toggleHtmlPreview(previewBtn); return; }

    const copyBtn = e.target.closest('.copy-btn');
    if (copyBtn) {
      const previewId = copyBtn.dataset.previewId;
      const text = previewId
        ? (_htmlPreviewMap.get(previewId) || '')
        : (copyBtn.closest('.code-block-wrap')?.querySelector('code')?.textContent || '');
      navigator.clipboard.writeText(text).then(() => {
        copyBtn.textContent = '✓';
        copyBtn.classList.add('copied');
        setTimeout(() => { copyBtn.textContent = '⎘'; copyBtn.classList.remove('copied'); }, 1500);
      }).catch(() => {});
      return;
    }

    const btn = e.target.closest('.tts-btn');
    if (!btn) return;
    const idx = parseInt(btn.dataset.idx);
    let entry;
    if (btn.dataset.view === 'jsonl') {
      // idx is into the full combined array (history + tail)
      const fullConv = _jsonlHistory.concat(lastJsonlData?.conv || []);
      entry = fullConv[idx];
    } else {
      entry = conversation[idx];
    }
    if (entry?.text) ttsSpeak(entry.text, btn);
  });

  window.addEventListener('popstate', (e) => {
    if (_lbOpen) { lbClose(true); return; } // back button closes the image viewer
    ttsStop();
    if (e.state?.screen === 'settings') {
      showScreen('settings');
    } else if (e.state?.screen === 'main') {
      currentSession = null;
      showScreen('main');
      refreshSessions();
    }
  });

  // --- New session modal ---
  document.getElementById('new-session-btn').addEventListener('click', openModal);
  document.getElementById('empty-new-btn').addEventListener('click', openModal);
  document.getElementById('ns-cancel').addEventListener('click', closeModal);
  document.getElementById('ns-create').addEventListener('click', createSession);

  function openModal() {
    document.getElementById('ns-name').value = '';
    document.getElementById('ns-workdir').value = '';
    document.getElementById('new-session-modal').classList.remove('hidden');
    document.getElementById('ns-name').focus();
  }

  function closeModal() {
    document.getElementById('new-session-modal').classList.add('hidden');
  }

  async function createSession() {
    const name = document.getElementById('ns-name').value.trim();
    const workdir = document.getElementById('ns-workdir').value.trim();
    const provider = document.getElementById('ns-provider').value;
    if (!name) return;
    closeModal();
    const res = await api('POST', '/api/sessions', { name, provider, workdir: workdir || undefined });
    if (res) {
      await refreshSessions();
      openSession(name);
    }
  }

  // --- Load session modal ---
  let loadDirs = [];
  let loadSelectedPath = null;

  document.getElementById('load-session-btn').addEventListener('click', openLoadModal);
  document.getElementById('ls-cancel').addEventListener('click', closeLoadModal);
  document.getElementById('ls-load').addEventListener('click', doLoadSession);
  document.getElementById('load-session-modal').addEventListener('click', e => {
    if (e.target === document.getElementById('load-session-modal')) closeLoadModal();
  });

  document.getElementById('ls-custom-path').addEventListener('input', () => {
    loadSelectedPath = null;
    document.querySelectorAll('.ls-dir-item').forEach(el => el.classList.remove('selected'));
  });

  async function openLoadModal() {
    loadSelectedPath = null;
    document.getElementById('ls-custom-path').value = '';
    const listEl = document.getElementById('ls-dir-list');
    listEl.innerHTML = '<span style="color:var(--muted);font-size:.85rem;padding:.25rem .25rem">Loading…</span>';
    document.getElementById('load-session-modal').classList.remove('hidden');

    const dirs = await api('GET', '/api/agents');
    loadDirs = dirs || [];
    if (!loadDirs.length) {
      listEl.innerHTML = '<span style="color:var(--muted);font-size:.85rem;padding:.25rem .25rem">No workspaces found</span>';
      return;
    }
    listEl.innerHTML = loadDirs.map((d, i) =>
      `<button class="ls-dir-item" data-idx="${i}">📁 ${esc(d.name)}</button>`
    ).join('');
    listEl.querySelectorAll('.ls-dir-item').forEach(btn => {
      btn.addEventListener('click', () => {
        const d = loadDirs[parseInt(btn.dataset.idx)];
        loadSelectedPath = d.path;
        document.getElementById('ls-custom-path').value = '';
        listEl.querySelectorAll('.ls-dir-item').forEach(el => el.classList.remove('selected'));
        btn.classList.add('selected');
      });
    });
  }

  function closeLoadModal() {
    document.getElementById('load-session-modal').classList.add('hidden');
    loadSelectedPath = null;
  }

  async function doLoadSession() {
    const customPath = document.getElementById('ls-custom-path').value.trim();
    const workdir = customPath || loadSelectedPath;
    if (!workdir) return;
    const provider = document.getElementById('ls-provider').value;
    const name = workdir.split('/').pop().replace(/\s+/g, '-');
    const dir = loadDirs.find(d => d.path === workdir);
    let task = `You are resuming work in ${workdir}.`;
    task += dir?.contextFile
      ? ` Start by reading ${dir.contextFile} for project context, then wait for instructions.`
      : ` Start by briefly reviewing the directory structure, then wait for instructions.`;
    closeLoadModal();
    const res = await api('POST', '/api/sessions', { name, task, provider, workdir });
    if (res) {
      await refreshSessions();
      openSession(name);
    }
  }

  // --- Helpers ---
  async function api(method, path, body) {
    try {
      const res = await fetch(path, {
        method,
        headers: { 'x-token': token, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) return null;
      return res.json();
    } catch {
      return null;
    }
  }

  function formatMsgTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const now = new Date();
    const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === now.toDateString()) return hm;
    return d.toLocaleDateString([], { weekday: 'short' }) + ' ' + hm;
  }

  function timeAgo(ts) {
    const sec = Math.floor((Date.now() - ts) / 1000);
    if (sec < 60) return 'just now';
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    return `${Math.floor(hr / 24)}d ago`;
  }

  const PROVIDER_ICONS = { codex: '⚡', claude: '🟣', gemini: '✨' };
  function providerIcon(p) { return PROVIDER_ICONS[p] || '⚡'; }

  // --- Text-to-speech ---
  let _ttsBtn = null;

  function ttsStripMarkdown(text) {
    return text
      .replace(/```[\s\S]*?```/g, '')
      .replace(/`[^`]+`/g, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/#{1,6}\s+/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // Count common words of each language (plus words with å/ä/ö) instead of
  // reacting to a single hit — "men", "var", "de" etc. also occur in English/code.
  const TTS_SV_WORDS = new Set('och att som det är på för med av ett vi du jag har inte den till kan eller när vad hur mer också bara redan efter innan sedan detta dessa nu här där sig ska skulle finns från eller måste vill kommer blir även alla mycket utan vid hade dig mig någon något inga ingen'.split(' '));
  const TTS_EN_WORDS = new Set('the and to of is in that it for on with as are this be was have not you at by from or but can will if what when how there their they which would should all an do does also just more been has into only than then these those your we our'.split(' '));
  function ttsDetectLang(text) {
    const words = text
      .replace(/```[\s\S]*?```|`[^`]*`|https?:\/\/\S+|\S*[\/\\]\S*/g, ' ') // skip code, URLs, paths
      .toLowerCase().match(/\p{L}+/gu) || [];
    let sv = 0, en = 0;
    for (const w of words) {
      if (TTS_SV_WORDS.has(w) || /[åäö]/.test(w)) sv++;
      else if (TTS_EN_WORDS.has(w)) en++;
    }
    return sv > en ? 'sv-SE' : 'en-US';
  }

  function ttsChunks(text) {
    return text.match(/[^.!?\n]+[.!?\n]*/g)?.map(s => s.trim()).filter(Boolean) || [text];
  }

  // Generate a silent WAV data URL, used to unlock the audio element inside
  // the tap handler (autoplay rules) before the real stream URL is known.
  function makeSilentWav(durationSec = 0.1, sampleRate = 8000) {
    const n = Math.round(durationSec * sampleRate);
    const buf = new ArrayBuffer(44 + n);
    const v = new DataView(buf);
    const s = (o, str) => { for (let i = 0; i < str.length; i++) v.setUint8(o + i, str.charCodeAt(i)); };
    s(0, 'RIFF'); v.setUint32(4, 36 + n, true);
    s(8, 'WAVE'); s(12, 'fmt '); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate, true);
    v.setUint16(32, 1, true); v.setUint16(34, 8, true);
    s(36, 'data'); v.setUint32(40, n, true);
    new Uint8Array(buf, 44).fill(128);
    let bin = ''; const u8 = new Uint8Array(buf);
    for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
    return 'data:audio/wav;base64,' + btoa(bin);
  }
  const _silentSrc = makeSilentWav();

  // Read-aloud plays server-generated MP3 (Piper TTS) through one <audio>
  // element: unlike the Web Speech API, Android keeps media playing with the
  // screen off and shows lock-screen controls. Falls back to speechSynthesis.
  const _ttsAudio = new Audio();
  _ttsAudio.preload = 'auto';
  _ttsAudio.addEventListener('playing', () => { if (_ttsBtn && _ttsAudio.src !== _silentSrc) _ttsBtn.textContent = '⏹'; });
  _ttsAudio.addEventListener('ended', () => { if (_ttsAudio.src !== _silentSrc) ttsStop(); });

  function ttsSetMediaSession() {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({ title: currentSession || 'AgentRemote', artist: 'AgentRemote — reading aloud' });
    navigator.mediaSession.setActionHandler('play', () => _ttsAudio.play().catch(() => {}));
    navigator.mediaSession.setActionHandler('pause', () => _ttsAudio.pause());
    navigator.mediaSession.setActionHandler('stop', ttsStop);
  }

  async function ttsSpeak(text, btn) {
    const same = _ttsBtn === btn;
    ttsStop();
    if (same) return;

    const clean = ttsStripMarkdown(text);
    const lang = ttsDetectLang(clean);
    _ttsBtn = btn;
    btn.textContent = '⏳';
    btn.classList.add('tts-active');

    // Unlock playback synchronously, inside the tap
    _ttsAudio.src = _silentSrc;
    _ttsAudio.play().catch(() => {});
    try {
      const { id } = await api('POST', '/api/tts', { text: clean, lang: lang.startsWith('sv') ? 'sv' : 'en' });
      if (_ttsBtn !== btn || !id) throw new Error('cancelled');
      _ttsAudio.src = `/api/tts/${id}?token=${encodeURIComponent(token)}`;
      ttsSetMediaSession();
      await _ttsAudio.play();
    } catch (e) {
      if (_ttsBtn !== btn) return;
      ttsSpeakBrowser(clean, lang, btn);
    }
  }

  // Fallback: browser speech (stops when the screen turns off on Android)
  function ttsSpeakBrowser(clean, lang, btn) {
    const chunks = ttsChunks(clean);
    const voices = window.speechSynthesis.getVoices();
    const voice = voices.find(v => v.lang === lang && v.localService)
      || voices.find(v => v.lang.startsWith(lang.split('-')[0]) && v.localService)
      || voices.find(v => v.lang.startsWith(lang.split('-')[0]));
    btn.textContent = '⏹';
    let idx = 0;
    function next() {
      if (idx >= chunks.length || _ttsBtn !== btn) { ttsStop(); return; }
      const utt = new SpeechSynthesisUtterance(chunks[idx++]);
      utt.lang = lang;
      if (voice) utt.voice = voice;
      utt.onend = next;
      utt.onerror = e => { if (e.error !== 'interrupted') ttsStop(); };
      window.speechSynthesis.speak(utt);
    }
    next();
  }

  function ttsStop() {
    window.speechSynthesis.cancel();
    _ttsAudio.pause();
    _ttsAudio.removeAttribute('src');
    _ttsAudio.load(); // aborts the stream so the server stops generating
    if (_ttsBtn) { _ttsBtn.textContent = '🔊'; _ttsBtn.classList.remove('tts-active'); }
    _ttsBtn = null;
  }

  function esc(str) {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function escNl(str) {
    return linkify(esc(str).replace(/\n/g, '<br>').replace(/\\n/g, '<br>'));
  }

  // --- Init ---
  // --- Push notifications (🔔 in the session header, per session and device) ---
  const pushBtn = document.getElementById('push-btn');
  const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  let _pushSessions = [];

  function updatePushBtn() {
    const on = pushSupported && _pushSessions.includes(currentSession) && Notification.permission === 'granted';
    pushBtn.textContent = on ? '🔔' : '🔕';
    pushBtn.title = on ? 'Notifications on — tap to turn off' : 'Notify me when Claude replies';
  }

  function b64urlToBytes(b64) {
    const s = atob((b64 + '='.repeat((4 - b64.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(s, c => c.charCodeAt(0));
  }

  async function pushSubscription(create) {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub && create) {
      const key = (await api('GET', '/api/push/key'))?.publicKey;
      if (!key) throw new Error('push is not set up on the server');
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(key) });
    }
    return sub;
  }

  async function loadPushState() {
    if (!pushSupported) { pushBtn.classList.add('hidden'); return; }
    try {
      const sub = await pushSubscription(false);
      _pushSessions = sub ? (await api('POST', '/api/push/device', { endpoint: sub.endpoint }))?.sessions || [] : [];
    } catch {}
    updatePushBtn();
  }

  pushBtn.addEventListener('click', async () => {
    if (!currentSession) return;
    try {
      if (Notification.permission !== 'granted') {
        const perm = await Notification.requestPermission();
        if (perm === 'default') { alert('Tap the bell again and choose Allow.'); return; }
        if (perm !== 'granted') {
          alert('Notifications are blocked. Check: Android Settings → Apps → Chrome → Notifications (on), and Chrome → Settings → Site settings → Notifications ("Sites can ask" on, this site not blocked).');
          return;
        }
      }
      const sub = await pushSubscription(true);
      const on = !_pushSessions.includes(currentSession);
      const res = await api('POST', '/api/push/toggle', { subscription: sub.toJSON(), session: currentSession, on });
      if (res?.sessions) _pushSessions = res.sessions;
    } catch (err) {
      alert('Could not turn on notifications: ' + err.message);
    }
    updatePushBtn();
  });

  // Notification tapped while the app is open (sw.js posts this)
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', e => {
      if (e.data?.type === 'open-session' && e.data.session && e.data.session !== currentSession) openSession(e.data.session);
    });
  }

  function initApp() {
    // Notification tapped with the app closed: sw.js opens /?session=<name>
    const fromPush = new URLSearchParams(location.search).get('session');
    history.replaceState({ screen: 'main' }, '', '/');
    showScreen('main');
    refreshSessions();
    connectWS();
    loadPushState();
    if (fromPush) openSession(fromPush);
  }

  if (token) {
    initApp();
  } else {
    showScreen('login');
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (!ws || ws.readyState === WebSocket.CLOSED) {
      connectWS();
    } else if (currentSession) {
      fetchOutput(currentSession);
    }
    if (currentSession === null) refreshSessions();
  });

  // --- Settings screen ---
  screens.settings = document.getElementById('settings-screen');

  document.getElementById('settings-btn').addEventListener('click', openSettings);
  document.getElementById('settings-back-btn').addEventListener('click', () => {
    history.back();
  });

  async function openSettings() {
    history.pushState({ screen: 'settings' }, '');
    showScreen('settings');
    const data = await api('GET', '/api/settings');
    if (data) renderSettings(data);
  }

  function setBadge(id, configured, label) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = configured ? '✓ ' + label : 'Not configured';
    el.className = 'sc-badge' + (configured ? ' ok' : '');
  }

  function showMsg(id, text, isErr) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    el.className = 'sc-msg' + (isErr ? ' err' : ' ok');
    el.classList.remove('hidden');
    setTimeout(() => el.classList.add('hidden'), 4000);
  }

  function renderSettings(d) {
    // Claude
    const claude = d.claude;
    const claudeBadge = document.getElementById('sc-claude-badge');
    const claudeStatus = document.getElementById('sc-claude-status');
    const claudeBtn = document.getElementById('claude-login-btn');
    const hasOAuth = claude.configured;
    const hasApiKey = !!claude.key;
    if (hasOAuth || hasApiKey) {
      claudeBadge.textContent = '✓ Connected';
      claudeBadge.className = 'sc-badge ok';
      const parts = [];
      if (hasOAuth) parts.push((claude.email || 'OAuth') + (claude.expiresIn ? ` (${claude.expiresIn}min)` : ''));
      if (hasApiKey) parts.push('API key set');
      claudeStatus.textContent = parts.join(' · ');
      claudeBtn.textContent = hasOAuth ? 'Re-authenticate' : 'Login with Claude.ai';
    } else {
      claudeBadge.textContent = 'Not connected';
      claudeBadge.className = 'sc-badge';
      claudeStatus.textContent = '';
      claudeBtn.textContent = 'Login with Claude.ai';
    }
    if (claude.key) document.getElementById('cl-api-key').value = claude.key;

    // Telegram
    setBadge('sc-telegram-badge', d.telegram.configured, 'Connected');
    if (d.telegram.botToken) document.getElementById('tg-token').value = d.telegram.botToken;
    if (d.telegram.chatId) document.getElementById('tg-chatid').value = d.telegram.chatId;

    // Email
    setBadge('sc-email-badge', d.email.configured, d.email.address || 'Connected');
    if (d.email.address) document.getElementById('em-address').value = d.email.address;
    if (d.email.appPassword) document.getElementById('em-password').value = d.email.appPassword;

    // GitHub
    setBadge('sc-github-badge', d.github.configured, 'Connected');
    if (d.github.token) document.getElementById('gh-token').value = d.github.token;

    // Codex / OpenAI
    setBadge('sc-openai-badge', d.openai.configured, 'Connected');
    if (d.openai.key) document.getElementById('oa-key').value = d.openai.key;
    {
      const parts = [];
      if (d.openai.key) parts.push('API key set');
      if (d.openai.mode) parts.push(`OAuth: ${d.openai.mode}`);
      document.getElementById('sc-openai-status').textContent = parts.join(' · ');
      document.getElementById('codex-login-btn').textContent = d.openai.mode ? 'Re-authenticate' : 'Login with Codex';
    }

    // Gemini
    setBadge('sc-gemini-badge', d.gemini?.configured, 'Connected');
    if (d.gemini?.key) document.getElementById('gm-key').value = d.gemini.key;
    {
      const parts = [];
      if (d.gemini?.key) parts.push('API key set');
      if (d.gemini?.configured && !d.gemini?.key) parts.push('OAuth detected');
      document.getElementById('sc-gemini-status').textContent = parts.join(' · ');
    }

    // Custom AI providers
    renderAiCustomList(d.aiProviders || []);

    // HubSpot
    setBadge('sc-hubspot-badge', d.hubspot.configured, 'Connected');
    if (d.hubspot.token) document.getElementById('hs-token').value = d.hubspot.token;

    // Stripe
    setBadge('sc-stripe-badge', d.stripe.configured, 'Connected');
    if (d.stripe.key) document.getElementById('st-key').value = d.stripe.key;

    // Custom
    renderCustomList(d.custom);

    // About
    const vEl = document.getElementById('sc-version');
    if (vEl) vEl.textContent = document.getElementById('server-version')?.textContent || '';
    const tokEl = document.getElementById('sc-token-display');
    if (tokEl) tokEl.textContent = token.slice(0, 4) + '••••••••' + token.slice(-4);
  }

  function renderCustomList(items) {
    const el = document.getElementById('custom-list');
    if (!el) return;
    el.innerHTML = items.length ? items.map(item => `
      <div class="custom-row">
        <span class="custom-name">${esc(item.name)}</span>
        <span class="custom-val">${esc(item.masked)}</span>
        <button class="sc-btn danger custom-del" data-name="${esc(item.name)}">✕</button>
      </div>
    `).join('') : '';
    el.querySelectorAll('.custom-del').forEach(btn => {
      btn.addEventListener('click', async () => {
        await api('DELETE', `/api/settings/custom/${encodeURIComponent(btn.dataset.name)}`);
        const data = await api('GET', '/api/settings');
        if (data) renderCustomList(data.custom);
      });
    });
  }

  function renderAiCustomList(items) {
    const el = document.getElementById('ai-custom-list');
    if (!el) return;
    el.innerHTML = items.length ? items.map(item => `
      <div class="custom-row">
        <span class="custom-name">${esc(item.name)}</span>
        <span class="custom-val">${esc(item.baseUrl || '')}</span>
        <button class="sc-btn danger ai-custom-del" data-name="${esc(item.name)}">✕</button>
      </div>
    `).join('') : '';
    el.querySelectorAll('.ai-custom-del').forEach(btn => {
      btn.addEventListener('click', async () => {
        await api('DELETE', `/api/settings/ai-provider/${encodeURIComponent(btn.dataset.name)}`);
        const data = await api('GET', '/api/settings');
        if (data) renderAiCustomList(data.aiProviders || []);
      });
    });
  }

  // Claude API key save
  document.getElementById('cl-api-save').addEventListener('click', async () => {
    const res = await api('POST', '/api/settings/claude', { key: document.getElementById('cl-api-key').value });
    showMsg('cl-api-msg', res?.error || 'Saved', !!res?.error);
    if (!res?.error) {
      const data = await api('GET', '/api/settings');
      if (data) renderSettings(data);
    }
  });

  // Claude OAuth login
  let claudePollTimer = null;
  document.getElementById('claude-login-btn').addEventListener('click', async () => {
    const btn = document.getElementById('claude-login-btn');
    const urlEl = document.getElementById('claude-login-url');
    const hint = document.getElementById('claude-login-hint');
    btn.disabled = true;
    btn.textContent = 'Getting login URL…';
    urlEl.classList.add('hidden');
    hint.textContent = '';
    const res = await api('POST', '/api/settings/claude/login');
    btn.disabled = false;
    if (!res || res.error) {
      btn.textContent = 'Login with Claude.ai';
      hint.textContent = res?.error || 'Failed to start login';
      return;
    }
    btn.textContent = 'Waiting for login…';
    urlEl.href = res.url;
    urlEl.classList.remove('hidden');
    hint.textContent = 'Open the link above, log in, then return here.';

    if (claudePollTimer) clearInterval(claudePollTimer);
    claudePollTimer = setInterval(async () => {
      const status = await api('GET', '/api/settings/claude/status');
      if (status?.configured) {
        clearInterval(claudePollTimer);
        claudePollTimer = null;
        const data = await api('GET', '/api/settings');
        if (data) renderSettings(data);
        urlEl.classList.add('hidden');
        hint.textContent = '';
      }
    }, 2000);
  });

  // Codex OAuth login
  let codexPollTimer = null;
  document.getElementById('codex-login-btn').addEventListener('click', async () => {
    const btn = document.getElementById('codex-login-btn');
    const urlEl = document.getElementById('codex-login-url');
    const hint = document.getElementById('codex-login-hint');
    btn.disabled = true;
    btn.textContent = 'Getting login URL…';
    urlEl.classList.add('hidden');
    hint.textContent = '';
    const res = await api('POST', '/api/settings/codex/login');
    btn.disabled = false;
    if (!res || res.error) {
      btn.textContent = 'Login with Codex';
      hint.textContent = res?.error || 'Failed to start login';
      return;
    }
    btn.textContent = 'Waiting for login…';
    urlEl.href = res.url;
    urlEl.classList.remove('hidden');
    hint.textContent = 'Open the link above, log in, then return here.';

    if (codexPollTimer) clearInterval(codexPollTimer);
    codexPollTimer = setInterval(async () => {
      const status = await api('GET', '/api/settings/codex/status');
      if (status?.configured) {
        clearInterval(codexPollTimer);
        codexPollTimer = null;
        const data = await api('GET', '/api/settings');
        if (data) renderSettings(data);
        urlEl.classList.add('hidden');
        hint.textContent = '';
      }
    }, 2000);
  });

  // Telegram
  document.getElementById('tg-save').addEventListener('click', async () => {
    const res = await api('POST', '/api/settings/telegram', {
      botToken: document.getElementById('tg-token').value,
      chatId: document.getElementById('tg-chatid').value,
    });
    showMsg('tg-msg', res?.error || 'Saved', !!res?.error);
    if (!res?.error) setBadge('sc-telegram-badge', true, 'Connected');
  });
  document.getElementById('tg-test').addEventListener('click', async () => {
    showMsg('tg-msg', 'Sending…', false);
    const res = await api('POST', '/api/settings/telegram/test');
    showMsg('tg-msg', res?.error || res?.message || 'Sent', !!res?.error);
  });

  // Email
  document.getElementById('em-save').addEventListener('click', async () => {
    const res = await api('POST', '/api/settings/email', {
      address: document.getElementById('em-address').value,
      appPassword: document.getElementById('em-password').value,
    });
    showMsg('em-msg', res?.error || 'Saved', !!res?.error);
    if (!res?.error) setBadge('sc-email-badge', true, document.getElementById('em-address').value);
  });
  document.getElementById('em-test').addEventListener('click', async () => {
    showMsg('em-msg', 'Testing connection…', false);
    const res = await api('POST', '/api/settings/email/test');
    showMsg('em-msg', res?.error || res?.message || 'OK', !!res?.error);
  });

  // GitHub
  document.getElementById('gh-save').addEventListener('click', async () => {
    const res = await api('POST', '/api/settings/github', { token: document.getElementById('gh-token').value });
    showMsg('gh-msg', res?.error || 'Saved', !!res?.error);
    if (!res?.error) setBadge('sc-github-badge', true, 'Connected');
  });

  // OpenAI
  document.getElementById('oa-save').addEventListener('click', async () => {
    const res = await api('POST', '/api/settings/openai', { key: document.getElementById('oa-key').value });
    showMsg('oa-msg', res?.error || 'Saved', !!res?.error);
    if (!res?.error) setBadge('sc-openai-badge', true, 'Connected');
  });

  // Gemini
  document.getElementById('gm-save').addEventListener('click', async () => {
    const res = await api('POST', '/api/settings/gemini', { key: document.getElementById('gm-key').value });
    showMsg('gm-msg', res?.error || 'Saved', !!res?.error);
    if (!res?.error) setBadge('sc-gemini-badge', true, 'Connected');
  });

  // Custom AI providers
  document.getElementById('ai-custom-add').addEventListener('click', async () => {
    const name = document.getElementById('ai-custom-name').value.trim();
    const baseUrl = document.getElementById('ai-custom-baseurl').value.trim();
    const key = document.getElementById('ai-custom-key').value.trim();
    if (!name || !key) { showMsg('ai-custom-msg', 'Name and API key are required', true); return; }
    const res = await api('POST', '/api/settings/ai-provider', { name, baseUrl, key });
    if (res?.error) { showMsg('ai-custom-msg', res.error, true); return; }
    document.getElementById('ai-custom-name').value = '';
    document.getElementById('ai-custom-baseurl').value = '';
    document.getElementById('ai-custom-key').value = '';
    showMsg('ai-custom-msg', 'Saved', false);
    const data = await api('GET', '/api/settings');
    if (data) renderAiCustomList(data.aiProviders || []);
  });

  // HubSpot
  document.getElementById('hs-save').addEventListener('click', async () => {
    const res = await api('POST', '/api/settings/hubspot', { token: document.getElementById('hs-token').value });
    showMsg('hs-msg', res?.error || 'Saved', !!res?.error);
    if (!res?.error) setBadge('sc-hubspot-badge', true, 'Connected');
  });

  // Stripe
  document.getElementById('st-save').addEventListener('click', async () => {
    const res = await api('POST', '/api/settings/stripe', { key: document.getElementById('st-key').value });
    showMsg('st-msg', res?.error || 'Saved', !!res?.error);
    if (!res?.error) setBadge('sc-stripe-badge', true, 'Connected');
  });

  // Custom
  document.getElementById('custom-add').addEventListener('click', async () => {
    const name = document.getElementById('custom-name').value.trim();
    const value = document.getElementById('custom-value').value.trim();
    const res = await api('POST', '/api/settings/custom', { name, value });
    if (res?.error) { showMsg('custom-msg', res.error, true); return; }
    document.getElementById('custom-name').value = '';
    document.getElementById('custom-value').value = '';
    showMsg('custom-msg', 'Saved', false);
    const data = await api('GET', '/api/settings');
    if (data) renderCustomList(data.custom);
  });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  let installPrompt = null;
  const installBtn = document.getElementById('install-btn');
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installPrompt = e;
    installBtn.classList.remove('hidden');
  });
  installBtn.addEventListener('click', async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    const { outcome } = await installPrompt.userChoice;
    if (outcome === 'accepted') installBtn.classList.add('hidden');
    installPrompt = null;
  });
  window.addEventListener('appinstalled', () => installBtn.classList.add('hidden'));
})();
