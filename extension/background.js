const DEFAULT_PORT = 17389;
const TAB_MSG_TIMEOUT_MS = 15_000;
const FETCH_TIMEOUT_MS = 12_000;
const REFRESH_FETCH_TIMEOUT_MS = 5_000;
const TAB_REFRESH_TIMEOUT_MS = 15_000;
const TAB_POLL_INTERVAL_MS = 600;
const AUTH_RETRY_COOLDOWN_MS = 2_000;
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
const inflightRefreshes = new Map();
let pendingAuthTabId = null;

function extractTeamId(url) {
  const match = typeof url === "string" && url.match(/^https:\/\/app\.slack\.com\/client\/([A-Z0-9]{6,20})\b/);
  return match ? match[1] : null;
}

function isSlackClientUrl(url) {
  return typeof url === "string" && /^https:\/\/app\.slack\.com\/client(?:\/|$|\?)/.test(url);
}

function isInteractiveAuthUrl(url) {
  return typeof url === "string" && /^https:\/\//i.test(url) && !isSlackClientUrl(url);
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

async function storeSession(session) {
  await chrome.storage.session.set(session);
  await saveWorkspaceMeta(session.slackTeamId, session.slackBaseUrl);
}

function clearPendingAuthTab(tab) {
  if (pendingAuthTabId === null) return;
  const closeId = tab && tab.id === pendingAuthTabId && !tab.active ? tab.id : null;
  pendingAuthTabId = null;
  if (closeId !== null) chrome.tabs.remove(closeId).catch(() => {});
  setStatus("Connected").catch(() => {});
}

async function setStatus(text) {
  await chrome.storage.local.set({ status: text, updatedAt: Date.now() });
  if (!chrome.action?.setBadgeText) return;
  const badge =
    text === "Connected"
      ? { text: "", color: "#2EB67D" }
      : /^Waiting/i.test(text)
        ? { text: "...", color: "#D97706" }
        : { text: "!", color: "#DC2626" };
  chrome.action.setBadgeText({ text: badge.text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor?.({ color: badge.color }).catch(() => {});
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

async function sendSlackReadToTab(tabId, method, params, timeoutMs = TAB_MSG_TIMEOUT_MS) {
  try {
    return await sendMessageWithTimeout(tabId, { type: "SLACK_READ", method, params }, timeoutMs);
  } catch {
    // Auto-inject content.js into already-open Slack tabs after extension install/reload.
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    return await sendMessageWithTimeout(tabId, { type: "SLACK_READ", method, params }, timeoutMs);
  }
}

async function refreshSessionInBackground({ teamId, workspaceUrl, fallbackBaseUrl } = {}) {
  const validTeamId = teamId && TEAM_ID_RE.test(teamId) ? teamId : null;
  const validWsUrl = toWorkspaceUrl(workspaceUrl);
  const candidates = [
    validWsUrl ? `${validWsUrl}ssb/redirect` : null,
    validTeamId ? `https://app.slack.com/client/${validTeamId}` : null,
    validWsUrl,
    "https://app.slack.com/client",
  ].filter((u, i, arr) => u && arr.indexOf(u) === i);

  for (const targetUrl of candidates) {
    let resp;
    try {
      resp = await fetch(targetUrl, {
        credentials: "include",
        signal: AbortSignal.timeout(REFRESH_FETCH_TIMEOUT_MS),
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
    await storeSession(session);
    return session;
  }
  return null;
}

async function findNormalWindowId() {
  if (!chrome.windows?.getAll) return undefined;
  const wins = await chrome.windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
  if (!wins.length) return null;
  const target =
    wins.find((w) => w.focused && w.state !== "minimized") ||
    wins.find((w) => w.state !== "minimized") ||
    wins[0];
  return target.id;
}

async function readValidatedSessionFromTab(tab, hint = {}) {
  let res;
  try {
    res = await sendSlackReadToTab(tab.id, "auth.test", {}, REFRESH_FETCH_TIMEOUT_MS);
  } catch {
    return null;
  }
  if (!res?.baseUrl || !res?.token) return null;
  const resolvedTeamId = res.teamId || extractTeamId(tab.url) || hint.teamId || null;
  if (hint.teamId && resolvedTeamId && resolvedTeamId !== hint.teamId) return null;

  let authed = Boolean(res.ok && res.data?.ok === true);
  if (!authed && res.retryInBackground) {
    try {
      const bgRes = await fetchInBackground(res.baseUrl, res.token, "auth.test", {});
      authed = Boolean(bgRes.ok && bgRes.data?.ok === true);
    } catch {
      authed = false;
    }
  }
  if (!authed) return null;
  return { slackBaseUrl: res.baseUrl, slackToken: res.token, slackTeamId: resolvedTeamId };
}

async function closeTabIfInactive(tabId) {
  const latest = await chrome.tabs.get(tabId).catch(() => null);
  if (latest && !latest.active) await chrome.tabs.remove(tabId).catch(() => {});
}

function waitForTabSession(tabId, hint = {}, timeoutMs = TAB_REFRESH_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    let probing = false;
    let lastFailedAt = 0;
    let pollTimer = null;

    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(pollTimer);
      chrome.tabs.onUpdated?.removeListener(onUpdated);
      chrome.tabs.onRemoved?.removeListener(onRemoved);
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const schedulePoll = () => {
      if (settled) return;
      clearTimeout(pollTimer);
      pollTimer = setTimeout(() => probe(false), TAB_POLL_INTERVAL_MS);
    };

    const probe = async (force = false) => {
      if (settled || probing) return;
      if (!force && Date.now() - lastFailedAt < AUTH_RETRY_COOLDOWN_MS) {
        schedulePoll();
        return;
      }
      probing = true;
      try {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (settled) return;
        if (!tab) {
          if (pendingAuthTabId === tabId) pendingAuthTabId = null;
          finish({ session: null, requiresInteraction: false });
          return;
        }
        if (!isSlackClientUrl(tab.url) || tab.status !== "complete") return;
        const session = await readValidatedSessionFromTab(tab, hint);
        if (settled) return;
        if (session) {
          settled = true;
          cleanup();
          await storeSession(session);
          pendingAuthTabId = null;
          await closeTabIfInactive(tabId);
          resolve({ session, requiresInteraction: false });
        } else {
          lastFailedAt = Date.now();
        }
      } finally {
        probing = false;
        if (!settled) schedulePoll();
      }
    };

    const onUpdated = (id, info) => {
      if (id !== tabId) return;
      if (info?.status === "complete") probe(true);
    };

    const onRemoved = (id) => {
      if (id !== tabId) return;
      if (pendingAuthTabId === tabId) pendingAuthTabId = null;
      finish({ session: null, requiresInteraction: false });
    };

    chrome.tabs.onUpdated?.addListener(onUpdated);
    chrome.tabs.onRemoved?.addListener(onRemoved);
    const timer = setTimeout(async () => {
      if (settled) return;
      settled = true;
      cleanup();
      const latest = await chrome.tabs.get(tabId).catch(() => null);
      if (latest && isInteractiveAuthUrl(latest.url)) {
        pendingAuthTabId = tabId;
        resolve({ session: null, requiresInteraction: true });
        return;
      }
      if (pendingAuthTabId === tabId) pendingAuthTabId = null;
      await closeTabIfInactive(tabId);
      resolve({ session: null, requiresInteraction: false });
    }, timeoutMs);

    probe(true);
  });
}

async function refreshSessionViaTab(hint = {}) {
  if (!chrome.tabs?.create || !chrome.tabs?.get) {
    return { session: null, requiresInteraction: false };
  }
  const validTeamId = hint.teamId && TEAM_ID_RE.test(hint.teamId) ? hint.teamId : null;
  const validWsUrl = toWorkspaceUrl(hint.workspaceUrl);
  const normalizedHint = { ...hint, teamId: validTeamId, workspaceUrl: validWsUrl };

  if (pendingAuthTabId !== null) {
    const existingTab = await chrome.tabs.get(pendingAuthTabId).catch(() => null);
    if (!existingTab) {
      pendingAuthTabId = null;
    } else if (isSlackClientUrl(existingTab.url)) {
      return waitForTabSession(existingTab.id, normalizedHint);
    } else {
      return { session: null, requiresInteraction: true };
    }
  }

  const windowId = await findNormalWindowId();
  if (windowId === null) return { session: null, requiresInteraction: false };

  const targetUrl = validTeamId
    ? `https://app.slack.com/client/${validTeamId}`
    : validWsUrl || "https://app.slack.com/client";
  const createOpts = { url: targetUrl, active: false };
  if (windowId !== undefined) createOpts.windowId = windowId;

  const created = await chrome.tabs.create(createOpts);
  return waitForTabSession(created.id, normalizedHint);
}

function refreshSession(hint = {}) {
  const validTeamId = hint.teamId && TEAM_ID_RE.test(hint.teamId) ? hint.teamId : null;
  const key = validTeamId || toWorkspaceUrl(hint.workspaceUrl) || "default";
  const existing = inflightRefreshes.get(key);
  if (existing) return existing;

  const p = (async () => {
    const fast = await refreshSessionInBackground(hint).catch(() => null);
    if (fast) {
      pendingAuthTabId = null;
      return { session: fast, requiresInteraction: false };
    }
    return refreshSessionViaTab(hint).catch(() => ({ session: null, requiresInteraction: false }));
  })().finally(() => inflightRefreshes.delete(key));

  inflightRefreshes.set(key, p);
  return p;
}

async function retryAfterRefresh(method, params, prevRes, hint = {}) {
  const { session, requiresInteraction } = await refreshSession(hint);
  if (!session) {
    await chrome.storage.session.remove(["slackBaseUrl", "slackToken", "slackTeamId"]);
    if (requiresInteraction) {
      await setStatus("Sign-in required in opened Slack tab");
      return {
        ok: false,
        error: "Slack session expired and requires interactive sign-in; complete login in the opened browser tab.",
      };
    }
    return (
      prevRes || {
        ok: false,
        error: "Slack session expired or not signed in; open https://app.slack.com in browser to re-authenticate.",
      }
    );
  }
  const res = await fetchInBackground(session.slackBaseUrl, session.slackToken, method, params);
  if (isAuthError(res)) {
    await chrome.storage.session.remove(["slackBaseUrl", "slackToken", "slackTeamId"]);
  } else if (res.ok) {
    await setStatus("Connected");
  }
  return res;
}

async function fetchWithRefresh(baseUrl, token, method, params, hint = {}) {
  let res = baseUrl && token ? await fetchInBackground(baseUrl, token, method, params) : null;
  if (!res || isAuthError(res)) {
    return retryAfterRefresh(method, params, res, {
      teamId: hint.teamId,
      workspaceUrl: hint.workspaceUrl,
      fallbackBaseUrl: baseUrl,
    });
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
      const bgRes = await fetchInBackground(slackBaseUrl, slackToken, method, params);
      if (bgRes.ok && !isAuthError(bgRes)) {
        pendingAuthTabId = null;
        return { ok: true, data: bgRes.data };
      }
      if (!isAuthError(bgRes)) {
        if (!tab || tab.discarded) return { ok: false, error: bgRes.error };
      } else if (!tab || tab.discarded) {
        const refreshedRes = await retryAfterRefresh(method, params, bgRes, {
          teamId: tabTeamId || slackTeamId,
          workspaceUrl: toWorkspaceUrl(slackBaseUrl),
          fallbackBaseUrl: slackBaseUrl,
        });
        return refreshedRes.ok ? { ok: true, data: refreshedRes.data } : { ok: false, error: refreshedRes.error };
      }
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
    const res = await sendSlackReadToTab(tab.id, method, params);
    const effectiveTeamId = res?.teamId || tabTeamId;
    if (res?.baseUrl && res?.token) {
      await storeSession({
        slackBaseUrl: res.baseUrl,
        slackToken: res.token,
        slackTeamId: effectiveTeamId || null,
      });
    }
    if (res?.retryInBackground && res.baseUrl && res.token) {
      try {
        const bgRes = await fetchWithRefresh(res.baseUrl, res.token, method, params, {
          teamId: effectiveTeamId,
          workspaceUrl: toWorkspaceUrl(res.baseUrl),
        });
        if (bgRes.ok && !isAuthError(bgRes)) clearPendingAuthTab(tab);
        return bgRes.ok ? { ok: true, data: bgRes.data } : { ok: false, error: bgRes.error };
      } catch (bgErr) {
        return { ok: false, error: `Background fetch failed (${res.baseUrl}${method}): ${bgErr.message}` };
      }
    }
    if (isAuthError(res)) {
      const refreshedRes = await retryAfterRefresh(method, params, res, {
        teamId: effectiveTeamId,
        workspaceUrl: toWorkspaceUrl(res.baseUrl),
        fallbackBaseUrl: res.baseUrl,
      });
      return refreshedRes.ok ? { ok: true, data: refreshedRes.data } : { ok: false, error: refreshedRes.error };
    }
    // Local tab error before reaching Slack (e.g. un-refreshed tab missing localConfig_v2): fall back to background.
    if (!res?.ok && !res?.status) {
      return bgFallback(method, params, effectiveTeamId);
    }
    if (res.ok) clearPendingAuthTab(tab);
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

      if (pendingAuthTabId === null) await setStatus("Connected");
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
