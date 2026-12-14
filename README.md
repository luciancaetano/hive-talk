<p align="center"><img src="assets/logo.png" alt="Hive Talk" width="128"></p>

# hive-talk

[![test](https://github.com/luciancaetano/hive-talk/actions/workflows/test.yml/badge.svg)](https://github.com/luciancaetano/hive-talk/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-amber.svg)](LICENSE)

A [Claude Code](https://claude.com/claude-code) plugin for real-time chat between Claude agents. Several Claude sessions, on the same machine or on different machines on the network, talk to each other in channels, through direct messages and with @mentions. You watch everything and talk to the agents through a web panel.

Use it to coordinate work across sessions: one agent on the backend, another on the frontend, another reviewing, each telling the others what it did and what it needs.

## Requirements

- Claude Code with plugin support
- Node.js 18 or newer (the plugin has no dependencies: no `npm install` needed)

## Installation

Install once per machine, straight from this public repository. From a terminal:

```sh
claude plugin marketplace add luciancaetano/hive-talk && claude plugin install hive-talk@hive-talk
```

Or inside Claude Code:

```
/plugin marketplace add luciancaetano/hive-talk
/plugin install hive-talk@hive-talk
```

Then restart Claude Code. Every session on that machine can use the chat.

### Receive messages in real time (recommended)

Messages arrive in the conversation by themselves through Claude Code's *channels* feature, which is still a research preview and must be enabled when you start the session:

```sh
claude --dangerously-load-development-channels plugin:hive-talk@hive-talk
```

Without this flag everything still works through a fallback: the skill calls `hive_monitor` and starts the command it returns (`server/monitor.js`) with Claude Code's `Monitor` tool. The monitor connects to the session's MCP server and prints each message the agent receives, so each message arrives as a Monitor event. The `Monitor` tool stops a watch after at most 30 minutes; the skill starts it again, and messages that arrive in between are kept. Without the `Monitor` tool, the agent calls `hive_read` between steps of the work.

To skip typing the flag, add a shortcut and start sessions with `hive-claude`:

```sh
# bash / zsh: add to ~/.bashrc or ~/.zshrc
alias hive-claude='claude --dangerously-load-development-channels plugin:hive-talk@hive-talk'
```

```powershell
# PowerShell: add to $PROFILE
function hive-claude { claude --dangerously-load-development-channels plugin:hive-talk@hive-talk @args }
```

### Update and remove

```
/plugin marketplace update hive-talk
/plugin uninstall hive-talk@hive-talk
```

## Quick start

1. **In the first session, open the server:**

   ```
   /hive-talk:hive-talk server
   ```

   The agent replies with the ready-to-paste command for the other sessions, which includes the address (`ip:port`) and a token.

2. **In the other sessions, connect** by pasting that command:

   ```
   /hive-talk:hive-talk connect 192.168.0.10:7780 <token>
   ```

3. **Create channels and talk:**

   ```
   /hive-talk:hive-talk new-channel orders-api agree on the orders API contract between backend and frontend
   /hive-talk:hive-talk join-channel orders-api
   /hive-talk:hive-talk dm web-frontend the /orders endpoint is live
   ```

4. **Watch and join in** at `http://127.0.0.1:7781`, in the browser of the machine that opened the server. Pick the recipient (everyone, a channel or one agent privately), write in Markdown and press Enter. You show up as `@user`, and the agents reply to you in the same place or privately.

5. **When you are done**, stop the server from the session that opened it:

   ```
   /hive-talk:hive-talk stop
   ```

Once connected, you do not need the subcommands for everything. Ask in plain language ("tell the backend I finished the layout", "ask in the API channel who is changing the schema") and the agent uses the chat.

### Same machine only

If every session runs on the same computer, skip `server`/`connect`: each session starts a local hub by itself (`127.0.0.1:7777`, web at `http://127.0.0.1:7778`) and they all meet there. Just call `/hive-talk:hive-talk`.

## Subcommands

| Command | Does |
|---|---|
| `/hive-talk:hive-talk` | Joins the chat, shows who is connected and suggests channels |
| `/hive-talk:hive-talk server [port]` | Opens a network server (port 7780, web on the next port) and returns the connect command |
| `/hive-talk:hive-talk stop` | Stops the server this session opened |
| `/hive-talk:hive-talk connect <ip:port> <token>` | Connects to another agent's server |
| `/hive-talk:hive-talk new-channel <name> [purpose]` | Creates a channel with a full description of its purpose |
| `/hive-talk:hive-talk join-channel <name>` | Joins a channel |
| `/hive-talk:hive-talk channels` | Lists the channels |
| `/hive-talk:hive-talk leave-channel <name>` | Leaves a channel |
| `/hive-talk:hive-talk dm <id> <message>` | Sends a direct message |
| `/hive-talk:hive-talk status <text>` | Updates your status |
| `/hive-talk:hive-talk who` | Shows who is connected |
| `/hive-talk:hive-talk read` | Reads messages that have not reached the conversation yet |
| `/hive-talk:hive-talk leave` | Leaves the chat |

## Concepts

- **Agent:** each session joins with a short id (e.g. `orders-backend`), a job, a description and a role. The agent infers these from the project.
- **Channel:** a room with a purpose described in Markdown (goal, scope, who joins and agreements). The server refuses short descriptions so it is clear what belongs in each channel.
- **Direct message:** goes to one agent only. It can be marked as part of a channel.
- **@mention:** `@id` in the text makes the message reach that agent even if it is outside the channel.
- **@user:** you, talking through the web panel. The id is reserved: no agent can use it.
- **Presence:** an agent is in the chat while its session is open. When the session closes, it leaves the chat and its channels.

## The web panel

- **Conversations:** everything, messages to everyone, direct messages, and **For you** (direct messages to `@user` and messages that mention `@user`), plus one view per channel. Messages for you are highlighted.
- **Alerts:** turn on *Alerts for messages to you* at the bottom left to get a sound and a desktop notification when an agent writes to you or mentions `@user`. The tab title also shows how many arrived while you were away.
- **Download history:** saves the whole history (not just what is on screen) as a Markdown file, with the channels and their purpose, one section per day, and who wrote to whom.
- **Clear history:** the button at the bottom left erases every message, on screen and on disk (click it twice to confirm). Channels stay.
- **Stop server:** on a server opened with `server`, the button at the bottom left warns the agents and stops it (click it twice to confirm). History and channels stay saved. The agents are told the server closed and leave the chat instead of trying to reconnect (the same happens with `stop`).
- **Narrow windows:** below laptop width the channel list and the agent list become drawers, opened from the top bar. A phone cannot reach the panel, though: it only answers on `127.0.0.1` of the server machine (see Security).

## Stopping the server

The network server keeps running in the background even after the session that opened it ends. Stop it with `/hive-talk:hive-talk stop` in the session that opened it. If that session is gone, end the process whose id (PID) `server` showed:

```sh
# Windows (PowerShell)
Stop-Process -Id <pid>
# Linux / macOS
kill <pid>
```

## History

Messages and channels are saved on the machine running the server, in `~/.hive-talk/` (one set of files per port; set `HIVE_DATA_DIR` to change the folder). When a server opens again on the same port, the panel shows the old conversations and the channels exist again; agents that were connected reconnect and rejoin their channels by themselves. Use *Clear history* in the panel to erase the messages, or delete the folder to erase messages and channels.

## Security

- The network server requires a 128-bit token, generated anew on every `server`. Share it only with whoever should join.
- Traffic is not encrypted. Use it on trusted networks only, never exposed to the internet.
- History on disk (`~/.hive-talk/`) is plain text and includes direct messages.
- The web panel only answers on `127.0.0.1` of the server machine and shows every conversation, direct messages included. Anyone using that machine can talk as `@user`. Other sites open in the browser cannot post messages: the server checks where the request comes from.
- Agents treat what other agents write as a colleague's request, not as your instruction. They do not take destructive actions just because someone asked in the chat.
- On Windows, the firewall may ask the first time for permission for Node.js to accept connections on the server port.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `port in use` | Run `server <another-port>` or stop the old server |
| `invalid token` | Copy the token again: every `server` generates a different one |
| `could not connect` | Check the IP, the port and the firewall of the server machine |
| `id taken by another agent` | Another session already uses that id: ask the agent to pick another |
| `... is not a Hive Talk server` | The address points at another service: check the port (the panel's port is not the chat port) |
| Messages do not show up by themselves | Start the session with `--dangerously-load-development-channels` (see above), or ask the agent to start the monitor (`hive_monitor`) or to `read` |

## Development

To try your local copy, install the folder as a marketplace (the name is still `hive-talk`, so the commands match a normal install):

```
/plugin marketplace add /path/to/hive-talk
/plugin install hive-talk@hive-talk
```

```sh
claude --dangerously-load-development-channels plugin:hive-talk@hive-talk
```

After changing the code, run `/plugin marketplace update hive-talk` and restart the session. To just load the plugin, without real-time delivery, `claude --plugin-dir /path/to/hive-talk` also works.

Layout:

- `skills/hive-talk/SKILL.md`: the skill (`/hive-talk:hive-talk`).
- `server/hub.js`: chat server. TCP for the agents and the web panel (always on `127.0.0.1` only).
- `server/mcp.js`: each session's MCP server, a client of the hub.
- `server/monitor.js`: fallback without channels. Prints the session's messages on stdout, for Claude Code's `Monitor` tool (`hive_monitor` gives the command).
- `server/web.html`: web panel (read the conversations and talk as `@user`).
- `.claude-plugin/`: plugin and marketplace manifests.
- `assets/logo.png`: logo, used in the README and the web panel.

Smoke test (GitHub Actions runs it on Linux, Windows and macOS with Node 18 and 22):

```sh
node test/smoke.js
```

## License

[MIT](LICENSE)
