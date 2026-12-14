// Smoke test: starts a hub and MCP clients, and has them talk to each other in real time.
// Run: node test/smoke.js
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const assert = require('assert');
const readline = require('readline');

const BASE = 20000 + Math.floor(Math.random() * 20000);
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-talk-test-'));
// short heartbeat so silent connections are dropped within the test
const env = { ...process.env, HIVE_PORT: String(BASE), HIVE_DATA_DIR: DATA, HIVE_HEARTBEAT_MS: '300' };
const server = (file, extra = {}) => spawn(process.execPath, [path.join(__dirname, '..', 'server', file)], { env: { ...env, ...extra } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ready = (p) => new Promise((r) => p.stdout.once('data', r));
async function until(check, what) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}
// Reads the web panel's event stream until it contains the text.
async function sseUntil(url, text) {
  const reader = (await fetch(`${url}/events`)).body.getReader();
  let feed = '';
  while (!feed.includes(text)) feed += new TextDecoder().decode((await reader.read()).value);
  reader.cancel();
  return feed;
}
const LONG = '## Purpose\n\nAgree on the contract of the orders API.\n\n## Who joins\n\nbackend, frontend and QA agents working on orders.';

function mcpClient() {
  const p = server('mcp.js');
  const pending = new Map();
  const pushed = []; // notifications/claude/channel received (except system notices)
  const system = []; // system notices (real-time check, lost connection, reconnected)
  let id = 0;
  readline.createInterface({ input: p.stdout }).on('line', (l) => {
    const m = JSON.parse(l);
    if (m.method === 'notifications/claude/channel') {
      if (m.params.meta.kind !== 'system') pushed.push(m.params);
      else system.push(m.params.content);
    } else pending.get(m.id)(m);
  });
  const rpc = (method, params) =>
    new Promise((resolve) => {
      pending.set(++id, resolve);
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const raw = async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;
  const call = async (name, args = {}) => {
    const r = await raw(name, args);
    assert(!r.isError, `${name}: ${r.content[0].text}`);
    const text = r.content[0].text;
    return /^[[{]/.test(text) ? JSON.parse(text) : text; // hive_read and hive_serve return Markdown
  };
  // Waits for the messages pushed in real time and consumes them.
  const take = async (n) => {
    for (let i = 0; i < 50 && pushed.length < n; i++) await sleep(20);
    assert.equal(pushed.length, n, `expected ${n} push(es), got ${pushed.length}`);
    return pushed.splice(0);
  };
  return { p, rpc, raw, call, take, pushed, system };
}

(async () => {
  const hub = server('hub.js');
  await ready(hub);
  const a = mcpClient();
  const b = mcpClient();
  const c = mcpClient();
  const d = mcpClient();
  const e = mcpClient();
  const f = mcpClient();
  let servedPid, hub2;
  const procs = []; // monitor.js processes
  try {
    const init = (await a.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } })).result;
    assert.deepEqual(init.capabilities.experimental, { 'claude/channel': {} });
    assert.equal((await a.rpc('tools/list')).result.tools.length, 14);

    assert((await a.raw('hive_send', { text: 'hi' })).isError); // before join
    const noJob = await b.raw('hive_join', { id: 'b', description: 'B', role: 'frontend' });
    assert(noJob.isError && noJob.content[0].text.includes('job'));

    // join, optional status, unique id, real-time notice
    await a.call('hive_join', { id: 'a', job: 'build the API', description: 'agent A', role: 'backend', status: 'starting the API' });
    assert.equal((await b.call('hive_join', { id: 'b', job: 'build the UI', description: 'agent B', role: 'frontend' })).status, '');
    await c.call('hive_join', { id: 'c', job: 'test', description: 'agent C', role: 'qa' });
    assert.match(a.system[0], /real-time delivery is on/);
    assert((await c.raw('hive_join', { id: 'a', job: 'x', description: 'x', role: 'x' })).isError); // id 'a' already taken
    await b.call('hive_status', { status: 'waiting for the API' });
    assert.deepEqual((await a.call('hive_who')).map((x) => [x.id, x.job, x.status]), [
      ['a', 'build the API', 'starting the API'],
      ['b', 'build the UI', 'waiting for the API'],
      ['c', 'test', ''],
    ]);

    // to everyone and direct: arrive in real time, without calling anything
    await a.call('hive_send', { text: 'API ready' });
    await a.call('hive_send', { text: 'just for B', to: 'b' });
    const pb = await b.take(2);
    assert.deepEqual(pb.map((x) => [x.meta.from, x.meta.kind]), [['a', 'broadcast'], ['a', 'direct']]);
    assert.match(pb[0].content, /^\*\*@a\*\* · to everyone · #1 [^\n]*\n\nAPI ready$/);
    assert.equal((await c.take(1))[0].meta.kind, 'broadcast');
    assert.equal(a.pushed.length, 0); // does not get its own
    assert.match(await b.call('hive_read'), /API ready[\s\S]*just for B/); // fallback without channels
    assert.equal(await b.call('hive_read'), 'No new messages.');

    // mentions: @c gets a's direct message to b; @x (absent) and @b inside code are ignored
    const text = '## Review\n\n@c @x review `@b` this:\n\n```js\n@b\n```';
    assert.deepEqual((await a.call('hive_send', { text, to: 'b' })).mentions, ['c']);
    assert.equal((await c.take(1))[0].meta.kind, 'mention');
    assert.equal((await b.take(1))[0].meta.kind, 'direct');

    // channels: full description required, several channels at once, only members receive
    const short = await a.raw('hive_channel_create', { name: 'api', description: 'API' });
    assert(short.isError && short.content[0].text.includes('full purpose'));
    assert.deepEqual((await a.call('hive_channel_create', { name: 'api', description: LONG })).members, ['a']);
    assert((await b.raw('hive_channel_create', { name: 'api', description: LONG })).isError); // already exists
    await a.call('hive_channel_create', { name: 'tests', description: LONG.replace('contract of the orders API', 'test plan') });
    await b.call('hive_channel_join', { name: 'api' });
    await c.call('hive_channel_join', { name: 'tests' });
    await b.call('hive_channel_join', { name: 'tests' }); // b in two channels
    assert.deepEqual((await c.call('hive_channels')).map((x) => [x.name, x.members]), [
      ['api', ['a', 'b']],
      ['tests', ['a', 'c', 'b']],
    ]);
    assert.deepEqual((await a.call('hive_who')).find((x) => x.id === 'b').channels, ['api', 'tests']);

    await a.call('hive_send', { channel: 'api', text: 'contract v1' });
    const pr = (await b.take(1))[0];
    assert.deepEqual(pr.meta, { from: 'a', kind: 'channel', seq: '4', channel: 'api' });
    assert.match(pr.content, /in #api/);
    await sleep(100);
    assert.equal(c.pushed.length, 0); // c is not in channel api

    // direct within a channel: recipient only, and the recipient must be in the channel
    await a.call('hive_send', { channel: 'tests', to: 'c', text: 'run the e2e?' });
    const pc = (await c.take(1))[0];
    assert.deepEqual([pc.meta.kind, pc.meta.channel], ['direct', 'tests']);
    assert.match(pc.content, /direct to you in #tests/);
    await sleep(100);
    assert.equal(b.pushed.length, 0); // b is in tests but does not see the direct message
    assert((await a.raw('hive_send', { channel: 'api', to: 'c', text: 'x' })).isError); // c is not in api

    await a.call('hive_send', { channel: 'api', text: '@c take a look' }); // a mention reaches outside the channel
    assert.equal((await c.take(1))[0].meta.kind, 'mention');
    b.pushed.splice(0);
    assert((await c.raw('hive_send', { channel: 'api', text: 'x' })).isError); // not a member
    await b.call('hive_channel_leave', { name: 'api' });
    await a.call('hive_send', { channel: 'api', text: 'anyone?' });
    await sleep(100);
    assert.equal(b.pushed.length, 0);

    // web UI: page, history and live state, and blocking an unknown Host
    const web = `http://127.0.0.1:${BASE + 1}`;
    assert.match(await (await fetch(web)).text(), /Hive Talk/);
    const reader = (await fetch(`${web}/events`)).body.getReader();
    let feed = '';
    while (!feed.includes('event: history')) feed += new TextDecoder().decode((await reader.read()).value);
    assert.match(feed, /"name":"api"/);
    assert.match(feed, /run the e2e\?/); // the user also sees direct messages
    await a.call('hive_send', { text: 'live now' });
    while (!feed.includes('live now')) feed += new TextDecoder().decode((await reader.read()).value);
    reader.cancel();
    const status = await new Promise((r) => require('http').get(web, { headers: { host: 'evil.example' }, agent: false }, (res) => (res.resume(), r(res.statusCode))));
    assert.equal(status, 403);
    await sleep(100);
    for (const x of [a, b, c]) x.pushed.splice(0);

    // the person at the panel talks to the agents as @user; another site (unknown Origin) is blocked
    const post = (body, origin = web) =>
      fetch(`${web}/send`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) });
    assert.equal((await post({ text: 'x' }, 'http://evil.example')).status, 403);
    assert.equal((await post({ text: '' })).status, 400);
    assert.equal((await post({ text: 'hi', to: 'nobody' })).status, 400);
    assert.equal((await (await post({ text: 'good morning, team' })).json()).from, 'user');
    const ph = (await b.take(1))[0];
    assert.deepEqual([ph.meta.from, ph.meta.kind, ph.meta.human], ['user', 'broadcast', 'true']);
    assert.match(ph.content, /a person, from the server panel/);
    await c.take(1);
    await a.take(1);
    await post({ text: 'just for you', to: 'c' });
    assert.equal((await c.take(1))[0].meta.kind, 'direct');
    await post({ text: 'in the channel', channel: 'api' }); // the person need not be a member
    assert.equal((await a.take(1))[0].meta.channel, 'api');
    assert.equal((await c.call('hive_send', { text: 'done', to: 'user' })).to, 'user'); // private reply to the person
    assert((await c.raw('hive_join', { id: 'user', job: 'x', description: 'x', role: 'x' })).isError); // reserved id
    assert.deepEqual((await a.call('hive_send', { text: '@user can you check this?' })).mentions, ['user']); // alerts the panel
    await b.take(1);
    await c.take(1);
    await sleep(100);
    for (const x of [a, b, c]) assert.equal(x.pushed.length, 0);

    // monitor (fallback without channels): prints what the agent receives; what arrives with no monitor waits for the next one
    const [, script, mPort, mKey] = (await a.call('hive_monitor')).match(/node "([^"]+)" (\d+) ([0-9a-f]{32})/);
    const monitor = (key = mKey) => {
      const p = spawn(process.execPath, [script, mPort, key]);
      p.out = '';
      p.stdout.on('data', (dt) => (p.out += dt));
      procs.push(p);
      return p;
    };
    const m1 = monitor();
    await until(() => m1.out.includes('monitor connected'), 'the monitor to connect');
    await until(() => m1.out.includes('good morning, team'), 'the backlog a never read with hive_read');
    await b.call('hive_send', { text: 'for the monitor', to: 'a' });
    await until(() => m1.out.includes('for the monitor'), 'the monitor to print the message');
    assert.match(m1.out, /<hive-talk from="b" kind="direct" seq="\d+">\n\*\*@b\*\* · direct to you · [^\n]*\n\nfor the monitor\n<\/hive-talk>\n$/);
    await a.take(1); // the channel push still happens
    m1.kill();
    await sleep(200);
    await b.call('hive_send', { text: 'while re-arming', to: 'a' });
    await a.take(1);
    const m2 = monitor();
    await until(() => m2.out.includes('while re-arming'), 'the kept message on the new monitor');
    assert.equal(await a.call('hive_read'), 'No new messages.'); // the monitor took them: no second copy
    const wrongKey = monitor('bad');
    await new Promise((r) => wrongKey.on('exit', r));
    assert.match(wrongKey.out, /wrong monitor key/);
    m2.kill();

    // dropped connection = left the chat and its channels
    c.p.kill();
    await sleep(200);
    assert.deepEqual((await a.call('hive_who')).map((x) => x.id), ['a', 'b']);
    assert.deepEqual((await a.call('hive_channels')).find((x) => x.name === 'tests').members, ['a', 'b']);
    await b.call('hive_leave');
    assert.deepEqual((await a.call('hive_who')).map((x) => x.id), ['a']);

    // network server: d opens it with a token; e connects by IP; wrong token and unauthenticated connections are refused
    const servedPort = BASE + 10;
    await d.call('hive_join', { id: 'd', job: 'coordinate', description: 'agent D', role: 'lead' });
    const served = await d.call('hive_serve', { port: servedPort });
    servedPid = +served.match(/end process (\d+)/)[1];
    const [, servedToken] = served.match(new RegExp(`^/hive-talk:hive-talk connect \\S+:${servedPort} ([0-9a-f]{32})$`, 'm')); // command ready to paste
    assert.deepEqual((await d.call('hive_who')).map((x) => x.id), ['d']); // d rejoined on the new server
    assert((await d.raw('hive_serve', { port: servedPort })).content[0].text.includes('port in use'));

    const bad = await e.raw('hive_connect', { server: `127.0.0.1:${servedPort}`, token: 'wrong' });
    assert(bad.isError && bad.content[0].text.includes('invalid token'));
    const ok = await e.call('hive_connect', { server: `127.0.0.1:${servedPort}`, token: servedToken });
    assert.deepEqual(ok.agents.map((x) => x.id), ['d']);
    await e.call('hive_join', { id: 'e', job: 'review', description: 'agent E', role: 'review' });
    await d.call('hive_send', { text: 'welcome, @e' });
    assert.equal((await e.take(1))[0].meta.kind, 'mention');

    // a wrong address (here the web port, which speaks HTTP) fails cleanly and keeps e on its server
    const notHive = await e.raw('hive_connect', { server: `127.0.0.1:${BASE + 1}`, token: 'x' });
    assert(notHive.isError && notHive.content[0].text.includes('not a Hive Talk server'), notHive.content[0].text);
    assert((await d.raw('hive_connect', { server: `127.0.0.1:${servedPort}`, token: 'wrong' })).isError);
    assert.deepEqual((await d.call('hive_who')).map((x) => x.id).sort(), ['d', 'e']); // d is still on its server
    assert((await e.raw('hive_stop')).isError); // only the session that opened the server can stop it

    // a silent connection (no ping) is dropped after 3 heartbeats
    await new Promise((resolve) => net.connect(servedPort, '127.0.0.1').on('close', resolve));

    // server restart: history and channels come back from disk, agents reconnect and rejoin their channels
    await d.call('hive_channel_create', { name: 'ops', description: LONG });
    await e.call('hive_channel_join', { name: 'ops' });
    process.kill(servedPid);
    await until(() => e.system.some((x) => x.includes('lost the connection')), 'lost connection notice');
    hub2 = server('hub.js', { HIVE_HOST: '127.0.0.1', HIVE_PORT: String(servedPort), HIVE_WEB_PORT: String(servedPort + 1), HIVE_TOKEN: servedToken });
    await ready(hub2);
    await until(() => e.system.some((x) => x.includes('reconnected')), 'reconnection');
    await until(async () => (await e.call('hive_who')).length === 2, 'd to reconnect too');
    assert.deepEqual((await e.call('hive_who')).find((x) => x.id === 'e').channels, ['ops']);
    assert.match(await sseUntil(`http://127.0.0.1:${servedPort + 1}`, 'event: history'), /welcome, @e/);
    e.pushed.splice(0);

    // hive_stop: warns everyone, stops the server process and leaves the chat; the others leave too instead of reconnecting
    const stopPort = BASE + 20;
    const served2 = await d.call('hive_serve', { port: stopPort });
    const pid2 = +served2.match(/end process (\d+)/)[1];
    await f.call('hive_connect', { server: `127.0.0.1:${stopPort}`, token: served2.match(/([0-9a-f]{32})$/m)[1] });
    await f.call('hive_join', { id: 'f', job: 'watch', description: 'agent F', role: 'qa' });
    assert.match(await d.call('hive_stop'), /server stopped/);
    await until(() => { try { process.kill(pid2, 0); return false; } catch { return true; } }, 'the server process to exit');
    assert((await d.raw('hive_send', { text: 'x' })).isError); // left the chat
    assert.match((await f.take(1))[0].content, /shutting down/);
    await until(() => f.system.some((x) => x.includes('was shut down')), 'the shutdown notice');
    await sleep(300);
    assert(!f.system.some((x) => x.includes('lost the connection'))); // no reconnect attempts
    assert((await f.raw('hive_send', { text: 'x' })).isError); // f left the chat too

    // the local hub also keeps its history on disk
    const historyFile = path.join(DATA, `${BASE}-history.jsonl`);
    assert.match(fs.readFileSync(historyFile, 'utf8'), /API ready/);

    // download: the whole history as Markdown, with channels, dates, senders and recipients
    const dl = await fetch(`${web}/history.md`);
    assert.match(dl.headers.get('content-disposition'), /attachment; filename="hive-talk-history-\d{4}-\d{2}-\d{2}\.md"/);
    const mdDoc = await dl.text();
    assert.match(mdDoc, /^# Hive Talk history\n/);
    assert.match(mdDoc, /### #api\n\nCreated by @a\n\n> ## Purpose/);
    assert.match(mdDoc, /\*\*@a\*\* → everyone · \d\d:\d\d\n\nAPI ready/);
    assert.match(mdDoc, /\*\*@a\*\* → @c \(direct, #tests\) · \d\d:\d\d\n\nrun the e2e\?/);
    assert.match(mdDoc, /\*\*@user\*\* \(person\) → everyone/);

    // clearing the history from the panel: only our own page, and it empties memory, disk and open panels
    assert.equal((await fetch(`${web}/clear`, { method: 'POST', headers: { origin: 'http://evil.example' } })).status, 403);
    assert.equal((await fetch(`${web}/clear`, { method: 'POST', headers: { origin: web } })).status, 204);
    assert.equal(fs.readFileSync(historyFile, 'utf8'), '');
    assert.match(await sseUntil(web, 'event: history'), /event: history\ndata: \[\]/);
    assert.deepEqual((await a.call('hive_channels')).map((x) => x.name), ['api', 'tests']); // channels stay

    const noAuth = await new Promise((resolve) => {
      const s = net.connect(servedPort, '127.0.0.1', () => s.write('{"rid":1,"action":"who"}\n'));
      s.once('data', (dt) => (s.destroy(), resolve(JSON.parse(dt))));
    });
    assert.equal(noAuth.error, 'not authenticated: send the token');

    // only the session that opened a server knows its admin key: another agent cannot shut it down
    const notAdmin = await new Promise((resolve) => {
      const s = net.connect(servedPort, '127.0.0.1', () =>
        s.write(`{"rid":1,"action":"auth","token":"${servedToken}"}\n{"rid":2,"action":"shutdown","key":"x"}\n`));
      readline.createInterface({ input: s }).on('line', (l) => JSON.parse(l).rid === 2 && (s.destroy(), resolve(JSON.parse(l))));
    });
    assert.match(notAdmin.error, /only the session that opened the server/);

    // stop from the panel: network server only, our own page only; warns the agents, then the process exits
    const web2 = `http://127.0.0.1:${servedPort + 1}`;
    const stop = (url, origin) => fetch(`${url}/stop`, { method: 'POST', headers: { origin } });
    assert.match(await sseUntil(web2, 'event: history'), /"stoppable":true/);
    assert.equal((await stop(web, web)).status, 409); // the local hub: the next agent would just start it again
    assert.equal((await stop(web2, 'http://evil.example')).status, 403);
    const hub2Exit = new Promise((r) => hub2.once('exit', r));
    assert.equal((await stop(web2, web2)).status, 204);
    assert.match((await e.take(1))[0].content, /stopped from the panel/);
    await hub2Exit;
    const lost = e.system.filter((x) => x.includes('lost the connection')).length; // one, from the restart above
    await until(() => e.system.some((x) => x.includes('was shut down')), 'the shutdown notice');
    await sleep(300);
    assert.equal(e.system.filter((x) => x.includes('lost the connection')).length, lost); // no reconnect attempts

    console.log('ok');
  } finally {
    for (const x of [a, b, c, d, e, f, ...procs.map((p) => ({ p }))]) x.p.kill();
    hub.kill();
    hub2?.kill();
    try {
      process.kill(servedPid); // already stopped unless the test failed before the restart
    } catch {}
    fs.rmSync(DATA, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
