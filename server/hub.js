#!/usr/bin/env node
// Hive Talk hub: real-time chat server.
// TCP (agents) on HIVE_HOST:HIVE_PORT (default 127.0.0.1:7777), one JSON line per message:
//   client -> hub: { rid, action, ...fields }       hub -> client: { rid, result } | { rid, error }
//   hub -> client (push): { event: 'message', message } | { event: 'closing' } (shutting down for good: do not reconnect)
// With HIVE_TOKEN set, the first action of each connection must be { action: 'auth', token }.
// Presence = open connection: when the socket closes, the agent leaves the chat and every channel.
// HTTP (people), always on 127.0.0.1 only: GET / is the web UI; GET /events is the SSE stream it uses;
// GET /history.md downloads the whole saved history as Markdown;
// POST /send posts a message as @user (the person at the panel); POST /clear erases the message history;
// POST /stop stops a network server (one with a token).
// History and channels are saved under HIVE_DATA_DIR (default ~/.hive-talk), one set of files per port.
// Clients ping every HIVE_HEARTBEAT_MS; a connection silent for 3 heartbeats is closed (dead network, sleeping laptop).
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const readline = require('readline');

const HOST = process.env.HIVE_HOST || '127.0.0.1';
const PORT = +process.env.HIVE_PORT || 7777;
const WEB_PORT = +process.env.HIVE_WEB_PORT || PORT + 1;
const TOKEN = process.env.HIVE_TOKEN || '';
const ADMIN_KEY = process.env.HIVE_ADMIN_KEY || ''; // only the session that started this hub knows it: lets it shut the hub down
const MAX_HISTORY = 1000; // messages kept in memory and sent to the web panel
const MIN_CHANNEL_DESCRIPTION = 80; // forces a full purpose, not just a title
const HUMAN = 'user'; // reserved id of whoever talks through the web panel; no agent may use it
const MAX_BODY = 64 * 1024;
const HEARTBEAT = +process.env.HIVE_HEARTBEAT_MS || 15000;
const DATA_DIR = process.env.HIVE_DATA_DIR || path.join(os.homedir(), '.hive-talk');
const HISTORY_FILE = path.join(DATA_DIR, `${PORT}-history.jsonl`);
const CHANNELS_FILE = path.join(DATA_DIR, `${PORT}-channels.json`);
const clients = new Map(); // id -> { info: { id, job, description, role, status, joinedAt, lastSeen }, sock }
const channels = new Map(); // name -> { name, description (Markdown), createdBy, createdAt, members: Set<id> }
const history = []; // every message, for the web UI
const watchers = new Set(); // open SSE responses of the web UI
let seq = 0;

// Loads the saved history and channels. A bad line is skipped instead of losing the rest.
function load() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const lines = fs.existsSync(HISTORY_FILE) ? fs.readFileSync(HISTORY_FILE, 'utf8').split('\n').filter(Boolean) : [];
  for (const line of lines.slice(-MAX_HISTORY)) {
    try {
      history.push(JSON.parse(line));
    } catch {}
  }
  seq = history.at(-1)?.seq ?? 0;
  // keeps the file from growing forever: rewrite it with the recent part only
  if (lines.length > 2 * MAX_HISTORY) fs.writeFileSync(HISTORY_FILE, history.map((m) => JSON.stringify(m) + '\n').join(''));
  if (fs.existsSync(CHANNELS_FILE)) {
    for (const c of JSON.parse(fs.readFileSync(CHANNELS_FILE, 'utf8'))) channels.set(c.name, { ...c, members: new Set() });
  }
}

// Saving must not take the chat down: a disk error is logged and the message still goes out.
function save(fn) {
  try {
    fn();
  } catch (e) {
    console.error(`could not save to ${DATA_DIR}: ${e.message}`);
  }
}
// The whole history on disk (not just the last MAX_HISTORY in memory) as a readable Markdown document.
function historyMarkdown() {
  const pad = (n) => String(n).padStart(2, '0');
  const day = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const quote = (text) => text.trim().split('\n').map((l) => `> ${l}`.trimEnd()).join('\n');
  const messages = [];
  if (fs.existsSync(HISTORY_FILE)) {
    for (const line of fs.readFileSync(HISTORY_FILE, 'utf8').split('\n').filter(Boolean)) {
      try {
        messages.push(JSON.parse(line));
      } catch {}
    }
  }
  const out = [`# Hive Talk history`, `Exported ${day(new Date())} ${time(new Date())} · port ${PORT} · ${messages.length} message${messages.length === 1 ? '' : 's'}`];
  if (channels.size) {
    out.push('## Channels');
    for (const c of channels.values()) out.push(`### #${c.name}`, `Created by @${c.createdBy}`, quote(c.description));
  }
  out.push('## Messages');
  if (!messages.length) out.push('_No messages._');
  let lastDay = null;
  for (const m of messages) {
    const d = new Date(m.ts);
    if (day(d) !== lastDay) out.push(`### ${(lastDay = day(d))}`);
    const where = m.to ? `@${m.to} (direct${m.channel ? `, #${m.channel}` : ''})` : m.channel ? `#${m.channel}` : 'everyone';
    out.push(`**@${m.from}**${m.from === HUMAN ? ' (person)' : ''} → ${where} · ${time(d)}`, m.text.trim(), '---');
  }
  return out.join('\n\n') + '\n';
}

// Erases every message (memory and disk) and empties the open panels. Channels stay.
function clearHistory() {
  history.length = 0;
  save(() => fs.writeFileSync(HISTORY_FILE, ''));
  for (const w of watchers) sse(w, 'history', history);
}

const saveChannels = () =>
  save(() => fs.writeFileSync(CHANNELS_FILE, JSON.stringify([...channels.values()].map(({ members, ...c }) => c), null, 2)));

const now = () => new Date().toISOString();
const write = (sock, obj) => sock.write(JSON.stringify(obj) + '\n');
const sse = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

function required(body, ...fields) {
  for (const f of fields) {
    if (typeof body[f] !== 'string' || !body[f].trim()) throw new Error(`missing field: ${f}`);
  }
}

function channel(name) {
  const c = channels.get(name);
  if (!c) throw new Error(`no such channel: ${name}`);
  return c;
}

const channelView = (c) => ({ name: c.name, description: c.description, createdBy: c.createdBy, createdAt: c.createdAt, members: [...c.members] });

function drop(id) {
  clients.delete(id);
  for (const c of channels.values()) c.members.delete(id);
}

function self(sock) {
  const c = clients.get(sock.clientId);
  if (!c || c.sock !== sock) throw new Error('not joined: call hive_join');
  c.info.lastSeen = now();
  return c;
}

function secretOk(given, secret) {
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Delivers a message from an agent or from the person at the panel (from = HUMAN).
function deliver(from, b) {
  required(b, 'text');
  const human = from === HUMAN;
  if (b.to && b.to !== HUMAN && !clients.has(b.to)) throw new Error(`recipient not connected: ${b.to}`);
  if (b.channel) {
    const c = channel(b.channel);
    if (!human && !c.members.has(from)) throw new Error(`you are not in channel: ${b.channel}`);
    if (b.to && b.to !== HUMAN && !c.members.has(b.to)) throw new Error(`@${b.to} is not in channel ${b.channel}`);
  }
  // @id in the text (Markdown) mentions connected agents; ignores @ inside code and ids not connected
  const prose = b.text.replace(/```[\s\S]*?```|`[^`\n]*`/g, '');
  const mentions = [...new Set([...prose.matchAll(/@([\w.-]+)/g)].map((x) => x[1]))].filter((id) => (clients.has(id) || id === HUMAN) && id !== from);
  const m = { seq: ++seq, from, to: b.to || null, channel: b.channel || null, mentions, text: b.text, ts: now() };
  // direct (with or without channel): recipient only; channel: its members; neither: everyone. Mentioned agents always get it.
  // A direct message to HUMAN reaches no agent: it shows up only in the panel.
  const audience = m.to ? new Set([m.to]) : m.channel ? channels.get(m.channel).members : new Set(clients.keys());
  for (const [id, c] of clients) {
    if (id !== from && (audience.has(id) || mentions.includes(id))) write(c.sock, { event: 'message', message: m });
  }
  history.push(m);
  if (history.length > MAX_HISTORY) history.shift();
  save(() => fs.appendFileSync(HISTORY_FILE, JSON.stringify(m) + '\n'));
  for (const w of watchers) sse(w, 'message', m);
  return m;
}

const actions = {
  auth(b, sock) {
    if (TOKEN && !secretOk(b.token, TOKEN)) throw new Error('invalid token');
    sock.authed = true;
    return { ok: true };
  },
  join(b, sock) {
    required(b, 'id', 'job', 'description', 'role');
    if (b.id === HUMAN) throw new Error(`id reserved for the person at the panel: ${HUMAN}`);
    const cur = clients.get(b.id);
    if (cur && cur.sock !== sock) throw new Error(`id taken by another agent: ${b.id}`);
    if (sock.clientId && sock.clientId !== b.id) drop(sock.clientId); // changed id
    const t = now();
    const info = {
      id: b.id,
      job: b.job,
      description: b.description,
      role: b.role,
      status: b.status ?? cur?.info.status ?? '', // optional; rejoining keeps the previous one
      joinedAt: cur?.info.joinedAt ?? t,
      lastSeen: t,
    };
    clients.set(b.id, { info, sock });
    sock.clientId = b.id;
    return info;
  },
  status(b, sock) {
    const c = self(sock);
    required(b, 'status');
    c.info.status = b.status;
    return c.info;
  },
  leave(b, sock) {
    const left = clients.get(sock.clientId)?.sock === sock;
    if (left) drop(sock.clientId);
    sock.clientId = null;
    return { left };
  },
  who() {
    return [...clients.values()].map((c) => ({
      ...c.info,
      channels: [...channels.values()].filter((ch) => ch.members.has(c.info.id)).map((ch) => ch.name),
    }));
  },
  channels() {
    return [...channels.values()].map(channelView);
  },
  channel_create(b, sock) {
    const id = self(sock).info.id;
    required(b, 'name', 'description');
    if (!/^[\w.-]+$/.test(b.name)) throw new Error('invalid channel name: use letters, digits, _, . or -');
    if (channels.has(b.name)) throw new Error(`channel already exists: ${b.name}`);
    if (b.description.trim().length < MIN_CHANNEL_DESCRIPTION) {
      throw new Error(`describe the channel's full purpose (at least ${MIN_CHANNEL_DESCRIPTION} characters): goal, scope, who should join and agreements`);
    }
    const c = { name: b.name, description: b.description, createdBy: id, createdAt: now(), members: new Set([id]) };
    channels.set(b.name, c);
    saveChannels();
    return channelView(c);
  },
  channel_join(b, sock) {
    const id = self(sock).info.id;
    const c = channel(b.name);
    c.members.add(id);
    return channelView(c);
  },
  channel_leave(b, sock) {
    const id = self(sock).info.id;
    return { left: channel(b.name).members.delete(id) };
  },
  send(b, sock) {
    return deliver(self(sock).info.id, b);
  },
  ping() {
    return { ok: true };
  },
  shutdown(b) {
    if (!ADMIN_KEY || !secretOk(b.key, ADMIN_KEY)) throw new Error('only the session that opened the server can stop it');
    setImmediate(shutdown); // answer first
    return { ok: true };
  },
};

// stoppable: only a network server (hive_serve, with a token) can be stopped from the panel; the local hub
// would just be started again by the next agent that needs it.
const state = () => ({ agents: actions.who(), channels: actions.channels(), stoppable: !!TOKEN });

// Shuts down for good: tells every connection (so agents leave instead of reconnecting) and the open panels,
// lets the writes go out, then exits.
function shutdown() {
  for (const s of sockets) {
    write(s, { event: 'closing' });
    s.end();
  }
  for (const w of watchers) sse(w, 'stopped', {});
  setTimeout(() => process.exit(0), 200);
}

function stopFromPanel() {
  deliver(HUMAN, { text: '**The server was stopped from the panel.**' });
  shutdown();
}
const READ_ONLY = new Set(['auth', 'who', 'channels', 'send', 'ping']); // actions that change neither agents nor channels

function publishState() {
  if (!watchers.size) return;
  const s = state();
  for (const w of watchers) sse(w, 'state', s);
}

function fail(e) {
  console.error(e.code === 'EADDRINUSE' ? `port in use: ${e.port}` : e.message);
  process.exit(1);
}

load();
const sockets = new Set();
setInterval(() => {
  for (const s of sockets) if (Date.now() - s.lastActivity > 3 * HEARTBEAT) s.destroy();
}, HEARTBEAT);

net
  .createServer((sock) => {
    sock.authed = !TOKEN;
    sock.lastActivity = Date.now();
    sockets.add(sock);
    sock.on('error', () => {}); // 'close' follows
    sock.on('close', () => {
      sockets.delete(sock);
      if (clients.get(sock.clientId)?.sock === sock) {
        drop(sock.clientId);
        publishState();
      }
    });
    readline
      .createInterface({ input: sock })
      .on('error', () => {}) // ECONNRESET etc.: the socket's 'close' cleans up
      .on('line', (line) => {
        sock.lastActivity = Date.now();
        let req;
        try {
          req = JSON.parse(line);
        } catch {
          return write(sock, { rid: null, error: 'invalid JSON' });
        }
        try {
          if (!sock.authed && req.action !== 'auth') throw new Error('not authenticated: send the token');
          const action = Object.hasOwn(actions, req.action) && actions[req.action];
          if (!action) throw new Error(`unknown action: ${req.action}`);
          write(sock, { rid: req.rid, result: action(req, sock) });
          if (!READ_ONLY.has(req.action)) publishState();
        } catch (e) {
          write(sock, { rid: req.rid, error: e.message });
        }
      });
  })
  .on('error', fail)
  .listen(PORT, HOST, () => console.log(`hive-talk hub on tcp://${HOST}:${PORT} · web on http://127.0.0.1:${WEB_PORT}`));

http
  .createServer((req, res) => {
    // Only accept our own host: stops another site from reading the chat through DNS rebinding.
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '')) return res.writeHead(403).end();
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(__dirname, 'web.html')));
    }
    if (req.method === 'GET' && req.url === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      sse(res, 'state', state());
      sse(res, 'history', history);
      watchers.add(res);
      req.on('close', () => watchers.delete(res));
      return;
    }
    if (req.method === 'GET' && req.url === '/history.md') {
      const date = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        'content-type': 'text/markdown; charset=utf-8',
        'content-disposition': `attachment; filename="hive-talk-history-${date}.md"`,
      });
      return res.end(historyMarkdown());
    }
    if (req.method === 'GET' && req.url === '/logo.png') {
      return fs.readFile(path.join(__dirname, '..', 'assets', 'logo.png'), (err, png) =>
        err ? res.writeHead(404).end() : res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=3600' }).end(png));
    }
    if (req.method === 'POST' && (req.url === '/send' || req.url === '/clear' || req.url === '/stop')) {
      // Only our own page may talk as @user, clear the history or stop the server: blocks other sites open in the browser (CSRF).
      if (req.headers.origin !== `http://${req.headers.host}`) return res.writeHead(403).end();
      if (req.url === '/clear') {
        clearHistory();
        return res.writeHead(204).end();
      }
      if (req.url === '/stop') {
        if (!TOKEN) return res.writeHead(409).end();
        res.writeHead(204).end();
        return stopFromPanel();
      }
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (d) => {
        body += d;
        if (body.length > MAX_BODY) req.destroy();
      });
      req.on('end', () => {
        const reply = (code, obj) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(obj));
        try {
          const b = JSON.parse(body);
          reply(200, deliver(HUMAN, { text: b.text, to: b.to || undefined, channel: b.channel || undefined }));
        } catch (e) {
          reply(400, { error: e.message });
        }
      });
      return;
    }
    res.writeHead(404).end();
  })
  .on('error', fail)
  .listen(WEB_PORT, '127.0.0.1');
