// 单词卡片：视频页的查词面板和设置页“收藏回顾”共用同一套渲染与读音逻辑，
// 保证两处卡片外观一致。样式见 word-card.css。
(() => {
  const EXAM_TAG_LABELS = { zk: "中考", gk: "高考", cet4: "四级", cet6: "六级", ky: "考研", toefl: "托福", ielts: "雅思", gre: "GRE" };
  const EXCHANGE_LABELS = { p: "过去式", d: "过去分词", i: "现在分词", 3: "第三人称单数", r: "比较级", t: "最高级", s: "复数" };
  const WEB_SPEECH_LANGS = { Chinese: "zh-CN", Japanese: "ja-JP", Korean: "ko-KR", English: "en-US" };

  function detectSourceLanguage(text) {
    if (/[\u3040-\u30ff\uff66-\uff9f]/.test(text)) return "Japanese";
    if (/[\uac00-\ud7af\u1100-\u11ff]/.test(text)) return "Korean";
    if (/[\u4e00-\u9fff]/.test(text)) return "Chinese";
    return "English";
  }

  // 读音：后台经有道 dictvoice 取回 MP3 播放；接口不可用时回退到浏览器内置语音。
  // 每个调用方各建一个实例，音频状态互不干扰。
  function createSpeaker() {
    let audio = null;

    function stop() {
      if (!audio) return;
      audio.pause();
      URL.revokeObjectURL(audio.src);
      audio = null;
    }

    function speakWithWebSpeech(text, button) {
      if (!window.speechSynthesis) {
        button?.classList.remove("speaking");
        return;
      }
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = WEB_SPEECH_LANGS[detectSourceLanguage(text)];
      // 优先用本机语音（Windows 自带，如 Microsoft Zira）；不指定时浏览器可能选联网语音，网络不通就没声音
      const localVoice = window.speechSynthesis.getVoices()
        .find((voice) => voice.localService && voice.lang.toLowerCase().startsWith(utterance.lang.split("-")[0]));
      if (localVoice) utterance.voice = localVoice;
      utterance.addEventListener("end", () => button?.classList.remove("speaking"));
      utterance.addEventListener("error", () => button?.classList.remove("speaking"));
      window.speechSynthesis.speak(utterance);
    }

    async function play(text, button) {
      stop();
      button.classList.add("speaking");
      let current = null;
      try {
        const res = await chrome.runtime.sendMessage({ type: "FETCH_PRONUNCIATION", text, lang: detectSourceLanguage(text) });
        if (!res?.ok) throw new Error(res?.error || "后台无响应");
        const bytes = Uint8Array.from(atob(res.data), (c) => c.charCodeAt(0));
        current = new Audio(URL.createObjectURL(new Blob([bytes], { type: res.mime || "audio/mpeg" })));
        audio = current;
        current.addEventListener("ended", () => {
          stop();
          button.classList.remove("speaking");
        });
        current.addEventListener("error", () => {
          stop();
          speakWithWebSpeech(text, button);
        });
        await current.play();
      } catch (_error) {
        if (audio === current) stop();
        speakWithWebSpeech(text, button);
      }
    }

    return { play, stop };
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function appendWordList(card, className, items) {
    if (!items?.length) return;
    const list = element("ul", className);
    for (const text of items) list.appendChild(element("li", "", text));
    card.appendChild(list);
  }

  // item 为词典返回的词条数据；onSpeak(text, button) 用于播放读音
  function renderWordCard(item, { onSpeak } = {}) {
    const card = element("div", "rt-word-card");

    const head = element("div", "rt-word-card-head");
    head.appendChild(element("strong", "", item.word));
    if (item.usphone && item.ukphone) {
      head.appendChild(element("span", "rt-word-phonetic", `美 /${item.usphone}/  英 /${item.ukphone}/`));
    } else if (item.phonetic) {
      head.appendChild(element("span", "rt-word-phonetic", item.phonetic));
    }
    const speak = element("button", "rt-word-speak");
    speak.type = "button";
    speak.title = "播放读音";
    speak.setAttribute("aria-label", `播放 ${item.word} 的读音`);
    speak.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4zM16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    speak.addEventListener("click", (event) => {
      event.stopPropagation();
      onSpeak?.(item.word, speak);
    });
    head.appendChild(speak);
    card.appendChild(head);

    const tags = [];
    if (item.oxford) tags.push("牛津");
    if (item.collins) tags.push(`柯林斯 ${"★".repeat(item.collins)}`);
    for (const tag of String(item.tag || "").split(/\s+/).filter(Boolean)) {
      tags.push(EXAM_TAG_LABELS[tag] || tag);
    }
    if (tags.length) {
      const tagRow = element("div", "rt-word-tags");
      for (const text of tags) tagRow.appendChild(element("span", "rt-word-tag", text));
      card.appendChild(tagRow);
    }

    appendWordList(card, "rt-word-list", item.translation);
    appendWordList(card, "rt-word-list rt-word-defs", item.definition);

    const exchanges = (item.exchanges || [])
      .map((entry) => {
        const [type, value] = String(entry || "").split(/:(.+)/);
        return value ? `${EXCHANGE_LABELS[type] || type} ${value}` : "";
      })
      .filter(Boolean);
    if (item.original) exchanges.unshift(`原形 ${item.original}`);
    if (item.forms?.length) exchanges.push(...item.forms);
    if (exchanges.length) card.appendChild(element("div", "rt-word-exchange", exchanges.join(" · ")));

    if (item.phrases?.length) {
      const phrases = element("div", "rt-word-phrases");
      for (const phrase of item.phrases) {
        const row = element("div");
        row.appendChild(element("span", "", phrase.word));
        if (phrase.translation) row.appendChild(element("span", "", phrase.translation));
        phrases.appendChild(row);
      }
      card.appendChild(phrases);
    }

    if (item.examples?.length) {
      const examples = element("div", "rt-word-examples");
      for (const example of item.examples) {
        const row = element("p");
        row.append(element("span", "", example.en), element("span", "", example.zh || ""));
        examples.appendChild(row);
      }
      card.appendChild(examples);
    }
    return card;
  }

  function aiText(box, className, text) {
    const row = element("p", className, text);
    box.appendChild(row);
    return row;
  }

  function makeAiLabel(text) {
    return element("span", "rt-word-label", text);
  }

  // data 为后台 EXPLAIN_AI 返回的 data；没有任何可显示的内容时返回 null
  function renderAiResult(data) {
    data = data && typeof data === "object" ? data : {};
    const result = element("div", "rt-word-ai-result");
    if (data.translation) aiText(result, "rt-word-ai-translation", data.translation);
    for (const definition of Array.isArray(data.definitions) ? data.definitions : []) {
      if (!definition || typeof definition !== "object") continue;
      const row = aiText(result, "rt-word-ai-def", [definition.pos, definition.meaning].filter(Boolean).join(" "));
      if (definition.example?.source) {
        const exampleText = `${definition.example.source} ${definition.example.target || ""}`.trim();
        row.appendChild(element("span", "", exampleText));
      }
    }
    if (data.contextual_analysis) {
      aiText(result, "rt-word-ai-note", data.contextual_analysis).prepend(makeAiLabel("场景解析"));
    }
    // 单词、短语、短句共用同一套返回结构，例句都是 {source, target}
    const examples = (Array.isArray(data.examples) ? data.examples : []).filter((example) => example?.source);
    if (examples.length) {
      const list = element("div", "rt-word-ai-examples");
      list.appendChild(makeAiLabel("例句"));
      for (const example of examples) {
        const row = aiText(list, "rt-word-ai-example", example.source);
        if (example.target) row.appendChild(element("span", "", example.target));
      }
      result.appendChild(list);
    }
    return result.childElementCount ? result : null;
  }

  globalThis.VoxelyreWordCard = { detectSourceLanguage, createSpeaker, renderWordCard, renderAiResult };
})();
