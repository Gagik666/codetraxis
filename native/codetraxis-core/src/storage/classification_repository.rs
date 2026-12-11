use std::time::Instant;

use rusqlite::{params, OptionalExtension, Row, TransactionBehavior};

use crate::storage::connection_manager::{now_unix_ms, ProjectStorageInstance};
use crate::storage::errors::StorageError;
use crate::storage::types::{
    BatchDeleteResult, BatchUpsertResult, ClassificationQueryOptions, FileClassificationInput,
    LanguageCount, StoredClassificationRecord, DEFAULT_LIST_LIMIT, MAX_BATCH_LOOKUP_PATHS,
    MAX_CLASSIFICATION_BATCH_RECORDS, MAX_LIST_LIMIT,
};

const SELECT_CLASSIFICATION_COLUMNS: &str =
    "file_id, project_id, classifier_version, file_role, language, artifact_kind,
     is_generated, is_declaration, is_test, is_configuration, confidence,
     classification_reason, input_fingerprint, classified_at_ms";

fn map_classification_row(row: &Row<'_>) -> rusqlite::Result<StoredClassificationRecord> {
    Ok(StoredClassificationRecord {
        file_id: row.get(0)?,
        project_id: row.get(1)?,
        classifier_version: row.get(2)?,
        file_role: row.get(3)?,
        language: row.get(4)?,
        artifact_kind: row.get(5)?,
        is_generated: row.get::<_, i64>(6)? != 0,
        is_declaration: row.get::<_, i64>(7)? != 0,
        is_test: row.get::<_, i64>(8)? != 0,
        is_configuration: row.get::<_, i64>(9)? != 0,
        confidence: row.get(10)?,
        classification_reason: row.get(11)?,
        input_fingerprint: row.get(12)?,
        classified_at_ms: row.get(13)?,
    })
}

pub fn get_language_counts_internal(
    instance: &ProjectStorageInstance,
) -> Result<Vec<LanguageCount>, StorageError> {
    let _op = instance.begin_op()?;
    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(
        "SELECT language, COUNT(*) FROM file_classifications
         WHERE language <> 'unknown'
         GROUP BY language ORDER BY COUNT(*) DESC, language ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(LanguageCount {
            language: row.get(0)?,
            count: row.get(1)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn validate_classification_input(item: &FileClassificationInput) -> Result<(), StorageError> {
    if item.file_id <= 0 {
        return Err(StorageError::InvalidArgument(format!(
            "file_id must be positive, got {}",
            item.file_id
        )));
    }
    if item.classifier_version == 0 {
        return Err(StorageError::InvalidArgument(
            "classifier_version must be >= 1".to_string(),
        ));
    }
    if item.file_role.trim().is_empty()
        || item.language.trim().is_empty()
        || item.artifact_kind.trim().is_empty()
        || item.input_fingerprint.trim().is_empty()
    {
        return Err(StorageError::InvalidArgument(format!(
            "Classification fields cannot be empty for file_id {}",
            item.file_id
        )));
    }
    if !item.confidence.is_finite() || !(0.0..=1.0).contains(&item.confidence) {
        return Err(StorageError::InvalidArgument(format!(
            "Invalid confidence {} for file_id {}",
            item.confidence, item.file_id
        )));
    }
    if item.classification_reason.len() > 1024 {
        return Err(StorageError::InputLimitExceeded {
            operation: "classification_reason",
            limit: 1024,
            actual: item.classification_reason.len(),
        });
    }
    Ok(())
}

pub fn upsert_classifications_batch_internal(
    instance: &ProjectStorageInstance,
    records: Vec<FileClassificationInput>,
) -> Result<BatchUpsertResult, StorageError> {
    let _op = instance.begin_op()?;
    if records.len() > MAX_CLASSIFICATION_BATCH_RECORDS {
        return Err(StorageError::InputLimitExceeded {
            operation: "upsert_classifications_batch",
            limit: MAX_CLASSIFICATION_BATCH_RECORDS,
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
        validate_classification_input(rec)?;
    }

    let now_ms = now_unix_ms();
    let mut inserted: u32 = 0;
    let mut updated: u32 = 0;
    let mut unchanged: u32 = 0;

    {
        let mut writer_guard = instance
            .writer
            .lock()
            .map_err(|_| StorageError::LockPoisoned("writer"))?;
        let conn = writer_guard
            .as_mut()
            .ok_or_else(|| StorageError::StorageClosed(instance.canonical_root.clone()))?;

        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let mut stmt_check = tx.prepare_cached(
                "SELECT classifier_version, input_fingerprint
                 FROM file_classifications
                 WHERE file_id = ?1",
            )?;

            let mut stmt_insert = tx.prepare_cached(
                "INSERT INTO file_classifications (
                    file_id, project_id, classifier_version, file_role, language, artifact_kind,
                    is_generated, is_declaration, is_test, is_configuration,
                    confidence, classification_reason, input_fingerprint, classified_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            )?;

            let mut stmt_update = tx.prepare_cached(
                "UPDATE file_classifications
                 SET project_id = ?2,
                     classifier_version = ?3,
                     file_role = ?4,
                     language = ?5,
                     artifact_kind = ?6,
                     is_generated = ?7,
                     is_declaration = ?8,
                     is_test = ?9,
                     is_configuration = ?10,
                     confidence = ?11,
                     classification_reason = ?12,
                     input_fingerprint = ?13,
                     classified_at_ms = ?14
                 WHERE file_id = ?1",
            )?;

            for item in &records {
                let existing: Option<(u32, String)> = stmt_check
                    .query_row(params![item.file_id], |r| Ok((r.get(0)?, r.get(1)?)))
                    .optional()?;

                match existing {
                    None => {
                        stmt_insert.execute(params![
                            item.file_id,
                            instance.project_id,
                            item.classifier_version,
                            item.file_role,
                            item.language,
                            item.artifact_kind,
                            i64::from(item.is_generated),
                            i64::from(item.is_declaration),
                            i64::from(item.is_test),
                            i64::from(item.is_configuration),
                            item.confidence,
                            item.classification_reason,
                            item.input_fingerprint,
                            now_ms
                        ])?;
                        inserted += 1;
                    }
                    Some((prev_ver, prev_fp)) => {
                        if prev_ver == item.classifier_version && prev_fp == item.input_fingerprint
                        {
                            unchanged += 1;
                        } else {
                            stmt_update.execute(params![
                                item.file_id,
                                instance.project_id,
                                item.classifier_version,
                                item.file_role,
                                item.language,
                                item.artifact_kind,
                                i64::from(item.is_generated),
                                i64::from(item.is_declaration),
                                i64::from(item.is_test),
                                i64::from(item.is_configuration),
                                item.confidence,
                                item.classification_reason,
                                item.input_fingerprint,
                                now_ms
                            ])?;
                            updated += 1;
                        }
                    }
                }
            }
        }
        instance.commit_write_tx(tx)?;
    }

    Ok(BatchUpsertResult {
        inserted,
        updated,
        unchanged,
        processed: records.len() as u32,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

pub fn get_classifications_by_file_ids_internal(
    instance: &ProjectStorageInstance,
    file_ids: Vec<i64>,
) -> Result<Vec<StoredClassificationRecord>, StorageError> {
    let _op = instance.begin_op()?;
    if file_ids.len() > MAX_BATCH_LOOKUP_PATHS {
        return Err(StorageError::InputLimitExceeded {
            operation: "get_classifications_by_file_ids",
            limit: MAX_BATCH_LOOKUP_PATHS,
            actual: file_ids.len(),
        });
    }
    if file_ids.is_empty() {
        return Ok(Vec::new());
    }

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {SELECT_CLASSIFICATION_COLUMNS}
         FROM file_classifications
         WHERE file_id = ?1"
    ))?;

    let mut out = Vec::with_capacity(file_ids.len());
    for id in file_ids {
        if let Some(rec) = stmt
            .query_row(params![id], map_classification_row)
            .optional()?
        {
            out.push(rec);
        }
    }
    Ok(out)
}

pub fn list_classifications_internal(
    instance: &ProjectStorageInstance,
    options: Option<ClassificationQueryOptions>,
) -> Result<Vec<StoredClassificationRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let opts = options.unwrap_or_default();
    let limit = opts
        .limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_LIST_LIMIT);
    let offset = opts.offset.unwrap_or(0);

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {SELECT_CLASSIFICATION_COLUMNS}
         FROM file_classifications
         WHERE (?1 IS NULL OR file_role = ?1)
           AND (?2 IS NULL OR language = ?2)
           AND (?3 IS NULL OR artifact_kind = ?3)
         ORDER BY file_id ASC
         LIMIT ?4 OFFSET ?5"
    ))?;

    let rows = stmt.query_map(
        params![
            opts.file_role,
            opts.language,
            opts.artifact_kind,
            limit,
            offset
        ],
        map_classification_row,
    )?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn delete_classifications_by_file_ids_internal(
    instance: &ProjectStorageInstance,
    file_ids: Vec<i64>,
) -> Result<BatchDeleteResult, StorageError> {
    let _op = instance.begin_op()?;
    if file_ids.len() > MAX_CLASSIFICATION_BATCH_RECORDS {
        return Err(StorageError::InputLimitExceeded {
            operation: "delete_classifications_by_file_ids",
            limit: MAX_CLASSIFICATION_BATCH_RECORDS,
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

    let mut deleted: u32 = 0;
    let mut not_found: u32 = 0;

    {
        let mut writer_guard = instance
            .writer
            .lock()
            .map_err(|_| StorageError::LockPoisoned("writer"))?;
        let conn = writer_guard
            .as_mut()
            .ok_or_else(|| StorageError::StorageClosed(instance.canonical_root.clone()))?;

        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let mut stmt =
                tx.prepare_cached("DELETE FROM file_classifications WHERE file_id = ?1")?;
            for id in &file_ids {
                let changed = stmt.execute(params![id])?;
                if changed > 0 {
                    deleted += changed as u32;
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
