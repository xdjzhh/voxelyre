package com.zhh.languageresourcesbackend.ai.controller;

import com.zhh.languageresourcesbackend.ai.dto.ExplainRequest;
import com.zhh.languageresourcesbackend.ai.service.AiExplainService;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.LinkedHashMap;
import java.util.Map;

@RestController
public class AiExplainController {

    private final AiExplainService aiExplainService;

    public AiExplainController(AiExplainService aiExplainService) {
        this.aiExplainService = aiExplainService;
    }

    /** 选中文本 AI 解释：POST /api/ai/explain {text, context, from, to} */
    @PostMapping("/api/ai/explain")
    public Map<String, Object> explain(@RequestBody(required = false) ExplainRequest request) {
        if (request == null || request.getText() == null || request.getText().trim().isEmpty()) {
            Map<String, Object> result = new LinkedHashMap<>();
            result.put("code", 400);
            result.put("message", "text 不能为空");
            result.put("data", null);
            return result;
        }
        return aiExplainService.explain(request.getText(), request.getContext(), request.getFrom(), request.getTo());
    }

    /** 纯翻译：GET /api/ai/translate?q=break the ice&to=Japanese（词典查询链的补充，排在 ECDICT 之前）；to 缺省为简体中文 */
    @GetMapping("/api/ai/translate")
    public Map<String, Object> translate(@RequestParam("q") String q,
                                         @RequestParam(value = "to", defaultValue = "") String to) {
        return aiExplainService.translate(q, to);
    }
}
