package com.zhh.languageresourcesbackend.dict.service;

import com.zhh.languageresourcesbackend.dict.domain.WordEntry;
import com.zhh.languageresourcesbackend.dict.dto.WordDetail;
import com.zhh.languageresourcesbackend.dict.mapper.WordEntryMapper;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.stream.Collectors;

@Service
public class DictService {

    private final WordEntryMapper wordEntryMapper;

    public DictService(WordEntryMapper wordEntryMapper) {
        this.wordEntryMapper = wordEntryMapper;
    }

    /**
     * en→cn 查词链路：
     * 1. 精确匹配（词库含变形词与缩写，如 went / I'm，多数情况直接命中）
     * 2. 忽略大小写匹配（如 Hello→hello）
     * 3. 简单词形还原兜底（长尾词库里没有的规则变形：cats→cat、making→make）
     */
    public WordDetail lookup(String query) {
        if (query == null || query.trim().isEmpty()) {
            return null;
        }
        String q = query.trim();

        WordEntry entry = wordEntryMapper.findByWord(q);
        if (entry == null) {
            entry = wordEntryMapper.findByWordIgnoreCase(q);
        }
        if (entry == null) {
            for (String candidate : buildFormCandidates(q)) {
                entry = wordEntryMapper.findByWordIgnoreCase(candidate);
                if (entry != null) {
                    break;
                }
            }
        }
        return entry == null ? null : toDetail(entry);
    }

    /**
     * cn→en 反查（中文关键词）/ 英文前缀联想（ASCII 输入）
     */
    public List<WordDetail> search(String query, int limit) {
        if (query == null || query.trim().isEmpty()) {
            return Collections.emptyList();
        }
        String q = query.trim();
        List<WordEntry> entries;
        if (isAscii(q)) {
            entries = wordEntryMapper.searchByPrefix(q.toLowerCase().replaceAll("[^0-9a-z]", ""), limit);
        } else {
            entries = wordEntryMapper.searchByTranslation(q, limit);
        }
        return entries.stream().map(DictService::toDetail).collect(Collectors.toList());
    }

    /**
     * 规则变形还原候选（覆盖词库缺失的常见情况）：
     * ies→y / es→原词 / s→原词 / ied→y / ed→原词 / ed→去e / ing→原词 / ing→去e / 双写辅音
     */
    private List<String> buildFormCandidates(String q) {
        List<String> candidates = new ArrayList<>();
        String lower = q.toLowerCase();
        if (lower.length() < 4) {
            return candidates;
        }
        if (lower.endsWith("ies")) {
            candidates.add(lower.substring(0, lower.length() - 3) + "y");
        } else if (lower.endsWith("ied")) {
            candidates.add(lower.substring(0, lower.length() - 3) + "y");
        }
        if (lower.endsWith("es")) {
            candidates.add(lower.substring(0, lower.length() - 2));
        }
        if (lower.endsWith("s") && !lower.endsWith("ss")) {
            candidates.add(lower.substring(0, lower.length() - 1));
        }
        if (lower.endsWith("ed")) {
            candidates.add(lower.substring(0, lower.length() - 2));      // stopped->stopp
            candidates.add(lower.substring(0, lower.length() - 1));      // lived->live
            candidates.add(lower.substring(0, lower.length() - 3));      // stopped->stop（双写辅音）
        }
        if (lower.endsWith("ing")) {
            candidates.add(lower.substring(0, lower.length() - 3));      // making->mak
            candidates.add(lower.substring(0, lower.length() - 3) + "e");// making->make
            candidates.add(lower.substring(0, lower.length() - 4));      // running->run（双写辅音）
        }
        return candidates;
    }

    private boolean isAscii(String s) {
        return s.chars().allMatch(c -> c < 128);
    }

    private static WordDetail toDetail(WordEntry entry) {
        WordDetail detail = new WordDetail();
        detail.setWord(entry.getWord());
        detail.setPhonetic(entry.getPhonetic());
        detail.setTranslation(splitLines(entry.getTranslation()));
        detail.setDefinition(splitLines(entry.getDefinition()));
        detail.setPos(entry.getPos());
        detail.setCollins(entry.getCollins());
        detail.setOxford(entry.getOxford());
        detail.setTag(entry.getTag());
        detail.setBnc(entry.getBnc());
        detail.setFrq(entry.getFrq());
        detail.setExchanges(parseExchange(entry.getExchange()));
        detail.setOriginal(parseOriginal(entry.getExchange()));
        return detail;
    }

    private static List<String> splitLines(String text) {
        if (text == null || text.isEmpty()) {
            return Collections.emptyList();
        }
        return Arrays.stream(text.split("\\\\n|\\n"))
                .map(String::trim)
                .filter(s -> !s.isEmpty())
                .collect(Collectors.toList());
    }

    /** 解析 exchange 字段，取 0: 前缀的原形 */
    private static String parseOriginal(String exchange) {
        if (exchange == null || exchange.isEmpty()) {
            return null;
        }
        for (String part : exchange.split("/")) {
            if (part.startsWith("0:")) {
                return part.substring(2);
            }
        }
        return null;
    }

    /** 解析 exchange 字段为列表，去掉 0: 原形项 */
    private static List<String> parseExchange(String exchange) {
        if (exchange == null || exchange.isEmpty()) {
            return Collections.emptyList();
        }
        return Arrays.stream(exchange.split("/"))
                .filter(s -> !s.isEmpty() && !s.startsWith("0:"))
                .collect(Collectors.toList());
    }
}
