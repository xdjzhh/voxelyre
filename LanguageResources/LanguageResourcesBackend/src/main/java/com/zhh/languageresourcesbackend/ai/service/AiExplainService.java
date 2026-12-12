package com.zhh.languageresourcesbackend.ai.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.io.ResourceLoader;
import org.springframework.stereotype.Service;
import org.springframework.util.StreamUtils;

import javax.annotation.PostConstruct;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 选中文本的 AI 解释与纯翻译：调用 OpenAI 兼容的 chat/completions 接口。
 * 用哪些模型，由 ai-chains.json 里的 explain / translate 两条链决定（见 AiChainConfig）：
 * 每次请求从「模型 × Key」里随机挑一个开始，失败（网络错误、报错、返回空或非 JSON）就换下一个，全部失败才算这条链失败。
 * 被限流（HTTP 429 / 1302 / 1305）的 Key 冷却 60 秒，期间直接跳过，不再重试。
 * 这里只负责统一的调用方式，以及每条链自己的提示词和参数。
 * 提示词基于沉浸式翻译的智谱划词提示词（resources/prompts/zhipu-selection-system.txt），
 * 已改为单词、短语、短句共用同一套输出结构：translation / contextual_analysis / examples 三个字段。
 * 请求参数（temperature / top_p / max_tokens）也与其保持一致。
 */
@Service
public class AiExplainService {

    private static final Logger log = LoggerFactory.getLogger(AiExplainService.class);

    private static final String CHAT_COMPLETIONS_PATH = "/chat/completions";
    private static final String EXPLAIN_CHAIN = "explain";
    private static final String TRANSLATE_CHAIN = "translate";
    private static final String USER_PROMPT = "【Content to Translate】:\n\"{{text}}\"";
    private static final String TRANSLATE_SYSTEM_PROMPT = "You are a translation engine. Translate the user's text into %s. Output ONLY the translation, with no explanation, no quotes and no lists.";
    private static final String DEFAULT_TRANSLATE_TO = "Simplified Chinese";
    private static final String DEFAULT_FROM = "English";
    private static final String DEFAULT_TO = "Chinese (Simplified)";
    /** 上下文最多带入的字符数，避免超出模型输入 */
    private static final int MAX_CONTEXT_CHARS = 2000;
    /** 链里一个可用目标都没有时返回的提示（没配模型、Key 为空，或 Key 都在限流冷却中） */
    private static final String NO_TARGET_MESSAGE = "模型链没有可用目标（没配模型、Key 为空，或 Key 都在限流冷却中）";

    /** 提示词位置：默认读 jar 内的文件；通过环境变量 AI_PROMPT_PATH 指向挂载的文件即可免重新 build */
    @Value("${ai.prompt-path:classpath:prompts/zhipu-selection-system.txt}")
    private String promptPath;

    private final ObjectMapper objectMapper;
    private final ResourceLoader resourceLoader;
    private final AiChainConfig chainConfig;
    private String systemPrompt;

    public AiExplainService(ObjectMapper objectMapper, ResourceLoader resourceLoader, AiChainConfig chainConfig) {
        this.objectMapper = objectMapper;
        this.resourceLoader = resourceLoader;
        this.chainConfig = chainConfig;
    }

    // @Value 字段在构造方法之后才注入，所以提示词要在这里读
    @PostConstruct
    void loadPrompt() throws IOException {
        try (InputStream in = resourceLoader.getResource(promptPath.trim()).getInputStream()) {
            this.systemPrompt = StreamUtils.copyToString(in, StandardCharsets.UTF_8);
        }
        log.info("AI prompt loaded from {} ({} chars)", promptPath.trim(), systemPrompt.length());
    }

    public Map<String, Object> explain(String text, String context, String from, String to) {
        List<AiChainConfig.Candidate> candidates = chainConfig.candidates(EXPLAIN_CHAIN);
        if (candidates.isEmpty()) {
            return envelope(503, "explain " + NO_TARGET_MESSAGE, null, null);
        }
        String source = from == null || from.trim().isEmpty() ? DEFAULT_FROM : from.trim();
        String target = to == null || to.trim().isEmpty() ? DEFAULT_TO : to.trim();
        String contextText = context == null ? "" : context.trim();
        if (contextText.length() > MAX_CONTEXT_CHARS) {
            contextText = contextText.substring(contextText.length() - MAX_CONTEXT_CHARS);
        }
        String systemPrompt = buildSystemPrompt(source, target, contextText);
        String userPrompt = USER_PROMPT.replace("{{text}}", text.trim());
        // 逐个尝试本次的候选目标，失败（网络错误、限流、返回空或非 JSON）就换下一个
        for (AiChainConfig.Candidate candidate : candidates) {
            Target current = new Target(candidate);
            JsonNode data;
            try {
                data = objectMapper.readTree(extractJson(chat(current, systemPrompt, userPrompt)));
                if (!data.isObject()) {
                    throw new IOException("response is not a JSON object: " + data);
                }
            } catch (IOException error) {
                log.warn("explain step {} failed, trying next: {}", current.model, error.getMessage());
                continue;
            }
            log.info("AI explain served by model {}", current.model);
            return envelope(200, "OK", data, current.model);
        }
        return envelope(502, "AI 服务暂时不可用，请稍后重试", null, null);
    }

    /**
     * 纯翻译（无 Key 网页词典未命中时的补充，排在服务器 ECDICT 之前）。
     * 候选目标由 ai-chains.json 的 translate 链决定：失败就换下一个，全部失败返回 502。
     */
    public Map<String, Object> translate(String text, String to) {
        String q = text == null ? "" : text.trim();
        if (q.isEmpty()) {
            return envelope(400, "text 不能为空", null, null);
        }
        // 目标语言用英文语言名传入（如 English / Japanese）；限制字符集，避免借参数注入指令
        String targetLanguage = to == null ? "" : to.trim();
        if (targetLanguage.isEmpty()) {
            targetLanguage = DEFAULT_TRANSLATE_TO;
        } else if (!targetLanguage.matches("[A-Za-z][A-Za-z ()-]{0,39}")) {
            return envelope(400, "to 必须是英文语言名，如 English、Japanese", null, null);
        }
        List<AiChainConfig.Candidate> candidates = chainConfig.candidates(TRANSLATE_CHAIN);
        if (candidates.isEmpty()) {
            return envelope(503, "translate " + NO_TARGET_MESSAGE, null, null);
        }
        for (AiChainConfig.Candidate candidate : candidates) {
            Target target = new Target(candidate);
            try {
                String translation = requestTranslation(target, q, targetLanguage);
                log.info("AI translate served by model {}", target.model);
                return envelope(200, "OK", translation, target.model);
            } catch (IOException error) {
                log.warn("translate step failed, trying next: {}", error.getMessage());
            }
        }
        return envelope(502, "翻译服务暂时不可用", null, null);
    }

    /** 一个可调用的目标：接口地址 + Key + 模型名，以及配置里给这个模型写的附加请求参数 */
    private class Target {
        private final String baseUrl;
        private final String apiKey;
        private final String model;
        private final long cooldownSeconds;
        private final Map<String, Object> params;

        Target(AiChainConfig.Candidate candidate) {
            AiChainConfig.Model model = candidate.getModel();
            this.baseUrl = model.getUrl() == null ? "" : model.getUrl().trim();
            this.apiKey = candidate.getApiKey();
            this.model = model.getModel() == null ? "" : model.getModel().trim();
            this.cooldownSeconds = candidate.getCooldownSeconds();
            this.params = model.getParams() == null ? Collections.<String, Object>emptyMap() : model.getParams();
        }
    }

    private String buildSystemPrompt(String from, String to, String contextText) {
        return systemPrompt
                .replace("{{from}}", from)
                .replace("{{to}}", to)
                .replace("{{context_text}}", contextText);
    }

    /** explain 链的调用函数：划词解释的提示词和参数，返回 choices[0].message.content */
    private String chat(Target target, String systemPrompt, String userPrompt) throws IOException {
        ObjectNode body = objectMapper.createObjectNode();
        ArrayNode messages = body.putArray("messages");
        messages.addObject().put("role", "system").put("content", systemPrompt);
        messages.addObject().put("role", "user").put("content", userPrompt);
        body.put("temperature", 0.01);
        body.put("top_p", 0.1);
        body.put("max_tokens", 2048);
        return callModel(target, body);
    }

    /** translate 链的调用函数：只做翻译的提示词和参数，返回清洗后的译文 */
    private String requestTranslation(Target target, String text, String targetLanguage) throws IOException {
        // 直接传文本时 Hunyuan-MT-7B 会当成通用助手（整句输入时给建议、不翻译），必须用系统指令限定只做翻译
        ObjectNode body = objectMapper.createObjectNode();
        ArrayNode messages = body.putArray("messages");
        messages.addObject().put("role", "system").put("content", String.format(TRANSLATE_SYSTEM_PROMPT, targetLanguage));
        messages.addObject().put("role", "user").put("content", text);
        body.put("temperature", 0.0);
        body.put("max_tokens", 256);
        String raw;
        try {
            raw = callModel(target, body);
        } catch (IOException error) {
            // 带上模型名，日志里才能看出是哪一步失败
            throw new IOException(target.model + ": " + error.getMessage(), error);
        }
        String translation = cleanTranslation(raw);
        if (translation.isEmpty()) {
            throw new IOException(target.model + ": empty translation");
        }
        return translation;
    }

    /** 通用模型（如天翼 Xing）的译文可能带 Markdown 加粗，或给整句包一层引号，这里去掉 */
    private static String cleanTranslation(String text) {
        String cleaned = text.replace("**", "").trim();
        String quotes = "\"“”'‘’「」『』";
        if (cleaned.length() >= 2 && quotes.indexOf(cleaned.charAt(0)) >= 0 && quotes.indexOf(cleaned.charAt(cleaned.length() - 1)) >= 0) {
            cleaned = cleaned.substring(1, cleaned.length() - 1).trim();
        }
        return cleaned;
    }

    /**
     * 统一的调用方式，所有链的每个模型都走这里：补上 model 和该模型在配置里写的附加参数，然后请求 chat/completions。
     * 个别模型不接受附加参数（HTTP 400）时，去掉参数重试一次。
     */
    private String callModel(Target target, ObjectNode body) throws IOException {
        body.put("model", target.model);
        if (target.params.isEmpty()) {
            return request(target, objectMapper.writeValueAsBytes(body));
        }
        ObjectNode withParams = body.deepCopy();
        for (Map.Entry<String, Object> param : target.params.entrySet()) {
            withParams.set(param.getKey(), objectMapper.valueToTree(param.getValue()));
        }
        try {
            return request(target, objectMapper.writeValueAsBytes(withParams));
        } catch (IOException error) {
            if (error.getMessage() != null && error.getMessage().contains("HTTP 400")) {
                return request(target, objectMapper.writeValueAsBytes(body));
            }
            throw error;
        }
    }

    private String request(Target target, byte[] payload) throws IOException {
        JsonNode root = objectMapper.readTree(post(target, payload));
        String content = root.path("choices").path(0).path("message").path("content").asText("");
        if (content.isEmpty()) {
            throw new IOException("empty choices[0].message.content: " + root);
        }
        return content;
    }

    private String post(Target target, byte[] payload) throws IOException {
        String endpoint = target.baseUrl;
        if (endpoint.endsWith("/")) {
            endpoint = endpoint.substring(0, endpoint.length() - 1);
        }
        HttpURLConnection conn = (HttpURLConnection) new URL(endpoint + CHAT_COMPLETIONS_PATH).openConnection();
        conn.setRequestMethod("POST");
        conn.setConnectTimeout(10000);
        conn.setReadTimeout(60000);
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "application/json");
        conn.setRequestProperty("Authorization", "Bearer " + target.apiKey);
        conn.setFixedLengthStreamingMode(payload.length);
        try {
            try (OutputStream out = conn.getOutputStream()) {
                out.write(payload);
            }
            int status = conn.getResponseCode();
            boolean ok = status >= 200 && status < 300;
            InputStream stream = ok ? conn.getInputStream() : conn.getErrorStream();
            String raw = stream == null ? "" : StreamUtils.copyToString(stream, StandardCharsets.UTF_8);
            if (ok) {
                return raw;
            }
            String errorCode = "";
            String errorMessage = "";
            try {
                JsonNode error = objectMapper.readTree(raw).path("error");
                errorCode = error.path("code").asText("");
                errorMessage = error.path("message").asText("");
            } catch (IOException ignored) {
                // 非 JSON 错误体，仅按 HTTP 状态处理
            }
            String message = "model HTTP " + status + " code=" + errorCode + " message=" + errorMessage;
            // 1302 并发限流、1305 服务过载、429：这把 Key 冷却一段时间，本次请求换下一个目标
            if ("1302".equals(errorCode) || "1305".equals(errorCode) || status == 429) {
                if (chainConfig.cool(target.apiKey, target.cooldownSeconds)) {
                    log.warn("AI key of model {} is rate limited ({}), cooling for {}s", target.model, message, target.cooldownSeconds);
                }
            }
            throw new IOException(message);
        } finally {
            conn.disconnect();
        }
    }

    /** 模型偶尔会包一层 markdown 代码块，这里只取第一个 { 到最后一个 } 之间的内容 */
    private static String extractJson(String content) {
        int start = content.indexOf('{');
        int end = content.lastIndexOf('}');
        return start >= 0 && end > start ? content.substring(start, end + 1) : content.trim();
    }

    private static Map<String, Object> envelope(int code, String message, Object data, String servedBy) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("code", code);
        result.put("message", message);
        result.put("data", data);
        if (servedBy != null) {
            result.put("model", servedBy);
        }
        return result;
    }

}
