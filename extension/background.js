const DEFAULT_PORT = 17389;
const ALLOWED_METHODS = new Set([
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
let polling = false;

async function setStatus(text) {
  await chrome.storage.local.set({ status: text, updatedAt: Date.now() });
}

async function getConfig() {
  const { bridgeToken = "", bridgePort = DEFAULT_PORT } = await chrome.storage.local.get([
    "bridgeToken",
    "bridgePort",
  ]);
  return { token: bridgeToken.trim(), port: Number(bridgePort) || DEFAULT_PORT };
}

async function findSlackTab() {
  const tabs = await chrome.tabs.query({ url: "https://app.slack.com/*" });
  if (!tabs.length) return null;
  return tabs.find((t) => t.active) || tabs[0];
}

async function fetchInBackground(baseUrl, token, method, params) {
  if (!ALLOWED_METHODS.has(method)) {
    return { ok: false, error: `Blocked non-read-only Slack method: ${method}` };
  }
  const form = new FormData();
  form.append("token", token);
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== "") {
      form.append(k, String(v));
    }
  }
  const resp = await fetch(`${baseUrl}${method}`, {
    method: "POST",
    body: form,
    credentials: "include",
  });
  if (!resp.ok) {
    return { ok: false, error: `Slack HTTP ${resp.status} (${baseUrl}${method})` };
  }
  return { ok: true, data: await resp.json() };
}

async function executeInSlackTab(method, params) {
  const tab = await findSlackTab();
  if (!tab) {
    // Fallback to RAM-only session cache when Slack tab is closed (browser still open).
    const { slackBaseUrl, slackToken } = await chrome.storage.session.get(["slackBaseUrl", "slackToken"]);
    if (!slackBaseUrl || !slackToken) {
      return { ok: false, error: "No open https://app.slack.com tab found (open once to initialize session cache)." };
    }
    try {
      const res = await fetchInBackground(slackBaseUrl, slackToken, method, params);
      if (res.ok && res.data?.ok === false && ["invalid_auth", "not_authed", "token_revoked"].includes(res.data.error)) {
        await chrome.storage.session.remove(["slackBaseUrl", "slackToken"]);
      }
      return res;
    } catch (bgErr) {
      return { ok: false, error: `Background fetch failed (${slackBaseUrl}${method}): ${bgErr.message}` };
    }
  }
  try {
    let res;
    try {
      res = await chrome.tabs.sendMessage(tab.id, { type: "SLACK_READ", method, params });
    } catch {
      // Auto-inject content.js into already-open Slack tabs after extension install/reload.
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
      res = await chrome.tabs.sendMessage(tab.id, { type: "SLACK_READ", method, params });
    }
    if (res?.baseUrl && res?.token) {
      await chrome.storage.session.set({ slackBaseUrl: res.baseUrl, slackToken: res.token });
    }
    if (res?.retryInBackground && res.baseUrl && res.token) {
      try {
        return await fetchInBackground(res.baseUrl, res.token, method, params);
      } catch (bgErr) {
        return { ok: false, error: `Background fetch failed (${res.baseUrl}${method}): ${bgErr.message}` };
      }
    }
    return res?.ok ? { ok: true, data: res.data } : { ok: false, error: res?.error || "Unknown tab error" };
  } catch (err) {
    return {
      ok: false,
      error: `Could not reach Slack tab (try reloading the Slack tab once): ${err.message}`,
    };
  }
}

async function pollLoop() {
  if (polling) return;
  polling = true;
  try {
    while (true) {
      const { token, port } = await getConfig();
      if (!token) {
        await setStatus("Not configured (paste bridge token)");
        return;
      }

      let resp;
      try {
        resp = await fetch(`http://127.0.0.1:${port}/poll`, {
          headers: { "X-Bridge-Token": token },
          signal: AbortSignal.timeout(26_000),
        });
      } catch {
        await setStatus("Waiting for MCP server...");
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }

      if (resp.status === 401) {
        await setStatus("Unauthorized (token mismatch)");
        return;
      }

      await setStatus("Connected");
      if (resp.status === 204) continue;
      if (!resp.ok) {
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }

      const job = await resp.json();
      const result = await executeInSlackTab(job.method, job.params || {});

      await fetch(`http://127.0.0.1:${port}/reply`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Bridge-Token": token,
        },
        body: JSON.stringify({ id: job.id, ...result }),
      }).catch(() => {});
    }
  } finally {
    polling = false;
  }
}

function ensureAlarm() {
  chrome.alarms.create("keepalive", { periodInMinutes: 0.5 });
}

chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm();
  pollLoop();
});
chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  pollLoop();
});
chrome.alarms.onAlarm.addListener(() => pollLoop());
chrome.storage.onChanged.addListener((changes) => {
  if (changes.bridgeToken || changes.bridgePort) pollLoop();
});

ensureAlarm();
pollLoop();
