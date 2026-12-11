use std::collections::BTreeSet;
use std::time::Instant;

use rusqlite::{params, OptionalExtension, Row, TransactionBehavior};

use crate::storage::connection_manager::{now_unix_ms, ProjectStorageInstance};
use crate::storage::errors::StorageError;
use crate::storage::types::{
    BatchDeleteResult, BatchUpsertResult, DependencyCandidateCursorOptions,
    DependencyCandidateRecord, DependencyConfigStateRecord, DependencyCounts,
    DependencyQueryOptions, FileDependencyBundleInput, StoredDependencyRecord, DEFAULT_LIST_LIMIT,
    MAX_BATCH_LOOKUP_PATHS, MAX_CANDIDATE_PATHS_PER_DEP, MAX_CURSOR_LIMIT,
    MAX_DEPENDENCIES_PER_BATCH, MAX_DEPENDENCY_BATCH_FILES, MAX_LIST_LIMIT,
};

const SELECT_DEPENDENCY_COLUMNS: &str =
    "project_id, dependency_id, importer_file_id, target_file_id, source_specifier,
     dependency_kind, resolution_status, resolution_mode, is_type_only,
     imported_name, local_name, source_export_name, start_offset, end_offset,
     start_line, start_column, end_line, end_column,
     resolved_package_name, resolved_subpath, diagnostic,
     resolver_version, input_fingerprint, resolved_at_ms";

fn is_valid_dependency_kind(kind: &str) -> bool {
    matches!(
        kind,
        "static_import"
            | "side_effect_import"
            | "type_import"
            | "dynamic_import"
            | "require"
            | "re_export_named"
            | "re_export_all"
            | "package_import"
    )
}

fn is_valid_resolution_status(status: &str) -> bool {
    matches!(
        status,
        "resolved_internal"
            | "resolved_external"
            | "unresolved"
            | "ambiguous"
            | "unsupported"
            | "blocked"
    )
}

fn map_candidate_row(row: &Row<'_>) -> rusqlite::Result<DependencyCandidateRecord> {
    Ok(DependencyCandidateRecord {
        file_id: row.get(0)?,
        relative_path: row.get(1)?,
        parse_status: row.get(2)?,
        symbol_input_fingerprint: row.get(3)?,
        symbol_extractor_version: row.get(4)?,
        indexed_symbol_fingerprint: row.get(5)?,
        indexed_config_fingerprint: row.get(6)?,
        indexed_resolver_version: row.get(7)?,
        indexed_input_fingerprint: row.get(8)?,
    })
}

fn map_dependency_row(row: &Row<'_>) -> rusqlite::Result<StoredDependencyRecord> {
    Ok(StoredDependencyRecord {
        project_id: row.get(0)?,
        dependency_id: row.get(1)?,
        importer_file_id: row.get(2)?,
        target_file_id: row.get(3)?,
        source_specifier: row.get(4)?,
        dependency_kind: row.get(5)?,
        resolution_status: row.get(6)?,
        resolution_mode: row.get(7)?,
        is_type_only: row.get::<_, i64>(8)? != 0,
        imported_name: row.get(9)?,
        local_name: row.get(10)?,
        source_export_name: row.get(11)?,
        start_offset: row.get(12)?,
        end_offset: row.get(13)?,
        start_line: row.get(14)?,
        start_column: row.get(15)?,
        end_line: row.get(16)?,
        end_column: row.get(17)?,
        resolved_package_name: row.get(18)?,
        resolved_subpath: row.get(19)?,
        diagnostic: row.get(20)?,
        resolver_version: row.get(21)?,
        input_fingerprint: row.get(22)?,
        resolved_at_ms: row.get(23)?,
    })
}

fn validate_bundle(bundle: &FileDependencyBundleInput) -> Result<(), StorageError> {
    if bundle.file_id <= 0 {
        return Err(StorageError::InvalidArgument(format!(
            "file_id must be positive, got {}",
            bundle.file_id
        )));
    }
    if bundle.resolver_version == 0
        || bundle.symbol_input_fingerprint.trim().is_empty()
        || bundle.config_fingerprint.trim().is_empty()
        || bundle.input_fingerprint.trim().is_empty()
    {
        return Err(StorageError::InvalidArgument(format!(
            "Invalid dependency bundle metadata for file_id {}",
            bundle.file_id
        )));
    }
    for dep in &bundle.dependencies {
        if dep.dependency_id.trim().is_empty() || dep.source_specifier.is_empty() {
            return Err(StorageError::InvalidArgument(format!(
                "Dependency id/specifier cannot be empty for file_id {}",
                bundle.file_id
            )));
        }
        if !is_valid_dependency_kind(&dep.dependency_kind) {
            return Err(StorageError::InvalidArgument(format!(
                "Invalid dependency_kind '{}' for dependency '{}'",
                dep.dependency_kind, dep.dependency_id
            )));
        }
        if !is_valid_resolution_status(&dep.resolution_status) {
            return Err(StorageError::InvalidArgument(format!(
                "Invalid resolution_status '{}' for dependency '{}'",
                dep.resolution_status, dep.dependency_id
            )));
        }
        if dep.resolution_mode.trim().is_empty() {
            return Err(StorageError::InvalidArgument(format!(
                "resolution_mode cannot be empty for dependency '{}'",
                dep.dependency_id
            )));
        }
        if let Some(target_id) = dep.target_file_id {
            if target_id <= 0 {
                return Err(StorageError::InvalidArgument(format!(
                    "target_file_id must be positive, got {target_id}"
                )));
            }
        }
        if dep.candidate_paths.len() > MAX_CANDIDATE_PATHS_PER_DEP {
            return Err(StorageError::InputLimitExceeded {
                operation: "dependency.candidate_paths",
                limit: MAX_CANDIDATE_PATHS_PER_DEP,
                actual: dep.candidate_paths.len(),
            });
        }
    }
    Ok(())
}

pub fn list_dependency_candidates_cursor_internal(
    instance: &ProjectStorageInstance,
    options: Option<DependencyCandidateCursorOptions>,
) -> Result<Vec<DependencyCandidateRecord>, StorageError> {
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
             f.file_id, f.relative_path,
             COALESCE(p.status, 'none'),
             s.input_fingerprint, s.extractor_version,
             d.symbol_input_fingerprint, d.config_fingerprint, d.resolver_version, d.input_fingerprint
         FROM files f
         LEFT JOIN parse_results p ON p.file_id = f.file_id
         LEFT JOIN symbol_index_files s ON s.file_id = f.file_id
         LEFT JOIN dependency_index_files d ON d.file_id = f.file_id
         WHERE f.entry_type = 'file'
           AND (s.file_id IS NOT NULL OR d.file_id IS NOT NULL)
           AND f.file_id > ?1
         ORDER BY f.file_id ASC
         LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![after_file_id, limit], map_candidate_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn replace_file_dependencies_batch_internal(
    instance: &ProjectStorageInstance,
    bundles: Vec<FileDependencyBundleInput>,
) -> Result<BatchUpsertResult, StorageError> {
    let _op = instance.begin_op()?;
    if bundles.len() > MAX_DEPENDENCY_BATCH_FILES {
        return Err(StorageError::InputLimitExceeded {
            operation: "replace_file_dependencies_batch",
            limit: MAX_DEPENDENCY_BATCH_FILES,
            actual: bundles.len(),
        });
    }

    let total_deps: usize = bundles.iter().map(|b| b.dependencies.len()).sum();
    if total_deps > MAX_DEPENDENCIES_PER_BATCH {
        return Err(StorageError::InputLimitExceeded {
            operation: "replace_file_dependencies_batch.dependencies",
            limit: MAX_DEPENDENCIES_PER_BATCH,
            actual: total_deps,
        });
    }

    let started = Instant::now();
    if bundles.is_empty() {
        return Ok(BatchUpsertResult {
            inserted: 0,
            updated: 0,
            unchanged: 0,
            processed: 0,
            duration_ms: 0.0,
        });
    }

    for b in &bundles {
        validate_bundle(b)?;
    }

    let now_ms = now_unix_ms();
    let mut inserted = 0u32;
    let mut updated = 0u32;
    let mut unchanged = 0u32;
    let processed = bundles.len() as u32;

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
                "SELECT input_fingerprint, resolver_version
                 FROM dependency_index_files
                 WHERE file_id = ?1",
            )?;
            let mut del_cands = tx.prepare_cached(
                "DELETE FROM dependency_candidate_paths WHERE importer_file_id = ?1",
            )?;
            let mut del_deps =
                tx.prepare_cached("DELETE FROM module_dependencies WHERE importer_file_id = ?1")?;
            let mut ins_dep = tx.prepare_cached(
                "INSERT INTO module_dependencies (
                    project_id, dependency_id, importer_file_id, target_file_id, source_specifier,
                    dependency_kind, resolution_status, resolution_mode, is_type_only,
                    imported_name, local_name, source_export_name,
                    start_offset, end_offset, start_line, start_column, end_line, end_column,
                    resolved_package_name, resolved_subpath, diagnostic,
                    resolver_version, input_fingerprint, resolved_at_ms
                 ) VALUES (
                    ?1, ?2, ?3, ?4, ?5,
                    ?6, ?7, ?8, ?9,
                    ?10, ?11, ?12,
                    ?13, ?14, ?15, ?16, ?17, ?18,
                    ?19, ?20, ?21,
                    ?22, ?23, ?24
                 )",
            )?;
            let mut ins_cand = tx.prepare_cached(
                "INSERT OR IGNORE INTO dependency_candidate_paths (
                    candidate_path, importer_file_id, dependency_id
                 ) VALUES (?1, ?2, ?3)",
            )?;
            let mut upsert_state = tx.prepare_cached(
                "INSERT INTO dependency_index_files (
                    file_id, project_id, symbol_input_fingerprint, config_fingerprint,
                    resolver_version, input_fingerprint, dep_count, unresolved_count, indexed_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(file_id) DO UPDATE SET
                    project_id = excluded.project_id,
                    symbol_input_fingerprint = excluded.symbol_input_fingerprint,
                    config_fingerprint = excluded.config_fingerprint,
                    resolver_version = excluded.resolver_version,
                    input_fingerprint = excluded.input_fingerprint,
                    dep_count = excluded.dep_count,
                    unresolved_count = excluded.unresolved_count,
                    indexed_at_ms = excluded.indexed_at_ms",
            )?;
            let mut stale_references = tx.prepare_cached(
                "UPDATE reference_index_files
                 SET index_status = 'stale'
                 WHERE file_id = ?1 AND index_status <> 'stale'",
            )?;

            for b in &bundles {
                let existing: Option<(String, u32)> = select_existing
                    .query_row(params![b.file_id], |row| Ok((row.get(0)?, row.get(1)?)))
                    .optional()?;

                match existing {
                    Some((ex_fp, ex_ver))
                        if ex_fp == b.input_fingerprint && ex_ver == b.resolver_version =>
                    {
                        unchanged += 1;
                        continue;
                    }
                    Some(_) => updated += 1,
                    None => inserted += 1,
                }

                // Reference resolution depends on the persisted dependency bundle, not only on
                // the importer's parse fingerprint. Keep both changes in this transaction so a
                // newly resolved dependency target is never visible with references marked current.
                stale_references.execute(params![b.file_id])?;

                del_cands.execute(params![b.file_id])?;
                del_deps.execute(params![b.file_id])?;

                let mut unresolved_count = 0i64;
                for dep in &b.dependencies {
                    if dep.resolution_status == "unresolved" {
                        unresolved_count += 1;
                    }
                    ins_dep.execute(params![
                        &instance.project_id,
                        &dep.dependency_id,
                        b.file_id,
                        dep.target_file_id,
                        &dep.source_specifier,
                        &dep.dependency_kind,
                        &dep.resolution_status,
                        &dep.resolution_mode,
                        if dep.is_type_only { 1i64 } else { 0i64 },
                        &dep.imported_name,
                        &dep.local_name,
                        &dep.source_export_name,
                        dep.start_offset,
                        dep.end_offset,
                        dep.start_line,
                        dep.start_column,
                        dep.end_line,
                        dep.end_column,
                        &dep.resolved_package_name,
                        &dep.resolved_subpath,
                        &dep.diagnostic,
                        b.resolver_version,
                        &b.input_fingerprint,
                        now_ms,
                    ])?;

                    for cand in &dep.candidate_paths {
                        ins_cand.execute(params![cand, b.file_id, &dep.dependency_id])?;
                    }
                }

                upsert_state.execute(params![
                    b.file_id,
                    &instance.project_id,
                    &b.symbol_input_fingerprint,
                    &b.config_fingerprint,
                    b.resolver_version,
                    &b.input_fingerprint,
                    b.dependencies.len() as i64,
                    unresolved_count,
                    now_ms,
                ])?;
            }
        }
        instance.commit_write_tx(tx)?;
    }
    instance.bump_graph_epoch();

    Ok(BatchUpsertResult {
        inserted,
        updated,
        unchanged,
        processed,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

pub fn delete_dependencies_by_file_ids_internal(
    instance: &ProjectStorageInstance,
    file_ids: Vec<i64>,
) -> Result<BatchDeleteResult, StorageError> {
    let _op = instance.begin_op()?;
    if file_ids.len() > MAX_DEPENDENCY_BATCH_FILES * 5 {
        return Err(StorageError::InputLimitExceeded {
            operation: "delete_dependencies_by_file_ids",
            limit: MAX_DEPENDENCY_BATCH_FILES * 5,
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
            let mut del_cands = tx.prepare_cached(
                "DELETE FROM dependency_candidate_paths WHERE importer_file_id = ?1",
            )?;
            let mut del_deps =
                tx.prepare_cached("DELETE FROM module_dependencies WHERE importer_file_id = ?1")?;
            let mut del_state =
                tx.prepare_cached("DELETE FROM dependency_index_files WHERE file_id = ?1")?;
            let mut stale_references = tx.prepare_cached(
                "UPDATE reference_index_files
                 SET index_status = 'stale'
                 WHERE file_id = ?1 AND index_status <> 'stale'",
            )?;

            for id in file_ids {
                stale_references.execute(params![id])?;
                let c = del_cands.execute(params![id])?;
                let d = del_deps.execute(params![id])?;
                let s = del_state.execute(params![id])?;
                if c + d + s > 0 {
                    deleted += 1;
                } else {
                    not_found += 1;
                }
            }
        }
        instance.commit_write_tx(tx)?;
    }
    if deleted > 0 {
        instance.bump_graph_epoch();
    }

    Ok(BatchDeleteResult {
        deleted,
        not_found,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

pub fn get_dependency_config_state_internal(
    instance: &ProjectStorageInstance,
) -> Result<Option<DependencyConfigStateRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(
        "SELECT project_id, config_fingerprint, resolution_mode, config_json, diagnostics_json, updated_at_ms
         FROM dependency_config_state
         WHERE project_id = ?1",
    )?;
    stmt.query_row(params![&instance.project_id], |row| {
        Ok(DependencyConfigStateRecord {
            project_id: row.get(0)?,
            config_fingerprint: row.get(1)?,
            resolution_mode: row.get(2)?,
            config_json: row.get(3)?,
            diagnostics_json: row.get(4)?,
            updated_at_ms: row.get(5)?,
        })
    })
    .optional()
    .map_err(Into::into)
}

pub fn save_dependency_config_state_internal(
    instance: &ProjectStorageInstance,
    config_fingerprint: &str,
    resolution_mode: &str,
    config_json: &str,
    diagnostics_json: Option<&str>,
) -> Result<DependencyConfigStateRecord, StorageError> {
    let _op = instance.begin_op()?;
    if config_fingerprint.trim().is_empty() || resolution_mode.trim().is_empty() {
        return Err(StorageError::InvalidArgument(
            "config_fingerprint and resolution_mode cannot be empty".to_string(),
        ));
    }
    let now_ms = now_unix_ms();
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
            let mut stmt = tx.prepare_cached(
                "INSERT INTO dependency_config_state (
                    project_id, config_fingerprint, resolution_mode, config_json, diagnostics_json, updated_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(project_id) DO UPDATE SET
                    config_fingerprint = excluded.config_fingerprint,
                    resolution_mode = excluded.resolution_mode,
                    config_json = excluded.config_json,
                    diagnostics_json = excluded.diagnostics_json,
                    updated_at_ms = excluded.updated_at_ms",
            )?;
            stmt.execute(params![
                &instance.project_id,
                config_fingerprint,
                resolution_mode,
                config_json,
                diagnostics_json,
                now_ms
            ])?;
        }
        instance.commit_write_tx(tx)?;
    }

    Ok(DependencyConfigStateRecord {
        project_id: instance.project_id.clone(),
        config_fingerprint: config_fingerprint.to_string(),
        resolution_mode: resolution_mode.to_string(),
        config_json: config_json.to_string(),
        diagnostics_json: diagnostics_json.map(ToString::to_string),
        updated_at_ms: now_ms,
    })
}

pub fn get_file_dependencies_internal(
    instance: &ProjectStorageInstance,
    file_id: i64,
    options: Option<DependencyQueryOptions>,
) -> Result<Vec<StoredDependencyRecord>, StorageError> {
    let _op = instance.begin_op()?;
    if file_id <= 0 {
        return Err(StorageError::InvalidArgument(format!(
            "file_id must be positive, got {file_id}"
        )));
    }
    let opts = options.unwrap_or_default();
    let limit = opts
        .limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_LIST_LIMIT) as i64;
    let offset = opts.offset.unwrap_or(0) as i64;
    let include_type_only = opts.include_type_only.unwrap_or(true);

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let sql = format!(
        "SELECT {SELECT_DEPENDENCY_COLUMNS}
         FROM module_dependencies
         WHERE importer_file_id = ?1
           AND (?2 IS NULL OR resolution_status = ?2)
           AND (?3 IS NULL OR dependency_kind = ?3)
           AND (?4 = 1 OR is_type_only = 0)
         ORDER BY start_offset ASC
         LIMIT ?5 OFFSET ?6"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map(
        params![
            file_id,
            opts.status,
            opts.kind,
            if include_type_only { 1i64 } else { 0i64 },
            limit,
            offset
        ],
        map_dependency_row,
    )?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn get_file_dependents_internal(
    instance: &ProjectStorageInstance,
    target_file_id: i64,
    options: Option<DependencyQueryOptions>,
) -> Result<Vec<StoredDependencyRecord>, StorageError> {
    let _op = instance.begin_op()?;
    if target_file_id <= 0 {
        return Err(StorageError::InvalidArgument(format!(
            "target_file_id must be positive, got {target_file_id}"
        )));
    }
    let opts = options.unwrap_or_default();
    let limit = opts
        .limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_LIST_LIMIT) as i64;
    let offset = opts.offset.unwrap_or(0) as i64;
    let include_type_only = opts.include_type_only.unwrap_or(true);

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let sql = format!(
        "SELECT {SELECT_DEPENDENCY_COLUMNS}
         FROM module_dependencies
         WHERE target_file_id = ?1
           AND (?2 IS NULL OR dependency_kind = ?2)
           AND (?3 = 1 OR is_type_only = 0)
         ORDER BY importer_file_id ASC, start_offset ASC
         LIMIT ?4 OFFSET ?5"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map(
        params![
            target_file_id,
            opts.kind,
            if include_type_only { 1i64 } else { 0i64 },
            limit,
            offset
        ],
        map_dependency_row,
    )?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn list_dependencies_by_status_internal(
    instance: &ProjectStorageInstance,
    options: Option<DependencyQueryOptions>,
) -> Result<Vec<StoredDependencyRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let opts = options.unwrap_or_default();
    let limit = opts
        .limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_LIST_LIMIT) as i64;
    let offset = opts.offset.unwrap_or(0) as i64;
    let include_type_only = opts.include_type_only.unwrap_or(true);

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let sql = format!(
        "SELECT {SELECT_DEPENDENCY_COLUMNS}
         FROM module_dependencies
         WHERE (?1 IS NULL OR resolution_status = ?1)
           AND (?2 IS NULL OR dependency_kind = ?2)
           AND (?3 IS NULL OR resolved_package_name = ?3)
           AND (?4 IS NULL OR source_specifier = ?4)
           AND (?5 = 1 OR is_type_only = 0)
         ORDER BY importer_file_id ASC, start_offset ASC
         LIMIT ?6 OFFSET ?7"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map(
        params![
            opts.status,
            opts.kind,
            opts.package_name,
            opts.specifier,
            if include_type_only { 1i64 } else { 0i64 },
            limit,
            offset
        ],
        map_dependency_row,
    )?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn get_dependency_counts_internal(
    instance: &ProjectStorageInstance,
    file_id: Option<i64>,
) -> Result<DependencyCounts, StorageError> {
    let _op = instance.begin_op()?;
    if let Some(id) = file_id {
        if id <= 0 {
            return Err(StorageError::InvalidArgument(format!(
                "file_id must be positive, got {id}"
            )));
        }
    }

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(
        "SELECT
             COUNT(*),
             COALESCE(SUM(CASE WHEN resolution_status = 'resolved_internal' THEN 1 ELSE 0 END), 0),
             COALESCE(SUM(CASE WHEN resolution_status = 'resolved_external' THEN 1 ELSE 0 END), 0),
             COALESCE(SUM(CASE WHEN resolution_status = 'unresolved' THEN 1 ELSE 0 END), 0),
             COALESCE(SUM(CASE WHEN resolution_status = 'ambiguous' THEN 1 ELSE 0 END), 0),
             COALESCE(SUM(CASE WHEN resolution_status = 'unsupported' THEN 1 ELSE 0 END), 0),
             COALESCE(SUM(CASE WHEN resolution_status = 'blocked' THEN 1 ELSE 0 END), 0)
         FROM module_dependencies
         WHERE (?1 IS NULL OR importer_file_id = ?1)",
    )?;
    stmt.query_row(params![file_id], |row| {
        Ok(DependencyCounts {
            total: row.get(0)?,
            resolved_internal: row.get(1)?,
            resolved_external: row.get(2)?,
            unresolved: row.get(3)?,
            ambiguous: row.get(4)?,
            unsupported: row.get(5)?,
            blocked: row.get(6)?,
        })
    })
    .map_err(Into::into)
}

pub fn list_external_packages_cursor_internal(
    instance: &ProjectStorageInstance,
    after_package_name: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<String>, StorageError> {
    let _op = instance.begin_op()?;
    let after = after_package_name.unwrap_or_default();
    let lim = limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_CURSOR_LIMIT);
    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(
        "SELECT DISTINCT resolved_package_name FROM module_dependencies
         WHERE resolution_status = 'resolved_external'
           AND resolved_package_name IS NOT NULL
           AND resolved_package_name > ?1
         ORDER BY resolved_package_name ASC LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![after, lim], |row| row.get(0))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

pub fn find_importers_by_candidate_paths_internal(
    instance: &ProjectStorageInstance,
    paths: Vec<String>,
    limit: Option<u32>,
    after_importer_file_id: Option<i64>,
) -> Result<Vec<i64>, StorageError> {
    let _op = instance.begin_op()?;
    if paths.len() > MAX_BATCH_LOOKUP_PATHS {
        return Err(StorageError::InputLimitExceeded {
            operation: "find_importers_by_candidate_paths",
            limit: MAX_BATCH_LOOKUP_PATHS,
            actual: paths.len(),
        });
    }
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let cap = limit.unwrap_or(MAX_CURSOR_LIMIT).clamp(1, MAX_CURSOR_LIMIT) as usize;
    let after_id = after_importer_file_id.unwrap_or(0).max(0);
    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(
        "SELECT DISTINCT importer_file_id
         FROM dependency_candidate_paths
         WHERE candidate_path = ?1 AND importer_file_id > ?2
         ORDER BY importer_file_id ASC
         LIMIT ?3",
    )?;
    let mut seen = BTreeSet::new();
    for p in paths {
        let rows = stmt.query_map(params![p, after_id, cap as i64], |r| r.get::<_, i64>(0))?;
        for row in rows {
            seen.insert(row?);
            if seen.len() >= cap {
                return Ok(seen.into_iter().collect());
            }
        }
    }
    Ok(seen.into_iter().collect())
}

pub fn find_importers_by_target_file_ids_internal(
    instance: &ProjectStorageInstance,
    target_file_ids: Vec<i64>,
    limit: Option<u32>,
    after_importer_file_id: Option<i64>,
) -> Result<Vec<i64>, StorageError> {
    let _op = instance.begin_op()?;
    if target_file_ids.len() > MAX_BATCH_LOOKUP_PATHS {
        return Err(StorageError::InputLimitExceeded {
            operation: "find_importers_by_target_file_ids",
            limit: MAX_BATCH_LOOKUP_PATHS,
            actual: target_file_ids.len(),
        });
    }
    if target_file_ids.is_empty() {
        return Ok(Vec::new());
    }
    let cap = limit.unwrap_or(MAX_CURSOR_LIMIT).clamp(1, MAX_CURSOR_LIMIT) as usize;
    let after_id = after_importer_file_id.unwrap_or(0).max(0);
    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(
        "SELECT DISTINCT importer_file_id
         FROM module_dependencies
         WHERE target_file_id = ?1 AND importer_file_id > ?2
         ORDER BY importer_file_id ASC
         LIMIT ?3",
    )?;
    let mut seen = BTreeSet::new();
    for id in target_file_ids {
        if id <= 0 {
            continue;
        }
        let rows = stmt.query_map(params![id, after_id, cap as i64], |r| r.get::<_, i64>(0))?;
        for row in rows {
            seen.insert(row?);
            if seen.len() >= cap {
                return Ok(seen.into_iter().collect());
            }
        }
    }
    Ok(seen.into_iter().collect())
}
