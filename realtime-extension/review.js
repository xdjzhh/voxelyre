// 收藏回顾：用视频页同一套卡片渲染（word-card.js），数据来自本地收藏列表
const $ = (id) => document.getElementById(id);
const fileSync = globalThis.VoxelyreFileSync;
const wordCard = globalThis.VoxelyreWordCard;
const speaker = wordCard.createSpeaker();
// hunyuan 是旧版收藏记录里的来源标记，保留兼容
const DICT_SOURCE_LABELS = { youdao: "有道词典", baidu: "百度词典", ai: "AI 翻译", hunyuan: "Hunyuan 翻译", ecdict: "ECDICT" };
let reviewFavorites = [];

$("appVersion").textContent = chrome.runtime.getManifest().version;

function formatVideoTime(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

// YouTube、B 站、trylingolens 都支持 t=秒数 跳转到对应时间点
function buildVideoUrl(item) {
  if (!item.pageUrl) return "";
  try {
    const url = new URL(item.pageUrl);
    if (item.videoTime != null) url.searchParams.set("t", String(item.videoTime));
    return url.href;
  } catch (_error) {
    return "";
  }
}

function favoriteSearchText(item) {
  const ai = item.ai || {};
  const summary = fileSync.aiSummary(ai);
  return [
    item.text,
    item.word,
    ...(item.translation || []),
    ...(item.definition || []),
    summary.translation,
    summary.definitions,
    summary.analysis,
    ...(ai.examples || []).flatMap((example) => [example?.source, example?.target]),
  ].filter(Boolean).join("\n").toLowerCase();
}

function renderReviewCard(item) {
  // 旧收藏没有 dict 字段，直接用记录本身的 word / translation / definition
  const dict = item.dict || item;
  const article = document.createElement("article");
  article.className = "review-item";

  const bar = document.createElement("div");
  bar.className = "review-item-bar";
  const source = document.createElement("span");
  source.className = "review-source";
  source.textContent = item.source ? (DICT_SOURCE_LABELS[item.source] || item.source) : "词典未收录";
  bar.appendChild(source);
  if (item.createdAt) {
    const time = document.createElement("span");
    time.className = "review-time";
    time.textContent = `${item.createdAt.slice(0, 10)} 收藏`;
    bar.appendChild(time);
  }
  const actions = document.createElement("div");
  actions.className = "review-actions";
  const url = buildVideoUrl(item);
  if (url) {
    const link = document.createElement("a");
    link.className = "review-link";
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = item.videoTime == null ? "回到页面" : `回到视频 ${formatVideoTime(item.videoTime)}`;
    actions.appendChild(link);
  }
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "review-remove";
  remove.textContent = "取消收藏";
  remove.addEventListener("click", () => removeFavorite(item));
  actions.appendChild(remove);
  bar.appendChild(actions);
  article.appendChild(bar);

  if (dict.translation?.length || dict.definition?.length) {
    article.appendChild(wordCard.renderWordCard(dict, { onSpeak: speaker.play }));
  } else {
    const missing = document.createElement("p");
    missing.className = "review-missing";
    missing.textContent = `词典未收录：${item.text}`;
    article.appendChild(missing);
  }

  if (item.context) {
    const context = document.createElement("p");
    context.className = "review-note";
    context.textContent = `上下文：${item.context}`;
    article.appendChild(context);
  }

  const aiBox = document.createElement("div");
  aiBox.className = "review-ai";
  const aiResult = wordCard.renderAiResult(item.ai);
  if (aiResult) {
    aiBox.appendChild(aiResult);
  } else if (/\s/.test(item.text || "")) {
    // 只有短语/短句才有“AI 解释”按钮；收藏时没点过就没有这部分
    const hint = document.createElement("p");
    hint.className = "review-note";
    hint.textContent = "收藏时没有展开 AI 解释，这部分为空";
    aiBox.appendChild(hint);
  }
  if (aiBox.childElementCount) article.appendChild(aiBox);
  return article;
}

function renderReview() {
  const query = $("reviewSearch").value.trim().toLowerCase();
  const items = reviewFavorites.filter((item) => !query || favoriteSearchText(item).includes(query)).reverse();
  $("reviewCount").textContent = query ? `匹配 ${items.length} / ${reviewFavorites.length} 条` : `共 ${items.length} 条`;
  const empty = $("reviewEmpty");
  empty.hidden = items.length > 0;
  empty.textContent = reviewFavorites.length ? "没有匹配的收藏" : "还没有收藏。在视频页点单词卡片右上角的星标即可收藏。";
  $("reviewList").replaceChildren(...items.map(renderReviewCard));
}

async function refreshReview() {
  reviewFavorites = await fileSync.loadFavorites();
  renderReview();
}

async function removeFavorite(item) {
  const key = String(item.text || "").trim().toLowerCase();
  const favorites = (await fileSync.loadFavorites()).filter((entry) => String(entry?.text || "").trim().toLowerCase() !== key);
  await chrome.storage.local.set({ [fileSync.FAVORITES_KEY]: favorites });
}

$("reviewSearch").addEventListener("input", renderReview);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[fileSync.FAVORITES_KEY]) refreshReview();
});

refreshReview();
