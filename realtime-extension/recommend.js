// ---------- 视频推荐 ----------
// 数据由 english_video_recommendation.json 决定，本页只负责渲染。
// 现阶段数据随扩展打包（data/english_video_recommendation.json）；
// 后期 LanguageResources 服务提供接口后，把地址填入 REMOTE_DATA_URL 即自动优先走远程。
const REMOTE_DATA_URL = ""; // LanguageResources 服务接口地址，例如 https://xxx/api/english-video-recommendation

const recommendSection = document.getElementById("section-recommend");
const recommendGrid = document.getElementById("recommendGrid");
const recommendSearch = document.getElementById("recommendSearch");
const recommendSite = document.getElementById("recommendSite");
const recommendCats = document.getElementById("recommendCats");
const recommendStatus = document.getElementById("recommendStatus");
const recommendMore = document.getElementById("recommendMore");

const RECOMMEND_PAGE_SIZE = 60;
let recommendData = null;          // 解析后的 JSON
let recommendVideos = [];          // 拍平后的视频列表
let recommendFilter = { category: "", site: "", query: "" };
let recommendShown = 0;            // 当前已渲染条数（分页）

function esc(text) {
  return String(text ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

// 数据加载：远程接口优先（填了地址才启用），失败回退到扩展内打包文件
async function loadRecommendData() {
  if (REMOTE_DATA_URL) {
    try {
      const response = await fetch(REMOTE_DATA_URL);
      if (response.ok) return await response.json();
    } catch (_error) {
      // 远程失败时回退到打包数据
    }
  }
  const response = await fetch(chrome.runtime.getURL("data/english_video_recommendation.json"));
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json();
}

function flattenVideos(data) {
  const videos = [];
  for (const site of data.sites || []) {
    for (const collection of site.collections || []) {
      for (const resource of collection.resources || []) {
        const url = resource.url || resource.videoUrl;
        if (!url) continue;
        videos.push({
          id: resource.id || url,
          title: resource.title || resource.videoTitle || "未命名视频",
          url,
          thumbnail: resource.thumbnail || "",
          creator: resource.creator || "",
          collectionName: resource.collectionName || collection.collectionName || "",
          platform: resource.platform || site.siteName || site.siteKey,
          category: resource.category || "",
          categoryName: resource.categoryName || "",
          duration: resource.duration || "",
          cefrLevel: resource.cefrLevel || "",
          difficulty: resource.difficulty || "",
          learningValue: resource.learningValue || "",
          tags: Array.isArray(resource.tags) ? resource.tags.join(" ") : "",
        });
      }
    }
  }
  return videos;
}

function buildCategoryChips() {
  // 平台选项来自数据本身，不写死
  const platforms = [...new Set(recommendVideos.map((video) => video.platform).filter(Boolean))];
  recommendSite.innerHTML = '<option value="">全部平台</option>' +
    platforms.map((platform) => `<option value="${esc(platform)}">${esc(platform)}</option>`).join("");
  const counts = new Map();
  for (const video of recommendVideos) {
    const key = video.category || "other";
    const entry = counts.get(key) || { name: video.categoryName || key, count: 0 };
    entry.count += 1;
    if (!entry.name && video.categoryName) entry.name = video.categoryName;
    counts.set(key, entry);
  }
  const chips = [{ key: "", name: "全部", count: recommendVideos.length }];
  for (const [key, entry] of counts) chips.push({ key, name: entry.name, count: entry.count });
  recommendCats.innerHTML = chips.map((chip) =>
    `<button class="recommend-cat" type="button" data-category="${esc(chip.key)}">${esc(chip.name)}<span>${chip.count}</span></button>`
  ).join("");
}

function filteredVideos() {
  const { category, site, query } = recommendFilter;
  const keyword = query.trim().toLowerCase();
  return recommendVideos.filter((video) => {
    if (category && video.category !== category) return false;
    if (site && video.platform !== site) return false;
    if (keyword) {
      const haystack = `${video.title} ${video.creator} ${video.collectionName} ${video.tags || ""}`.toLowerCase();
      if (!haystack.includes(keyword)) return false;
    }
    return true;
  });
}

function videoCard(video) {
  const level = video.cefrLevel || video.difficulty || "";
  const meta = [video.platform, video.duration, level].filter(Boolean).map((item) => `<span>${esc(item)}</span>`).join("");
  const source = video.collectionName || video.creator;
  return `
    <a class="recommend-card" href="${esc(video.url)}" target="_blank" rel="noopener noreferrer">
      <span class="recommend-thumb"><img src="${esc(video.thumbnail)}" alt="" loading="lazy">${meta ? `<span class="recommend-meta">${meta}</span>` : ""}</span>
      <span class="recommend-body">
        <span class="recommend-title">${esc(video.title)}</span>
        ${source ? `<span class="recommend-source">${esc(source)}</span>` : ""}
        ${video.learningValue ? `<span class="recommend-value">${esc(video.learningValue)}</span>` : ""}
      </span>
    </a>`;
}

function renderRecommendPage(reset) {
  const videos = filteredVideos();
  if (reset) {
    recommendShown = 0;
    recommendGrid.innerHTML = "";
  }
  const page = videos.slice(recommendShown, recommendShown + RECOMMEND_PAGE_SIZE);
  recommendShown += page.length;
  recommendGrid.insertAdjacentHTML("beforeend", page.map(videoCard).join(""));
  recommendMore.hidden = recommendShown >= videos.length;
  recommendStatus.textContent = videos.length
    ? `共 ${videos.length} 个视频，已显示 ${recommendShown} 个`
    : "没有符合条件的学习视频";
}

function applyRecommendFilter(reset = true) {
  recommendFilter = {
    category: recommendCats.querySelector(".recommend-cat.is-active")?.dataset.category || "",
    site: recommendSite.value,
    query: recommendSearch.value,
  };
  renderRecommendPage(reset);
}

async function ensureRecommendLoaded() {
  if (recommendData) return;
  recommendStatus.textContent = "正在加载视频推荐数据…";
  try {
    recommendData = await loadRecommendData();
    recommendVideos = flattenVideos(recommendData);
    buildCategoryChips();
    recommendCats.querySelector('[data-category=""]')?.classList.add("is-active");
    applyRecommendFilter();
  } catch (error) {
    recommendStatus.textContent = `视频推荐数据加载失败：${error?.message || error}`;
    recommendStatus.classList.add("is-error");
  }
}

recommendCats.addEventListener("click", (event) => {
  const chip = event.target.closest(".recommend-cat");
  if (!chip) return;
  recommendCats.querySelectorAll(".recommend-cat").forEach((item) => item.classList.toggle("is-active", item === chip));
  applyRecommendFilter();
});
recommendSite.addEventListener("change", () => applyRecommendFilter());
recommendSearch.addEventListener("input", () => applyRecommendFilter());
recommendMore.addEventListener("click", () => renderRecommendPage(false));

// 懒加载：7MB 数据只在首次打开“视频推荐”卡片时解析
if (recommendSection) {
  if (!recommendSection.hidden) void ensureRecommendLoaded();
  new MutationObserver(() => {
    if (!recommendSection.hidden) void ensureRecommendLoaded();
  }).observe(recommendSection, { attributes: true, attributeFilter: ["hidden"] });
}
