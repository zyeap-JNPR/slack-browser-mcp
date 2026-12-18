import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { createBridge, handleRpc, mergeMcpConfig, TOOLS } from "./server.mjs";

test("MCP initialize and tools/list expose read-only tools", async () => {
  const init = await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, async () => ({}));
  assert.equal(init.result.serverInfo.name, "slack-browser-mcp");

  const list = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, async () => ({}));
  assert.equal(list.result.tools.length, TOOLS.length);
  for (const t of list.result.tools) {
    assert.equal(t.annotations.readOnlyHint, true, `${t.name} must be readOnlyHint`);
  }
});

test("tools/call validates required args and formats response", async () => {
  const bad = await handleRpc(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "slack_conversations_history", arguments: {} } },
    async () => ({})
  );
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /Missing required string parameter: channel/);

  let seen;
  const ok = await handleRpc(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "slack_search_messages", arguments: { query: "test", count: 500 } },
    },
    async (method, params) => {
      seen = { method, params };
      return { ok: true, messages: { matches: [] } };
    }
  );
  assert.equal(seen.method, "search.messages");
  assert.equal(seen.params.count, 100); // clamped to max
  assert.equal(ok.result.isError, false);
});

test("bridge enforces auth, blocks write methods, and completes poll/reply + /call", async () => {
  const token = "0123456789abcdef0123456789abcdef";
  const bridge = createBridge({ token, port: 0, pollTimeoutMs: 2000, requestTimeoutMs: 5000 });
  const { owner, port } = await bridge.start();
  assert.equal(owner, true);

  try {
    // Unauthorized request rejected
    const unauth = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { "X-Bridge-Token": "wrong" },
    });
    assert.equal(unauth.status, 401);

    // Non-allowlisted write method rejected
    await assert.rejects(
      () => bridge.dispatch("chat.postMessage", { channel: "C1", text: "hi" }),
      /not allowed/
    );

    // Simulate extension polling while a secondary client invokes /call
    const pollPromise = fetch(`http://127.0.0.1:${port}/poll`, {
      headers: { "X-Bridge-Token": token },
    });

    const secondary = createBridge({ token, port, requestTimeoutMs: 5000 });
    const callPromise = secondary.callViaHttp("auth.test", {});

    const pollResp = await pollPromise;
    assert.equal(pollResp.status, 200);
    const job = await pollResp.json();
    assert.equal(job.method, "auth.test");

    const replyResp = await fetch(`http://127.0.0.1:${port}/reply`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Bridge-Token": token },
      body: JSON.stringify({ id: job.id, ok: true, data: { ok: true, team: "LocalMock" } }),
    });
    assert.equal(replyResp.status, 200);

    const result = await callPromise;
    assert.equal(result.team, "LocalMock");
  } finally {
    await bridge.close();
  }
});

test("bridge drops timed-out jobs from queue and promotes secondary on primary exit", async () => {
  const token = "0123456789abcdef0123456789abcdef";
  const primary = createBridge({ token, port: 0, pollTimeoutMs: 150, requestTimeoutMs: 80 });
  const { owner, port } = await primary.start();
  assert.equal(owner, true);

  let secondary;
  try {
    // Timed-out job must not remain queued for a later poller
    await assert.rejects(() => primary.dispatch("auth.test", {}), /Timed out/);
    const pollAfterTimeout = await fetch(`http://127.0.0.1:${port}/poll`, {
      headers: { "X-Bridge-Token": token },
    });
    assert.equal(pollAfterTimeout.status, 204);

    // Secondary starts as follower, then takes over when primary closes
    secondary = createBridge({ token, port, pollTimeoutMs: 1000, requestTimeoutMs: 3000 });
    const secStart = await secondary.start();
    assert.equal(secStart.owner, false);

    await primary.close();

    const callPromise = secondary.call("auth.test", {});
    // Poll until secondary has taken over the port and queued the job
    let pollResp;
    for (let i = 0; i < 20; i++) {
      try {
        pollResp = await fetch(`http://127.0.0.1:${port}/poll`, { headers: { "X-Bridge-Token": token } });
        if (pollResp.status === 200) break;
      } catch {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    assert.equal(pollResp.status, 200);
    const job = await pollResp.json();
    await fetch(`http://127.0.0.1:${port}/reply`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Bridge-Token": token },
      body: JSON.stringify({ id: job.id, ok: true, data: { ok: true, promoted: true } }),
    });

    const result = await callPromise;
    assert.equal(result.promoted, true);
  } finally {
    await primary.close();
    if (secondary) await secondary.close();
  }
});

test("mergeMcpConfig preserves existing entries and writes slack config", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "slack-browser-mcp-test-"));
  const cfgPath = path.join(tmpDir, "mcp.json");
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({ servers: { existing: { command: "echo" } } }));
    mergeMcpConfig(cfgPath, "servers", { type: "stdio", command: "node", args: ["/tmp/server.mjs"] });
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.deepEqual(parsed.servers.existing, { command: "echo" });
    assert.equal(parsed.servers.slack.command, "node");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("extension background falls back on closed, discarded, and unreachable tabs without leaking tokens", async () => {
  const bgCode = fs.readFileSync(new URL("./extension/background.js", import.meta.url), "utf8");
  const localStore = {};
  const sessionStore = {
    slackTeamId: "T111111",
    slackBaseUrl: "https://ws1.slack.com/api/",
    slackToken: "xoxc-ws1-cached",
  };
  let mockTabs = [];
  let sendMessageImpl = async () => {
    throw new Error("tab unreachable");
  };
  const fetchedUrls = [];

  const makeStorage = (store) => ({
    async get(keys) {
      const out = {};
      for (const k of keys) if (k in store) out[k] = store[k];
      return out;
    },
    async set(obj) {
      Object.assign(store, obj);
    },
    async remove(keys) {
      for (const k of keys) delete store[k];
    },
  });

  const ctx = vm.createContext({
    AbortSignal,
    FormData,
    setTimeout,
    clearTimeout,
    fetch: async (url, opts) => {
      fetchedUrls.push(url);
      if (url === "https://app.slack.com/client/T222222") {
        return {
          ok: true,
          text: async () => `{"api_token":"xoxc-ws2-fresh","url":"https://ws2.slack.com/"}`,
        };
      }
      if (url === "https://ws2.slack.com/api/auth.test") {
        return {
          ok: true,
          json: async () => ({ ok: true, team_id: "T222222", tokenSeen: opts.body.get("token") === "xoxc-ws2-fresh" }),
        };
      }
      return { ok: false, status: 404, text: async () => "" };
    },
    chrome: {
      storage: {
        local: makeStorage(localStore),
        session: makeStorage(sessionStore),
        onChanged: { addListener() {} },
      },
      tabs: {
        async query(q) {
          return q.active && q.lastFocusedWindow ? mockTabs.filter((t) => t.active && t.focused) : mockTabs;
        },
        sendMessage: (...args) => sendMessageImpl(...args),
      },
      scripting: {
        async executeScript() {
          throw new Error("cannot inject");
        },
      },
      alarms: { create() {}, onAlarm: { addListener() {} } },
      runtime: {
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onMessage: { addListener() {} },
      },
    },
  });

  vm.runInContext(bgCode, ctx);

  // 1. Discarded tab for workspace T222222 must NOT serve cached T111111 session.
  mockTabs = [{ id: 1, url: "https://app.slack.com/client/T222222/C1", active: true, focused: true, discarded: true }];
  const res1 = await ctx.executeInSlackTab("auth.test", {});
  assert.equal(res1.ok, true);
  assert.equal(res1.data.team_id, "T222222");
  assert.equal(res1.data.tokenSeen, true);
  assert.equal(localStore.lastTeamId, "T222222");
  assert.equal(localStore.lastWorkspaceUrl, "https://ws2.slack.com/");

  // 2. Closed tab after browser restart (empty storage.session) refreshes via persisted non-secret metadata.
  mockTabs = [];
  delete sessionStore.slackToken;
  delete sessionStore.slackBaseUrl;
  delete sessionStore.slackTeamId;
  const res2 = await ctx.executeInSlackTab("auth.test", {});
  assert.equal(res2.ok, true);
  assert.equal(res2.data.team_id, "T222222");

  // 3. Open tab matching cached workspace serves directly from background without tab IPC.
  let tabMsgCalls = 0;
  sendMessageImpl = async () => {
    tabMsgCalls++;
    throw new Error("tab unreachable");
  };
  mockTabs = [{ id: 2, url: "https://app.slack.com/client/T222222/C1", active: true, focused: true, discarded: false }];
  const res3 = await ctx.executeInSlackTab("auth.test", {});
  assert.equal(res3.ok, true);
  assert.equal(res3.data.team_id, "T222222");
  assert.equal(tabMsgCalls, 0);

  // 4. Unreachable/stale open tab with cold session cache still falls back to background.
  delete sessionStore.slackToken;
  delete sessionStore.slackBaseUrl;
  delete sessionStore.slackTeamId;
  const res4 = await ctx.executeInSlackTab("auth.test", {});
  assert.equal(res4.ok, true);
  assert.equal(res4.data.team_id, "T222222");
  assert.equal(tabMsgCalls, 1);

  // Security invariant: no xoxc- token ever persisted in chrome.storage.local.
  assert.equal(JSON.stringify(localStore).includes("xoxc-"), false);
  assert.equal(fetchedUrls.includes("https://app.slack.com/client/T222222"), true);
});

test("extension background refreshes via /ssb/redirect or deduplicated inactive tab on SSO expiry", async () => {
  const bgCode = fs
    .readFileSync(new URL("./extension/background.js", import.meta.url), "utf8")
    .replace("const TAB_REFRESH_TIMEOUT_MS = 15_000;", "const TAB_REFRESH_TIMEOUT_MS = 80;")
    .replace("const TAB_POLL_INTERVAL_MS = 600;", "const TAB_POLL_INTERVAL_MS = 20;");

  const makeStorage = (store) => ({
    async get(keys) {
      const out = {};
      for (const k of keys) if (k in store) out[k] = store[k];
      return out;
    },
    async set(obj) {
      Object.assign(store, obj);
    },
    async remove(keys) {
      for (const k of keys) delete store[k];
    },
  });

  function setupBg({ ssbWorks = false, ssoMode = "silent", windows = [{ id: 10, focused: true, state: "normal" }] } = {}) {
    const localStore = { lastTeamId: "T333333", lastWorkspaceUrl: "https://ws3.slack.com/" };
    const sessionStore = {
      slackTeamId: "T333333",
      slackBaseUrl: "https://ws3.slack.com/api/",
      slackToken: "xoxc-expired",
    };
    const createdTabs = [];
    const removedTabIds = [];
    const tabMap = new Map();
    const updatedListeners = new Set();
    const removedListeners = new Set();
    const fetchedUrls = [];
    let nextTabId = 100;

    const ctx = vm.createContext({
      AbortSignal,
      FormData,
      setTimeout,
      clearTimeout,
      fetch: async (url, opts) => {
        fetchedUrls.push(url);
        if (url === "https://ws3.slack.com/ssb/redirect" && ssbWorks) {
          return { ok: true, text: async () => `{"api_token":"xoxc-ssb-fresh","url":"https://ws3.slack.com/"}` };
        }
        if (url.startsWith("https://ws3.slack.com/api/")) {
          const tok = opts.body.get("token");
          if (tok === "xoxc-expired") {
            return { ok: true, json: async () => ({ ok: false, error: "invalid_auth" }) };
          }
          return { ok: true, json: async () => ({ ok: true, method: url.split("/api/")[1], tok }) };
        }
        return { ok: true, text: async () => "<html><body>Sign in via SSO</body></html>" };
      },
      chrome: {
        storage: {
          local: makeStorage(localStore),
          session: makeStorage(sessionStore),
          onChanged: { addListener() {} },
        },
        windows: {
          async getAll() {
            return windows;
          },
        },
        tabs: {
          async query() {
            return [];
          },
          async create(opts) {
            const tab = { id: nextTabId++, url: opts.url, active: Boolean(opts.active), status: "loading", windowId: opts.windowId };
            createdTabs.push(opts);
            tabMap.set(tab.id, tab);
            if (ssoMode === "silent") {
              setTimeout(() => {
                tab.url = "https://idp.example.com/saml";
                tab.status = "complete";
                for (const fn of updatedListeners) fn(tab.id, { status: "complete" }, tab);
              }, 10);
              setTimeout(() => {
                tab.url = "https://app.slack.com/client/T333333";
                tab.status = "complete";
                for (const fn of updatedListeners) fn(tab.id, { status: "complete" }, tab);
              }, 25);
            } else if (ssoMode === "interactive") {
              setTimeout(() => {
                tab.url = "https://idp.example.com/mfa";
                tab.status = "complete";
                for (const fn of updatedListeners) fn(tab.id, { status: "complete" }, tab);
              }, 10);
            }
            return tab;
          },
          async get(id) {
            if (!tabMap.has(id)) throw new Error("No tab");
            return tabMap.get(id);
          },
          async remove(id) {
            removedTabIds.push(id);
            tabMap.delete(id);
            for (const fn of removedListeners) fn(id);
          },
          async sendMessage(tabId, msg) {
            const tab = tabMap.get(tabId);
            if (!tab || !tab.url.startsWith("https://app.slack.com/client")) throw new Error("not slack");
            assert.equal(msg.method, "auth.test");
            return {
              ok: false,
              retryInBackground: true,
              baseUrl: "https://ws3.slack.com/api/",
              token: "xoxc-sso-fresh",
              teamId: "T333333",
            };
          },
          onUpdated: {
            addListener: (fn) => updatedListeners.add(fn),
            removeListener: (fn) => updatedListeners.delete(fn),
          },
          onRemoved: {
            addListener: (fn) => removedListeners.add(fn),
            removeListener: (fn) => removedListeners.delete(fn),
          },
        },
        scripting: { async executeScript() {} },
        alarms: { create() {}, onAlarm: { addListener() {} } },
        runtime: {
          onInstalled: { addListener() {} },
          onStartup: { addListener() {} },
          onMessage: { addListener() {} },
        },
      },
    });
    vm.runInContext(bgCode, ctx);
    return { ctx, localStore, sessionStore, createdTabs, removedTabIds, fetchedUrls, updatedListeners };
  }

  // 1. /ssb/redirect succeeds silently without creating a browser tab.
  {
    const env = setupBg({ ssbWorks: true });
    const res = await env.ctx.executeInSlackTab("conversations.list", {});
    assert.equal(res.ok, true);
    assert.equal(res.data.tok, "xoxc-ssb-fresh");
    assert.equal(env.createdTabs.length, 0);
    assert.equal(env.fetchedUrls.includes("https://ws3.slack.com/ssb/redirect"), true);
  }

  // 2. Concurrent calls after SSO expiry open exactly ONE inactive tab, validate via auth.test, and auto-close it.
  {
    const env = setupBg({ ssbWorks: false, ssoMode: "silent" });
    const [r1, r2] = await Promise.all([
      env.ctx.executeInSlackTab("conversations.list", {}),
      env.ctx.executeInSlackTab("users.conversations", {}),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r1.data.tok, "xoxc-sso-fresh");
    assert.equal(r2.data.tok, "xoxc-sso-fresh");
    assert.equal(env.createdTabs.length, 1);
    assert.equal(env.createdTabs[0].active, false);
    assert.equal(env.createdTabs[0].windowId, 10);
    assert.deepEqual(env.removedTabIds, [100]);
    assert.equal(env.updatedListeners.size, 0);
    assert.equal(JSON.stringify(env.localStore).includes("xoxc-"), false);
  }

  // 3. Interactive IdP MFA leaves the tab open and reuses it on subsequent calls without spawning duplicates.
  {
    const env = setupBg({ ssbWorks: false, ssoMode: "interactive" });
    const r1 = await env.ctx.executeInSlackTab("auth.test", {});
    assert.equal(r1.ok, false);
    assert.match(r1.error, /interactive sign-in/i);
    assert.equal(env.createdTabs.length, 1);
    assert.equal(env.removedTabIds.length, 0);

    const r2 = await env.ctx.executeInSlackTab("auth.test", {});
    assert.equal(r2.ok, false);
    assert.match(r2.error, /interactive sign-in/i);
    assert.equal(env.createdTabs.length, 1);
  }

  // 4. No open normal window skips tab creation so macOS does not pop a new browser window.
  {
    const env = setupBg({ ssbWorks: false, ssoMode: "silent", windows: [] });
    const r1 = await env.ctx.executeInSlackTab("auth.test", {});
    assert.equal(r1.ok, true);
    assert.equal(r1.data.error, "invalid_auth");
    assert.equal(env.createdTabs.length, 0);
  }
});

test("bridge distinguishes unpolled vs picked-up timeouts and reports health status", async () => {
  const token = "0123456789abcdef0123456789abcdef";
  const bridge = createBridge({ token, port: 0, pollTimeoutMs: 500, requestTimeoutMs: 80 });
  const { port } = await bridge.start();
  try {
    const h0 = await (await fetch(`http://127.0.0.1:${port}/health`, { headers: { "X-Bridge-Token": token } })).json();
    assert.equal(h0.ok, true);
    assert.equal(h0.extensionConnected, false);
    assert.equal(h0.lastPollAt, null);

    // Unpolled timeout
    await assert.rejects(() => bridge.dispatch("auth.test", {}), /waiting for browser extension to poll/);

    // Picked-up timeout (poller grabs job and never replies)
    const pollPromise = fetch(`http://127.0.0.1:${port}/poll`, { headers: { "X-Bridge-Token": token } });
    // Wait briefly so waiter is registered and visible on /health
    await new Promise((r) => setTimeout(r, 15));
    const h1 = await (await fetch(`http://127.0.0.1:${port}/health`, { headers: { "X-Bridge-Token": token } })).json();
    assert.equal(h1.extensionConnected, true);
    assert.equal(typeof h1.lastPollAt, "number");

    const callPromise = bridge.dispatch("search.messages", { query: "test" });
    const pollResp = await pollPromise;
    assert.equal(pollResp.status, 200);
    await assert.rejects(() => callPromise, /Extension picked up Slack request \(search\.messages\) but timed out/);
  } finally {
    await bridge.close();
  }
});
