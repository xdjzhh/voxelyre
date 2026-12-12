package com.zhh.languageresourcesbackend.dict.mapper;

import com.zhh.languageresourcesbackend.dict.domain.WordEntry;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.util.List;

@Mapper
public interface WordEntryMapper {

    /** 精确匹配词条 */
    WordEntry findByWord(@Param("word") String word);

    /** 忽略大小写匹配词条（词库 word 列含专有名词大写） */
    WordEntry findByWordIgnoreCase(@Param("word") String word);

    /** cn→en：反查中文释义，按词频排序 */
    List<WordEntry> searchByTranslation(@Param("kw") String kw, @Param("limit") int limit);

    /** 搜索框前缀联想（sw 列：小写去标点） */
    List<WordEntry> searchByPrefix(@Param("kw") String kw, @Param("limit") int limit);
}
