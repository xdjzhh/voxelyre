const input = document.getElementById("asr");
const save = document.getElementById("save");
const status = document.getElementById("status");

chrome.storage.local.get(["asrUrl"], (result) => {
  input.value = result.asrUrl || globalThis.VOXELYRE_ASR_WS;
});

save.addEventListener("click", async () => {
  const url = input.value.trim();
  if (!/^wss?:\/\//i.test(url)) {
    status.textContent = "请输入 ws:// 或 wss:// 地址";
    status.style.color = "#ff453a";
    return;
  }
  await chrome.storage.local.set({ asrUrl: url });
  chrome.runtime.sendMessage({ type: "SET_ASR", url });
  status.textContent = "已保存，下次会话生效";
  status.style.color = "#34c759";
});
