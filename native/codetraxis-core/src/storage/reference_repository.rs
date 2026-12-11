use std::collections::HashSet;
use std::time::Instant;

use rusqlite::{
    params, params_from_iter, types::Value, OptionalExtension, Row, TransactionBehavior,
};

use crate::storage::connection_manager::{now_unix_ms, ProjectStorageInstance};
use crate::storage::errors::StorageError;
use crate::storage::types::{
    FileReferenceBundleInput, ReferenceBatchReplaceResult, ReferenceDeleteResult,
    ReferenceIndexFileRecord, ReferenceQueryOptions, StoredSymbolReferenceRecord,
    SymbolReferenceInput, DEFAULT_LIST_LIMIT, MAX_CANDIDATE_TARGETS_JSON_BYTES, MAX_LIST_LIMIT,
    MAX_REFERENCES_PER_BATCH, MAX_REFERENCE_BATCH_FILES,
};

const SELECT_SYMREF_ALIASED_COLUMNS: &str =
    "sr.project_id, sr.reference_id, sr.file_id, sr.from_symbol_id, sr.from_symbol_name, sr.from_symbol_line,
     sr.target_file_id, sr.target_symbol_id, sr.target_symbol_name,
     sr.ref_kind, sr.resolution_status, sr.target_resolution_kind, sr.provenance,
     sr.confidence, sr.resolution_reason, sr.source_name, sr.qualifier_name, sr.callback_prop_name,
     sr.is_shadowed_root, sr.candidate_count, sr.candidate_targets_json,
     sr.start_offset, sr.end_offset, sr.line, sr.source_parse_fingerprint, sr.created_at_ms";

fn derive_confidence_tier(resolution_status: &str, confidence: f64) -> &'static str {
    if resolution_status == "resolved" && confidence >= 0.90 {
        "proven"
    } else if resolution_status == "resolved" && confidence >= 0.50 {
        "likely"
    } else {
        "ambiguous"
    }
}

const SELECT_REF_INDEX_FILE_COLUMNS: &str =
    "file_id, project_id, parse_fingerprint, export_surface_fingerprint,
     extractor_version, resolver_version, index_status,
     reference_count, resolved_count, ambiguous_count, unresolved_count, indexed_at_ms";

fn is_valid_ref_kind(kind: &str) -> bool {
    matches!(
        kind,
        "calls_symbol"
            | "references_symbol"
            | "binds_handler"
            | "renders_component"
            | "dispatches_thunk"
    )
}

fn is_valid_resolution_status(status: &str) -> bool {
    matches!(status, "resolved" | "ambiguous" | "unresolved")
}

fn is_valid_target_resolution_kind(kind: &str) -> bool {
    matches!(
        kind,
        "function_implementation"
            | "local_variable"
            | "type_signature"
            | "inline_callback"
            | "value_or_component"
            | "unresolved_or_ambiguous"
    )
}

fn is_valid_provenance(prov: &str) -> bool {
    matches!(
        prov,
        "call_expr"
            | "dispatch_call"
            | "jsx_element"
            | "jsx_callback"
            | "jsx_inline_callback"
            | "member_ref"
            | "ident_arg"
            | "ident_read"
    )
}

fn is_valid_index_status(status: &str) -> bool {
    matches!(status, "needs_indexing" | "indexed" | "stale" | "failed")
}

/// Noise filter for unresolved references: skip JS builtins, external imports, stdlib calls,
/// and shadowed local variable/prop accesses while keeping inline JSX callbacks, type signatures,
/// and broken/diagnostic unresolved references.
pub fn should_persist_reference(item: &SymbolReferenceInput) -> bool {
    if item.resolution_status != "unresolved" {
        return true;
    }
    !matches!(
        item.resolution_reason.as_str(),
        "js_builtin"
            | "external_import"
            | "stdlib_call"
            | "shadowed_local"
            | "local_variable_or_prop"
    )
}

fn map_symref_row(row: &Row<'_>) -> rusqlite::Result<StoredSymbolReferenceRecord> {
    let resolution_status: String = row.get(10)?;
    let confidence: f64 = row.get(13)?;
    let confidence_tier = derive_confidence_tier(&resolution_status, confidence).to_string();
    Ok(StoredSymbolReferenceRecord {
        project_id: row.get(0)?,
        reference_id: row.get(1)?,
        file_id: row.get(2)?,
        from_symbol_id: row.get(3)?,
        from_symbol_name: row.get(4)?,
        from_symbol_line: row.get(5)?,
        target_file_id: row.get(6)?,
        target_symbol_id: row.get(7)?,
        target_symbol_name: row.get(8)?,
        ref_kind: row.get(9)?,
        resolution_status,
        target_resolution_kind: row.get(11)?,
        provenance: row.get(12)?,
        confidence,
        resolution_reason: row.get(14)?,
        source_name: row.get(15)?,
        qualifier_name: row.get(16)?,
        callback_prop_name: row.get(17)?,
        is_shadowed_root: row.get::<_, i64>(18)? != 0,
        candidate_count: row.get(19)?,
        candidate_targets_json: row.get(20)?,
        start_offset: row.get(21)?,
        end_offset: row.get(22)?,
        line: row.get(23)?,
        source_parse_fingerprint: row.get(24)?,
        created_at_ms: row.get(25)?,
        confidence_tier,
    })
}

fn map_ref_index_file_row(row: &Row<'_>) -> rusqlite::Result<ReferenceIndexFileRecord> {
    Ok(ReferenceIndexFileRecord {
        file_id: row.get(0)?,
        project_id: row.get(1)?,
        parse_fingerprint: row.get(2)?,
        export_surface_fingerprint: row.get(3)?,
        extractor_version: row.get(4)?,
        resolver_version: row.get(5)?,
        index_status: row.get(6)?,
        reference_count: row.get(7)?,
        resolved_count: row.get(8)?,
        ambiguous_count: row.get(9)?,
        unresolved_count: row.get(10)?,
        indexed_at_ms: row.get(11)?,
    })
}

fn validate_bundle(bundle: &FileReferenceBundleInput) -> Result<(), StorageError> {
    if bundle.file_id <= 0 {
        return Err(StorageError::InvalidArgument(format!(
            "file_id must be positive, got {}",
            bundle.file_id
        )));
    }
    if bundle.parse_fingerprint.trim().is_empty() {
        return Err(StorageError::InvalidArgument(format!(
            "parse_fingerprint cannot be empty for file_id {}",
            bundle.file_id
        )));
    }
    if let Some(status) = &bundle.index_status {
        if !is_valid_index_status(status) {
            return Err(StorageError::InvalidArgument(format!(
                "Invalid reference index_status '{}' for file_id {}",
                status, bundle.file_id
            )));
        }
    }
    for r in &bundle.references {
        if r.reference_id.trim().is_empty() || r.source_name.is_empty() {
            return Err(StorageError::InvalidArgument(format!(
                "reference_id and source_name cannot be empty for file_id {}",
                bundle.file_id
            )));
        }
        if !is_valid_ref_kind(&r.ref_kind) {
            return Err(StorageError::InvalidArgument(format!(
                "Invalid ref_kind '{}' for reference '{}'",
                r.ref_kind, r.reference_id
            )));
        }
        if !is_valid_resolution_status(&r.resolution_status) {
            return Err(StorageError::InvalidArgument(format!(
                "Invalid resolution_status '{}' for reference '{}'",
                r.resolution_status, r.reference_id
            )));
        }
        if let Some(trk) = &r.target_resolution_kind {
            if !is_valid_target_resolution_kind(trk) {
                return Err(StorageError::InvalidArgument(format!(
                    "Invalid target_resolution_kind '{}' for reference '{}'",
                    trk, r.reference_id
                )));
            }
        }
        if !is_valid_provenance(&r.provenance) {
            return Err(StorageError::InvalidArgument(format!(
                "Invalid provenance '{}' for reference '{}'",
                r.provenance, r.reference_id
            )));
        }
        if !r.confidence.is_finite() || !(0.0..=1.0).contains(&r.confidence) {
            return Err(StorageError::InvalidArgument(format!(
                "confidence must be within [0.0, 1.0] for reference '{}'",
                r.reference_id
            )));
        }
        if let Some(json) = &r.candidate_targets_json {
            if json.len() > MAX_CANDIDATE_TARGETS_JSON_BYTES {
                return Err(StorageError::InvalidArgument(format!(
                    "candidate_targets_json exceeds {} bytes for reference '{}'",
                    MAX_CANDIDATE_TARGETS_JSON_BYTES, r.reference_id
                )));
            }
        }
    }
    Ok(())
}

pub fn replace_file_references_internal(
    instance: &ProjectStorageInstance,
    bundle: &FileReferenceBundleInput,
) -> Result<ReferenceBatchReplaceResult, StorageError> {
    replace_file_references_batch_internal(instance, std::slice::from_ref(bundle))
}

pub fn replace_file_references_batch_internal(
    instance: &ProjectStorageInstance,
    bundles: &[FileReferenceBundleInput],
) -> Result<ReferenceBatchReplaceResult, StorageError> {
    let _op = instance.begin_op()?;
    let started = Instant::now();
    if bundles.is_empty() {
        return Ok(ReferenceBatchReplaceResult {
            files_processed: 0,
            references_persisted: 0,
            noise_skipped: 0,
            duration_ms: 0.0,
        });
    }
    if bundles.len() > MAX_REFERENCE_BATCH_FILES {
        return Err(StorageError::InputLimitExceeded {
            operation: "replace_file_references_batch",
            limit: MAX_REFERENCE_BATCH_FILES,
            actual: bundles.len(),
        });
    }
    let total_refs: usize = bundles.iter().map(|b| b.references.len()).sum();
    if total_refs > MAX_REFERENCES_PER_BATCH {
        return Err(StorageError::InputLimitExceeded {
            operation: "replace_file_references_batch.references",
            limit: MAX_REFERENCES_PER_BATCH,
            actual: total_refs,
        });
    }
    for b in bundles {
        validate_bundle(b)?;
    }

    let now_ms = now_unix_ms();
    let mut writer_guard = instance
        .writer
        .lock()
        .map_err(|_| StorageError::LockPoisoned("writer"))?;
    let writer = writer_guard
        .as_mut()
        .ok_or_else(|| StorageError::StorageClosed(instance.canonical_root.clone()))?;
    let tx = writer.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut files_processed: u32 = 0;
    let mut references_persisted: u32 = 0;
    let mut noise_skipped: u32 = 0;

    {
        let mut del_stmt = tx.prepare_cached("DELETE FROM symbol_references WHERE file_id = ?1")?;
        let mut ins_stmt = tx.prepare_cached(
            "INSERT OR REPLACE INTO symbol_references (
                project_id, reference_id, file_id,
                from_symbol_id, from_symbol_name, from_symbol_line,
                target_file_id, target_symbol_id, target_symbol_name,
                ref_kind, resolution_status, target_resolution_kind, provenance,
                confidence, resolution_reason, source_name, qualifier_name, callback_prop_name,
                is_shadowed_root, candidate_count, candidate_targets_json,
                start_offset, end_offset, line, source_parse_fingerprint, created_at_ms
             ) VALUES (
                ?1, ?2, ?3,
                ?4, ?5, ?6,
                ?7, ?8, ?9,
                ?10, ?11, ?12, ?13,
                ?14, ?15, ?16, ?17, ?18,
                ?19, ?20, ?21,
                ?22, ?23, ?24, ?25, ?26
             )",
        )?;
        let mut idx_stmt = tx.prepare_cached(
            "INSERT INTO reference_index_files (
                file_id, project_id, parse_fingerprint, export_surface_fingerprint,
                extractor_version, resolver_version, index_status,
                reference_count, resolved_count, ambiguous_count, unresolved_count, indexed_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(file_id) DO UPDATE SET
                project_id = excluded.project_id,
                parse_fingerprint = excluded.parse_fingerprint,
                export_surface_fingerprint = excluded.export_surface_fingerprint,
                extractor_version = excluded.extractor_version,
                resolver_version = excluded.resolver_version,
                index_status = excluded.index_status,
                reference_count = excluded.reference_count,
                resolved_count = excluded.resolved_count,
                ambiguous_count = excluded.ambiguous_count,
                unresolved_count = excluded.unresolved_count,
                indexed_at_ms = excluded.indexed_at_ms",
        )?;

        for b in bundles {
            del_stmt.execute(params![b.file_id])?;

            let mut persisted_for_file: i64 = 0;
            let mut resolved_for_file: i64 = 0;
            let mut ambiguous_for_file: i64 = 0;
            let mut unresolved_for_file: i64 = 0;
            let mut seen_ids = HashSet::with_capacity(b.references.len());

            for r in &b.references {
                if !should_persist_reference(r) {
                    noise_skipped += 1;
                    continue;
                }
                // Deduplicate identical reference_id within a single bundle idempotently
                if !seen_ids.insert(r.reference_id.as_str()) {
                    continue;
                }
                ins_stmt.execute(params![
                    instance.project_id,
                    r.reference_id,
                    b.file_id,
                    r.from_symbol_id,
                    r.from_symbol_name,
                    r.from_symbol_line,
                    r.target_file_id,
                    r.target_symbol_id,
                    r.target_symbol_name,
                    r.ref_kind,
                    r.resolution_status,
                    r.target_resolution_kind,
                    r.provenance,
                    r.confidence,
                    r.resolution_reason,
                    r.source_name,
                    r.qualifier_name,
                    r.callback_prop_name,
                    if r.is_shadowed_root { 1i64 } else { 0i64 },
                    r.candidate_count,
                    r.candidate_targets_json,
                    r.start_offset,
                    r.end_offset,
                    r.line,
                    b.parse_fingerprint,
                    now_ms
                ])?;
                persisted_for_file += 1;
                references_persisted += 1;
                match r.resolution_status.as_str() {
                    "resolved" => resolved_for_file += 1,
                    "ambiguous" => ambiguous_for_file += 1,
                    _ => unresolved_for_file += 1,
                }
            }

            let status = b.index_status.as_deref().unwrap_or("indexed");
            idx_stmt.execute(params![
                b.file_id,
                instance.project_id,
                b.parse_fingerprint,
                b.export_surface_fingerprint,
                b.extractor_version,
                b.resolver_version,
                status,
                persisted_for_file,
                resolved_for_file,
                ambiguous_for_file,
                unresolved_for_file,
                now_ms
            ])?;
            files_processed += 1;
        }
    }

    instance.commit_write_tx(tx)?;
    Ok(ReferenceBatchReplaceResult {
        files_processed,
        references_persisted,
        noise_skipped,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

pub fn delete_references_by_file_ids_internal(
    instance: &ProjectStorageInstance,
    file_ids: &[i64],
) -> Result<ReferenceDeleteResult, StorageError> {
    let _op = instance.begin_op()?;
    let started = Instant::now();
    if file_ids.is_empty() {
        return Ok(ReferenceDeleteResult {
            files_cleared: 0,
            references_deleted: 0,
            duration_ms: 0.0,
        });
    }
    if file_ids.len() > MAX_REFERENCE_BATCH_FILES {
        return Err(StorageError::InputLimitExceeded {
            operation: "delete_references_by_file_ids",
            limit: MAX_REFERENCE_BATCH_FILES,
            actual: file_ids.len(),
        });
    }

    let mut writer_guard = instance
        .writer
        .lock()
        .map_err(|_| StorageError::LockPoisoned("writer"))?;
    let writer = writer_guard
        .as_mut()
        .ok_or_else(|| StorageError::StorageClosed(instance.canonical_root.clone()))?;
    let tx = writer.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut files_cleared: u32 = 0;
    let mut references_deleted: u32 = 0;

    {
        let mut del_refs = tx.prepare_cached("DELETE FROM symbol_references WHERE file_id = ?1")?;
        let mut del_idx =
            tx.prepare_cached("DELETE FROM reference_index_files WHERE file_id = ?1")?;
        for &fid in file_ids {
            if fid <= 0 {
                return Err(StorageError::InvalidArgument(format!(
                    "file_id must be positive, got {}",
                    fid
                )));
            }
            let n_refs = del_refs.execute(params![fid])?;
            let n_idx = del_idx.execute(params![fid])?;
            references_deleted += n_refs as u32;
            if n_refs > 0 || n_idx > 0 {
                files_cleared += 1;
            }
        }
    }

    instance.commit_write_tx(tx)?;
    Ok(ReferenceDeleteResult {
        files_cleared,
        references_deleted,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

fn execute_filtered_ref_query(
    instance: &ProjectStorageInstance,
    base_column: &str,
    base_val: Value,
    options: Option<ReferenceQueryOptions>,
    order_by: &str,
) -> Result<Vec<StoredSymbolReferenceRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let opts = options.unwrap_or_default();
    let limit = opts
        .limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_LIST_LIMIT);
    let offset = opts.offset.unwrap_or(0);

    let resolved_only = opts.resolved_only.unwrap_or(false);
    let mut sql = if resolved_only {
        format!(
            "SELECT {SELECT_SYMREF_ALIASED_COLUMNS}
             FROM symbol_references sr
             INNER JOIN reference_index_files rif
                ON rif.file_id = sr.file_id AND rif.index_status = 'indexed'
             WHERE sr.{base_column} = ?1
               AND sr.resolution_status = 'resolved'
               AND sr.target_file_id IS NOT NULL
               AND sr.target_symbol_id IS NOT NULL"
        )
    } else {
        format!(
            "SELECT {SELECT_SYMREF_ALIASED_COLUMNS}
             FROM symbol_references sr
             WHERE sr.{base_column} = ?1"
        )
    };
    let mut params_vec: Vec<Value> = vec![base_val];

    if let Some(min_tier) = opts.min_confidence_tier.as_deref() {
        match min_tier {
            "proven" => {
                sql.push_str(" AND sr.resolution_status = 'resolved' AND sr.confidence >= 0.90");
            }
            "likely" => {
                sql.push_str(" AND sr.resolution_status = 'resolved' AND sr.confidence >= 0.50");
            }
            "ambiguous" => {}
            other => {
                return Err(StorageError::InvalidArgument(format!(
                    "Invalid min_confidence_tier filter '{}'",
                    other
                )));
            }
        }
    }

    if let Some(kinds) = opts.ref_kinds {
        if !kinds.is_empty() {
            for k in &kinds {
                if !is_valid_ref_kind(k) {
                    return Err(StorageError::InvalidArgument(format!(
                        "Invalid ref_kind filter '{}'",
                        k
                    )));
                }
            }
            let start_idx = params_vec.len() + 1;
            let placeholders: Vec<String> = (0..kinds.len())
                .map(|i| format!("?{}", start_idx + i))
                .collect();
            sql.push_str(&format!(
                " AND sr.ref_kind IN ({})",
                placeholders.join(", ")
            ));
            for k in kinds {
                params_vec.push(Value::Text(k));
            }
        }
    }

    let limit_idx = params_vec.len() + 1;
    let offset_idx = limit_idx + 1;
    sql.push_str(&format!(
        " ORDER BY {order_by}, sr.reference_id ASC LIMIT ?{limit_idx} OFFSET ?{offset_idx}"
    ));
    params_vec.push(Value::Integer(limit as i64));
    params_vec.push(Value::Integer(offset as i64));

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(params_vec), map_symref_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn query_outgoing_references_internal(
    instance: &ProjectStorageInstance,
    file_id: i64,
    options: Option<ReferenceQueryOptions>,
) -> Result<Vec<StoredSymbolReferenceRecord>, StorageError> {
    if file_id <= 0 {
        return Err(StorageError::InvalidArgument(format!(
            "file_id must be positive, got {}",
            file_id
        )));
    }
    execute_filtered_ref_query(
        instance,
        "file_id",
        Value::Integer(file_id),
        options,
        "sr.line ASC, sr.start_offset ASC",
    )
}

pub fn query_incoming_references_by_symbol_internal(
    instance: &ProjectStorageInstance,
    target_symbol_id: &str,
    options: Option<ReferenceQueryOptions>,
) -> Result<Vec<StoredSymbolReferenceRecord>, StorageError> {
    if target_symbol_id.trim().is_empty() {
        return Err(StorageError::InvalidArgument(
            "target_symbol_id cannot be empty".to_string(),
        ));
    }
    execute_filtered_ref_query(
        instance,
        "target_symbol_id",
        Value::Text(target_symbol_id.to_string()),
        options,
        "sr.file_id ASC, sr.line ASC, sr.start_offset ASC",
    )
}

pub fn query_incoming_references_by_file_internal(
    instance: &ProjectStorageInstance,
    target_file_id: i64,
    options: Option<ReferenceQueryOptions>,
) -> Result<Vec<StoredSymbolReferenceRecord>, StorageError> {
    if target_file_id <= 0 {
        return Err(StorageError::InvalidArgument(format!(
            "target_file_id must be positive, got {}",
            target_file_id
        )));
    }
    execute_filtered_ref_query(
        instance,
        "target_file_id",
        Value::Integer(target_file_id),
        options,
        "sr.file_id ASC, sr.line ASC, sr.start_offset ASC",
    )
}

pub fn get_reference_index_file_internal(
    instance: &ProjectStorageInstance,
    file_id: i64,
) -> Result<Option<ReferenceIndexFileRecord>, StorageError> {
    let _op = instance.begin_op()?;
    if file_id <= 0 {
        return Err(StorageError::InvalidArgument(format!(
            "file_id must be positive, got {}",
            file_id
        )));
    }
    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let sql = format!(
        "SELECT {SELECT_REF_INDEX_FILE_COLUMNS} FROM reference_index_files WHERE file_id = ?1"
    );
    conn.query_row(&sql, params![file_id], map_ref_index_file_row)
        .optional()
        .map_err(Into::into)
}

pub fn list_reference_index_files_internal(
    instance: &ProjectStorageInstance,
    index_status: Option<&str>,
    after_file_id: Option<i64>,
    limit: Option<u32>,
) -> Result<Vec<ReferenceIndexFileRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let after_id = after_file_id.unwrap_or(0);
    let capped = limit.unwrap_or(DEFAULT_LIST_LIMIT).clamp(1, MAX_LIST_LIMIT);

    if let Some(st) = index_status {
        if !is_valid_index_status(st) {
            return Err(StorageError::InvalidArgument(format!(
                "Invalid reference index_status '{}'",
                st
            )));
        }
    }

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    if let Some(st) = index_status {
        let sql = format!(
            "SELECT {SELECT_REF_INDEX_FILE_COLUMNS} FROM reference_index_files
             WHERE index_status = ?1 AND file_id > ?2
             ORDER BY file_id ASC LIMIT ?3"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![st, after_id, capped as i64], map_ref_index_file_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    } else {
        let sql = format!(
            "SELECT {SELECT_REF_INDEX_FILE_COLUMNS} FROM reference_index_files
             WHERE file_id > ?1
             ORDER BY file_id ASC LIMIT ?2"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![after_id, capped as i64], map_ref_index_file_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::connection_manager::{
        close_project_storage_internal, get_open_instance, open_project_storage_internal,
    };
    use crate::storage::dependency_repository::{
        delete_dependencies_by_file_ids_internal, replace_file_dependencies_batch_internal,
    };
    use crate::storage::file_repository::upsert_files_batch_internal;
    use crate::storage::graph_repository::{
        get_graph_edges_internal, get_graph_edges_page_internal, get_graph_stats_internal,
    };
    use crate::storage::symbol_repository::replace_file_symbols_batch_internal;
    use crate::storage::types::{
        DependencyRecordInput, FileDependencyBundleInput, FileSymbolBundleInput, FileUpsertInput,
        StorageOpenOptions, SymbolRecordInput, CURRENT_SCHEMA_VERSION,
    };
    use rusqlite::TransactionBehavior;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_TEST_ID: AtomicU64 = AtomicU64::new(1);

    struct LocalSandbox {
        root: PathBuf,
    }
    impl LocalSandbox {
        fn new(label: &str) -> Self {
            let id = NEXT_TEST_ID.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "codetraxis-refrepo-{}-{}-{}",
                label,
                std::process::id(),
                id
            ));
            std::fs::create_dir_all(&root).unwrap();
            Self { root }
        }
        fn path(&self) -> &std::path::Path {
            &self.root
        }
    }
    impl Drop for LocalSandbox {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn open_test_instance(
        tmp: &LocalSandbox,
        name: &str,
    ) -> (String, PathBuf, std::sync::Arc<ProjectStorageInstance>) {
        let proj = tmp.path().join(name);
        std::fs::create_dir_all(&proj).unwrap();
        let data = tmp.path().join(format!("{name}-data"));
        std::fs::create_dir_all(&data).unwrap();
        let info = open_project_storage_internal(
            proj.to_str().unwrap(),
            Some(StorageOpenOptions {
                data_dir: Some(data.to_str().unwrap().to_string()),
                synchronous_mode: None,
                busy_timeout_ms: None,
                max_readers: None,
                cache_max_entries: None,
                cache_max_bytes: None,
            }),
        )
        .unwrap();
        let inst = get_open_instance(&info.canonical_root).unwrap();
        (info.canonical_root, data, inst)
    }

    fn seed_two_files_and_symbols(inst: &ProjectStorageInstance) -> (i64, i64) {
        upsert_files_batch_internal(
            inst,
            vec![
                FileUpsertInput {
                    relative_path: "src/caller.tsx".to_string(),
                    file_name: "caller.tsx".to_string(),
                    parent_dir: "src".to_string(),
                    extension: "tsx".to_string(),
                    entry_type: "file".to_string(),
                    size_bytes: 200,
                    modified_ms: 1000,
                    content_hash: Some("h_caller".to_string()),
                    last_observed_revision: 1,
                },
                FileUpsertInput {
                    relative_path: "src/target.ts".to_string(),
                    file_name: "target.ts".to_string(),
                    parent_dir: "src".to_string(),
                    extension: "ts".to_string(),
                    entry_type: "file".to_string(),
                    size_bytes: 150,
                    modified_ms: 1000,
                    content_hash: Some("h_target".to_string()),
                    last_observed_revision: 1,
                },
            ],
        )
        .unwrap();

        let (caller_id, target_id): (i64, i64) = {
            let lease = inst.readers.acquire().unwrap();
            let c = lease.conn();
            (
                c.query_row(
                    "SELECT file_id FROM files WHERE relative_path = 'src/caller.tsx'",
                    [],
                    |r| r.get(0),
                )
                .unwrap(),
                c.query_row(
                    "SELECT file_id FROM files WHERE relative_path = 'src/target.ts'",
                    [],
                    |r| r.get(0),
                )
                .unwrap(),
            )
        };

        replace_file_symbols_batch_internal(
            inst,
            vec![
                FileSymbolBundleInput {
                    file_id: caller_id,
                    parse_fingerprint: "p_caller".to_string(),
                    extractor_version: 1,
                    input_fingerprint: "s_caller".to_string(),
                    symbols: vec![SymbolRecordInput {
                        symbol_id: "sym_caller_comp".to_string(),
                        parent_symbol_id: None,
                        name: "CallerView".to_string(),
                        qualified_name: "CallerView".to_string(),
                        kind: "function".to_string(),
                        semantic_role: Some("component".to_string()),
                        semantic_confidence: Some(0.95),
                        semantic_evidence: None,
                        language: "tsx".to_string(),
                        start_offset: 0,
                        end_offset: 180,
                        start_line: 1,
                        start_column: 0,
                        end_line: 10,
                        end_column: 1,
                        is_exported: true,
                        is_default_export: false,
                        is_async: false,
                        is_static: false,
                        is_abstract: false,
                        visibility: None,
                        confidence: 1.0,
                    }],
                    imports: vec![],
                    exports: vec![],
                },
                FileSymbolBundleInput {
                    file_id: target_id,
                    parse_fingerprint: "p_target".to_string(),
                    extractor_version: 1,
                    input_fingerprint: "s_target".to_string(),
                    symbols: vec![SymbolRecordInput {
                        symbol_id: "sym_target_fn".to_string(),
                        parent_symbol_id: None,
                        name: "submitAction".to_string(),
                        qualified_name: "submitAction".to_string(),
                        kind: "function".to_string(),
                        semantic_role: None,
                        semantic_confidence: None,
                        semantic_evidence: None,
                        language: "ts".to_string(),
                        start_offset: 0,
                        end_offset: 100,
                        start_line: 1,
                        start_column: 0,
                        end_line: 5,
                        end_column: 1,
                        is_exported: true,
                        is_default_export: false,
                        is_async: false,
                        is_static: false,
                        is_abstract: false,
                        visibility: None,
                        confidence: 1.0,
                    }],
                    imports: vec![],
                    exports: vec![],
                },
            ],
        )
        .unwrap();

        (caller_id, target_id)
    }

    fn make_ref(
        id: &str,
        kind: &str,
        status: &str,
        reason: &str,
        target_fid: Option<i64>,
        target_sid: Option<&str>,
    ) -> SymbolReferenceInput {
        SymbolReferenceInput {
            reference_id: id.to_string(),
            from_symbol_id: Some("sym_caller_comp".to_string()),
            from_symbol_name: Some("CallerView".to_string()),
            from_symbol_line: Some(1),
            target_file_id: target_fid,
            target_symbol_id: target_sid.map(|s| s.to_string()),
            target_symbol_name: target_sid.map(|_| "submitAction".to_string()),
            ref_kind: kind.to_string(),
            resolution_status: status.to_string(),
            target_resolution_kind: Some(if status == "resolved" {
                "function_implementation".to_string()
            } else {
                "unresolved_or_ambiguous".to_string()
            }),
            provenance: "call_expr".to_string(),
            confidence: if status == "resolved" { 0.95 } else { 0.2 },
            resolution_reason: reason.to_string(),
            source_name: "submitAction".to_string(),
            qualifier_name: None,
            callback_prop_name: None,
            is_shadowed_root: false,
            candidate_count: if status == "resolved" { 1 } else { 0 },
            candidate_targets_json: None,
            start_offset: 20,
            end_offset: 34,
            line: 4,
        }
    }

    fn make_dependency_bundle(
        file_id: i64,
        target_file_id: i64,
        fingerprint: &str,
    ) -> FileDependencyBundleInput {
        FileDependencyBundleInput {
            file_id,
            symbol_input_fingerprint: "symbols-caller".to_string(),
            config_fingerprint: fingerprint.to_string(),
            resolver_version: 3,
            input_fingerprint: fingerprint.to_string(),
            dependencies: vec![DependencyRecordInput {
                dependency_id: format!("dep-{fingerprint}"),
                target_file_id: Some(target_file_id),
                source_specifier: "@services/user".to_string(),
                dependency_kind: "static_import".to_string(),
                resolution_status: "resolved_internal".to_string(),
                resolution_mode: "tsconfig_paths".to_string(),
                is_type_only: false,
                imported_name: Some("getUser".to_string()),
                local_name: Some("getUser".to_string()),
                source_export_name: None,
                start_offset: 0,
                end_offset: 48,
                start_line: 1,
                start_column: 0,
                end_line: 1,
                end_column: 48,
                resolved_package_name: None,
                resolved_subpath: None,
                diagnostic: None,
                candidate_paths: vec!["src/services/user.ts".to_string()],
            }],
        }
    }

    #[test]
    fn dependency_changes_stale_references_atomically_but_identical_writes_do_not() {
        let tmp = LocalSandbox::new("dependency-invalidation");
        let (_project, _data, instance) = open_test_instance(&tmp, "project");
        let (caller_id, target_id) = seed_two_files_and_symbols(&instance);

        let v1 = make_dependency_bundle(caller_id, target_id, "dependency-v1");
        replace_file_dependencies_batch_internal(&instance, vec![v1.clone()]).unwrap();
        replace_file_references_internal(
            &instance,
            &FileReferenceBundleInput {
                file_id: caller_id,
                parse_fingerprint: "parse-unchanged".to_string(),
                export_surface_fingerprint: "exports-unchanged".to_string(),
                extractor_version: 2,
                resolver_version: 2,
                index_status: None,
                references: vec![make_ref(
                    "ref-current",
                    "calls_symbol",
                    "resolved",
                    "resolved_import",
                    Some(target_id),
                    Some("sym_target_fn"),
                )],
            },
        )
        .unwrap();

        let unchanged = replace_file_dependencies_batch_internal(&instance, vec![v1]).unwrap();
        assert_eq!(unchanged.unchanged, 1);
        assert_eq!(
            get_reference_index_file_internal(&instance, caller_id)
                .unwrap()
                .unwrap()
                .index_status,
            "indexed"
        );

        let changed = replace_file_dependencies_batch_internal(
            &instance,
            vec![make_dependency_bundle(
                caller_id,
                target_id,
                "dependency-v2",
            )],
        )
        .unwrap();
        assert_eq!(changed.updated, 1);
        assert_eq!(
            get_reference_index_file_internal(&instance, caller_id)
                .unwrap()
                .unwrap()
                .index_status,
            "stale"
        );
        assert!(query_outgoing_references_internal(
            &instance,
            caller_id,
            Some(ReferenceQueryOptions {
                resolved_only: Some(true),
                ..Default::default()
            }),
        )
        .unwrap()
        .is_empty());
        assert!(get_graph_edges_internal(
            &instance,
            "sym:sym_caller_comp",
            Some(crate::storage::types::GraphEdgeQueryOptions {
                direction: Some("outgoing".to_string()),
                edge_types: Some(vec!["calls_symbol".to_string()]),
                ..Default::default()
            }),
        )
        .unwrap()
        .is_empty());
        assert!(get_graph_edges_internal(
            &instance,
            "sym:sym_target_fn",
            Some(crate::storage::types::GraphEdgeQueryOptions {
                direction: Some("incoming".to_string()),
                edge_types: Some(vec!["calls_symbol".to_string()]),
                ..Default::default()
            }),
        )
        .unwrap()
        .is_empty());
        assert_eq!(
            get_graph_stats_internal(&instance)
                .unwrap()
                .symbol_reference_edge_count,
            0
        );

        replace_file_references_internal(
            &instance,
            &FileReferenceBundleInput {
                file_id: caller_id,
                parse_fingerprint: "parse-unchanged".to_string(),
                export_surface_fingerprint: "exports-unchanged".to_string(),
                extractor_version: 2,
                resolver_version: 2,
                index_status: None,
                references: vec![],
            },
        )
        .unwrap();
        delete_dependencies_by_file_ids_internal(&instance, vec![caller_id]).unwrap();
        assert_eq!(
            get_reference_index_file_internal(&instance, caller_id)
                .unwrap()
                .unwrap()
                .index_status,
            "stale"
        );
    }

    #[test]
    fn graph_filters_reference_kinds_before_limits_and_pages_high_fanout() {
        let tmp = LocalSandbox::new("graph-reference-pagination");
        let (_project, _data, instance) = open_test_instance(&tmp, "project");
        let (caller_id, target_id) = seed_two_files_and_symbols(&instance);

        let mut references = Vec::with_capacity(5_002);
        for index in 0..5_001 {
            let mut reference = make_ref(
                &format!("ref-call-{index:05}"),
                "calls_symbol",
                "resolved",
                "resolved_import",
                Some(target_id),
                Some("sym_target_fn"),
            );
            reference.start_offset = index * 2;
            reference.end_offset = reference.start_offset + 1;
            reference.line = index + 1;
            references.push(reference);
        }
        let mut dispatch = make_ref(
            "ref-dispatch-last",
            "dispatches_thunk",
            "resolved",
            "resolved_import",
            Some(target_id),
            Some("sym_target_fn"),
        );
        dispatch.start_offset = 20_000;
        dispatch.end_offset = 20_001;
        dispatch.line = 10_001;
        references.push(dispatch);

        replace_file_references_internal(
            &instance,
            &FileReferenceBundleInput {
                file_id: caller_id,
                parse_fingerprint: "parse-high-fanout".to_string(),
                export_surface_fingerprint: "exports-high-fanout".to_string(),
                extractor_version: 2,
                resolver_version: 2,
                index_status: None,
                references,
            },
        )
        .unwrap();

        let dispatch_edges = get_graph_edges_internal(
            &instance,
            "sym:sym_caller_comp",
            Some(crate::storage::types::GraphEdgeQueryOptions {
                direction: Some("outgoing".to_string()),
                edge_types: Some(vec!["dispatches_thunk".to_string()]),
                limit: Some(10),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(dispatch_edges.len(), 1);
        assert_eq!(
            dispatch_edges[0].source_record_id.as_deref(),
            Some("ref-dispatch-last")
        );

        let first = get_graph_edges_page_internal(
            &instance,
            "sym:sym_caller_comp",
            Some(crate::storage::types::GraphEdgeQueryOptions {
                direction: Some("outgoing".to_string()),
                edge_types: Some(vec!["calls_symbol".to_string()]),
                limit: Some(1_000),
                offset: Some(0),
                ..Default::default()
            }),
        )
        .unwrap();
        let last = get_graph_edges_page_internal(
            &instance,
            "sym:sym_caller_comp",
            Some(crate::storage::types::GraphEdgeQueryOptions {
                direction: Some("outgoing".to_string()),
                edge_types: Some(vec!["calls_symbol".to_string()]),
                limit: Some(1_000),
                offset: Some(5_000),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(first.edges.len(), 1_000);
        assert!(first.has_more);
        assert_eq!(last.edges.len(), 1);
        assert!(!last.has_more);
        assert_ne!(first.edges[0].edge_id, last.edges[0].edge_id);

        let mut mixed_edges = Vec::new();
        let mut offset = 0;
        loop {
            let page = get_graph_edges_page_internal(
                &instance,
                "sym:sym_caller_comp",
                Some(crate::storage::types::GraphEdgeQueryOptions {
                    direction: Some("both".to_string()),
                    edge_types: Some(vec![
                        "declares_symbol".to_string(),
                        "calls_symbol".to_string(),
                        "dispatches_thunk".to_string(),
                    ]),
                    limit: Some(1_000),
                    offset: Some(offset),
                    ..Default::default()
                }),
            )
            .unwrap();
            assert_eq!(page.offset, offset);
            assert_eq!(page.limit, 1_000);
            mixed_edges.extend(page.edges);
            if !page.has_more {
                break;
            }
            offset += 1_000;
        }
        assert_eq!(mixed_edges.len(), 5_003);
        assert_eq!(
            mixed_edges
                .iter()
                .map(|edge| edge.edge_id.as_str())
                .collect::<std::collections::HashSet<_>>()
                .len(),
            mixed_edges.len()
        );
        assert_eq!(mixed_edges[0].edge_type, "declares_symbol");
        assert!(mixed_edges
            .iter()
            .any(|edge| edge.source_record_id.as_deref() == Some("ref-dispatch-last")));
    }

    #[test]
    fn graph_reuses_only_proven_import_reference_targets_for_symbol_import_edges() {
        let tmp = LocalSandbox::new("graph-import-symbol-reference");
        let (_project, _data, instance) = open_test_instance(&tmp, "project");
        let (caller_id, target_id) = seed_two_files_and_symbols(&instance);

        replace_file_references_internal(
            &instance,
            &FileReferenceBundleInput {
                file_id: caller_id,
                parse_fingerprint: "parse-import-chain".to_string(),
                export_surface_fingerprint: "exports-import-chain".to_string(),
                extractor_version: 2,
                resolver_version: 2,
                index_status: None,
                references: vec![
                    make_ref(
                        "ref-proven-barrel-target",
                        "calls_symbol",
                        "resolved",
                        "resolved_import",
                        Some(target_id),
                        Some("sym_target_fn"),
                    ),
                    make_ref(
                        "ref-ambiguous-star-target",
                        "references_symbol",
                        "ambiguous",
                        "ambiguous_import_member",
                        None,
                        None,
                    ),
                ],
            },
        )
        .unwrap();

        let edges = get_graph_edges_internal(
            &instance,
            &format!("file:{caller_id}"),
            Some(crate::storage::types::GraphEdgeQueryOptions {
                direction: Some("outgoing".to_string()),
                edge_types: Some(vec!["imports_symbol".to_string()]),
                limit: Some(20),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(edges.len(), 1);
        assert_eq!(edges[0].to_node_id.as_deref(), Some("sym:sym_target_fn"));
        assert_eq!(
            edges[0].evidence_provenance.as_deref(),
            Some("static_reference_index")
        );
        assert_eq!(
            edges[0].source_record_id.as_deref(),
            Some("ref-proven-barrel-target")
        );
        assert_eq!(
            get_graph_stats_internal(&instance)
                .unwrap()
                .imports_symbol_edge_count,
            1
        );
    }

    #[test]
    fn outgoing_reference_pagination_is_complete_and_stable() {
        let tmp = LocalSandbox::new("reference-pagination");
        let (_project, _data, instance) = open_test_instance(&tmp, "project");
        let (caller_id, target_id) = seed_two_files_and_symbols(&instance);
        let references = (0..2_001)
            .map(|index| {
                let mut reference = make_ref(
                    &format!("ref-{index:04}"),
                    "calls_symbol",
                    "resolved",
                    "resolved_import",
                    Some(target_id),
                    Some("sym_target_fn"),
                );
                reference.line = index;
                reference.start_offset = index * 2;
                reference.end_offset = index * 2 + 1;
                reference
            })
            .collect();
        replace_file_references_internal(
            &instance,
            &FileReferenceBundleInput {
                file_id: caller_id,
                parse_fingerprint: "parse-many".to_string(),
                export_surface_fingerprint: "exports-many".to_string(),
                extractor_version: 2,
                resolver_version: 2,
                index_status: None,
                references,
            },
        )
        .unwrap();

        let mut all = Vec::new();
        for offset in [0, 1_000, 2_000] {
            let page = query_outgoing_references_internal(
                &instance,
                caller_id,
                Some(ReferenceQueryOptions {
                    resolved_only: Some(true),
                    limit: Some(1_000),
                    offset: Some(offset),
                    ..Default::default()
                }),
            )
            .unwrap();
            all.extend(page);
        }
        assert_eq!(all.len(), 2_001);
        assert_eq!(all[999].reference_id, "ref-0999");
        assert_eq!(all[1_000].reference_id, "ref-1000");
        assert_eq!(all[2_000].reference_id, "ref-2000");
        assert_eq!(
            all.iter()
                .map(|reference| reference.reference_id.as_str())
                .collect::<HashSet<_>>()
                .len(),
            2_001
        );
    }

    #[test]
    fn test_fresh_migration_fk_inline_noise_queries_and_isolation() {
        let tmp = LocalSandbox::new("ref_repo");
        let (proj_a, _data_a, inst_a) = open_test_instance(&tmp, "projA");
        let (_proj_b, _data_b, inst_b) = open_test_instance(&tmp, "projB");

        // 1. Fresh DB uses the current schema.
        {
            let lease = inst_a.readers.acquire().unwrap();
            let v: u32 = lease
                .conn()
                .query_row("PRAGMA user_version", [], |r| r.get(0))
                .unwrap();
            assert_eq!(v, CURRENT_SCHEMA_VERSION);
        }

        let (caller_a, target_a) = seed_two_files_and_symbols(&inst_a);
        let (caller_b, target_b) = seed_two_files_and_symbols(&inst_b);

        // 2. Persist resolved, ambiguous, diagnostic unresolved, inline callback, duplicate ID, + noise (js_builtin / external_import)
        let mut inline_cb = make_ref(
            "ref_inline_1",
            "binds_handler",
            "unresolved",
            "inline_jsx_callback",
            None,
            None,
        );
        inline_cb.provenance = "jsx_inline_callback".to_string();
        inline_cb.target_resolution_kind = Some("inline_callback".to_string());
        inline_cb.source_name = "onPress".to_string();
        inline_cb.callback_prop_name = Some("onPress".to_string());

        let mut amb = make_ref(
            "ref_amb_1",
            "calls_symbol",
            "ambiguous",
            "ambiguous_import_target",
            None,
            None,
        );
        amb.candidate_count = 2;
        amb.candidate_targets_json = Some(r#"[{"fileId":2,"sym":"submitAction"}]"#.to_string());

        let res = replace_file_references_internal(
            &inst_a,
            &FileReferenceBundleInput {
                file_id: caller_a,
                parse_fingerprint: "p_caller".to_string(),
                export_surface_fingerprint: "es_1".to_string(),
                extractor_version: 1,
                resolver_version: 2,
                index_status: None,
                references: vec![
                    make_ref(
                        "ref_ok_1",
                        "calls_symbol",
                        "resolved",
                        "resolved_import",
                        Some(target_a),
                        Some("sym_target_fn"),
                    ),
                    // Duplicate reference_id in same batch -> idempotently deduplicated
                    make_ref(
                        "ref_ok_1",
                        "calls_symbol",
                        "resolved",
                        "resolved_import",
                        Some(target_a),
                        Some("sym_target_fn"),
                    ),
                    inline_cb,
                    amb,
                    make_ref(
                        "ref_diag_unres",
                        "calls_symbol",
                        "unresolved",
                        "unresolved_import_member",
                        None,
                        None,
                    ),
                    // Noise -> MUST be skipped
                    make_ref(
                        "ref_noise_1",
                        "calls_symbol",
                        "unresolved",
                        "js_builtin",
                        None,
                        None,
                    ),
                    make_ref(
                        "ref_noise_2",
                        "calls_symbol",
                        "unresolved",
                        "external_import",
                        None,
                        None,
                    ),
                ],
            },
        )
        .unwrap();
        assert_eq!(res.files_processed, 1);
        assert_eq!(res.references_persisted, 4);
        assert_eq!(res.noise_skipped, 2);

        // 3. Project isolation: projB cannot see projA references
        let out_b = query_outgoing_references_internal(&inst_b, caller_b, None).unwrap();
        assert!(out_b.is_empty());
        assert_ne!(target_b, 0);

        // 4. Bounded outgoing/incoming queries with ref_kinds, resolved_only & min_confidence_tier filters
        let out_resolved = query_outgoing_references_internal(
            &inst_a,
            caller_a,
            Some(ReferenceQueryOptions {
                resolved_only: Some(true),
                ref_kinds: None,
                min_confidence_tier: Some("proven".to_string()),
                limit: Some(10),
                offset: None,
            }),
        )
        .unwrap();
        assert_eq!(out_resolved.len(), 1);
        assert_eq!(out_resolved[0].reference_id, "ref_ok_1");
        assert_eq!(out_resolved[0].confidence_tier, "proven");

        let out_binds = query_outgoing_references_internal(
            &inst_a,
            caller_a,
            Some(ReferenceQueryOptions {
                resolved_only: Some(false),
                ref_kinds: Some(vec!["binds_handler".to_string()]),
                min_confidence_tier: None,
                limit: Some(10),
                offset: None,
            }),
        )
        .unwrap();
        assert_eq!(out_binds.len(), 1);
        assert_eq!(out_binds[0].callback_prop_name.as_deref(), Some("onPress"));
        assert_eq!(out_binds[0].target_symbol_id, None);
        assert_eq!(
            out_binds[0].target_resolution_kind.as_deref(),
            Some("inline_callback")
        );
        assert_eq!(out_binds[0].confidence_tier, "ambiguous");

        let in_sym =
            query_incoming_references_by_symbol_internal(&inst_a, "sym_target_fn", None).unwrap();
        assert_eq!(in_sym.len(), 1);
        let in_file = query_incoming_references_by_file_internal(&inst_a, target_a, None).unwrap();
        assert_eq!(in_file.len(), 1);

        // 5. FK integrity: rebuilding target symbols (`replace_file_symbols_batch`) preserves rows via ON DELETE SET NULL,
        // marks incoming source file (`caller_a`) as `stale`, and ensures `resolved_only` never exposes stale/missing targets!
        replace_file_symbols_batch_internal(
            &inst_a,
            vec![FileSymbolBundleInput {
                file_id: target_a,
                parse_fingerprint: "p_target_2".to_string(),
                extractor_version: 1,
                input_fingerprint: "s_target_2".to_string(),
                symbols: vec![],
                imports: vec![],
                exports: vec![],
            }],
        )
        .unwrap();
        let survived = query_incoming_references_by_file_internal(&inst_a, target_a, None).unwrap();
        assert_eq!(survived.len(), 1);
        assert_eq!(survived[0].target_symbol_id, None);
        assert_eq!(
            survived[0].target_symbol_name.as_deref(),
            Some("submitAction")
        );

        assert_eq!(
            get_reference_index_file_internal(&inst_a, caller_a)
                .unwrap()
                .unwrap()
                .index_status,
            "stale"
        );
        let resolved_after_target_delete = query_outgoing_references_internal(
            &inst_a,
            caller_a,
            Some(ReferenceQueryOptions {
                resolved_only: Some(true),
                ..Default::default()
            }),
        )
        .unwrap();
        assert!(resolved_after_target_delete.is_empty());

        // 6. Interrupted transaction rollback test
        {
            let mut writer_guard = inst_a.writer.lock().unwrap();
            let writer = writer_guard.as_mut().unwrap();
            let tx = writer
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .unwrap();
            tx.execute(
                "DELETE FROM symbol_references WHERE file_id = ?1",
                params![caller_a],
            )
            .unwrap();
            // Drop without commit -> automatic rollback
        }
        assert_eq!(
            query_outgoing_references_internal(&inst_a, caller_a, None)
                .unwrap()
                .len(),
            4
        );

        // 7. Reopen / restart persistence test
        close_project_storage_internal(&proj_a).unwrap();
        let info_reopen = open_project_storage_internal(
            &proj_a,
            Some(StorageOpenOptions {
                data_dir: Some(tmp.path().join("projA-data").to_str().unwrap().to_string()),
                synchronous_mode: None,
                busy_timeout_ms: None,
                max_readers: None,
                cache_max_entries: None,
                cache_max_bytes: None,
            }),
        )
        .unwrap();
        let inst_reopen = get_open_instance(&info_reopen.canonical_root).unwrap();
        assert_eq!(
            get_reference_index_file_internal(&inst_reopen, caller_a)
                .unwrap()
                .unwrap()
                .index_status,
            "stale"
        );
        assert_eq!(
            query_outgoing_references_internal(&inst_reopen, caller_a, None)
                .unwrap()
                .len(),
            4
        );
    }
}
