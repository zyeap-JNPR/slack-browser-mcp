const DEFAULT_PORT = 17389;
const AUTH_ERRORS = new Set(["invalid_auth", "not_authed", "token_revoked"]);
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
    return { ok: false, status: resp.status, error: `Slack HTTP ${resp.status} (${baseUrl}${method})` };
  }
  return { ok: true, data: await resp.json() };
}

function isAuthError(res) {
  return (
    res?.status === 401 ||
    res?.status === 403 ||
    (res?.ok && res.data?.ok === false && AUTH_ERRORS.has(res.data.error))
  );
}

async function refreshSessionInBackground(fallbackBaseUrl) {
  const resp = await fetch("https://app.slack.com/client", { credentials: "include" });
  if (!resp.ok) return null;
  const html = await resp.text();
  const tokenMatch = html.match(/\\?"api_token\\?"\s*:\s*\\?"(xoxc-[^"\\]+)\\?"/);
  if (!tokenMatch) return null;
  const urlMatch = html.match(/\\?"url\\?"\s*:\s*\\?"(https:(?:\\\/|\/){2}(?!app\.|api\.|files\.)[a-z0-9-]+\.slack\.com(?:\\\/|\/)?)\\?"/i);
  const rawUrl = urlMatch ? urlMatch[1].replace(/\\\//g, "/") : null;
  const baseUrl = rawUrl ? rawUrl.replace(/\/?$/, "/api/") : fallbackBaseUrl || "https://slack.com/api/";
  const session = { slackBaseUrl: baseUrl, slackToken: tokenMatch[1] };
  await chrome.storage.session.set(session);
  return session;
}

async function fetchWithRefresh(baseUrl, token, method, params) {
  let res = baseUrl && token ? await fetchInBackground(baseUrl, token, method, params) : null;
  if (!res || isAuthError(res)) {
    const refreshed = await refreshSessionInBackground(baseUrl).catch(() => null);
    if (!refreshed) {
      await chrome.storage.session.remove(["slackBaseUrl", "slackToken"]);
      return res || { ok: false, error: "Slack session expired or not signed in; open https://app.slack.com in browser to re-authenticate." };
    }
    res = await fetchInBackground(refreshed.slackBaseUrl, refreshed.slackToken, method, params);
    if (isAuthError(res)) {
      await chrome.storage.session.remove(["slackBaseUrl", "slackToken"]);
    }
  }
  return res;
}

async function executeInSlackTab(method, params) {
  const tab = await findSlackTab();
  if (!tab) {
    // Fallback to RAM-only session cache (or headless refresh if d cookie is still valid).
    const { slackBaseUrl, slackToken } = await chrome.storage.session.get(["slackBaseUrl", "slackToken"]);
    try {
      const res = await fetchWithRefresh(slackBaseUrl, slackToken, method, params);
      return res.ok ? { ok: true, data: res.data } : { ok: false, error: res.error };
    } catch (bgErr) {
      return { ok: false, error: `Background fetch failed (${method}): ${bgErr.message}` };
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
        const bgRes = await fetchWithRefresh(res.baseUrl, res.token, method, params);
        return bgRes.ok ? { ok: true, data: bgRes.data } : { ok: false, error: bgRes.error };
      } catch (bgErr) {
        return { ok: false, error: `Background fetch failed (${res.baseUrl}${method}): ${bgErr.message}` };
      }
    }
    if (isAuthError(res)) {
      const refreshed = await refreshSessionInBackground(res.baseUrl).catch(() => null);
      if (refreshed) {
        const retry = await fetchInBackground(refreshed.slackBaseUrl, refreshed.slackToken, method, params);
        if (isAuthError(retry)) await chrome.storage.session.remove(["slackBaseUrl", "slackToken"]);
        return retry.ok ? { ok: true, data: retry.data } : { ok: false, error: retry.error };
      }
      await chrome.storage.session.remove(["slackBaseUrl", "slackToken"]);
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
