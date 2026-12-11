use std::collections::HashSet;
use std::time::Instant;

use rusqlite::{params, params_from_iter, types::Value, TransactionBehavior};

use crate::storage::connection_manager::{now_unix_ms, ProjectStorageInstance};
use crate::storage::errors::StorageError;
use crate::storage::types::{
    FileLiteralBundleInput, LiteralIndexFileRecord, LiteralReplaceResult, LiteralSearchOptions,
    LiteralSearchPage, StoredSourceLiteralRecord, MAX_LIST_LIMIT, MAX_LITERALS_PER_FILE,
};

const VALID_KINDS: &[&str] = &[
    "string",
    "template_static",
    "template_fragment_dynamic",
    "module_specifier",
    "regexp",
];

fn validate_bundle(bundle: &FileLiteralBundleInput) -> Result<(), StorageError> {
    if bundle.file_id <= 0 || bundle.parse_fingerprint.is_empty() {
        return Err(StorageError::InvalidArgument(
            "literal bundle requires a positive file_id and parse_fingerprint".to_string(),
        ));
    }
    if bundle.literals.len() > MAX_LITERALS_PER_FILE {
        return Err(StorageError::InputLimitExceeded {
            operation: "replace_file_literals",
            limit: MAX_LITERALS_PER_FILE,
            actual: bundle.literals.len(),
        });
    }
    for literal in &bundle.literals {
        if literal.literal_id.is_empty() || !VALID_KINDS.contains(&literal.literal_kind.as_str()) {
            return Err(StorageError::InvalidArgument(
                "invalid source literal identity or kind".to_string(),
            ));
        }
        if literal.start_offset < 0 || literal.end_offset < literal.start_offset {
            return Err(StorageError::InvalidArgument(
                "invalid source literal span".to_string(),
            ));
        }
    }
    Ok(())
}

pub fn replace_file_literals_batch_internal(
    instance: &ProjectStorageInstance,
    bundles: Vec<FileLiteralBundleInput>,
) -> Result<LiteralReplaceResult, StorageError> {
    let started = Instant::now();
    for bundle in &bundles {
        validate_bundle(bundle)?;
    }
    let mut guard = instance
        .writer
        .lock()
        .map_err(|_| StorageError::LockPoisoned("writer"))?;
    let writer = guard
        .as_mut()
        .ok_or_else(|| StorageError::StorageClosed(instance.canonical_root.clone()))?;
    let tx = writer.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let now = now_unix_ms();
    let mut persisted = 0u32;
    {
        let mut delete = tx.prepare_cached("DELETE FROM source_literals WHERE file_id = ?1")?;
        let mut insert = tx.prepare_cached(
            "INSERT INTO source_literals (literal_id, project_id, file_id, owner_symbol_id,
             literal_kind, raw_value, decoded_value, canonical_alias, regexp_flags,
             is_dynamic_fragment, start_offset, end_offset, start_line, start_column,
             end_line, end_column, source_parse_fingerprint, extractor_version,
             generation_revision, created_at_ms)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20)",
        )?;
        let mut index = tx.prepare_cached(
            "INSERT INTO literal_index_files (file_id, project_id, parse_fingerprint,
             extractor_version, generation_revision, index_status, literal_count, indexed_at_ms)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8)
             ON CONFLICT(file_id) DO UPDATE SET project_id=excluded.project_id,
             parse_fingerprint=excluded.parse_fingerprint, extractor_version=excluded.extractor_version,
             generation_revision=excluded.generation_revision, index_status=excluded.index_status,
             literal_count=excluded.literal_count, indexed_at_ms=excluded.indexed_at_ms"
        )?;
        for bundle in &bundles {
            delete.execute(params![bundle.file_id])?;
            let mut ids = HashSet::new();
            let mut file_count = 0i64;
            for literal in &bundle.literals {
                if !ids.insert(&literal.literal_id) {
                    continue;
                }
                insert.execute(params![
                    literal.literal_id,
                    instance.project_id,
                    bundle.file_id,
                    literal.owner_symbol_id,
                    literal.literal_kind,
                    literal.raw_value,
                    literal.decoded_value,
                    literal.canonical_alias,
                    literal.regexp_flags,
                    if literal.is_dynamic_fragment {
                        1i64
                    } else {
                        0i64
                    },
                    literal.start_offset,
                    literal.end_offset,
                    literal.start_line,
                    literal.start_column,
                    literal.end_line,
                    literal.end_column,
                    bundle.parse_fingerprint,
                    bundle.extractor_version,
                    bundle.generation_revision,
                    now
                ])?;
                file_count += 1;
                persisted += 1;
            }
            let status = bundle.index_status.as_deref().unwrap_or("indexed");
            if !matches!(status, "indexed" | "stale" | "failed" | "needs_indexing") {
                return Err(StorageError::InvalidArgument(
                    "invalid literal index status".to_string(),
                ));
            }
            index.execute(params![
                bundle.file_id,
                instance.project_id,
                bundle.parse_fingerprint,
                bundle.extractor_version,
                bundle.generation_revision,
                status,
                file_count,
                now
            ])?;
        }
    }
    instance.commit_write_tx(tx)?;
    Ok(LiteralReplaceResult {
        files_processed: bundles.len() as u32,
        literals_persisted: persisted,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

pub fn delete_literals_by_file_ids_internal(
    instance: &ProjectStorageInstance,
    file_ids: Vec<i64>,
) -> Result<u32, StorageError> {
    let mut guard = instance
        .writer
        .lock()
        .map_err(|_| StorageError::LockPoisoned("writer"))?;
    let writer = guard
        .as_mut()
        .ok_or_else(|| StorageError::StorageClosed(instance.canonical_root.clone()))?;
    let tx = writer.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut deleted = 0u32;
    for id in file_ids {
        deleted += tx.execute(
            "DELETE FROM literal_index_files WHERE file_id=?1",
            params![id],
        )? as u32;
    }
    instance.commit_write_tx(tx)?;
    Ok(deleted)
}

pub fn list_literal_index_files_internal(
    instance: &ProjectStorageInstance,
    offset: u32,
    limit: u32,
) -> Result<Vec<LiteralIndexFileRecord>, StorageError> {
    let limit = limit.clamp(1, MAX_LIST_LIMIT);
    let lease = instance.readers.acquire()?;
    let mut stmt = lease.conn().prepare(
        "SELECT file_id, project_id, parse_fingerprint, extractor_version, generation_revision,
         index_status, literal_count, indexed_at_ms FROM literal_index_files
         ORDER BY file_id ASC LIMIT ?1 OFFSET ?2",
    )?;
    let rows = stmt.query_map(params![limit, offset], |r| {
        Ok(LiteralIndexFileRecord {
            file_id: r.get(0)?,
            project_id: r.get(1)?,
            parse_fingerprint: r.get(2)?,
            extractor_version: r.get(3)?,
            generation_revision: r.get(4)?,
            index_status: r.get(5)?,
            literal_count: r.get(6)?,
            indexed_at_ms: r.get(7)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

fn canonical_alias(value: &str) -> Option<String> {
    if !value.starts_with('/') && !value.contains("://") {
        return None;
    }
    let without_origin = value
        .find("://")
        .and_then(|p| value[p + 3..].find('/').map(|s| &value[p + 3 + s..]))
        .unwrap_or(value);
    let (path, suffix) = without_origin
        .find(['?', '#'])
        .map(|p| (&without_origin[..p], &without_origin[p..]))
        .unwrap_or((without_origin, ""));
    let mut normalized = String::with_capacity(path.len() + suffix.len());
    let mut slash = false;
    for ch in path.chars() {
        if ch == '/' {
            if !slash {
                normalized.push(ch);
            }
            slash = true;
        } else {
            normalized.push(ch);
            slash = false;
        }
    }
    while normalized.len() > 1 && normalized.ends_with('/') {
        normalized.pop();
    }
    normalized.push_str(suffix);
    Some(normalized)
}

pub fn search_literals_page_internal(
    instance: &ProjectStorageInstance,
    options: LiteralSearchOptions,
) -> Result<LiteralSearchPage, StorageError> {
    if options.query.is_empty() {
        return Err(StorageError::InvalidArgument(
            "literal query must not be empty".to_string(),
        ));
    }
    let limit = options.limit.unwrap_or(50).clamp(1, MAX_LIST_LIMIT);
    let offset = options.offset.unwrap_or(0);
    let alias = canonical_alias(&options.query);
    let mut where_kinds = String::new();
    let mut values = vec![
        Value::Text(instance.project_id.clone()),
        Value::Text(options.query.clone()),
        Value::Text(alias.clone().unwrap_or_default()),
    ];
    if let Some(kinds) = options.kinds.as_ref().filter(|k| !k.is_empty()) {
        where_kinds.push_str(" AND sl.literal_kind IN (");
        for (i, kind) in kinds.iter().enumerate() {
            if i > 0 {
                where_kinds.push(',');
            }
            where_kinds.push('?');
            where_kinds.push_str(&(values.len() + 1).to_string());
            values.push(Value::Text(kind.clone()));
        }
        where_kinds.push(')');
    }
    let compound = if options.compound_prefix == Some(true) {
        if !(4..=64).contains(&options.query.len())
            || !options.query.bytes().all(|byte| byte.is_ascii_alphanumeric())
        {
            return Err(StorageError::InvalidArgument("Invalid compound literal prefix".into()));
        }
        let upper = values.len() + 1;
        let mut successor = options.query.clone().into_bytes();
        *successor.last_mut().unwrap() += 1;
        values.push(Value::Text(String::from_utf8(successor).unwrap()));
        format!(" OR (sl.decoded_value>=?2 COLLATE BINARY AND sl.decoded_value<?{upper} COLLATE BINARY
            AND substr(sl.decoded_value,length(?2)+1,1) IN ('_', '-', '.', ':', '/', ' '))")
    } else {
        String::new()
    };
    let base = format!("sl.project_id=?1 AND lif.index_status='indexed' AND lif.parse_fingerprint=sl.source_parse_fingerprint {where_kinds}
        AND (sl.raw_value=?2 COLLATE BINARY OR sl.decoded_value=?2 COLLATE BINARY OR
             (?3<>'' AND sl.canonical_alias=?3 COLLATE BINARY) OR
             (sl.literal_kind='template_fragment_dynamic' AND sl.decoded_value=?2 COLLATE BINARY){compound})");
    let mut lease = instance.readers.acquire()?;
    let (total, mut matches) = lease.with_read_tx(|conn| {
        let total: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM source_literals sl JOIN literal_index_files lif ON lif.file_id=sl.file_id WHERE {base}"),
            params_from_iter(values.clone()),
            |r| r.get(0),
        )?;
        let mut paged = values;
        paged.push(Value::Integer((limit + 1) as i64));
        paged.push(Value::Integer(offset as i64));
        let limit_idx = paged.len() - 1;
        let offset_idx = paged.len();
        let sql = format!("SELECT sl.literal_id,sl.project_id,sl.file_id,f.relative_path,sl.owner_symbol_id,
            sl.literal_kind,sl.raw_value,sl.decoded_value,sl.canonical_alias,sl.regexp_flags,sl.is_dynamic_fragment,
            sl.start_offset,sl.end_offset,sl.start_line,sl.start_column,sl.end_line,sl.end_column,
            sl.source_parse_fingerprint,sl.extractor_version,sl.generation_revision,
            CASE WHEN sl.literal_kind='template_fragment_dynamic' THEN 'fragment'
                 WHEN sl.raw_value=?2 COLLATE BINARY THEN 'exact' WHEN sl.decoded_value=?2 COLLATE BINARY THEN 'decoded'
                 WHEN ?3<>'' AND sl.canonical_alias=?3 COLLATE BINARY THEN 'canonical_alias' ELSE 'fragment' END AS match_type
            FROM source_literals sl JOIN literal_index_files lif ON lif.file_id=sl.file_id JOIN files f ON f.file_id=sl.file_id
            WHERE {base} ORDER BY CASE match_type WHEN 'exact' THEN 0 WHEN 'decoded' THEN 1 WHEN 'canonical_alias' THEN 2 ELSE 3 END,
            f.relative_path ASC, sl.start_offset ASC, sl.literal_id ASC LIMIT ?{limit_idx} OFFSET ?{offset_idx}");
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(paged), |r| {
            Ok(StoredSourceLiteralRecord {
                literal_id: r.get(0)?,
                project_id: r.get(1)?,
                file_id: r.get(2)?,
                relative_path: r.get(3)?,
                owner_symbol_id: r.get(4)?,
                literal_kind: r.get(5)?,
                raw_value: r.get(6)?,
                decoded_value: r.get(7)?,
                canonical_alias: r.get(8)?,
                regexp_flags: r.get(9)?,
                is_dynamic_fragment: r.get::<_, i64>(10)? != 0,
                start_offset: r.get(11)?,
                end_offset: r.get(12)?,
                start_line: r.get(13)?,
                start_column: r.get(14)?,
                end_line: r.get(15)?,
                end_column: r.get(16)?,
                source_parse_fingerprint: r.get(17)?,
                extractor_version: r.get(18)?,
                generation_revision: r.get(19)?,
                match_type: r.get(20)?,
            })
        })?;
        let matches = rows.collect::<Result<Vec<_>, _>>()?;
        Ok((total, matches))
    })?;
    let has_more = matches.len() > limit as usize;
    if has_more {
        matches.pop();
    }
    Ok(LiteralSearchPage {
        matches,
        has_more,
        truncated: has_more,
        total_matched: total,
    })
}
