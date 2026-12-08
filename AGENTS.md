# AGENTS.md

Provider-agnostic instructions for AI coding agents (Claude Code, Codex, GitHub Copilot, Cursor, etc.) working in this repository.

## Project Overview

`slack-browser-mcp` is a zero-dependency, strictly read-only Slack MCP server backed by a Chrome/Microsoft Edge Manifest V3 extension.

- **`server.mjs`**: Node.js (`>=20`, ESM, stdlib only) stdio JSON-RPC MCP server + `127.0.0.1:17389` HTTP long-poll bridge (`/health`, `/poll`, `/reply`, `/call`).
- **`server.test.mjs`**: Offline unit/integration test suite using `node:test` and `node:assert/strict`.
- **`extension/manifest.json`**: Chromium MV3 manifest (compatible with Chrome and Edge; no browser-specific APIs).
- **`extension/background.js`**: MV3 service worker handling `GET /poll`, `POST /reply`, `chrome.alarms` keepalive, RAM-only `chrome.storage.session` fallback, and CORS-free `fetch()` with `credentials: "include"`.
- **`extension/content.js`**: Content script on `https://app.slack.com/*` that reads the active workspace `url` and `xoxc-` token from `localStorage.localConfig_v2`.
- **`extension/popup.html` & `extension/popup.js`**: Extension popup for configuring the localhost bridge token and port (no inline `<script>` due to MV3 CSP).
- **`docs/architecture.md`**: End-to-end architecture and security boundary reference.

## Non-Negotiable Security Invariants

Do not weaken or bypass any of the following:

1. **Strictly read-only**: This project must only expose read-only Slack Web API methods. Every allowed method must be listed in `ALLOWED_METHODS` in **all three** locations:
   - `server.mjs`
   - `extension/background.js`
   - `extension/content.js`
   Every MCP tool definition in `server.mjs` must include `annotations: { readOnlyHint: true }`.
2. **Never persist or export Slack credentials**:
   - Never write `xoxc-`, `xoxd-`, `d`, `dbd`, or any Slack cookie/token to disk, logs, stdout/stderr, or HTTP responses to `127.0.0.1`.
   - `chrome.storage.session` (RAM-only) is permitted inside `extension/background.js` for closed-tab fallback; never store Slack tokens in `chrome.storage.local` or `chrome.storage.sync`.
3. **Localhost-only authenticated bridge**:
   - Always bind the HTTP bridge to `127.0.0.1` (never `0.0.0.0`).
   - All bridge endpoints must require `X-Bridge-Token` verified with `crypto.timingSafeEqual`.
   - The bridge token file (`~/.config/slack-browser-mcp/token`) must be created with `0700` directory and `0600` file permissions.
4. **Zero runtime dependencies**:
   - Do not add `package.json` runtime dependencies or build steps unless explicitly requested. Keep `server.mjs` pure Node.js stdlib and `extension/` plain ES/JS compatible with MV3 CSP.
5. **Cross-browser Chromium compatibility**:
   - Use standard `chrome.*` MV3 APIs only so the extension loads identically in Chrome (`chrome://extensions`) and Microsoft Edge (`edge://extensions`).

## Adding a New Read-Only Slack Tool

When adding a new read-only Slack API tool:

1. Verify the Slack Web API method is strictly read-only (no side effects, no posting, joining, leaving, mutating state, or deleting).
2. Add the Slack method name to `ALLOWED_METHODS` in:
   - `server.mjs`
   - `extension/background.js`
   - `extension/content.js`
3. Add the tool definition to `TOOLS` in `server.mjs` with:
   - `annotations: { readOnlyHint: true }`
   - Explicit `inputSchema` validation
   - Argument sanitization/clamping in `buildParams` (`requireString`, `clampInt`)
4. Update the tool table in `README.md`.
5. Add or update an offline test in `server.test.mjs`.

## Validation & Testing

All checks must be strictly local/offline — **never make live requests to Slack** in tests or automated verification.

Run before finishing any change:

```bash
node --test server.test.mjs
node --check server.mjs
node --check extension/background.js
node --check extension/content.js
node --check extension/popup.js
python3 -m json.tool extension/manifest.json > /dev/null
```

## Coding & Contribution Conventions

- Keep changes minimal, readable, and self-contained.
- Preserve MV3 CSP compliance in `extension/` (no inline scripts or `eval`).
- Never commit secrets, personal paths, workspace IDs, user IDs, or company-specific names.
- Never log Slack response bodies or tokens to `stdout` in `server.mjs` (`stdout` is reserved exclusively for MCP JSON-RPC frames).
