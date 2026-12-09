// Read-only Slack API methods allowed inside the browser tab (defense in depth).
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

function getActiveWorkspace() {
  const raw = localStorage.getItem("localConfig_v2");
  if (!raw) throw new Error("localConfig_v2 not found; sign into Slack in this tab.");
  const cfg = JSON.parse(raw);
  const teams = cfg?.teams || {};
  const match = location.pathname.match(/^\/client\/([A-Z0-9]+)/);
  const team = (match && teams[match[1]]) || Object.values(teams)[0];
  if (!team?.token) throw new Error("No active Slack workspace token found in localStorage.");
  const baseUrl = (team.url || "https://slack.com/").replace(/\/?$/, "/api/");
  return { token: team.token, baseUrl };
}

async function callSlackApi(method, params) {
  if (!ALLOWED_METHODS.has(method)) {
    throw new Error(`Blocked non-read-only Slack method: ${method}`);
  }
  const { token, baseUrl } = getActiveWorkspace();
  const form = new FormData();
  form.append("token", token);
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== "") {
      form.append(k, String(v));
    }
  }
  let resp;
  try {
    resp = await fetch(`${baseUrl}${method}`, {
      method: "POST",
      body: form,
      credentials: "include",
    });
  } catch (err) {
    // Content-script CORS/redirect failures can be retried by the MV3 service worker (with host_permissions).
    return { ok: false, retryInBackground: true, baseUrl, token, error: `${err.message} (${baseUrl})` };
  }
  if (!resp.ok) {
    return { ok: false, status: resp.status, baseUrl, error: `Slack HTTP ${resp.status} (${baseUrl}${method})` };
  }
  return { ok: true, data: await resp.json(), baseUrl, token };
}

if (!globalThis.__slackBrowserMcpLoaded) {
  globalThis.__slackBrowserMcpLoaded = true;
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type !== "SLACK_READ") return false;
    callSlackApi(msg.method, msg.params)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  });
}
