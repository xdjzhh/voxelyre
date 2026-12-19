// 动效行为（popup 与设置页共用），样式见 fx.css。
// 1 粒子背景  2 聚光卡片追踪  3 面板切换：h1 拆字 + 模糊滑入  4 滚动交错入场
// 5 点击火花  6 主按钮磁吸  7 水波纹  8 侧栏滑动指示条  9 状态文字变化弹跳
// 系统开启“减少动态效果”时跳过 1/5/6，其余由 fx.css 的降级规则关闭。
(() => {
  if (window.VoxelyreFx) return;
  window.VoxelyreFx = true;

  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  // 动效层只是加法：任何一步出错都不能影响页面本身的功能
  const safe = (init) => { try { init(); } catch (error) { console.warn("[fx]", error); } };

  /* 1. 粒子背景：冰蓝小点缓慢上浮，鼠标靠近时轻轻散开 */
  function initParticles() {
    if (reduced) return;
    const host = $(".popup-shell") || document.body;
    const canvas = document.createElement("canvas");
    canvas.id = "fx-particles";
    canvas.setAttribute("aria-hidden", "true");
    host.appendChild(canvas);
    const context = canvas.getContext("2d");
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const mouse = { x: -9999, y: -9999 };
    let width = 0;
    let height = 0;
    let dots = [];
    let clock = 0;

    const spawn = () => ({
      x: Math.random() * width,
      y: Math.random() * height,
      r: 0.8 + Math.random() * 1.6,
      vx: (Math.random() - 0.5) * 0.18,
      vy: -0.08 - Math.random() * 0.22,
      alpha: 0.25 + Math.random() * 0.45,
      phase: Math.random() * Math.PI * 2,
    });
    const resize = () => {
      width = canvas.clientWidth || window.innerWidth;
      height = canvas.clientHeight || window.innerHeight;
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      const count = Math.min(70, Math.max(8, Math.round((width * height) / 16000)));
      dots = Array.from({ length: count }, spawn);
    };
    const frame = () => {
      clock += 0.016;
      context.clearRect(0, 0, width, height);
      for (const dot of dots) {
        const dx = dot.x - mouse.x;
        const dy = dot.y - mouse.y;
        const distanceSq = dx * dx + dy * dy;
        if (distanceSq < 14400) {
          const distance = Math.sqrt(distanceSq) || 1;
          const force = ((120 - distance) / 120) * 0.6;
          dot.x += (dx / distance) * force;
          dot.y += (dy / distance) * force;
        }
        dot.x += dot.vx;
        dot.y += dot.vy;
        if (dot.y < -10) { dot.y = height + 10; dot.x = Math.random() * width; }
        if (dot.x < -10) dot.x = width + 10;
        else if (dot.x > width + 10) dot.x = -10;
        const alpha = dot.alpha * (0.65 + 0.35 * Math.sin(clock * 1.4 + dot.phase));
        context.beginPath();
        context.arc(dot.x, dot.y, dot.r, 0, Math.PI * 2);
        // 用较深的冰蓝并带一圈柔光：浅底色上太浅的点会显成灰点
        context.fillStyle = `rgba(79, 134, 196, ${(alpha * 0.9).toFixed(3)})`;
        context.shadowColor = `rgba(118, 169, 220, ${(alpha * 0.6).toFixed(3)})`;
        context.shadowBlur = 8;
        context.fill();
      }
      window.requestAnimationFrame(frame);
    };

    window.addEventListener("resize", resize);
    window.addEventListener("pointermove", (event) => {
      const rect = canvas.getBoundingClientRect();
      mouse.x = event.clientX - rect.left;
      mouse.y = event.clientY - rect.top;
    }, { passive: true });
    document.addEventListener("pointerleave", () => { mouse.x = -9999; mouse.y = -9999; });
    resize();
    frame();
  }

  /* 2. 聚光卡片：把鼠标相对坐标写进 --mx/--my，渐变由 fx.css 伪元素负责（事件委托，动态生成的卡片也生效） */
  function initSpotlight() {
    const selector = ".note-card, .panel, .side-nav, .account-card, .review-item";
    document.addEventListener("pointermove", (event) => {
      const target = event.target instanceof Element ? event.target.closest(selector) : null;
      if (!target) return;
      const rect = target.getBoundingClientRect();
      target.style.setProperty("--mx", `${event.clientX - rect.left}px`);
      target.style.setProperty("--my", `${event.clientY - rect.top}px`);
    }, { passive: true });
  }

  /* 3. 面板切换：h1 逐字出现 + 整张卡片模糊滑入；监听 hidden 属性，不碰 options.js 的切换逻辑 */
  function splitTitle(heading) {
    const text = heading.textContent.trim();
    heading.textContent = "";
    Array.from(text).forEach((char, index) => {
      const span = document.createElement("span");
      span.className = "fx-ch";
      span.style.setProperty("--i", String(index));
      span.textContent = char === " " ? "\u00a0" : char;
      heading.appendChild(span);
    });
    heading.classList.add("fx-split");
  }
  function enterPanel(panel) {
    if (panel.hidden) return;
    panel.classList.remove("fx-enter");
    void panel.offsetWidth;
    panel.classList.add("fx-enter");
    const heading = panel.querySelector("h1");
    if (heading) splitTitle(heading);
  }
  function initPanels() {
    const panels = $$(".panel");
    if (!panels.length) return;
    const observer = new MutationObserver((records) => {
      for (const record of records) if (!record.target.hidden) enterPanel(record.target);
    });
    for (const panel of panels) {
      observer.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
      panel.addEventListener("animationend", (event) => {
        if (event.target === panel) panel.classList.remove("fx-enter");
      });
    }
    const current = panels.find((panel) => !panel.hidden);
    if (current) enterPanel(current);
  }

  /* 4. 滚动交错入场：静态的 .row 直接观察；列表容器（收藏回顾 / 网站 / 额度）由 options.js 动态填充，监听 childList 补观察 */
  function initReveal() {
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("fx-in");
        observer.unobserve(entry.target);
      }
    }, { rootMargin: "0px 0px -6% 0px" });
    const reveal = (element) => {
      if (!(element instanceof Element) || element.classList.contains("fx-reveal")) return;
      element.classList.add("fx-reveal");
      const siblings = element.parentElement ? Array.from(element.parentElement.children) : [element];
      element.style.setProperty("--d", String(Math.min(siblings.indexOf(element), 8)));
      observer.observe(element);
    };
    $$(".row, .quota-item").forEach(reveal);
    for (const selector of ["#reviewList", "#siteList", "#quotaList"]) {
      const container = $(selector);
      if (!container) continue;
      const scan = () => Array.from(container.children).forEach(reveal);
      new MutationObserver(scan).observe(container, { childList: true });
      scan();
    }
  }

  /* 5. 点击火花：主按钮 / 扩展开关 / 导航项点击时向四周溅出冰蓝小点 */
  function initSparks() {
    if (reduced) return;
    const selector = ".primary-button, .extension-toggle, .nav-item";
    document.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target.closest(selector) : null;
      if (!target) return;
      const rect = target.getBoundingClientRect();
      const cx = event.clientX || rect.left + rect.width / 2;
      const cy = event.clientY || rect.top + rect.height / 2;
      const count = 8;
      for (let index = 0; index < count; index += 1) {
        const spark = document.createElement("span");
        spark.className = "fx-spark";
        const size = 3 + Math.random() * 3;
        spark.style.cssText = `left:${cx}px;top:${cy}px;width:${size}px;height:${size}px`;
        document.body.appendChild(spark);
        const angle = (Math.PI * 2 * index) / count + Math.random() * 0.5;
        const distance = 18 + Math.random() * 26;
        spark.animate([
          { transform: "translate(-50%, -50%) scale(1)", opacity: 1 },
          { transform: `translate(calc(-50% + ${Math.cos(angle) * distance}px), calc(-50% + ${Math.sin(angle) * distance}px)) scale(0)`, opacity: 0 },
        ], { duration: 480 + Math.random() * 200, easing: "cubic-bezier(.2, .7, .3, 1)" }).onfinish = () => spark.remove();
      }
    });
  }

  /* 6. 磁吸：主按钮向鼠标方向轻微偏移，离开后复位 */
  function initMagnet() {
    if (reduced) return;
    for (const button of $$(".primary-button")) {
      button.addEventListener("pointermove", (event) => {
        const rect = button.getBoundingClientRect();
        const dx = (event.clientX - rect.left) / rect.width - 0.5;
        const dy = (event.clientY - rect.top) / rect.height - 0.5;
        button.style.transform = `translate(${(dx * 6).toFixed(1)}px, ${(dy * 4 - 1).toFixed(1)}px)`;
      });
      button.addEventListener("pointerleave", () => { button.style.transform = ""; });
    }
  }

  /* 7. 水波纹：次按钮 / 导航项 / 图标按钮按下时从点击处扩散 */
  function initRipple() {
    const selector = ".ghost-button, .nav-item, .icon-button";
    document.addEventListener("pointerdown", (event) => {
      const target = event.target instanceof Element ? event.target.closest(selector) : null;
      if (!target) return;
      const rect = target.getBoundingClientRect();
      const size = Math.max(rect.width, rect.height) * 2.2;
      const x = (event.clientX || rect.left + rect.width / 2) - rect.left - size / 2;
      const y = (event.clientY || rect.top + rect.height / 2) - rect.top - size / 2;
      const ripple = document.createElement("span");
      ripple.className = "fx-ripple";
      ripple.style.cssText = `width:${size}px;height:${size}px;left:${x}px;top:${y}px`;
      target.appendChild(ripple);
      ripple.addEventListener("animationend", () => ripple.remove(), { once: true });
    });
  }

  /* 8. 侧栏滑动指示条：一枚冰蓝玻璃片跟随当前激活的导航项滑动 */
  function initNavIndicator() {
    const nav = $(".side-nav");
    if (!nav) return;
    const indicator = document.createElement("span");
    indicator.className = "nav-indicator";
    nav.appendChild(indicator);
    const move = () => {
      const active = nav.querySelector(".nav-item.is-active");
      if (!active) { indicator.classList.remove("fx-ready"); return; }
      const navRect = nav.getBoundingClientRect();
      const activeRect = active.getBoundingClientRect();
      indicator.style.width = `${activeRect.width}px`;
      indicator.style.height = `${activeRect.height}px`;
      indicator.style.transform = `translate(${activeRect.left - navRect.left - nav.clientLeft}px, ${activeRect.top - navRect.top - nav.clientTop}px)`;
      if (!indicator.classList.contains("fx-ready")) indicator.classList.add("fx-ready");
    };
    // 只响应导航项的 class 变化；指示条自己的 class 变化必须忽略，否则观察器会把自己无限触发
    const observer = new MutationObserver((records) => {
      if (records.some((record) => record.target !== indicator)) move();
    });
    observer.observe(nav, { attributes: true, subtree: true, attributeFilter: ["class"] });
    window.addEventListener("resize", move);
    window.addEventListener("load", move);
    requestAnimationFrame(() => requestAnimationFrame(move));
  }

  /* 9. 状态文字变化时弹一下，让“已保存 / 已导入 N 条”这类反馈更容易被注意到 */
  function initStatusPop() {
    const targets = $$(".row-status, .session-status, #favoritesFileStatus, #favoritesCount, #reviewCount, #accountHint");
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        const element = record.target.nodeType === Node.TEXT_NODE ? record.target.parentElement : record.target;
        if (!element || !element.textContent.trim()) continue;
        element.classList.remove("fx-pop");
        void element.offsetWidth;
        element.classList.add("fx-pop");
      }
    });
    for (const element of targets) observer.observe(element, { childList: true, characterData: true, subtree: true });
  }

  safe(initParticles);
  safe(initSpotlight);
  safe(initPanels);
  safe(initReveal);
  safe(initSparks);
  safe(initMagnet);
  safe(initRipple);
  safe(initNavIndicator);
  safe(initStatusPop);
})();
