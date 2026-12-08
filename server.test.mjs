import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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
