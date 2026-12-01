import webpush from 'web-push';
import { readFileSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { readEnvFile } from './settings.js';

// Web Push (phone notifications). Each browser/device subscribes once and
// picks which sessions it wants notifications for (the 🔔 in the session header).
// Keys: ~/.secrets/agentremote-push.env — rotating them invalidates every subscription.
const __dirname = dirname(fileURLToPath(import.meta.url));
const FILE = join(__dirname, 'push.json'); // [{ endpoint, keys, sessions: [name] }]

const env = readEnvFile(join(process.env.HOME, '.secrets', 'agentremote-push.env'));
const enabled = !!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY);
if (enabled) webpush.setVapidDetails('https://agents.industryprojects.se', env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY);
else console.warn('[push] VAPID keys missing — push notifications disabled');

function load() {
  try { return JSON.parse(readFileSync(FILE, 'utf8')); } catch { return []; }
}
function persist(subs) {
  try { writeFileSync(FILE, JSON.stringify(subs, null, 2), { mode: 0o600 }); } catch {}
}

export function pushPublicKey() { return enabled ? env.VAPID_PUBLIC_KEY : null; }

// Sessions this device gets notifications for.
export function pushDeviceSessions(endpoint) {
  return load().find(s => s.endpoint === endpoint)?.sessions || [];
}

// Turn notifications for one session on/off for one device; returns its session list.
export function pushToggle(subscription, session, on) {
  const subs = load();
  let sub = subs.find(s => s.endpoint === subscription.endpoint);
  if (!sub) { sub = { endpoint: subscription.endpoint, keys: subscription.keys, sessions: [] }; subs.push(sub); }
  sub.keys = subscription.keys;
  sub.sessions = sub.sessions.filter(n => n !== session);
  if (on) sub.sessions.push(session);
  persist(subs.filter(s => s.sessions.length));
  return sub.sessions;
}

// Names of sessions at least one device wants notifications for.
export function pushedSessions() {
  return new Set(load().flatMap(s => s.sessions));
}

export async function sendPush(session, title, body) {
  if (!enabled) return;
  const subs = load();
  const payload = JSON.stringify({ title, body, session });
  let changed = false;
  await Promise.all(subs.filter(s => s.sessions.includes(session)).map(async sub => {
    try {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload, { TTL: 3600, urgency: 'high' });
    } catch (err) {
      // 404/410: the browser dropped the subscription (app uninstalled, permission revoked)
      if (err.statusCode === 404 || err.statusCode === 410) { sub.sessions = []; changed = true; }
      else console.error(`[push] ${session}: ${err.statusCode || ''} ${err.message}`);
    }
  }));
  if (changed) persist(subs.filter(s => s.sessions.length));
}
