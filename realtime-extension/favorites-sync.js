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

  const favoriteKey = (text) => String(text || "").trim().toLowerCase();

  // 解析收藏文件：兼容导出的 { favorites: [...] } 结构和纯数组；不是收藏文件返回 null
  function parseFavorites(text) {
    try {
      const parsed = JSON.parse(String(text || "").replace(/^\uFEFF/, ""));
      const list = Array.isArray(parsed) ? parsed : parsed?.favorites;
      return Array.isArray(list) ? list : null;
    } catch (_error) {
      return null;
    }
  }

  // 与设置页“导入 JSON”同一语义：本地已有的条目不覆盖，只补进文件里多出来的；返回导入条数
  async function mergeIntoLocal(incoming) {
    const favorites = await loadFavorites();
    const keys = new Set(favorites.map((item) => favoriteKey(item?.text)));
    const added = [];
    for (const item of incoming) {
      const text = typeof item?.text === "string" ? item.text.trim() : "";
      if (!text || keys.has(favoriteKey(text))) continue;
      keys.add(favoriteKey(text));
      added.push({ ...item, text });
    }
    if (added.length) await chrome.storage.local.set({ [FAVORITES_KEY]: [...favorites, ...added] });
    return added.length;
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
    // 只能在设置页的点击事件里调用：系统弹窗需要用户手势。
    // 选中已有文件：先把文件里的收藏导回本地（去重），再把合并结果写回文件；选新文件或空文件：直接写入当前列表。
    pick: async () => {
      const handle = await window.showSaveFilePicker({
        suggestedName: "voxelyre-favorites.json",
        types: [{ description: "JSON", accept: { "application/json": [".json"] } }],
      });
      // 必须在 write() 之前读：createWritable 写入后旧内容就没了
      const text = await handle.getFile().then((file) => file.text()).catch(() => "");
      let imported = 0;
      if (text.trim()) {
        const incoming = parseFavorites(text);
        if (!incoming) throw new Error("所选文件不是 Voxelyre 收藏文件，未覆盖");
        imported = await mergeIntoLocal(incoming);
      }
      await withStore("readwrite", (store) => store.put(handle, RECORD));
      await write();
      return { handle, imported };
    },
    // 同样需要用户手势，用于浏览器重启后恢复写入授权
    requestPermission: (handle) => handle.requestPermission({ mode: "readwrite" }),
  };
})();
