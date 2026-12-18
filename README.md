# slack-browser-mcp

A zero-dependency, read-only [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for Slack that executes API reads inside your existing Chromium browser (Chrome or Microsoft Edge) Slack session.

## Why?

Enterprise Slack workspaces frequently detect and revoke `xoxc`/`xoxd` tokens extracted into standalone CLI tools (due to TLS/JA3 fingerprint, `User-Agent`, or `dbd` cookie mismatches), causing repeated forced sign-outs and token rotation.

By running read-only API calls inside your browser via a minimal Manifest V3 extension, requests use your browser's native TLS fingerprint, `User-Agent`, `HttpOnly` cookies, and live `xoxc-` token from `localStorage`. No Slack credentials are ever written to disk.

## Architecture

See [docs/architecture.md](docs/architecture.md) for the end-to-end flow diagram, request lifecycle, and security boundaries.

- **`server.mjs`**: Zero-dependency Node.js (`>=20`) stdio MCP server + `127.0.0.1:17389` HTTP long-poll bridge. Multiple MCP client sessions are supported automatically via `/call` forwarding.
- **`extension/`**: Minimal Manifest V3 extension for Chrome and Microsoft Edge, scoped strictly to `https://*.slack.com/*` and `http://127.0.0.1/*`.
- **Defense-in-depth read-only allowlist**: Enforced independently in `server.mjs`, `extension/background.js`, and `extension/content.js`. Write methods cannot be invoked.
- **RAM-only session cache & seamless refresh**: Once an `https://app.slack.com` tab initializes the session, `{ token, baseUrl }` is cached in `chrome.storage.session` (cleared on browser exit), allowing calls to continue even after closing the Slack tab. If auth expires, the extension refreshes automatically via background fetch (`/ssb/redirect`) and, when SSO redirect requires JS, a temporary inactive (`active: false`) tab that auto-closes once validated.
- **Localhost authentication**: All bridge endpoints require a randomly generated `X-Bridge-Token` stored at `~/.config/slack-browser-mcp/token` (`0600`) and verified with `crypto.timingSafeEqual`.

## Available Tools (Read-Only)

| Tool | Slack API Method | Description |
|------|------------------|-------------|
| `slack_auth_test` | `auth.test` | Verify active browser Slack session and workspace |
| `slack_channels_me` | `users.conversations` | List channels/DMs you are a member of |
| `slack_channels_list` | `conversations.list` | List workspace channels |
| `slack_conversations_history` | `conversations.history` | Read messages from a channel or DM by ID |
| `slack_conversations_replies` | `conversations.replies` | Read replies in a thread |
| `slack_search_messages` | `search.messages` | Search messages using Slack query syntax |
| `slack_users_info` | `users.info` | Look up user profile by user ID |
| `slack_users_lookup_email` | `users.lookupByEmail` | Look up user by email address |
| `slack_usergroups_list` | `usergroups.list` | List workspace user groups |

## Setup

### 1. Clone and run `--setup`

```bash
git clone https://github.com/zyeap-JNPR/slack-browser-mcp.git
cd slack-browser-mcp
node server.mjs --setup
```

`--setup` generates `~/.config/slack-browser-mcp/token` (`0600`), copies it to your clipboard, and prints the exact `extension/` path.

You can also auto-configure VS Code Copilot and/or Copilot CLI in the same command:

```bash
node server.mjs --setup --write=vscode       # VS Code User mcp.json
node server.mjs --setup --write=copilot-cli  # ~/.copilot/mcp-config.json
node server.mjs --setup --write=all          # Both
```

### 2. Load the unpacked browser extension

1. Open `chrome://extensions` (Chrome) or `edge://extensions` (Edge).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `extension/` directory from this repo.
4. Click the **Slack Browser MCP Bridge** extension icon, paste the bridge token, and click **Save & Connect**.
5. Open (or reload) an `https://app.slack.com` tab once to initialize the session. Keep the extension enabled in only one browser at a time.

### 3. Manual MCP client configuration (if not using `--write`)

#### VS Code Copilot

Open Command Palette -> **MCP: Open User Configuration** (or `.vscode/mcp.json` for a single workspace). Note that VS Code uses `"servers"` as the top-level key, and can run concurrently alongside Copilot CLI using the same browser extension:

```json
{
  "servers": {
    "slack": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/slack-browser-mcp/server.mjs"]
    }
  }
}
```

#### Copilot CLI (`~/.copilot/mcp-config.json`) / Claude Desktop

```json
{
  "mcpServers": {
    "slack": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/slack-browser-mcp/server.mjs"]
    }
  }
}
```

#### Claude Code / Codex CLI

```bash
# Claude Code
claude mcp add slack -- node /absolute/path/to/slack-browser-mcp/server.mjs

# Codex CLI
codex mcp add slack -- node /absolute/path/to/slack-browser-mcp/server.mjs
```

Set `SLACK_BROWSER_MCP_PORT` (and the port field in the extension popup) if you need to change the default port (`17389`). Set `SLACK_BROWSER_MCP_TIMEOUT_MS` (default `30000`, range `1000`–`300000`) to adjust the per-request timeout.

## Updating

After pulling new changes:

```bash
cd slack-browser-mcp
git pull
```

- **If `extension/` changed**: Open `chrome://extensions` or `edge://extensions` and click **Reload** on **Slack Browser MCP Bridge**. Already-open `https://app.slack.com` tabs are auto-injected on the next call (no tab reload needed).
- **If `server.mjs` changed**: Restart your MCP client (e.g. restart Copilot CLI or run **MCP: Restart Server** in VS Code). Your existing bridge token at `~/.config/slack-browser-mcp/token` is preserved.

## Troubleshooting

- **Waking a suspended extension**: Chrome/Edge may suspend Manifest V3 service workers after inactivity. Click the **Slack Browser MCP Bridge** toolbar icon to immediately wake the service worker and resume polling (clicking **Save & Connect** also forces a reconnect even if the token and port did not change).
- **Timeout diagnostics**:
  - `Timed out ... waiting for browser extension to poll`: the extension did not pick up the job (browser closed, service worker asleep, or bridge token mismatch). Click the extension icon to wake it and check its status.
  - `Extension picked up Slack request (...) but timed out`: the extension received the job, but Slack took longer than the request timeout. Reduce query size (e.g. lower `count`) or raise `SLACK_BROWSER_MCP_TIMEOUT_MS`.

## Tests

All tests run completely offline using Node's built-in test runner:

```bash
node --test server.test.mjs
```

## License

MIT
