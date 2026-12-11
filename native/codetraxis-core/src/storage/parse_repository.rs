use std::time::Instant;

use rusqlite::{params, OptionalExtension, Row, TransactionBehavior};

use crate::storage::connection_manager::{now_unix_ms, ProjectStorageInstance};
use crate::storage::errors::StorageError;
use crate::storage::types::{
    BatchDeleteResult, BatchUpsertResult, OwnedAstArtifactInput, OwnedParseResultInput,
    OwnedStoredAstArtifactRecord, ParseCandidateCursorOptions, ParseCandidateRecord,
    ParseResultQueryOptions, StoredParseResultRecord, DEFAULT_LIST_LIMIT, MAX_AST_PAYLOAD_BYTES,
    MAX_BATCH_LOOKUP_PATHS, MAX_CURSOR_LIMIT, MAX_LIST_LIMIT, MAX_PARSE_BATCH_RECORDS,
    MAX_PARSE_DIAGNOSTICS_BYTES,
};

const SELECT_PARSE_RESULT_COLUMNS: &str =
    "file_id, project_id, parser_id, parser_version, parser_config_fingerprint,
     ast_normalization_version, language, status, content_hash, file_size_bytes,
     modified_ms, parse_fingerprint, diagnostics_json, diagnostics_count,
     node_count, parse_duration_ms, parsed_at_ms";

fn is_valid_parse_status(status: &str) -> bool {
    matches!(
        status,
        "pending"
            | "queued"
            | "running"
            | "completed"
            | "syntax_error"
            | "unsupported"
            | "skipped_oversized"
            | "unreadable"
            | "failed"
            | "cancelled"
            | "stale"
    )
}

fn map_parse_candidate_row(row: &Row<'_>) -> rusqlite::Result<ParseCandidateRecord> {
    Ok(ParseCandidateRecord {
        file_id: row.get(0)?,
        relative_path: row.get(1)?,
        file_name: row.get(2)?,
        extension: row.get(3)?,
        size_bytes: row.get(4)?,
        modified_ms: row.get(5)?,
        file_content_hash: row.get(6)?,
        last_observed_revision: row.get(7)?,
        classifier_version: row.get(8)?,
        file_role: row.get(9)?,
        language: row.get(10)?,
        artifact_kind: row.get(11)?,
        is_generated: row.get::<_, Option<i64>>(12)?.map(|v| v != 0),
        is_declaration: row.get::<_, Option<i64>>(13)?.map(|v| v != 0),
        is_test: row.get::<_, Option<i64>>(14)?.map(|v| v != 0),
        is_configuration: row.get::<_, Option<i64>>(15)?.map(|v| v != 0),
    })
}

fn map_parse_result_row(row: &Row<'_>) -> rusqlite::Result<StoredParseResultRecord> {
    Ok(StoredParseResultRecord {
        file_id: row.get(0)?,
        project_id: row.get(1)?,
        parser_id: row.get(2)?,
        parser_version: row.get(3)?,
        parser_config_fingerprint: row.get(4)?,
        ast_normalization_version: row.get(5)?,
        language: row.get(6)?,
        status: row.get(7)?,
        content_hash: row.get(8)?,
        file_size_bytes: row.get(9)?,
        modified_ms: row.get(10)?,
        parse_fingerprint: row.get(11)?,
        diagnostics_json: row.get(12)?,
        diagnostics_count: row.get(13)?,
        node_count: row.get(14)?,
        parse_duration_ms: row.get(15)?,
        parsed_at_ms: row.get(16)?,
    })
}

fn validate_ast_artifact_input(
    file_id: i64,
    art: &OwnedAstArtifactInput,
) -> Result<(), StorageError> {
    if art.ast_format.trim().is_empty() {
        return Err(StorageError::InvalidArgument(format!(
            "ast_format cannot be empty for file_id {file_id}"
        )));
    }
    if art.ast_normalization_version == 0 {
        return Err(StorageError::InvalidArgument(format!(
            "ast_normalization_version must be >= 1 for file_id {file_id}"
        )));
    }
    if !matches!(art.compression.as_str(), "none" | "deflate") {
        return Err(StorageError::InvalidArgument(format!(
            "Unsupported ast compression '{}' for file_id {file_id}",
            art.compression
        )));
    }
    if art.payload.len() > MAX_AST_PAYLOAD_BYTES {
        return Err(StorageError::InputLimitExceeded {
            operation: "ast_artifact.payload",
            limit: MAX_AST_PAYLOAD_BYTES,
            actual: art.payload.len(),
        });
    }
    Ok(())
}

fn validate_parse_result_input(item: &OwnedParseResultInput) -> Result<(), StorageError> {
    if item.file_id <= 0 {
        return Err(StorageError::InvalidArgument(format!(
            "file_id must be positive, got {}",
            item.file_id
        )));
    }
    if item.parser_id.trim().is_empty()
        || item.parser_version.trim().is_empty()
        || item.parser_config_fingerprint.trim().is_empty()
        || item.language.trim().is_empty()
        || item.parse_fingerprint.trim().is_empty()
    {
        return Err(StorageError::InvalidArgument(format!(
            "Parse result metadata fields cannot be empty for file_id {}",
            item.file_id
        )));
    }
    if item.ast_normalization_version == 0 {
        return Err(StorageError::InvalidArgument(format!(
            "ast_normalization_version must be >= 1 for file_id {}",
            item.file_id
        )));
    }
    if !is_valid_parse_status(&item.status) {
        return Err(StorageError::InvalidArgument(format!(
            "Unsupported parse status '{}' for file_id {}",
            item.status, item.file_id
        )));
    }
    if item.file_size_bytes < 0 {
        return Err(StorageError::InvalidArgument(format!(
            "file_size_bytes cannot be negative for file_id {}",
            item.file_id
        )));
    }
    if !item.parse_duration_ms.is_finite() || item.parse_duration_ms < 0.0 {
        return Err(StorageError::InvalidArgument(format!(
            "Invalid parse_duration_ms {} for file_id {}",
            item.parse_duration_ms, item.file_id
        )));
    }
    if let Some(diag) = &item.diagnostics_json {
        if diag.len() > MAX_PARSE_DIAGNOSTICS_BYTES {
            return Err(StorageError::InputLimitExceeded {
                operation: "parse_results.diagnostics_json",
                limit: MAX_PARSE_DIAGNOSTICS_BYTES,
                actual: diag.len(),
            });
        }
    }
    if item.status == "completed" {
        let art = item.ast_artifact.as_ref().ok_or_else(|| {
            StorageError::InvalidArgument(format!(
                "Completed parse result requires ast_artifact for file_id {}",
                item.file_id
            ))
        })?;
        validate_ast_artifact_input(item.file_id, art)?;
        if item.content_hash.is_none() {
            return Err(StorageError::InvalidArgument(format!(
                "Completed parse result requires content_hash for file_id {}",
                item.file_id
            )));
        }
        if art.ast_normalization_version != item.ast_normalization_version
            || art.node_count != item.node_count
            || art.ast_format != format!("normalized-ast-v{}", item.ast_normalization_version)
        {
            return Err(StorageError::InvalidArgument(format!(
                "AST artifact metadata does not match parse result for file_id {}",
                item.file_id
            )));
        }
    } else if let Some(art) = &item.ast_artifact {
        validate_ast_artifact_input(item.file_id, art)?;
        return Err(StorageError::InvalidArgument(format!(
            "Non-completed parse result cannot include ast_artifact for file_id {}",
            item.file_id
        )));
    }
    Ok(())
}

pub fn list_parse_candidates_cursor_internal(
    instance: &ProjectStorageInstance,
    options: Option<ParseCandidateCursorOptions>,
) -> Result<Vec<ParseCandidateRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let opts = options.unwrap_or_default();
    let after_file_id = opts.after_file_id.unwrap_or(0).max(0);
    let limit = opts
        .limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_CURSOR_LIMIT) as i64;

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(
        "SELECT
             f.file_id, f.relative_path, f.file_name, f.extension,
             f.size_bytes, f.modified_ms, f.content_hash, f.last_observed_revision,
             c.classifier_version, c.file_role, c.language, c.artifact_kind,
             c.is_generated, c.is_declaration, c.is_test, c.is_configuration
         FROM files f
         LEFT JOIN file_classifications c ON c.file_id = f.file_id
         WHERE f.entry_type = 'file' AND f.file_id > ?1
         ORDER BY f.file_id ASC
         LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![after_file_id, limit], map_parse_candidate_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn upsert_parse_results_batch_internal(
    instance: &ProjectStorageInstance,
    records: Vec<OwnedParseResultInput>,
) -> Result<BatchUpsertResult, StorageError> {
    let _op = instance.begin_op()?;
    if records.len() > MAX_PARSE_BATCH_RECORDS {
        return Err(StorageError::InputLimitExceeded {
            operation: "upsert_parse_results_batch",
            limit: MAX_PARSE_BATCH_RECORDS,
            actual: records.len(),
        });
    }

    let started = Instant::now();
    if records.is_empty() {
        return Ok(BatchUpsertResult {
            inserted: 0,
            updated: 0,
            unchanged: 0,
            processed: 0,
            duration_ms: 0.0,
        });
    }

    for rec in &records {
        validate_parse_result_input(rec)?;
    }

    let now_ms = now_unix_ms();
    let mut inserted = 0u32;
    let mut updated = 0u32;
    let mut unchanged = 0u32;
    let processed = records.len() as u32;

    {
        let mut writer_guard = instance
            .writer
            .lock()
            .map_err(|_| StorageError::LockPoisoned("writer"))?;
        let writer = writer_guard
            .as_mut()
            .ok_or_else(|| StorageError::StorageClosed(instance.canonical_root.clone()))?;
        let tx = writer.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let mut select_existing = tx.prepare_cached(
                "SELECT parse_fingerprint, status, content_hash, diagnostics_json, node_count
                 FROM parse_results
                 WHERE file_id = ?1",
            )?;
            let mut check_ast_exists = tx.prepare_cached(
                "SELECT stored_bytes, uncompressed_bytes
                 FROM ast_artifacts
                 WHERE file_id = ?1",
            )?;
            let mut upsert_parse = tx.prepare_cached(
                "INSERT INTO parse_results (
                    file_id, project_id, parser_id, parser_version, parser_config_fingerprint,
                    ast_normalization_version, language, status, content_hash, file_size_bytes,
                    modified_ms, parse_fingerprint, diagnostics_json, diagnostics_count,
                    node_count, parse_duration_ms, parsed_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
                 ON CONFLICT(file_id) DO UPDATE SET
                    project_id = excluded.project_id,
                    parser_id = excluded.parser_id,
                    parser_version = excluded.parser_version,
                    parser_config_fingerprint = excluded.parser_config_fingerprint,
                    ast_normalization_version = excluded.ast_normalization_version,
                    language = excluded.language,
                    status = excluded.status,
                    content_hash = excluded.content_hash,
                    file_size_bytes = excluded.file_size_bytes,
                    modified_ms = excluded.modified_ms,
                    parse_fingerprint = excluded.parse_fingerprint,
                    diagnostics_json = excluded.diagnostics_json,
                    diagnostics_count = excluded.diagnostics_count,
                    node_count = excluded.node_count,
                    parse_duration_ms = excluded.parse_duration_ms,
                    parsed_at_ms = excluded.parsed_at_ms",
            )?;
            let mut upsert_ast = tx.prepare_cached(
                "INSERT INTO ast_artifacts (
                    file_id, project_id, ast_format, ast_normalization_version, compression,
                    uncompressed_bytes, stored_bytes, node_count, payload, updated_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                 ON CONFLICT(file_id) DO UPDATE SET
                    project_id = excluded.project_id,
                    ast_format = excluded.ast_format,
                    ast_normalization_version = excluded.ast_normalization_version,
                    compression = excluded.compression,
                    uncompressed_bytes = excluded.uncompressed_bytes,
                    stored_bytes = excluded.stored_bytes,
                    node_count = excluded.node_count,
                    payload = excluded.payload,
                    updated_at_ms = excluded.updated_at_ms",
            )?;
            let mut delete_ast =
                tx.prepare_cached("DELETE FROM ast_artifacts WHERE file_id = ?1")?;
            let mut update_file_content_hash = tx.prepare_cached(
                "UPDATE files
                 SET content_hash = ?2, updated_at_ms = ?3
                 WHERE file_id = ?1 AND content_hash IS NOT ?2",
            )?;

            for rec in &records {
                struct ExistingParseRow {
                    parse_fingerprint: String,
                    status: String,
                    content_hash: Option<String>,
                    diagnostics_json: Option<String>,
                    node_count: u32,
                }
                let existing: Option<ExistingParseRow> = select_existing
                    .query_row(params![rec.file_id], |row| {
                        Ok(ExistingParseRow {
                            parse_fingerprint: row.get(0)?,
                            status: row.get(1)?,
                            content_hash: row.get(2)?,
                            diagnostics_json: row.get(3)?,
                            node_count: row.get(4)?,
                        })
                    })
                    .optional()?;

                match existing {
                    None => {
                        upsert_parse.execute(params![
                            rec.file_id,
                            &instance.project_id,
                            &rec.parser_id,
                            &rec.parser_version,
                            &rec.parser_config_fingerprint,
                            rec.ast_normalization_version,
                            &rec.language,
                            &rec.status,
                            &rec.content_hash,
                            rec.file_size_bytes,
                            rec.modified_ms,
                            &rec.parse_fingerprint,
                            &rec.diagnostics_json,
                            rec.diagnostics_count,
                            rec.node_count,
                            rec.parse_duration_ms,
                            now_ms
                        ])?;
                        if let Some(art) = &rec.ast_artifact {
                            upsert_ast.execute(params![
                                rec.file_id,
                                &instance.project_id,
                                &art.ast_format,
                                art.ast_normalization_version,
                                &art.compression,
                                art.uncompressed_bytes,
                                art.payload.len() as u32,
                                art.node_count,
                                &art.payload,
                                now_ms
                            ])?;
                        } else {
                            delete_ast.execute(params![rec.file_id])?;
                        }
                        inserted += 1;
                    }
                    Some(ex) => {
                        let ast_matches = if let Some(art) = &rec.ast_artifact {
                            let existing_ast: Option<(u32, u32)> = check_ast_exists
                                .query_row(params![rec.file_id], |row| {
                                    Ok((row.get(0)?, row.get(1)?))
                                })
                                .optional()?;
                            existing_ast == Some((art.payload.len() as u32, art.uncompressed_bytes))
                        } else {
                            let existing_ast: Option<(u32, u32)> = check_ast_exists
                                .query_row(params![rec.file_id], |row| {
                                    Ok((row.get(0)?, row.get(1)?))
                                })
                                .optional()?;
                            existing_ast.is_none()
                        };

                        if ast_matches
                            && ex.parse_fingerprint == rec.parse_fingerprint
                            && ex.status == rec.status
                            && ex.content_hash == rec.content_hash
                            && ex.diagnostics_json == rec.diagnostics_json
                            && ex.node_count == rec.node_count
                        {
                            unchanged += 1;
                        } else {
                            upsert_parse.execute(params![
                                rec.file_id,
                                &instance.project_id,
                                &rec.parser_id,
                                &rec.parser_version,
                                &rec.parser_config_fingerprint,
                                rec.ast_normalization_version,
                                &rec.language,
                                &rec.status,
                                &rec.content_hash,
                                rec.file_size_bytes,
                                rec.modified_ms,
                                &rec.parse_fingerprint,
                                &rec.diagnostics_json,
                                rec.diagnostics_count,
                                rec.node_count,
                                rec.parse_duration_ms,
                                now_ms
                            ])?;
                            if let Some(art) = &rec.ast_artifact {
                                upsert_ast.execute(params![
                                    rec.file_id,
                                    &instance.project_id,
                                    &art.ast_format,
                                    art.ast_normalization_version,
                                    &art.compression,
                                    art.uncompressed_bytes,
                                    art.payload.len() as u32,
                                    art.node_count,
                                    &art.payload,
                                    now_ms
                                ])?;
                            } else {
                                delete_ast.execute(params![rec.file_id])?;
                            }
                            updated += 1;
                        }
                    }
                }
                update_file_content_hash.execute(params![
                    rec.file_id,
                    &rec.content_hash,
                    now_ms
                ])?;
            }
        }
        instance.commit_write_tx(tx)?;
    }

    Ok(BatchUpsertResult {
        inserted,
        updated,
        unchanged,
        processed,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

pub fn get_parse_results_by_file_ids_internal(
    instance: &ProjectStorageInstance,
    file_ids: Vec<i64>,
) -> Result<Vec<StoredParseResultRecord>, StorageError> {
    let _op = instance.begin_op()?;
    if file_ids.len() > MAX_BATCH_LOOKUP_PATHS {
        return Err(StorageError::InputLimitExceeded {
            operation: "get_parse_results_by_file_ids",
            limit: MAX_BATCH_LOOKUP_PATHS,
            actual: file_ids.len(),
        });
    }
    if file_ids.is_empty() {
        return Ok(Vec::new());
    }

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let sql = format!(
        "SELECT {SELECT_PARSE_RESULT_COLUMNS}
         FROM parse_results
         WHERE file_id = ?1"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let mut out = Vec::new();
    for id in file_ids {
        if id <= 0 {
            return Err(StorageError::InvalidArgument(format!(
                "file_id must be positive, got {id}"
            )));
        }
        if let Some(rec) = stmt
            .query_row(params![id], map_parse_result_row)
            .optional()?
        {
            out.push(rec);
        }
    }
    Ok(out)
}

pub fn list_parse_results_internal(
    instance: &ProjectStorageInstance,
    options: Option<ParseResultQueryOptions>,
) -> Result<Vec<StoredParseResultRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let opts = options.unwrap_or_default();
    let limit = opts
        .limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_LIST_LIMIT) as i64;
    let offset = opts.offset.unwrap_or(0) as i64;

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let sql = format!(
        "SELECT {SELECT_PARSE_RESULT_COLUMNS}
         FROM parse_results
         WHERE (?1 IS NULL OR status = ?1)
           AND (?2 IS NULL OR language = ?2)
           AND (?3 IS NULL OR parser_id = ?3)
         ORDER BY file_id ASC
         LIMIT ?4 OFFSET ?5"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map(
        params![opts.status, opts.language, opts.parser_id, limit, offset],
        map_parse_result_row,
    )?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn get_ast_artifact_by_file_id_internal(
    instance: &ProjectStorageInstance,
    file_id: i64,
) -> Result<Option<OwnedStoredAstArtifactRecord>, StorageError> {
    let _op = instance.begin_op()?;
    if file_id <= 0 {
        return Err(StorageError::InvalidArgument(format!(
            "file_id must be positive, got {file_id}"
        )));
    }

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(
        "SELECT
             file_id, project_id, ast_format, ast_normalization_version, compression,
             uncompressed_bytes, stored_bytes, node_count, payload, updated_at_ms
         FROM ast_artifacts
         WHERE file_id = ?1",
    )?;
    let rec = stmt
        .query_row(params![file_id], |row| {
            Ok(OwnedStoredAstArtifactRecord {
                file_id: row.get(0)?,
                project_id: row.get(1)?,
                ast_format: row.get(2)?,
                ast_normalization_version: row.get(3)?,
                compression: row.get(4)?,
                uncompressed_bytes: row.get(5)?,
                stored_bytes: row.get(6)?,
                node_count: row.get(7)?,
                payload: row.get(8)?,
                updated_at_ms: row.get(9)?,
            })
        })
        .optional()?;
    Ok(rec)
}

pub fn delete_parse_results_by_file_ids_internal(
    instance: &ProjectStorageInstance,
    file_ids: Vec<i64>,
) -> Result<BatchDeleteResult, StorageError> {
    let _op = instance.begin_op()?;
    if file_ids.len() > MAX_PARSE_BATCH_RECORDS {
        return Err(StorageError::InputLimitExceeded {
            operation: "delete_parse_results_by_file_ids",
            limit: MAX_PARSE_BATCH_RECORDS,
            actual: file_ids.len(),
        });
    }

    let started = Instant::now();
    if file_ids.is_empty() {
        return Ok(BatchDeleteResult {
            deleted: 0,
            not_found: 0,
            duration_ms: 0.0,
        });
    }

    for id in &file_ids {
        if *id <= 0 {
            return Err(StorageError::InvalidArgument(format!(
                "file_id must be positive, got {id}"
            )));
        }
    }

    let mut deleted = 0u32;
    let mut not_found = 0u32;

    {
        let mut writer_guard = instance
            .writer
            .lock()
            .map_err(|_| StorageError::LockPoisoned("writer"))?;
        let writer = writer_guard
            .as_mut()
            .ok_or_else(|| StorageError::StorageClosed(instance.canonical_root.clone()))?;
        let tx = writer.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let mut del_ast = tx.prepare_cached("DELETE FROM ast_artifacts WHERE file_id = ?1")?;
            let mut del_res = tx.prepare_cached("DELETE FROM parse_results WHERE file_id = ?1")?;
            for id in file_ids {
                del_ast.execute(params![id])?;
                let changed = del_res.execute(params![id])?;
                if changed > 0 {
                    deleted += 1;
                } else {
                    not_found += 1;
                }
            }
        }
        instance.commit_write_tx(tx)?;
    }

    Ok(BatchDeleteResult {
        deleted,
        not_found,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}
