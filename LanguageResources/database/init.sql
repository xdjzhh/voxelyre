-- Docker PostgreSQL initialization script.
-- The PostgreSQL container starts with POSTGRES_DB=LanguageResources and mounts
-- /data/ecdict.csv from the database directory (database/ecdict.csv).

\set ON_ERROR_STOP on
SET client_encoding = 'UTF8';

-- Dictionary table used by the current WordEntryMapper.
CREATE TABLE IF NOT EXISTS dictionary_entry (
    id BIGSERIAL PRIMARY KEY,
    word TEXT NOT NULL,
    word_normalized TEXT NOT NULL,
    phonetic TEXT,
    definition TEXT,
    translation TEXT,
    pos TEXT,
    collins INTEGER,
    oxford INTEGER,
    tag TEXT,
    bnc INTEGER,
    frq INTEGER,
    exchange TEXT,
    detail TEXT,
    audio TEXT
);

CREATE INDEX IF NOT EXISTS idx_dictionary_word_normalized
    ON dictionary_entry USING btree (word_normalized);

-- Storage metadata used by UserStorageMapper.
CREATE TABLE IF NOT EXISTS user_storage (
    id BIGSERIAL PRIMARY KEY,
    user_id TEXT NOT NULL UNIQUE,
    storage_path TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Stage the CSV before converting numeric columns. This keeps malformed
-- numeric values from aborting the whole import.
CREATE UNLOGGED TABLE IF NOT EXISTS ecdict_raw (
    word TEXT,
    phonetic TEXT,
    definition TEXT,
    translation TEXT,
    pos TEXT,
    collins TEXT,
    oxford TEXT,
    tag TEXT,
    bnc TEXT,
    frq TEXT,
    exchange TEXT,
    detail TEXT,
    audio TEXT
);

TRUNCATE ecdict_raw;
TRUNCATE dictionary_entry RESTART IDENTITY;

\copy ecdict_raw (word, phonetic, definition, translation, pos, collins, oxford, tag, bnc, frq, exchange, detail, audio) FROM '/data/ecdict.csv' WITH (FORMAT csv, HEADER true, ENCODING 'UTF8', NULL '')

INSERT INTO dictionary_entry (
    word,
    word_normalized,
    phonetic,
    definition,
    translation,
    pos,
    collins,
    oxford,
    tag,
    bnc,
    frq,
    exchange,
    detail,
    audio
)
SELECT
    word,
    LOWER(word),
    phonetic,
    definition,
    translation,
    pos,
    CASE WHEN collins ~ '^[+-]?\d+$' THEN collins::INTEGER END,
    CASE WHEN oxford ~ '^[+-]?\d+$' THEN oxford::INTEGER END,
    tag,
    CASE WHEN bnc ~ '^[+-]?\d+$' THEN bnc::INTEGER END,
    CASE WHEN frq ~ '^[+-]?\d+$' THEN frq::INTEGER END,
    exchange,
    detail,
    audio
FROM ecdict_raw;

ANALYZE dictionary_entry;

SELECT 'dictionary_entry' AS table_name, count(*) AS row_count
FROM dictionary_entry
UNION ALL
SELECT 'user_storage', count(*)
FROM user_storage;
