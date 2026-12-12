package com.zhh.languageresourcesbackend.dict.dto;

import lombok.Data;

import java.util.List;

/**
 * 查词接口返回结构（对应图1单词卡片所需数据）
 */
@Data
public class WordDetail {

    private String word;

    /** 音标，如 aɪm */
    private String phonetic;

    /** 中文释义列表（已按 \n 拆分） */
    private List<String> translation;

    /** 英文释义列表（已按 \n 拆分） */
    private List<String> definition;

    private String pos;

    /** 柯林斯星级 0-5 */
    private Integer collins;

    private Integer oxford;

    /** 考试标签 */
    private String tag;

    private Integer bnc;

    private Integer frq;

    /** 词形原形（exchange 的 0: 字段），词条本身是原形时为空 */
    private String original;

    /** 词形变换列表，如 ["p:went", "d:gone", "i:going", "3:goes"] */
    private List<String> exchanges;
}
