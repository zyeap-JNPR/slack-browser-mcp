const tokenEl = document.getElementById("token");
const portEl = document.getElementById("port");
const statusEl = document.getElementById("status");

chrome.storage.local.get(["bridgeToken", "bridgePort", "status"]).then((d) => {
  if (d.bridgeToken) tokenEl.value = d.bridgeToken;
  if (d.bridgePort) portEl.value = d.bridgePort;
  statusEl.textContent = d.status || "Not configured";
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.status) statusEl.textContent = changes.status.newValue;
});

function wake() {
  chrome.runtime.sendMessage({ type: "WAKE" }).catch(() => {});
}

wake();

document.getElementById("save").addEventListener("click", async () => {
  await chrome.storage.local.set({
    bridgeToken: tokenEl.value.trim(),
    bridgePort: Number(portEl.value) || 17389,
  });
  statusEl.textContent = "Saved — connecting...";
  wake();
});
