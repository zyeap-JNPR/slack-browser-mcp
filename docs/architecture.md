# Architecture

`slack-browser-mcp` bridges any stdio Model Context Protocol (MCP) client to Slack's Web API by executing read-only requests inside your existing Chrome or Microsoft Edge browser session.

## End-to-End Flow

```mermaid
flowchart LR
    subgraph Local["Local Machine"]
        Client["MCP Client\n(Copilot CLI / Claude / Codex)"]
        Secondary["Secondary server.mjs\n(on EADDRINUSE)"]
        Primary["Primary server.mjs\nstdio MCP + 127.0.0.1:17389"]
        Token["~/.config/slack-browser-mcp/token\n(0600 shared secret)"]
    end

    subgraph Browser["Chrome / Microsoft Edge (MV3 Extension)"]
        BG["extension/background.js\nMV3 Service Worker\n• 25s GET /poll + 30s chrome.alarms\n• RAM-only chrome.storage.session"]
        CS["extension/content.js\napp.slack.com tab\nreads localStorage.localConfig_v2"]
        Cookies["Browser Cookie Jar\n(HttpOnly d, dbd, etc.)"]
    end

    Slack["https://<workspace>.slack.com\n/api/<read-only-method>"]

    Client <-->|"JSON-RPC (stdio)"| Primary
    Secondary -->|"POST /call\nX-Bridge-Token"| Primary
    Token -.->|"timingSafeEqual auth"| Primary
    BG -->|"GET /poll (25s)\nX-Bridge-Token"| Primary
    BG -->|"POST /reply\n(JSON result only)"| Primary
    BG <-->|"chrome.tabs.sendMessage\n(get xoxc- & baseUrl)"| CS
    BG -->|"POST FormData\ncredentials: include"| Slack
    Cookies -.->|"native TLS, UA & cookies"| Slack
```

### Plain-Text Diagram

```text
┌──────────────────┐  JSON-RPC (stdio)   ┌───────────────────────────────┐
│   MCP Client     │ ◄─────────────────► │  server.mjs (Node, zero deps) │
│ (Copilot/Claude) │                     │  127.0.0.1:17389 HTTP bridge  │
└──────────────────┘                     └──────────────┬────────────────┘
                                                        │
                     GET /poll (25s long-poll)          │  POST /reply
                     X-Bridge-Token (timingSafeEqual)   │  (JSON result)
                                                        ▼
                                         ┌───────────────────────────────┐
                                         │  extension/background.js      │
                                         │  (Chrome/Edge MV3 worker)     │
                                         │  • chrome.alarms 30s keepalive│
                                         │  • RAM-only storage.session   │
                                         └──────┬────────────────┬───────┘
                                                │                │
                         chrome.tabs.sendMessage│                │ fetch() w/ credentials:"include"
                         (get xoxc- & baseUrl)  │                │ (native TLS, UA, d/dbd cookies)
                                                ▼                ▼
                                         ┌──────────────┐  ┌─────────────────────────┐
                                         │ content.js   │  │ https://<ws>.slack.com  │
                                         │ app.slack.com│  │ /api/<read-only-method> │
                                         │ localStorage │  └─────────────────────────┘
                                         └──────────────┘
```

## Request Lifecycle

1. **MCP Client -> `server.mjs`**: The MCP client sends a JSON-RPC `tools/call` request over `stdin` (for example, `slack_conversations_history`). `server.mjs` validates tool arguments and verifies the mapped Slack API method is in `ALLOWED_METHODS`.
2. **Multi-Session Forwarding**: The first `server.mjs` process binds `127.0.0.1:17389`. Additional concurrent MCP client sessions detect `EADDRINUSE` and forward their requests to `POST http://127.0.0.1:17389/call` using the same `X-Bridge-Token`.
3. **Long-Poll Dispatch**: `extension/background.js` maintains an open `GET /poll` request (25s server timeout, kept awake by `chrome.alarms` every 30s to satisfy MV3 service worker idle limits). When a job arrives, `server.mjs` returns `{ id, method, params }`.
4. **In-Browser Execution**:
   - **Slack tab open**: `background.js` messages `extension/content.js` on the active `https://app.slack.com` tab. `content.js` reads the workspace `url` and live `xoxc-` token from `localStorage.localConfig_v2`. If in-tab `fetch()` fails due to cross-origin CORS to `https://<workspace>.slack.com/api/...`, `content.js` hands `{ baseUrl, token }` back to `background.js` over internal browser IPC. `background.js` caches `{ baseUrl, token }` in RAM-only `chrome.storage.session` and executes the `POST` `FormData` request with `credentials: "include"` (bypassing CORS via MV3 `host_permissions` while preserving the browser's real TLS fingerprint, `User-Agent`, and `HttpOnly` cookies).
   - **Slack tab closed, discarded, or stale**: If no `app.slack.com` tab is open, the tab is discarded/sleeping, or messaging/injection fails or times out, `background.js` falls back to its RAM-only `chrome.storage.session` cache (workspace-matched by `teamId`). On cache miss or `invalid_auth`/`not_authed`/`token_revoked`, it first tries a tab-free background HTML refresh (including `https://<workspace>.slack.com/ssb/redirect`) using the browser's `HttpOnly` cookies and non-secret workspace hints (`lastTeamId` / `lastWorkspaceUrl` in `chrome.storage.local`). If that fails (e.g., enterprise SSO redirect requiring page JS), it opens a single deduplicated inactive background tab (`active: false`) in an existing normal browser window, validates the refreshed session with `auth.test`, caches it in RAM-only `chrome.storage.session`, and closes the temporary tab automatically. If the IdP requires interactive sign-in/MFA, the tab is left open and reused on subsequent calls instead of spawning duplicates.
5. **Response**: `background.js` posts `{ id, ok, data }` (or `{ id, ok: false, error }`) to `POST /reply`. The `xoxc-` token is never included in the reply. `server.mjs` resolves the pending call and writes the JSON-RPC result to `stdout`.

## Security Boundaries

| Boundary | Control |
|----------|---------|
| **No Slack tokens on disk** | `xoxc-` stays inside browser memory (`localStorage` / `chrome.storage.session`); cookies (`d`, `dbd`, etc.) stay in the browser's cookie jar and are never read or exported. |
| **Localhost bridge auth** | Bound strictly to `127.0.0.1`. All endpoints (`/health`, `/poll`, `/reply`, `/call`) require `X-Bridge-Token` matching `~/.config/slack-browser-mcp/token` (`0600`) via `crypto.timingSafeEqual`. |
| **3-layer read-only allowlist** | `ALLOWED_METHODS` is enforced independently in `server.mjs`, `extension/background.js`, and `extension/content.js`. Any non-allowlisted or write method is rejected at every layer. |
| **Scoped browser permissions** | `extension/manifest.json` grants access only to `https://app.slack.com/*`, `https://*.slack.com/*`, and `http://127.0.0.1/*` with `storage`, `tabs`, `alarms`, and `scripting`. |
| **Zero runtime dependencies** | Uses only Node.js built-ins and standard Chromium MV3 APIs, minimizing supply-chain surface. |

## Why HTTP Long-Poll Instead of WebSocket?

- Zero `npm` dependencies and no custom WebSocket framing/handshake code to maintain.
- Naturally aligns with MV3 service worker lifecycle constraints (25s poll window + 30s `chrome.alarms` keepalive).
- Simple, stateless retry behavior when the MCP server restarts.
