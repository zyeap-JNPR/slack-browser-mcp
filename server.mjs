#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_PORT = Number(process.env.SLACK_BROWSER_MCP_PORT || 17389);
const REQUEST_TIMEOUT_MS = clampInt(process.env.SLACK_BROWSER_MCP_TIMEOUT_MS, 1_000, 300_000, 30_000);
const POLL_TIMEOUT_MS = 25_000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;

export const ALLOWED_METHODS = new Set([
  "auth.test",
  "users.conversations",
  "conversations.list",
  "conversations.history",
  "conversations.replies",
  "search.messages",
  "users.info",
  "users.lookupByEmail",
  "usergroups.list",
]);

export const TOOLS = [
  {
    name: "slack_auth_test",
    description: "Verify the active Slack browser tab session and workspace.",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {} },
    slackMethod: "auth.test",
    buildParams: () => ({}),
  },
  {
    name: "slack_channels_me",
    description: "List Slack channels/DMs you are a member of.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        types: { type: "string", description: "Comma-separated: public_channel,private_channel,mpim,im", default: "public_channel,private_channel" },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 100 },
        cursor: { type: "string" },
        exclude_archived: { type: "boolean", default: true },
      },
    },
    slackMethod: "users.conversations",
    buildParams: (a) => ({
      types: a.types || "public_channel,private_channel",
      limit: clampInt(a.limit, 1, 200, 100),
      exclude_archived: a.exclude_archived !== false,
      ...(a.cursor ? { cursor: String(a.cursor) } : {}),
    }),
  },
  {
    name: "slack_channels_list",
    description: "List workspace Slack channels.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        types: { type: "string", default: "public_channel,private_channel" },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 100 },
        cursor: { type: "string" },
        exclude_archived: { type: "boolean", default: true },
      },
    },
    slackMethod: "conversations.list",
    buildParams: (a) => ({
      types: a.types || "public_channel,private_channel",
      limit: clampInt(a.limit, 1, 200, 100),
      exclude_archived: a.exclude_archived !== false,
      ...(a.cursor ? { cursor: String(a.cursor) } : {}),
    }),
  },
  {
    name: "slack_conversations_history",
    description: "Fetch messages from a Slack channel or DM by channel ID (e.g. C12345678).",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["channel"],
      properties: {
        channel: { type: "string", description: "Channel or DM ID (e.g. C..., G..., D...)" },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 30 },
        oldest: { type: "string", description: "Start Unix timestamp" },
        latest: { type: "string", description: "End Unix timestamp" },
        cursor: { type: "string" },
      },
    },
    slackMethod: "conversations.history",
    buildParams: (a) => ({
      channel: requireString(a.channel, "channel"),
      limit: clampInt(a.limit, 1, 200, 30),
      ...(a.oldest ? { oldest: String(a.oldest) } : {}),
      ...(a.latest ? { latest: String(a.latest) } : {}),
      ...(a.cursor ? { cursor: String(a.cursor) } : {}),
    }),
  },
  {
    name: "slack_conversations_replies",
    description: "Fetch replies in a Slack thread by channel ID and thread_ts.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["channel", "ts"],
      properties: {
        channel: { type: "string", description: "Channel or DM ID" },
        ts: { type: "string", description: "Thread parent message timestamp (e.g. 1700000000.123456)" },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
        cursor: { type: "string" },
      },
    },
    slackMethod: "conversations.replies",
    buildParams: (a) => ({
      channel: requireString(a.channel, "channel"),
      ts: requireString(a.ts, "ts"),
      limit: clampInt(a.limit, 1, 200, 50),
      ...(a.cursor ? { cursor: String(a.cursor) } : {}),
    }),
  },
  {
    name: "slack_search_messages",
    description: "Search Slack messages using standard Slack search syntax (in:#chan, from:@user, after:YYYY-MM-DD).",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "Slack search query" },
        count: { type: "integer", minimum: 1, maximum: 100, default: 20 },
        page: { type: "integer", minimum: 1, maximum: 100, default: 1 },
        sort: { type: "string", enum: ["score", "timestamp"], default: "timestamp" },
        sort_dir: { type: "string", enum: ["asc", "desc"], default: "desc" },
      },
    },
    slackMethod: "search.messages",
    buildParams: (a) => ({
      query: requireString(a.query, "query"),
      count: clampInt(a.count, 1, 100, 20),
      page: clampInt(a.page, 1, 100, 1),
      sort: a.sort === "score" ? "score" : "timestamp",
      sort_dir: a.sort_dir === "asc" ? "asc" : "desc",
    }),
  },
  {
    name: "slack_users_info",
    description: "Get Slack user profile details by user ID (e.g. U12345678).",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["user"],
      properties: { user: { type: "string", description: "Slack user ID" } },
    },
    slackMethod: "users.info",
    buildParams: (a) => ({ user: requireString(a.user, "user") }),
  },
  {
    name: "slack_users_lookup_email",
    description: "Find a Slack user by email address.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["email"],
      properties: { email: { type: "string", description: "User email address" } },
    },
    slackMethod: "users.lookupByEmail",
    buildParams: (a) => ({ email: requireString(a.email, "email") }),
  },
  {
    name: "slack_usergroups_list",
    description: "List Slack user groups (subteams) in the workspace.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        include_users: { type: "boolean", default: false },
        include_count: { type: "boolean", default: true },
        include_disabled: { type: "boolean", default: false },
      },
    },
    slackMethod: "usergroups.list",
    buildParams: (a) => ({
      include_users: Boolean(a.include_users),
      include_count: a.include_count !== false,
      include_disabled: Boolean(a.include_disabled),
    }),
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

function requireString(val, name) {
  if (typeof val !== "string" || !val.trim()) {
    throw new Error(`Missing required string parameter: ${name}`);
  }
  return val.trim();
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export function ensureToken(tokenPath = path.join(os.homedir(), ".config", "slack-browser-mcp", "token")) {
  if (process.env.SLACK_BROWSER_MCP_TOKEN) return process.env.SLACK_BROWSER_MCP_TOKEN.trim();
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, "utf8").trim();
    if (existing.length >= 16) return existing;
  }
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(24).toString("hex");
  fs.writeFileSync(tokenPath, token + "\n", { mode: 0o600 });
  fs.chmodSync(tokenPath, 0o600);
  return token;
}

function verifyToken(expected, received) {
  if (typeof received !== "string") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(received, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

// Localhost HTTP long-poll bridge between MCP server(s) and Edge extension.
// ponytail: single-process queue in memory; add persistence only if multi-minute jobs are needed.
export function createBridge({ token, port = DEFAULT_PORT, pollTimeoutMs = POLL_TIMEOUT_MS, requestTimeoutMs = REQUEST_TIMEOUT_MS }) {
  const queue = [];
  const waiters = [];
  const pending = new Map();
  let owner = false;
  let lastPollAt = null;

  function dispatch(method, params) {
    if (!ALLOWED_METHODS.has(method)) {
      return Promise.reject(new Error(`Slack method not allowed (read-only): ${method}`));
    }
    const id = crypto.randomUUID();
    const job = { id, method, params };
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null, pickedUp: false };
      entry.timer = setTimeout(() => {
        pending.delete(id);
        const idx = queue.indexOf(job);
        if (idx >= 0) queue.splice(idx, 1);
        const sec = Math.round(requestTimeoutMs / 1000);
        reject(
          new Error(
            entry.pickedUp
              ? `Extension picked up Slack request (${method}) but timed out after ${sec}s.`
              : `Timed out after ${sec}s waiting for browser extension to poll. Is Chrome/Edge open with the extension enabled?`
          )
        );
      }, requestTimeoutMs);
      pending.set(id, entry);

      if (waiters.length > 0) {
        const w = waiters.shift();
        clearTimeout(w.timer);
        entry.pickedUp = true;
        w.res.writeHead(200, { "Content-Type": "application/json" });
        w.res.end(JSON.stringify(job));
      } else {
        queue.push(job);
      }
    });
  }

  const server = http.createServer(async (req, res) => {
    if (!verifyToken(token, req.headers["x-bridge-token"])) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }

    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          extensionConnected: waiters.length > 0,
          lastPollAt,
          pendingJobs: pending.size,
          queuedJobs: queue.length,
        })
      );
      return;
    }

    if (req.method === "GET" && req.url === "/poll") {
      lastPollAt = Date.now();
      if (queue.length > 0) {
        const job = queue.shift();
        const entry = pending.get(job.id);
        if (entry) entry.pickedUp = true;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(job));
        return;
      }
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.res === res);
        if (idx >= 0) waiters.splice(idx, 1);
        res.writeHead(204);
        res.end();
      }, pollTimeoutMs);
      const entry = { res, timer };
      waiters.push(entry);
      req.on("close", () => {
        clearTimeout(timer);
        const idx = waiters.indexOf(entry);
        if (idx >= 0) waiters.splice(idx, 1);
      });
      return;
    }

    if (req.method === "POST" && req.url === "/reply") {
      try {
        const body = await readJsonBody(req);
        const entry = pending.get(body.id);
        if (entry) {
          clearTimeout(entry.timer);
          pending.delete(body.id);
          if (body.ok) entry.resolve(body.data);
          else entry.reject(new Error(body.error || "Slack request failed in browser"));
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    // Allows secondary Copilot CLI sessions to forward calls to the primary bridge owner.
    if (req.method === "POST" && req.url === "/call") {
      try {
        const body = await readJsonBody(req);
        const data = await dispatch(body.method, body.params || {});
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, data }));
      } catch (err) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    res.writeHead(404);
    res.end();
  });

  async function start() {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        if (err.code === "EADDRINUSE") {
          owner = false;
          resolve({ owner: false, port });
        } else {
          reject(err);
        }
      };
      server.once("error", onError);
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", onError);
        owner = true;
        resolve({ owner: true, port: server.address().port });
      });
    });
  }

  async function callViaHttp(method, params) {
    const resp = await fetch(`http://127.0.0.1:${port}/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Bridge-Token": token },
      body: JSON.stringify({ method, params }),
      signal: AbortSignal.timeout(requestTimeoutMs + 2000),
    });
    const json = await resp.json();
    if (!json.ok) throw new Error(json.error || `Bridge HTTP ${resp.status}`);
    return json.data;
  }

  async function call(method, params) {
    if (owner) return dispatch(method, params);
    try {
      return await callViaHttp(method, params);
    } catch (err) {
      if (err?.cause?.code === "ECONNREFUSED" || /fetch failed|ECONNREFUSED/i.test(err.message)) {
        const res = await start();
        return res.owner ? dispatch(method, params) : callViaHttp(method, params);
      }
      throw err;
    }
  }

  function close() {
    owner = false;
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.res.end();
    }
    waiters.length = 0;
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error("Bridge closed"));
    }
    pending.clear();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return { start, dispatch, callViaHttp, call, close, server };
}

export async function handleRpc(msg, callSlack) {
  if (!msg || typeof msg !== "object") return null;
  const { id, method, params } = msg;

  // Notifications have no id and expect no response.
  if (id === undefined || id === null) return null;

  try {
    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "slack-browser-mcp", version: "0.1.0" },
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: TOOLS.map(({ name, description, annotations, inputSchema }) => ({
            name,
            description,
            annotations,
            inputSchema,
          })),
        },
      };
    }

    if (method === "tools/call") {
      const tool = TOOL_MAP.get(params?.name);
      if (!tool) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${params?.name}` },
        };
      }
      const slackParams = tool.buildParams(params?.arguments || {});
      const data = await callSlack(tool.slackMethod, slackParams);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          isError: data?.ok === false,
        },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    if (method === "tools/call") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Error: ${err.message}` }],
          isError: true,
        },
      };
    }
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: err.message },
    };
  }
}

async function main() {
  const token = ensureToken();
  const bridge = createBridge({ token, port: DEFAULT_PORT });
  const { owner, port } = await bridge.start();
  process.stderr.write(
    `[slack-browser-mcp] ${owner ? "bridge listening" : "forwarding to existing bridge"} on 127.0.0.1:${port}\n`
  );

  const callSlack = (method, params) => bridge.call(method, params);

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n");
      return;
    }
    const resp = await handleRpc(msg, callSlack);
    if (resp) process.stdout.write(JSON.stringify(resp) + "\n");
  });

  const shutdown = () => {
    bridge.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  rl.on("close", shutdown);
}

export function mergeMcpConfig(filePath, rootKey, serverEntry) {
  let data = {};
  if (fs.existsSync(filePath)) {
    data = JSON.parse(fs.readFileSync(filePath, "utf8"));
  }
  if (!data[rootKey] || typeof data[rootKey] !== "object") {
    data[rootKey] = {};
  }
  data[rootKey].slack = serverEntry;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  return filePath;
}

function copyToClipboard(text) {
  const candidates =
    process.platform === "darwin"
      ? [["pbcopy", []]]
      : process.platform === "win32"
        ? [["clip", []]]
        : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]]];
  for (const [cmd, args] of candidates) {
    const res = spawnSync(cmd, args, { input: text, stdio: ["pipe", "ignore", "ignore"] });
    if (res.status === 0) return cmd;
  }
  return null;
}

function getClientTargets(serverPath) {
  const home = os.homedir();
  const vscodePath =
    process.platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Code", "User", "mcp.json")
      : process.platform === "win32"
        ? path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Code", "User", "mcp.json")
        : path.join(home, ".config", "Code", "User", "mcp.json");
  const entry = { type: "stdio", command: "node", args: [serverPath] };
  return {
    "copilot-cli": { filePath: path.join(home, ".copilot", "mcp-config.json"), rootKey: "mcpServers", entry: { tools: ["*"], ...entry } },
    vscode: { filePath: vscodePath, rootKey: "servers", entry },
  };
}

function runSetup(argv) {
  const token = ensureToken();
  const serverPath = fileURLToPath(import.meta.url);
  const extDir = path.join(path.dirname(serverPath), "extension");
  const clipCmd = copyToClipboard(token);
  const targets = getClientTargets(serverPath);

  const writeArg = argv.find((a) => a.startsWith("--write="));
  if (writeArg) {
    const requested = writeArg.slice("--write=".length).split(",").map((s) => s.trim()).filter(Boolean);
    const keys = requested.includes("all") ? Object.keys(targets) : requested;
    for (const key of keys) {
      const t = targets[key];
      if (!t) throw new Error(`Unknown --write target "${key}". Supported: ${Object.keys(targets).join(", ")}, all`);
      mergeMcpConfig(t.filePath, t.rootKey, t.entry);
      console.log(`Updated ${key} config: ${t.filePath}`);
    }
  }

  console.log("\n=== slack-browser-mcp setup ===");
  console.log(`Bridge token: ~/.config/slack-browser-mcp/token${clipCmd ? ` (copied to clipboard via ${clipCmd})` : ""}`);
  console.log(`Extension folder: ${extDir}`);
  console.log("\n1. Open chrome://extensions or edge://extensions");
  console.log("2. Enable Developer mode -> Load unpacked -> select the extension folder above");
  console.log("3. Click the Slack Browser MCP Bridge icon -> paste token -> Save & Connect");
  console.log("4. Open or reload https://app.slack.com once\n");
  if (!writeArg) {
    console.log("Auto-configure a client (optional):");
    console.log(`  node ${JSON.stringify(serverPath)} --setup --write=vscode`);
    console.log(`  node ${JSON.stringify(serverPath)} --setup --write=copilot-cli`);
    console.log(`  node ${JSON.stringify(serverPath)} --setup --write=all\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--setup")) {
    try {
      runSetup(process.argv.slice(2));
    } catch (err) {
      process.stderr.write(`[slack-browser-mcp] setup error: ${err.message}\n`);
      process.exit(1);
    }
  } else {
    main().catch((err) => {
      process.stderr.write(`[slack-browser-mcp] fatal: ${err.message}\n`);
      process.exit(1);
    });
  }
}
