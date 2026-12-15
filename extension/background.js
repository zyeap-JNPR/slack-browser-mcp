const DEFAULT_PORT = 17389;
const TAB_MSG_TIMEOUT_MS = 15_000;
const FETCH_TIMEOUT_MS = 12_000;
const MAX_INFLIGHT = 4;
const TEAM_ID_RE = /^[A-Z0-9]{6,20}$/;
const WORKSPACE_URL_RE = /^https:\/\/(?!app\.|api\.|files\.)[a-z0-9-]+\.slack\.com\/$/i;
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
let inflight = 0;
const slotWaiters = [];

function extractTeamId(url) {
  const match = typeof url === "string" && url.match(/^https:\/\/app\.slack\.com\/client\/([A-Z0-9]{6,20})\b/);
  return match ? match[1] : null;
}

function toWorkspaceUrl(url) {
  if (typeof url !== "string") return null;
  const normalized = url.replace(/\/api\/?$/, "/").replace(/\/?$/, "/");
  return WORKSPACE_URL_RE.test(normalized) ? normalized : null;
}

async function saveWorkspaceMeta(teamId, baseUrl) {
  // Persist only non-secret workspace hints; never store Slack tokens or cookies in storage.local.
  const patch = {};
  if (teamId && TEAM_ID_RE.test(teamId)) patch.lastTeamId = teamId;
  const wsUrl = toWorkspaceUrl(baseUrl);
  if (wsUrl) patch.lastWorkspaceUrl = wsUrl;
  if (Object.keys(patch).length) await chrome.storage.local.set(patch);
}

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
  const focused = await chrome.tabs.query({
    url: "https://app.slack.com/*",
    active: true,
    lastFocusedWindow: true,
  });
  if (focused.length) return focused[0];
  const tabs = await chrome.tabs.query({ url: "https://app.slack.com/*" });
  if (!tabs.length) return null;
  return tabs.find((t) => !t.discarded && t.active) || tabs.find((t) => !t.discarded) || tabs[0];
}

function sendMessageWithTimeout(tabId, msg, timeoutMs = TAB_MSG_TIMEOUT_MS) {
  let timer;
  return Promise.race([
    chrome.tabs.sendMessage(tabId, msg),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Slack tab timed out")), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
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
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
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

async function refreshSessionInBackground({ teamId, workspaceUrl, fallbackBaseUrl } = {}) {
  const validTeamId = teamId && TEAM_ID_RE.test(teamId) ? teamId : null;
  const validWsUrl = toWorkspaceUrl(workspaceUrl);
  const candidates = [
    validTeamId ? `https://app.slack.com/client/${validTeamId}` : null,
    validWsUrl,
    "https://app.slack.com/client",
  ].filter((u, i, arr) => u && arr.indexOf(u) === i);

  for (const targetUrl of candidates) {
    let resp;
    try {
      resp = await fetch(targetUrl, {
        credentials: "include",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch {
      continue;
    }
    if (!resp.ok) continue;
    const html = await resp.text();
    const tokenMatch = html.match(/\\?"api_token\\?"\s*:\s*\\?"(xoxc-[^"\\]+)\\?"/);
    if (!tokenMatch) continue;
    const urlMatch = html.match(
      /\\?"url\\?"\s*:\s*\\?"(https:(?:\\\/|\/){2}(?!app\.|api\.|files\.)[a-z0-9-]+\.slack\.com(?:\\\/|\/)?)\\?"/i
    );
    const extractedWsUrl = urlMatch ? toWorkspaceUrl(urlMatch[1].replace(/\\\//g, "/")) : null;
    const resolvedWsUrl = validWsUrl || extractedWsUrl;
    const baseUrl = resolvedWsUrl ? `${resolvedWsUrl}api/` : fallbackBaseUrl || "https://slack.com/api/";
    const session = { slackBaseUrl: baseUrl, slackToken: tokenMatch[1], slackTeamId: validTeamId };
    await chrome.storage.session.set(session);
    await saveWorkspaceMeta(validTeamId, baseUrl);
    return session;
  }
  return null;
}

async function fetchWithRefresh(baseUrl, token, method, params, hint = {}) {
  let res = baseUrl && token ? await fetchInBackground(baseUrl, token, method, params) : null;
  if (!res || isAuthError(res)) {
    const refreshed = await refreshSessionInBackground({
      teamId: hint.teamId,
      workspaceUrl: hint.workspaceUrl,
      fallbackBaseUrl: baseUrl,
    }).catch(() => null);
    if (!refreshed) {
      await chrome.storage.session.remove(["slackBaseUrl", "slackToken", "slackTeamId"]);
      return (
        res || {
          ok: false,
          error: "Slack session expired or not signed in; open https://app.slack.com in browser to re-authenticate.",
        }
      );
    }
    res = await fetchInBackground(refreshed.slackBaseUrl, refreshed.slackToken, method, params);
    if (isAuthError(res)) {
      await chrome.storage.session.remove(["slackBaseUrl", "slackToken", "slackTeamId"]);
    }
  }
  return res;
}

async function bgFallback(method, params, targetTeamId) {
  const [{ slackBaseUrl, slackToken, slackTeamId }, { lastTeamId, lastWorkspaceUrl }] = await Promise.all([
    chrome.storage.session.get(["slackBaseUrl", "slackToken", "slackTeamId"]),
    chrome.storage.local.get(["lastTeamId", "lastWorkspaceUrl"]),
  ]);
  const teamId = targetTeamId || lastTeamId || null;
  const workspaceUrl = teamId && lastTeamId && teamId !== lastTeamId ? null : toWorkspaceUrl(lastWorkspaceUrl);
  const canUseCache = Boolean(slackBaseUrl && slackToken && (!teamId || !slackTeamId || slackTeamId === teamId));
  try {
    const res = await fetchWithRefresh(
      canUseCache ? slackBaseUrl : null,
      canUseCache ? slackToken : null,
      method,
      params,
      { teamId, workspaceUrl }
    );
    return res.ok ? { ok: true, data: res.data } : { ok: false, error: res.error };
  } catch (bgErr) {
    return { ok: false, error: `Background fetch failed (${method}): ${bgErr.message}` };
  }
}

async function executeInSlackTab(method, params) {
  const tab = await findSlackTab();
  const tabTeamId = extractTeamId(tab?.url);
  const { slackBaseUrl, slackToken, slackTeamId } = await chrome.storage.session.get([
    "slackBaseUrl",
    "slackToken",
    "slackTeamId",
  ]);
  const canUseCache = Boolean(
    slackBaseUrl && slackToken && (!tabTeamId || !slackTeamId || slackTeamId === tabTeamId)
  );
  if (canUseCache) {
    try {
      const bgRes = await fetchWithRefresh(slackBaseUrl, slackToken, method, params, {
        teamId: tabTeamId || slackTeamId,
        workspaceUrl: toWorkspaceUrl(slackBaseUrl),
      });
      if (bgRes.ok) return { ok: true, data: bgRes.data };
      if (!tab || tab.discarded) return { ok: false, error: bgRes.error };
    } catch (bgErr) {
      if (!tab || tab.discarded) {
        return { ok: false, error: `Background fetch failed (${method}): ${bgErr.message}` };
      }
    }
  }
  if (!tab || tab.discarded) {
    return bgFallback(method, params, tabTeamId);
  }
  try {
    let res;
    try {
      res = await sendMessageWithTimeout(tab.id, { type: "SLACK_READ", method, params });
    } catch {
      // Auto-inject content.js into already-open Slack tabs after extension install/reload.
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
      res = await sendMessageWithTimeout(tab.id, { type: "SLACK_READ", method, params });
    }
    const effectiveTeamId = res?.teamId || tabTeamId;
    if (res?.baseUrl && res?.token) {
      await chrome.storage.session.set({
        slackBaseUrl: res.baseUrl,
        slackToken: res.token,
        slackTeamId: effectiveTeamId || null,
      });
      await saveWorkspaceMeta(effectiveTeamId, res.baseUrl);
    }
    if (res?.retryInBackground && res.baseUrl && res.token) {
      try {
        const bgRes = await fetchWithRefresh(res.baseUrl, res.token, method, params, {
          teamId: effectiveTeamId,
          workspaceUrl: toWorkspaceUrl(res.baseUrl),
        });
        return bgRes.ok ? { ok: true, data: bgRes.data } : { ok: false, error: bgRes.error };
      } catch (bgErr) {
        return { ok: false, error: `Background fetch failed (${res.baseUrl}${method}): ${bgErr.message}` };
      }
    }
    if (isAuthError(res)) {
      const refreshed = await refreshSessionInBackground({
        teamId: effectiveTeamId,
        workspaceUrl: toWorkspaceUrl(res.baseUrl),
        fallbackBaseUrl: res.baseUrl,
      }).catch(() => null);
      if (refreshed) {
        const retry = await fetchInBackground(refreshed.slackBaseUrl, refreshed.slackToken, method, params);
        if (isAuthError(retry)) await chrome.storage.session.remove(["slackBaseUrl", "slackToken", "slackTeamId"]);
        return retry.ok ? { ok: true, data: retry.data } : { ok: false, error: retry.error };
      }
      await chrome.storage.session.remove(["slackBaseUrl", "slackToken", "slackTeamId"]);
    }
    // Local tab error before reaching Slack (e.g. un-refreshed tab missing localConfig_v2): fall back to background.
    if (!res?.ok && !res?.status) {
      return bgFallback(method, params, effectiveTeamId);
    }
    return res.ok ? { ok: true, data: res.data } : { ok: false, error: res.error || "Unknown tab error" };
  } catch {
    return bgFallback(method, params, tabTeamId);
  }
}

function runJob(job, token, port) {
  inflight++;
  executeInSlackTab(job.method, job.params || {})
    .catch((err) => ({ ok: false, error: err.message }))
    .then((result) =>
      fetch(`http://127.0.0.1:${port}/reply`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Bridge-Token": token,
        },
        body: JSON.stringify({ id: job.id, ...result }),
      }).catch(() => {})
    )
    .finally(() => {
      inflight--;
      const next = slotWaiters.shift();
      if (next) next();
    });
}

async function pollLoop() {
  if (polling) return;
  polling = true;
  try {
    while (true) {
      if (inflight >= MAX_INFLIGHT) {
        await new Promise((r) => slotWaiters.push(r));
        continue;
      }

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
      runJob(job, token, port);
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
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== "WAKE") return false;
  ensureAlarm();
  pollLoop();
  sendResponse({ ok: true });
  return false;
});

ensureAlarm();
pollLoop();
