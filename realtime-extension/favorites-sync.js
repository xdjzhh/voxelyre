// 收藏文件同步：在设置页用 showSaveFilePicker 选一次文件，文件句柄存在 IndexedDB；
// 之后收藏变化时由后台把最新列表整份写入（JSON）。设置页和后台共用这一份代码。
(() => {
  const FAVORITES_KEY = "wordFavorites";
  const DB_NAME = "voxelyre-favorites";
  const STORE = "handles";
  const RECORD = "favoritesFile";

  function openDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function withStore(mode, run) {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const request = run(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(request?.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }

  async function loadFavorites() {
    const stored = await chrome.storage.local.get(FAVORITES_KEY);
    return Array.isArray(stored?.[FAVORITES_KEY]) ? stored[FAVORITES_KEY] : [];
  }

  // 同步文件与“导出 JSON”共用同一种结构，导出的文件可以直接再导入
  function buildJson(favorites, exportedAt = new Date().toISOString()) {
    return JSON.stringify({ app: "Voxelyre", type: "favorites", exportedAt, favorites }, null, 2);
  }

  async function permission(handle) {
    try {
      return await handle.queryPermission({ mode: "readwrite" });
    } catch (_error) {
      return "prompt";
    }
  }

  // 把当前收藏列表写入已关联的文件；未选文件或未授权时返回原因，不抛错
  async function write() {
    if (!globalThis.indexedDB) return { ok: false, reason: "unsupported" };
    const handle = await withStore("readonly", (store) => store.get(RECORD));
    if (!handle) return { ok: false, reason: "no-file" };
    if (await permission(handle) !== "granted") return { ok: false, reason: "permission", name: handle.name };
    const writable = await handle.createWritable();
    await writable.write(buildJson(await loadFavorites()));
    await writable.close();
    return { ok: true, name: handle.name };
  }

  // 收藏记录里的 AI 解释压成一行文本，供搜索和 CSV 使用
  function aiSummary(ai) {
    const definitions = (ai?.definitions || []).map((item) => [item?.pos, item?.meaning].filter(Boolean).join(" ")).join("; ");
    return { translation: ai?.translation || "", definitions, analysis: ai?.contextual_analysis || "" };
  }

  globalThis.VoxelyreFileSync = {
    FAVORITES_KEY,
    loadFavorites,
    buildJson,
    aiSummary,
    permission,
    write,
    getHandle: () => withStore("readonly", (store) => store.get(RECORD)),
    forget: () => withStore("readwrite", (store) => store.delete(RECORD)),
    // 只能在设置页的点击事件里调用：系统弹窗需要用户手势
    pick: async () => {
      const handle = await window.showSaveFilePicker({
        suggestedName: "voxelyre-favorites.json",
        types: [{ description: "JSON", accept: { "application/json": [".json"] } }],
      });
      await withStore("readwrite", (store) => store.put(handle, RECORD));
      await write();
      return handle;
    },
    // 同样需要用户手势，用于浏览器重启后恢复写入授权
    requestPermission: (handle) => handle.requestPermission({ mode: "readwrite" }),
  };
})();
