package com.zhh.languageresourcesbackend.ai.service;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 模型链配置：读取 ai-chains.json，形如 {"translate": 链, "explain": 链, "brief": 链}。
 * 每条链是一个对象：strategy（random 随机 / sequential 按顺序）、cooldownSeconds（Key 被限流后的冷却秒数）、models（模型数组）。
 * 每个模型的 apiKey 可以写多个变量（同一平台的多个账号），一个变量里还可以用逗号或换行分隔多把 Key；
 * 一次请求的可选目标 = 模型 × Key，没有配值的 Key 直接忽略。Key 在加载配置时拆分好，调用时不再解析。
 * 兼容旧写法：链直接写成数组时按顺序调用，冷却 60 秒。
 * 文件变化后下一次调用自动重新加载（文件路径由环境变量 AI_CHAINS_PATH 指定），不用重启容器。
 */
@Component
public class AiChainConfig {

    private static final Logger log = LoggerFactory.getLogger(AiChainConfig.class);

    /** apiKey 写成 ${环境变量名} 时从环境变量取值，Key 仍然只放在 .env 里 */
    private static final Pattern ENV_REFERENCE = Pattern.compile("\\$\\{([A-Za-z_][A-Za-z0-9_]*)}");
    private static final String RANDOM = "random";
    private static final long DEFAULT_COOLDOWN_SECONDS = 60;

    /** 配置里的一个模型：接口地址 + 模型名 + Key，以及这个模型自己的附加请求参数（如 enable_thinking:false），不需要就不写 */
    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class Model {
        // 显式标注，字段才能被 JSON 正确赋值（不能依赖 getter 推断）
        @JsonProperty("url")
        private String url;
        @JsonProperty("model")
        private String model;
        /** 一个 ${环境变量名}，或者由多个组成的数组（同一平台的多个账号） */
        @JsonProperty("apiKey")
        private JsonNode apiKey;
        @JsonProperty("params")
        private Map<String, Object> params = new LinkedHashMap<>();

        public String getUrl() {
            return url;
        }

        public String getModel() {
            return model;
        }

        /** 配置里写的 Key 列表，每项是明文或 ${环境变量名} */
        public List<String> apiKeyRefs() {
            List<String> refs = new ArrayList<>();
            if (apiKey == null || apiKey.isNull()) {
                return refs;
            }
            if (apiKey.isTextual()) {
                refs.add(apiKey.asText());
            } else if (apiKey.isArray()) {
                for (JsonNode item : apiKey) {
                    if (item.isTextual()) {
                        refs.add(item.asText());
                    }
                }
            }
            return refs;
        }

        /** 取一把 Key 的实际值：明文原样返回，${环境变量名} 则读取环境变量，读不到返回空字符串 */
        public static String resolve(String ref) {
            String value = ref == null ? "" : ref.trim();
            Matcher reference = ENV_REFERENCE.matcher(value);
            if (reference.matches()) {
                String fromEnv = System.getenv(reference.group(1));
                return fromEnv == null ? "" : fromEnv.trim();
            }
            return value;
        }

        /** 把配置里的 Key 解析成实际可用的列表：每个变量按逗号、分号或换行拆成多把，去掉空的 */
        public List<String> resolveKeys() {
            List<String> keys = new ArrayList<>();
            for (String ref : apiKeyRefs()) {
                for (String part : resolve(ref).split("[,;\\r\\n]+")) {
                    if (!part.trim().isEmpty()) {
                        keys.add(part.trim());
                    }
                }
            }
            return keys;
        }

        public Map<String, Object> getParams() {
            return params;
        }
    }

    /** 一次请求可以用的一个调用目标：某个模型 + 一把 Key */
    public static class Candidate {
        private final Model model;
        private final String apiKey;
        private final long cooldownSeconds;

        Candidate(Model model, String apiKey, long cooldownSeconds) {
            this.model = model;
            this.apiKey = apiKey;
            this.cooldownSeconds = cooldownSeconds;
        }

        public Model getModel() {
            return model;
        }

        public String getApiKey() {
            return apiKey;
        }

        public long getCooldownSeconds() {
            return cooldownSeconds;
        }
    }

    /** 一条链：调用顺序（随机或按配置顺序）、冷却秒数、模型及其解析好的 Key */
    private static class Chain {
        private boolean random;
        private long cooldownSeconds = DEFAULT_COOLDOWN_SECONDS;
        private List<Entry> entries = Collections.emptyList();
    }

    /** 链里的一个模型和它解析好的 Key 列表（加载时拆分一次，调用时直接用） */
    private static class Entry {
        private final Model model;
        private final List<String> apiKeys;

        Entry(Model model, List<String> apiKeys) {
            this.model = model;
            this.apiKeys = apiKeys;
        }
    }

    private final ObjectMapper objectMapper;
    private final String path;
    private Map<String, Chain> chains = Collections.emptyMap();
    /** 已加载的文件的修改时间 */
    private long loadedModified = -1;
    /** 正在冷却的 Key → 冷却截止时间（毫秒时间戳）。同一个 Key 的所有模型共用，三条链之间也共用 */
    private final Map<String, Long> coolingKeys = new ConcurrentHashMap<>();

    public AiChainConfig(ObjectMapper objectMapper, @Value("${ai.chains-path:ai-chains.json}") String path) {
        this.objectMapper = objectMapper;
        this.path = path.trim();
    }

    /**
     * 取一条链本次请求可用的调用目标：模型 × Key，去掉没配值的 Key 和正在冷却的 Key；
     * random 时打乱顺序，sequential 时保持配置顺序。配置缺失或没有这条链时返回空列表
     */
    public List<Candidate> candidates(String name) {
        Chain chain = chain(name);
        long now = System.currentTimeMillis();
        List<Candidate> result = new ArrayList<>();
        int cooling = 0;
        for (Entry entry : chain.entries) {
            for (String key : entry.apiKeys) {
                Long until = coolingKeys.get(key);
                if (until != null) {
                    if (until > now) {
                        cooling++;
                        continue;
                    }
                    coolingKeys.remove(key, until);
                }
                result.add(new Candidate(entry.model, key, chain.cooldownSeconds));
            }
        }
        if (chain.random) {
            Collections.shuffle(result);
        }
        if (cooling > 0) {
            log.debug("AI chain {} skipped {} targets on cooling keys", name, cooling);
        }
        return result;
    }

    /** 把一把 Key 标记为冷却中；期间它的所有模型都不参与调用，到时间后自动恢复 */
    public boolean cool(String apiKey, long cooldownSeconds) {
        long until = System.currentTimeMillis() + cooldownSeconds * 1000;
        Long previous = coolingKeys.put(apiKey, until);
        return previous == null || previous <= System.currentTimeMillis();
    }

    private synchronized Chain chain(String name) {
        Path file = Paths.get(path);
        long modified;
        try {
            modified = Files.getLastModifiedTime(file).toMillis();
        } catch (IOException error) {
            log.warn("AI chains config {} not found", path);
            return new Chain();
        }
        if (modified != loadedModified) {
            load(file, modified);
        }
        Chain chain = chains.get(name);
        return chain == null ? new Chain() : chain;
    }

    private void load(Path file, long modified) {
        loadedModified = modified;
        try {
            JsonNode root = objectMapper.readTree(file.toFile());
            Map<String, Chain> loaded = new LinkedHashMap<>();
            if (root != null && root.isObject()) {
                Iterator<Map.Entry<String, JsonNode>> fields = root.fields();
                while (fields.hasNext()) {
                    Map.Entry<String, JsonNode> field = fields.next();
                    loaded.put(field.getKey(), parseChain(field.getValue()));
                }
            }
            chains = loaded;
            log.info("AI chains loaded from {}: {}", path, chains.keySet());
        } catch (IOException error) {
            // 文件写坏了就沿用上一次的配置，避免一次误编辑让所有模型都不可用
            log.warn("AI chains config {} is invalid, keeping previous chains: {}", path, error.getMessage());
        }
    }

    /** 对象是新写法（strategy / cooldownSeconds / models）；数组是旧写法，按顺序调用 */
    private Chain parseChain(JsonNode node) throws IOException {
        Chain chain = new Chain();
        JsonNode models = node;
        if (node != null && node.isObject()) {
            chain.random = RANDOM.equalsIgnoreCase(node.path("strategy").asText(""));
            chain.cooldownSeconds = node.path("cooldownSeconds").asLong(DEFAULT_COOLDOWN_SECONDS);
            models = node.path("models");
        }
        if (models != null && models.isArray()) {
            chain.entries = new ArrayList<>();
            for (JsonNode item : models) {
                Model model = objectMapper.treeToValue(item, Model.class);
                chain.entries.add(new Entry(model, model.resolveKeys()));
            }
        }
        return chain;
    }
}
