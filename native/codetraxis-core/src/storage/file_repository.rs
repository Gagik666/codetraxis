use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::time::Instant;

use rusqlite::{params, OptionalExtension, Row, TransactionBehavior};

use crate::storage::connection_manager::{now_unix_ms, ProjectStorageInstance};
use crate::storage::errors::StorageError;
use crate::storage::paths::{normalize_extension, validate_entry_type, validate_relative_path};
use crate::storage::types::{
    BatchDeleteResult, BatchUpsertResult, DirectoryEntryStats, FileCursorOptions,
    FilePrefixCursorOptions, FileQueryOptions, FileUpsertInput, FilesBatchLookupResult,
    StoredFileRecord, DEFAULT_LIST_LIMIT, MAX_BATCH_LOOKUP_PATHS, MAX_BATCH_WRITE_RECORDS,
    MAX_CURSOR_LIMIT, MAX_LIST_LIMIT,
};

const SELECT_FILE_COLUMNS: &str =
    "file_id, relative_path, file_name, parent_dir, extension, entry_type,
    size_bytes, modified_ms, content_hash, last_observed_revision, created_at_ms, updated_at_ms";

struct ExistingFileRow {
    file_id: i64,
    file_name: String,
    parent_dir: String,
    extension: String,
    entry_type: String,
    size_bytes: i64,
    modified_ms: i64,
    content_hash: Option<String>,
    last_observed_revision: i64,
}

fn map_file_row(row: &Row<'_>) -> rusqlite::Result<StoredFileRecord> {
    Ok(StoredFileRecord {
        file_id: row.get(0)?,
        relative_path: row.get(1)?,
        file_name: row.get(2)?,
        parent_dir: row.get(3)?,
        extension: row.get(4)?,
        entry_type: row.get(5)?,
        size_bytes: row.get(6)?,
        modified_ms: row.get(7)?,
        content_hash: row.get(8)?,
        last_observed_revision: row.get(9)?,
        created_at_ms: row.get(10)?,
        updated_at_ms: row.get(11)?,
    })
}

pub fn upsert_files_batch_internal(
    instance: &ProjectStorageInstance,
    files: Vec<FileUpsertInput>,
) -> Result<BatchUpsertResult, StorageError> {
    let _op = instance.begin_op()?;
    if files.len() > MAX_BATCH_WRITE_RECORDS {
        return Err(StorageError::InputLimitExceeded {
            operation: "upsert_files_batch",
            limit: MAX_BATCH_WRITE_RECORDS,
            actual: files.len(),
        });
    }

    let started = Instant::now();
    if files.is_empty() {
        return Ok(BatchUpsertResult {
            inserted: 0,
            updated: 0,
            unchanged: 0,
            processed: 0,
            duration_ms: 0.0,
        });
    }

    // Validate and normalize upfront before acquiring the SQLite writer lock.
    let mut normalized_inputs = Vec::with_capacity(files.len());
    let mut touched_paths = Vec::with_capacity(files.len());
    for mut item in files {
        validate_relative_path(&item.relative_path)?;
        validate_entry_type(&item.entry_type)?;
        if item.size_bytes < 0 {
            return Err(StorageError::InvalidArgument(format!(
                "size_bytes cannot be negative for '{}'",
                item.relative_path
            )));
        }
        item.extension = normalize_extension(&item.extension);
        touched_paths.push(item.relative_path.clone());
        normalized_inputs.push(item);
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
                "SELECT file_id, file_name, parent_dir, extension, entry_type,
                        size_bytes, modified_ms, content_hash, last_observed_revision
                 FROM files WHERE relative_path = ?1",
            )?;

            let mut stmt_insert = tx.prepare_cached(
                "INSERT INTO files (
                    relative_path, file_name, parent_dir, extension, entry_type,
                    size_bytes, modified_ms, content_hash, last_observed_revision,
                    created_at_ms, updated_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)",
            )?;

            let mut stmt_update = tx.prepare_cached(
                "UPDATE files
                 SET file_name = ?2,
                     parent_dir = ?3,
                     extension = ?4,
                     entry_type = ?5,
                     size_bytes = ?6,
                     modified_ms = ?7,
                     content_hash = ?8,
                     last_observed_revision = ?9,
                     updated_at_ms = ?10
                 WHERE file_id = ?1",
            )?;

            for item in &normalized_inputs {
                let existing: Option<ExistingFileRow> = stmt_check
                    .query_row(params![item.relative_path], |r| {
                        Ok(ExistingFileRow {
                            file_id: r.get(0)?,
                            file_name: r.get(1)?,
                            parent_dir: r.get(2)?,
                            extension: r.get(3)?,
                            entry_type: r.get(4)?,
                            size_bytes: r.get(5)?,
                            modified_ms: r.get(6)?,
                            content_hash: r.get(7)?,
                            last_observed_revision: r.get(8)?,
                        })
                    })
                    .optional()?;

                match existing {
                    None => {
                        stmt_insert.execute(params![
                            item.relative_path,
                            item.file_name,
                            item.parent_dir,
                            item.extension,
                            item.entry_type,
                            item.size_bytes,
                            item.modified_ms,
                            item.content_hash,
                            item.last_observed_revision,
                            now_ms
                        ])?;
                        inserted += 1;
                    }
                    Some(prev) => {
                        let is_same = prev.file_name == item.file_name
                            && prev.parent_dir == item.parent_dir
                            && prev.extension == item.extension
                            && prev.entry_type == item.entry_type
                            && prev.size_bytes == item.size_bytes
                            && prev.modified_ms == item.modified_ms
                            && prev.content_hash == item.content_hash
                            && prev.last_observed_revision == item.last_observed_revision;
                        if is_same {
                            unchanged += 1;
                        } else {
                            stmt_update.execute(params![
                                prev.file_id,
                                item.file_name,
                                item.parent_dir,
                                item.extension,
                                item.entry_type,
                                item.size_bytes,
                                item.modified_ms,
                                item.content_hash,
                                item.last_observed_revision,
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

    if inserted > 0 || updated > 0 {
        instance.cache_epoch.fetch_add(1, Ordering::SeqCst);
        let mut cache = instance
            .cache
            .lock()
            .map_err(|_| StorageError::LockPoisoned("cache"))?;
        cache.invalidate_paths(touched_paths.iter().map(|s| s.as_str()));
    }

    Ok(BatchUpsertResult {
        inserted,
        updated,
        unchanged,
        processed: normalized_inputs.len() as u32,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

pub fn delete_files_batch_internal(
    instance: &ProjectStorageInstance,
    relative_paths: Vec<String>,
) -> Result<BatchDeleteResult, StorageError> {
    let _op = instance.begin_op()?;
    if relative_paths.len() > MAX_BATCH_WRITE_RECORDS {
        return Err(StorageError::InputLimitExceeded {
            operation: "delete_files_batch",
            limit: MAX_BATCH_WRITE_RECORDS,
            actual: relative_paths.len(),
        });
    }

    let started = Instant::now();
    if relative_paths.is_empty() {
        return Ok(BatchDeleteResult {
            deleted: 0,
            not_found: 0,
            duration_ms: 0.0,
        });
    }

    for p in &relative_paths {
        validate_relative_path(p)?;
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
            let mut mark_refs_stale = tx.prepare_cached(
                "UPDATE reference_index_files
                 SET index_status = 'stale'
                 WHERE file_id IN (SELECT file_id FROM files WHERE relative_path = ?1)
                    OR file_id IN (
                        SELECT DISTINCT sr.file_id
                        FROM symbol_references sr
                        JOIN files f ON f.relative_path = ?1
                        WHERE sr.target_file_id = f.file_id
                           OR sr.target_symbol_id IN (SELECT symbol_id FROM symbols WHERE file_id = f.file_id)
                    )",
            )?;
            let mut stmt_del = tx.prepare_cached("DELETE FROM files WHERE relative_path = ?1")?;
            let mut invalidate_dependencies = tx.prepare_cached(
                "UPDATE module_dependencies
                 SET target_file_id = NULL,
                     resolution_status = 'unresolved',
                     diagnostic = 'target_deleted'
                 WHERE target_file_id IN (
                     SELECT file_id FROM files WHERE relative_path = ?1
                 )",
            )?;
            let mut invalidate_dependency_state = tx.prepare_cached(
                "DELETE FROM dependency_index_files
                 WHERE file_id IN (
                     SELECT DISTINCT md.importer_file_id
                     FROM module_dependencies md
                     JOIN files f ON f.file_id = md.target_file_id
                     WHERE f.relative_path = ?1
                 )",
            )?;
            for p in &relative_paths {
                mark_refs_stale.execute(params![p])?;
                invalidate_dependency_state.execute(params![p])?;
                invalidate_dependencies.execute(params![p])?;
                let changed = stmt_del.execute(params![p])?;
                if changed > 0 {
                    deleted += changed as u32;
                } else {
                    not_found += 1;
                }
            }
        }
        instance.commit_write_tx(tx)?;
    }

    if deleted > 0 {
        instance.cache_epoch.fetch_add(1, Ordering::SeqCst);
        let mut cache = instance
            .cache
            .lock()
            .map_err(|_| StorageError::LockPoisoned("cache"))?;
        cache.invalidate_paths(relative_paths.iter().map(|s| s.as_str()));
    }

    Ok(BatchDeleteResult {
        deleted,
        not_found,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

pub fn rename_stored_file_internal(
    instance: &ProjectStorageInstance,
    old_relative_path: &str,
    new_relative_path: &str,
    new_file_name: &str,
    new_parent_dir: &str,
    new_extension: &str,
    last_observed_revision: i64,
) -> Result<Option<StoredFileRecord>, StorageError> {
    let _op = instance.begin_op()?;
    validate_relative_path(old_relative_path)?;
    validate_relative_path(new_relative_path)?;
    let ext = normalize_extension(new_extension);
    let now_ms = now_unix_ms();

    let updated_record: Option<StoredFileRecord> = {
        let mut writer_guard = instance
            .writer
            .lock()
            .map_err(|_| StorageError::LockPoisoned("writer"))?;
        let conn = writer_guard
            .as_mut()
            .ok_or_else(|| StorageError::StorageClosed(instance.canonical_root.clone()))?;

        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let out = {
            let mut mark_refs_stale_by_path = tx.prepare_cached(
                "UPDATE reference_index_files
                 SET index_status = 'stale'
                 WHERE file_id IN (SELECT file_id FROM files WHERE relative_path = ?1)
                    OR file_id IN (
                        SELECT DISTINCT sr.file_id
                        FROM symbol_references sr
                        JOIN files f ON f.relative_path = ?1
                        WHERE sr.target_file_id = f.file_id
                           OR sr.target_symbol_id IN (SELECT symbol_id FROM symbols WHERE file_id = f.file_id)
                    )",
            )?;
            if old_relative_path != new_relative_path {
                mark_refs_stale_by_path.execute(params![new_relative_path])?;
                // If target already existed from a prior overwrite, remove it before moving row.
                let mut stmt_rm_target =
                    tx.prepare_cached("DELETE FROM files WHERE relative_path = ?1")?;
                stmt_rm_target.execute(params![new_relative_path])?;
            }
            mark_refs_stale_by_path.execute(params![old_relative_path])?;

            let mut stmt_move = tx.prepare_cached(
                "UPDATE files
                 SET relative_path = ?2,
                     file_name = ?3,
                     parent_dir = ?4,
                     extension = ?5,
                     last_observed_revision = ?6,
                     updated_at_ms = ?7
                 WHERE relative_path = ?1",
            )?;
            let changed = stmt_move.execute(params![
                old_relative_path,
                new_relative_path,
                new_file_name,
                new_parent_dir,
                ext,
                last_observed_revision,
                now_ms
            ])?;

            if changed == 0 {
                None
            } else {
                let mut stmt_get = tx.prepare_cached(&format!(
                    "SELECT {SELECT_FILE_COLUMNS} FROM files WHERE relative_path = ?1"
                ))?;
                stmt_get
                    .query_row(params![new_relative_path], map_file_row)
                    .optional()?
            }
        };
        instance.commit_write_tx(tx)?;
        out
    };

    instance.cache_epoch.fetch_add(1, Ordering::SeqCst);
    let mut cache = instance
        .cache
        .lock()
        .map_err(|_| StorageError::LockPoisoned("cache"))?;
    cache.invalidate_paths([old_relative_path, new_relative_path]);

    Ok(updated_record)
}

pub fn get_file_by_path_internal(
    instance: &ProjectStorageInstance,
    relative_path: &str,
) -> Result<Option<StoredFileRecord>, StorageError> {
    let _op = instance.begin_op()?;
    validate_relative_path(relative_path)?;

    {
        let mut cache = instance
            .cache
            .lock()
            .map_err(|_| StorageError::LockPoisoned("cache"))?;
        if let Some(hit) = cache.get(relative_path) {
            return Ok(Some(hit));
        }
    }

    let epoch_before = instance.cache_epoch.load(Ordering::SeqCst);
    let found = {
        let lease = instance.readers.acquire()?;
        let conn = lease.conn();
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT {SELECT_FILE_COLUMNS} FROM files WHERE relative_path = ?1"
        ))?;
        stmt.query_row(params![relative_path], map_file_row)
            .optional()?
    };

    if let Some(ref rec) = found {
        let epoch_now = instance.cache_epoch.load(Ordering::SeqCst);
        let mut cache = instance
            .cache
            .lock()
            .map_err(|_| StorageError::LockPoisoned("cache"))?;
        cache.insert_if_epoch(rec.clone(), epoch_before, epoch_now);
    }

    Ok(found)
}

pub fn get_files_by_paths_internal(
    instance: &ProjectStorageInstance,
    relative_paths: Vec<String>,
) -> Result<FilesBatchLookupResult, StorageError> {
    let _op = instance.begin_op()?;
    if relative_paths.len() > MAX_BATCH_LOOKUP_PATHS {
        return Err(StorageError::InputLimitExceeded {
            operation: "get_files_by_paths",
            limit: MAX_BATCH_LOOKUP_PATHS,
            actual: relative_paths.len(),
        });
    }

    for p in &relative_paths {
        validate_relative_path(p)?;
    }

    let mut seen = HashSet::with_capacity(relative_paths.len());
    let mut dedup_paths = Vec::with_capacity(relative_paths.len());
    for p in relative_paths {
        if seen.insert(p.clone()) {
            dedup_paths.push(p);
        }
    }

    let mut found_map: HashMap<String, StoredFileRecord> =
        HashMap::with_capacity(dedup_paths.len());
    let mut to_fetch = Vec::new();
    let mut cache_hits: u32 = 0;

    {
        let mut cache = instance
            .cache
            .lock()
            .map_err(|_| StorageError::LockPoisoned("cache"))?;
        for path in &dedup_paths {
            if let Some(hit) = cache.get(path) {
                found_map.insert(path.clone(), hit);
                cache_hits += 1;
            } else {
                to_fetch.push(path.clone());
            }
        }
    }

    let mut db_hits: u32 = 0;
    let mut missing_paths = Vec::new();

    if !to_fetch.is_empty() {
        let epoch_before = instance.cache_epoch.load(Ordering::SeqCst);
        let fetched: Vec<StoredFileRecord> = {
            let lease = instance.readers.acquire()?;
            let conn = lease.conn();
            let mut stmt = conn.prepare_cached(&format!(
                "SELECT {SELECT_FILE_COLUMNS} FROM files WHERE relative_path = ?1"
            ))?;
            let mut list = Vec::with_capacity(to_fetch.len());
            for path in &to_fetch {
                if let Some(rec) = stmt.query_row(params![path], map_file_row).optional()? {
                    db_hits += 1;
                    list.push(rec);
                } else {
                    missing_paths.push(path.clone());
                }
            }
            list
        };

        let epoch_now = instance.cache_epoch.load(Ordering::SeqCst);
        let mut cache = instance
            .cache
            .lock()
            .map_err(|_| StorageError::LockPoisoned("cache"))?;
        for rec in fetched {
            cache.insert_if_epoch(rec.clone(), epoch_before, epoch_now);
            found_map.insert(rec.relative_path.clone(), rec);
        }
    }

    let mut records = Vec::with_capacity(found_map.len());
    for path in &dedup_paths {
        if let Some(rec) = found_map.remove(path) {
            records.push(rec);
        }
    }

    Ok(FilesBatchLookupResult {
        records,
        missing_paths,
        cache_hits,
        db_hits,
    })
}

pub fn get_files_by_directory_internal(
    instance: &ProjectStorageInstance,
    parent_dir: &str,
    options: Option<FileQueryOptions>,
) -> Result<Vec<StoredFileRecord>, StorageError> {
    let _op = instance.begin_op()?;
    if parent_dir.contains('\0') || parent_dir.contains('\\') {
        return Err(StorageError::InvalidRelativePath(parent_dir.to_string()));
    }

    let opts = options.unwrap_or_default();
    let limit = opts
        .limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_LIST_LIMIT);
    let offset = opts.offset.unwrap_or(0);

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {SELECT_FILE_COLUMNS}
         FROM files
         WHERE parent_dir = ?1
         ORDER BY entry_type ASC, relative_path ASC
         LIMIT ?2 OFFSET ?3"
    ))?;

    let rows = stmt.query_map(params![parent_dir, limit, offset], map_file_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

pub fn get_files_by_extension_internal(
    instance: &ProjectStorageInstance,
    extension: &str,
    options: Option<FileQueryOptions>,
) -> Result<Vec<StoredFileRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let ext = normalize_extension(extension);
    let opts = options.unwrap_or_default();
    let limit = opts
        .limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_LIST_LIMIT);
    let offset = opts.offset.unwrap_or(0);

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {SELECT_FILE_COLUMNS}
         FROM files
         WHERE extension = ?1
         ORDER BY relative_path ASC
         LIMIT ?2 OFFSET ?3"
    ))?;

    let rows = stmt.query_map(params![ext, limit, offset], map_file_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// Atomically deletes an entry and any descendant entries under `prefix/` for each prefix.
/// Uses the B-Tree index on `relative_path` (`>= "prefix/" AND < "prefix0"`) without loading
/// the full project inventory into memory.
pub fn delete_files_by_prefix_internal(
    instance: &ProjectStorageInstance,
    prefixes: Vec<String>,
) -> Result<BatchDeleteResult, StorageError> {
    let _op = instance.begin_op()?;
    if prefixes.len() > MAX_BATCH_WRITE_RECORDS {
        return Err(StorageError::InputLimitExceeded {
            operation: "delete_files_by_prefix",
            limit: MAX_BATCH_WRITE_RECORDS,
            actual: prefixes.len(),
        });
    }

    let started = Instant::now();
    if prefixes.is_empty() {
        return Ok(BatchDeleteResult {
            deleted: 0,
            not_found: 0,
            duration_ms: 0.0,
        });
    }

    let mut clean_prefixes = Vec::with_capacity(prefixes.len());
    for p in prefixes {
        validate_relative_path(&p)?;
        clean_prefixes.push(p);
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
            let mut mark_refs_stale_prefix = tx.prepare_cached(
                "UPDATE reference_index_files
                 SET index_status = 'stale'
                 WHERE file_id IN (
                        SELECT file_id FROM files
                        WHERE relative_path = ?1
                           OR (relative_path >= ?2 AND relative_path < ?3)
                    )
                    OR file_id IN (
                        SELECT DISTINCT sr.file_id
                        FROM symbol_references sr
                        JOIN files f ON (f.relative_path = ?1 OR (f.relative_path >= ?2 AND f.relative_path < ?3))
                        WHERE sr.target_file_id = f.file_id
                           OR sr.target_symbol_id IN (SELECT symbol_id FROM symbols WHERE file_id = f.file_id)
                    )",
            )?;
            let mut stmt_del = tx.prepare_cached(
                "DELETE FROM files
                 WHERE relative_path = ?1
                    OR (relative_path >= ?2 AND relative_path < ?3)",
            )?;
            let mut invalidate_dependencies = tx.prepare_cached(
                "UPDATE module_dependencies
                 SET target_file_id = NULL,
                     resolution_status = 'unresolved',
                     diagnostic = 'target_deleted'
                 WHERE target_file_id IN (
                     SELECT file_id FROM files
                     WHERE relative_path = ?1
                        OR (relative_path >= ?2 AND relative_path < ?3)
                 )",
            )?;
            let mut invalidate_dependency_state = tx.prepare_cached(
                "DELETE FROM dependency_index_files
                 WHERE file_id IN (
                     SELECT DISTINCT md.importer_file_id
                     FROM module_dependencies md
                     JOIN files f ON f.file_id = md.target_file_id
                     WHERE f.relative_path = ?1
                        OR (f.relative_path >= ?2 AND f.relative_path < ?3)
                 )",
            )?;
            for pref in &clean_prefixes {
                let lower = format!("{pref}/");
                let upper = format!("{pref}0"); // ASCII '0' == '/' + 1
                mark_refs_stale_prefix.execute(params![pref, lower, upper])?;
                invalidate_dependency_state.execute(params![pref, lower, upper])?;
                invalidate_dependencies.execute(params![pref, lower, upper])?;
                let changed = stmt_del.execute(params![pref, lower, upper])?;
                if changed > 0 {
                    deleted = deleted.saturating_add(changed as u32);
                } else {
                    not_found = not_found.saturating_add(1);
                }
            }
        }
        instance.commit_write_tx(tx)?;
    }

    if deleted > 0 {
        instance.cache_epoch.fetch_add(1, Ordering::SeqCst);
        let mut cache = instance
            .cache
            .lock()
            .map_err(|_| StorageError::LockPoisoned("cache"))?;
        cache.invalidate_prefixes(clean_prefixes.iter().map(|s| s.as_str()));
    }

    Ok(BatchDeleteResult {
        deleted,
        not_found,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

/// Atomically deletes stale file/folder records whose `last_observed_revision < min_revision`.
/// Uses `idx_files_revision` after a full project rescan without streaming old paths through Node.
pub fn prune_files_before_revision_internal(
    instance: &ProjectStorageInstance,
    min_revision: i64,
) -> Result<u32, StorageError> {
    let _op = instance.begin_op()?;
    let deleted: u32 = {
        let mut writer_guard = instance
            .writer
            .lock()
            .map_err(|_| StorageError::LockPoisoned("writer"))?;
        let conn = writer_guard
            .as_mut()
            .ok_or_else(|| StorageError::StorageClosed(instance.canonical_root.clone()))?;

        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let count = {
            let mut mark_refs_stale_rev = tx.prepare_cached(
                "UPDATE reference_index_files
                 SET index_status = 'stale'
                 WHERE file_id IN (SELECT file_id FROM files WHERE last_observed_revision < ?1)
                    OR file_id IN (
                        SELECT DISTINCT sr.file_id
                        FROM symbol_references sr
                        JOIN files f ON f.last_observed_revision < ?1
                        WHERE sr.target_file_id = f.file_id
                           OR sr.target_symbol_id IN (SELECT symbol_id FROM symbols WHERE file_id = f.file_id)
                    )",
            )?;
            mark_refs_stale_rev.execute(params![min_revision])?;
            tx.execute(
                "DELETE FROM dependency_index_files
                 WHERE file_id IN (
                     SELECT DISTINCT md.importer_file_id
                     FROM module_dependencies md
                     JOIN files f ON f.file_id = md.target_file_id
                     WHERE f.last_observed_revision < ?1
                 )",
                params![min_revision],
            )?;
            tx.execute(
                "UPDATE module_dependencies
                 SET target_file_id = NULL,
                     resolution_status = 'unresolved',
                     diagnostic = 'target_deleted'
                 WHERE target_file_id IN (
                     SELECT file_id FROM files WHERE last_observed_revision < ?1
                 )",
                params![min_revision],
            )?;
            let mut stmt =
                tx.prepare_cached("DELETE FROM files WHERE last_observed_revision < ?1")?;
            stmt.execute(params![min_revision])? as u32
        };
        instance.commit_write_tx(tx)?;
        count
    };

    if deleted > 0 {
        instance.cache_epoch.fetch_add(1, Ordering::SeqCst);
        let mut cache = instance
            .cache
            .lock()
            .map_err(|_| StorageError::LockPoisoned("cache"))?;
        cache.clear();
    }

    Ok(deleted)
}

/// Keyset-paginated reader for bounded batch traversal over `files` without loading the full table.
pub fn list_files_cursor_internal(
    instance: &ProjectStorageInstance,
    options: Option<FileCursorOptions>,
) -> Result<Vec<StoredFileRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let opts = options.unwrap_or(FileCursorOptions {
        after_file_id: None,
        limit: None,
        entry_type: None,
    });
    let after_file_id = opts.after_file_id.unwrap_or(0);
    let limit = opts
        .limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_CURSOR_LIMIT);

    if let Some(ref et) = opts.entry_type {
        validate_entry_type(et)?;
    }

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {SELECT_FILE_COLUMNS}
         FROM files
         WHERE file_id > ?1
           AND (?2 IS NULL OR entry_type = ?2)
         ORDER BY file_id ASC
         LIMIT ?3"
    ))?;

    let rows = stmt.query_map(params![after_file_id, opts.entry_type, limit], map_file_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// Keyset-paginated subtree reader. Prefix matching is path-segment aware.
pub fn list_files_by_prefix_cursor_internal(
    instance: &ProjectStorageInstance,
    options: FilePrefixCursorOptions,
) -> Result<Vec<StoredFileRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let prefix = options.prefix.trim_end_matches('/');
    if prefix.contains('\0') || prefix.contains('\\') || prefix == "." {
        return Err(StorageError::InvalidRelativePath(options.prefix));
    }
    let after_file_id = options.after_file_id.unwrap_or(0);
    let limit = options
        .limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_CURSOR_LIMIT);
    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {SELECT_FILE_COLUMNS} FROM files
         WHERE file_id > ?1
           AND (?2 = '' OR relative_path = ?2 OR substr(relative_path, 1, length(?2) + 1) = ?2 || '/')
         ORDER BY file_id ASC LIMIT ?3"
    ))?;
    let rows = stmt.query_map(params![after_file_id, prefix, limit], map_file_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

pub fn get_directory_entry_stats_internal(
    instance: &ProjectStorageInstance,
    parent_dir: &str,
) -> Result<DirectoryEntryStats, StorageError> {
    let _op = instance.begin_op()?;
    if parent_dir.contains('\0') || parent_dir.contains('\\') {
        return Err(StorageError::InvalidRelativePath(parent_dir.to_string()));
    }
    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let (files, directories) = conn.query_row(
        "SELECT SUM(CASE WHEN entry_type = 'file' THEN 1 ELSE 0 END),
                SUM(CASE WHEN entry_type = 'folder' THEN 1 ELSE 0 END)
         FROM files WHERE parent_dir = ?1",
        params![parent_dir],
        |row| {
            Ok((
                row.get::<_, Option<i64>>(0)?.unwrap_or(0),
                row.get::<_, Option<i64>>(1)?.unwrap_or(0),
            ))
        },
    )?;
    Ok(DirectoryEntryStats {
        direct_file_count: files,
        direct_directory_count: directories,
    })
}
