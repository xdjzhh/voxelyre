package com.zhh.languageresourcesbackend.dict.controller;

import com.zhh.languageresourcesbackend.dict.dto.WordDetail;
import com.zhh.languageresourcesbackend.dict.service.DictService;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

@RestController
public class DictController {

    private final DictService dictService;

    public DictController(DictService dictService) {
        this.dictService = dictService;
    }

    /** en→cn 查词：GET /api/dict/word?q=I'm */
    @GetMapping("/api/dict/word")
    public Map<String, Object> word(@RequestParam("q") String q) {
        WordDetail detail = dictService.lookup(q);
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("code", detail == null ? 404 : 200);
        result.put("message", detail == null ? "词库中未找到: " + q : "OK");
        result.put("data", detail);
        return result;
    }

    /** cn→en 反查 / 英文前缀联想：GET /api/dict/search?q=滑雪&limit=20 */
    @GetMapping("/api/dict/search")
    public Map<String, Object> search(@RequestParam("q") String q,
                                      @RequestParam(value = "limit", defaultValue = "20") int limit) {
        if (limit <= 0 || limit > 100) {
            limit = 20;
        }
        List<WordDetail> list = dictService.search(q, limit);
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("code", 200);
        result.put("message", "OK");
        result.put("count", list.size());
        result.put("data", list);
        return result;
    }

    /** 兼容路径：GET /api/dictionary/{word} */
    @GetMapping("/api/dictionary/{word}")
    public Map<String, Object> dictionary(@PathVariable("word") String word) {
        return word(word);
    }
}
