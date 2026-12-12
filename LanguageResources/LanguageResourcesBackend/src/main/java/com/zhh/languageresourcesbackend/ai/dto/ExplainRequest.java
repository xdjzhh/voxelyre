package com.zhh.languageresourcesbackend.ai.dto;

import lombok.Data;

/**
 * AI 解释请求：text 为选中的词/短语/短句，context 为其前后字幕上下文
 */
@Data
public class ExplainRequest {

    private String text;

    private String context;

    /** 源语言名称，缺省 English */
    private String from;

    /** 目标语言名称，缺省 Chinese (Simplified) */
    private String to;
}
