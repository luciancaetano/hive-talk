#!/usr/bin/env node
// Hive Talk monitor: prints, on stdout, every message the Claude session receives from the chat.
// Fallback for sessions without channels: run it with Claude Code's Monitor tool, with the command hive_monitor returns.
// It connects to the session's MCP server (not to the hub), so it sees exactly what the agent sees:
// messages to everyone, its channels, direct messages and mentions. No dependencies.
// Usage: node monitor.js <port> <key>
const net = require('net');
const readline = require('readline');

const [port, key] = process.argv.slice(2);
if (!+port || !key) {
  console.log('usage: node monitor.js <port> <key> (call hive_monitor for the command)');
  process.exit(2);
}

const s = net.connect(+port, '127.0.0.1', () => s.write(key + '\n'));
s.on('error', (e) => {
  console.log(`Hive Talk monitor: could not reach the session (${e.code ?? e.message}). Call hive_monitor again.`);
  process.exit(1);
});
readline.createInterface({ input: s }).on('line', (line) => {
  const { content, meta } = JSON.parse(line);
  const attrs = Object.entries(meta).map(([k, v]) => `${k}=${JSON.stringify(String(v))}`).join(' ');
  // one write per message: Monitor turns it into a single event
  process.stdout.write(`<hive-talk ${attrs}>\n${content}\n</hive-talk>\n`);
});
s.on('close', () => {
  console.log('Hive Talk monitor: the session closed the connection.');
  process.exit(1);
});
