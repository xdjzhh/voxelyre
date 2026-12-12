package com.zhh.languageresourcesbackend.dict.domain;

import lombok.Data;

/**
 * ECDICT-EN-CN 词条实体，对应表 "ECDICT-EN-CN"
 */
@Data
public class WordEntry {

    private Long id;

    /** 词条（原形或变形，如 hello / went） */
    private String word;

    /** 小写并去掉非字母数字，用于模糊搜索（"don't" -> "dont"） */
    private String sw;

    /** 音标 */
    private String phonetic;

    /** 英文释义（\n 分隔多条） */
    private String definition;

    /** 中文释义（\n 分隔多条） */
    private String translation;

    /** 词性 */
    private String pos;

    /** 柯林斯星级 0-5 */
    private Integer collins;

    /** 是否牛津三千核心词 1/0 */
    private Integer oxford;

    /** 考试标签：zk gk cet4 cet6 ky toefl ielts gre */
    private String tag;

    /** BNC 语料库词频排名，0 表示缺失 */
    private Integer bnc;

    /** 当代语料库词频排名，0 表示缺失 */
    private Integer frq;

    /** 词形变换：0:原形 p:过去式 d:过去分词 i:进行时 3:三单 s:复数 r:比较级 t:最高级 */
    private String exchange;
}
