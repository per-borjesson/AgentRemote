import { existsSync, readdirSync, statSync, fstatSync, openSync, readSync, closeSync } from 'fs';
import { join } from 'path';

function projectDir(workdir) {
  if (!workdir) return null;
  const key = workdir.replace(/[/_]/g, '-');
  const dir = join(process.env.HOME, '.claude', 'projects', key);
  return existsSync(dir) ? dir : null;
}

function activeJsonl(projectPath) {
  try {
    return readdirSync(projectPath)
      .filter(f => f.endsWith('.jsonl'))
      .map(f => ({ f, mt: statSync(join(projectPath, f)).mtimeMs }))
      .sort((a, b) => b.mt - a.mt)
      .map(x => join(projectPath, x.f))[0] || null;
  } catch { return null; }
}

// Pasted text arrives wrapped as <pasted_content id="…">…</pasted_content id="…">
// (the user's own words included) — unwrap it so the '<' filter below doesn't
// mistake it for an internal command injection.
function unwrapPaste(text) {
  return text.replace(/<\/?pasted_content\b[^>]*>/g, '').trim();
}

// Transcripts grow to hundreds of MB, and a full parse takes seconds (blocking
// the server). So each file is parsed once and kept in memory; later calls only
// read the bytes appended since. If the file was replaced (new inode), shrank,
// or the bytes just before our offset changed (rewritten in place), start over.
const cache = new Map(); // file → parse state
const CHUNK = 8 * 1024 * 1024;

function newState() {
  return {
    offset: 0,             // bytes consumed (up to the last complete line)
    ino: null,
    tail: null,            // last bytes before offset, to detect in-place rewrites
    msgMap: new Map(),     // msg id → accumulated state
    order: [],             // first-appearance order of IDs
    userCount: 0,
    lastRole: null,
    lastStopReason: null,
    result: null,          // cached { conv, status } for the current offset
  };
}

function buildConv(workdir) {
  const dir = projectDir(workdir);
  if (!dir) return null;
  const file = activeJsonl(dir);
  if (!file) return null;

  let size, ino;
  try { ({ size, ino } = statSync(file)); } catch { return null; }
  const now = Date.now();
  for (const [f, c] of cache) if (now - c.usedAt > 3600000) cache.delete(f); // unused for 1h
  let st = cache.get(file);
  if (!st || size < st.offset || ino !== st.ino) { st = newState(); st.ino = ino; cache.set(file, st); }
  st.usedAt = now;
  if (st.result && size === st.offset) return st.result;

  let fd;
  try { fd = openSync(file, 'r'); } catch { return null; }
  try {
    if (st.tail && !tailMatches(fd, st)) { const ino0 = st.ino; st = newState(); st.ino = ino0; st.usedAt = now; cache.set(file, st); }
    const buf = Buffer.alloc(CHUNK);
    let carry = Buffer.alloc(0);
    let pos = st.offset;
    while (pos < size) {
      const n = readSync(fd, buf, 0, Math.min(CHUNK, size - pos), pos);
      if (n <= 0) break;
      pos += n;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      const lastNl = data.lastIndexOf(10);
      if (lastNl === -1) { carry = Buffer.from(data); continue; }
      // '\n' never occurs inside a multi-byte UTF-8 sequence, so splitting bytes is safe
      for (const line of data.subarray(0, lastNl).toString('utf8').split('\n')) parseLine(st, line);
      carry = Buffer.from(data.subarray(lastNl + 1));
      st.offset = pos - carry.length;
    }
    st.tail = readTail(fd, st.offset);
  } finally { closeSync(fd); }

  st.result = summarize(st);
  return st.result;
}

const TAIL = 256;
function readTail(fd, offset) {
  const len = Math.min(TAIL, offset);
  const b = Buffer.alloc(len);
  readSync(fd, b, 0, len, offset - len);
  return b;
}
function tailMatches(fd, st) {
  try { return readTail(fd, st.offset).equals(st.tail); } catch { return false; }
}

function parseLine(st, line) {
  if (!line.trim()) return;
  let entry;
  try { entry = JSON.parse(line); } catch { return; }
  // Messages typed while Claude is busy are queued and stored as a
  // queued_command attachment, never as a user entry.
  if (entry.type === 'attachment' && entry.isSidechain !== true) {
    const a = entry.attachment;
    if (a?.type === 'queued_command' && a.commandMode === 'prompt' && typeof a.prompt === 'string'
        && (a.origin?.kind ?? 'human') === 'human') {
      const text = unwrapPaste(a.prompt);
      if (text && !text.startsWith('<')) {
        const uid = `u${st.userCount++}`;
        st.msgMap.set(uid, { role: 'user', text, ts: entry.timestamp || a.timestamp || null });
        st.order.push(uid);
        st.lastRole = 'user';
        st.lastStopReason = null;
      }
    }
    return;
  }

  const msg = entry.message;
  if (!msg) return;

  if (entry.type === 'user') {
    let text = '';
    if (typeof msg.content === 'string') {
      text = msg.content.trim();
    } else if (Array.isArray(msg.content)) {
      const textBlocks = msg.content.filter(c => c.type === 'text' && c.text?.trim());
      if (!textBlocks.length) return; // skip tool_result-only entries
      text = textBlocks.map(c => c.text).join('').trim();
    }
    text = unwrapPaste(text);
    if (!text || text.startsWith('<')) return; // skip internal command/caveat injections
    if (text.startsWith('This session is being continued from a previous conversation')) return;
    if (text.startsWith('Base directory for this skill:')) return; // skip skill injection blocks
    if (text.startsWith('Approach this as the design lead')) return;
    const uid = `u${st.userCount++}`;
    st.msgMap.set(uid, { role: 'user', text, ts: entry.timestamp || msg.timestamp || null });
    st.order.push(uid);
    st.lastRole = 'user';
    st.lastStopReason = null;
  }

  if (entry.type === 'assistant' && entry.isSidechain === false) {
    const id = msg.id;
    if (!id) return;
    if (!st.msgMap.has(id)) {
      st.order.push(id);
      st.msgMap.set(id, { role: 'assistant', text: '', tools: [], stop_reason: null, ts: entry.timestamp || null });
    }
    const m = st.msgMap.get(id);
    m.stop_reason = msg.stop_reason;
    if (entry.timestamp) m.ts = entry.timestamp;
    for (const block of (msg.content || [])) {
      if (block.type === 'text' && block.text) m.text = block.text;
      if (block.type === 'tool_use' && block.name && !m.tools.find(t => t.id === block.id)) {
        m.tools.push({ id: block.id, name: block.name });
      }
    }
    st.lastRole = 'assistant';
    st.lastStopReason = msg.stop_reason;
  }
}

function summarize(st) {
  const conv = [];
  const seen = new Set();
  for (const id of st.order) {
    if (seen.has(id)) continue;
    seen.add(id);
    const m = st.msgMap.get(id);
    if (m.role === 'user' && m.text) {
      conv.push({ role: 'user', text: m.text, ts: m.ts });
    } else if (m.role === 'assistant' && m.text) {
      conv.push({ role: 'assistant', text: m.text, ts: m.ts, stop_reason: m.stop_reason, tools: m.tools });
    }
  }

  let status = 'idle';
  if (st.lastRole === 'user') status = 'thinking';
  else if (st.lastRole === 'assistant') {
    if (st.lastStopReason === 'end_turn') status = 'waiting';
    else if (st.lastStopReason === 'tool_use') status = 'working';
    else status = 'thinking';
  }

  return { conv, status };
}

// Cheap change check: path + mtime of the active transcript (null if none).
export function jsonlStamp(workdir) {
  const dir = projectDir(workdir);
  const file = dir && activeJsonl(dir);
  if (!file) return null;
  try { return `${file}:${statSync(file).mtimeMs}`; } catch { return null; }
}

// Returns the most recent `tail` messages plus pagination metadata.
export function readJsonlConversation(workdir, { tail = 20 } = {}) {
  const result = buildConv(workdir);
  if (!result) return null;
  const { conv, status } = result;
  const total = conv.length;
  const hasMore = total > tail;
  return { conv: hasMore ? conv.slice(-tail) : conv, total, hasMore, status };
}

// Returns up to `limit` messages ending at index `before` (exclusive).
export function readJsonlHistory(workdir, { before, limit = 50 } = {}) {
  const result = buildConv(workdir);
  if (!result) return null;
  const { conv } = result;
  const end = Math.min(Math.max(before, 0), conv.length);
  const start = Math.max(0, end - limit);
  return { conv: conv.slice(start, end), hasMore: start > 0 };
}

// Grid preview: the latest assistant text + status, from the last bytes of the
// transcript only (no full parse, nothing kept in memory). The window doubles
// up to 4 MB when the tail is all tool calls.
export function readJsonlPreview(workdir) {
  const dir = projectDir(workdir);
  const file = dir && activeJsonl(dir);
  if (!file) return null;
  let fd;
  try { fd = openSync(file, 'r'); } catch { return null; }
  try {
    const size = fstatSync(fd).size;
    let status = null;
    for (let win = 256 * 1024; ; win *= 4) {
      const start = Math.max(0, size - win);
      const buf = Buffer.alloc(size - start);
      readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString('utf8').split('\n');
      if (start > 0) lines.shift(); // partial first line
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].trim()) continue;
        const st = newState();
        parseLine(st, lines[i]);
        if (!st.lastRole) continue;
        const m = st.msgMap.get(st.order[0]);
        if (!status) status = summarize(st).status;
        if (m.role === 'user') return { text: '', user: m.text, ts: m.ts, status };
        if (m.text) return { text: m.text, ts: m.ts, status };
      }
      if (start === 0 || win >= 4 * 1024 * 1024) return { text: '', ts: null, status: status || 'idle' };
    }
  } catch { return null; } finally { closeSync(fd); }
}
