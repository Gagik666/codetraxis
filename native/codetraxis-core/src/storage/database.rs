use std::fs;
use std::path::Path;
use std::time::Instant;

use crate::storage::connection_manager::ProjectStorageInstance;
use crate::storage::errors::StorageError;
use crate::storage::schema::check_fts5_available;
use crate::storage::types::{
    CheckpointMode, CheckpointResult, StorageStats, StorageVerificationResult,
};

fn file_size_or_zero(path: &Path) -> i64 {
    fs::metadata(path).map(|m| m.len() as i64).unwrap_or(0)
}

fn wal_path(db_path: &Path) -> std::path::PathBuf {
    std::path::PathBuf::from(format!("{}-wal", db_path.to_string_lossy()))
}

fn shm_path(db_path: &Path) -> std::path::PathBuf {
    std::path::PathBuf::from(format!("{}-shm", db_path.to_string_lossy()))
}

pub fn checkpoint_project_storage_internal(
    instance: &ProjectStorageInstance,
    mode: Option<&str>,
) -> Result<CheckpointResult, StorageError> {
    let _op = instance.begin_op()?;
    let cp_mode = CheckpointMode::from_option(mode)?;
    let wal_file = wal_path(&instance.db_path);
    let wal_bytes_before = file_size_or_zero(&wal_file);
    let started = Instant::now();

    let (busy, wal_frames, checkpointed_frames) = {
        let writer_guard = instance
            .writer
            .lock()
            .map_err(|_| StorageError::LockPoisoned("writer"))?;
        let conn = writer_guard
            .as_ref()
            .ok_or_else(|| StorageError::StorageClosed(instance.canonical_root.clone()))?;

        conn.query_row(cp_mode.pragma_sql(), [], |row| {
            let b: i64 = row.get(0)?;
            let log: i64 = row.get(1)?;
            let ckpt: i64 = row.get(2)?;
            Ok((b.max(0) as u32, log.max(0) as u32, ckpt.max(0) as u32))
        })?
    };

    let wal_bytes_after = file_size_or_zero(&wal_file);

    Ok(CheckpointResult {
        mode: cp_mode.as_str().to_string(),
        busy,
        wal_frames,
        checkpointed_frames,
        wal_bytes_before,
        wal_bytes_after,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

pub fn verify_project_storage_internal(
    instance: &ProjectStorageInstance,
) -> Result<StorageVerificationResult, StorageError> {
    let _op = instance.begin_op()?;
    let started = Instant::now();

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();

    let integrity_check: String =
        conn.query_row("PRAGMA integrity_check(100)", [], |row| row.get(0))?;
    let schema_version: u32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    let journal_mode: String = conn.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
    let fts5_available = check_fts5_available(conn)?;

    let (meta_project_id, meta_root): (String, String) = conn.query_row(
        "SELECT project_id, canonical_root FROM storage_metadata WHERE id = 1",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;

    let ok = integrity_check.eq_ignore_ascii_case("ok")
        && meta_project_id == instance.project_id
        && meta_root == instance.canonical_root
        && journal_mode.eq_ignore_ascii_case("wal");

    Ok(StorageVerificationResult {
        ok,
        integrity_check,
        fts5_available,
        schema_version,
        project_id: meta_project_id,
        canonical_root: meta_root,
        journal_mode,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

pub fn get_storage_stats_internal(
    instance: &ProjectStorageInstance,
) -> Result<StorageStats, StorageError> {
    let _op = instance.begin_op()?;

    struct DbCountStats {
        file_count: i64,
        classification_count: i64,
        parse_result_count: i64,
        ast_artifact_count: i64,
        ast_total_bytes: i64,
        symbol_count: i64,
        import_count: i64,
        export_count: i64,
        symbol_indexed_file_count: i64,
        dependency_count: i64,
        external_dependency_count: i64,
        unresolved_dependency_count: i64,
        dependency_indexed_file_count: i64,
        graph_tracked_file_count: i64,
        knowledge_unit_count: i64,
        stage_count: i64,
        schema_version: u32,
    }

    let counts = {
        let mut lease = instance.readers.acquire()?;
        lease.with_read_tx(|conn| {
            let file_count: i64 = conn.query_row("SELECT COUNT(*) FROM files", [], |r| r.get(0))?;
            let classification_count: i64 =
                conn.query_row("SELECT COUNT(*) FROM file_classifications", [], |r| {
                    r.get(0)
                })?;
            let parse_result_count: i64 =
                conn.query_row("SELECT COUNT(*) FROM parse_results", [], |r| r.get(0))?;
            let (ast_artifact_count, ast_total_bytes): (i64, i64) = conn.query_row(
                "SELECT COUNT(*), COALESCE(SUM(stored_bytes), 0) FROM ast_artifacts",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            let symbol_count: i64 =
                conn.query_row("SELECT COUNT(*) FROM symbols", [], |r| r.get(0))?;
            let import_count: i64 =
                conn.query_row("SELECT COUNT(*) FROM module_imports", [], |r| r.get(0))?;
            let export_count: i64 =
                conn.query_row("SELECT COUNT(*) FROM module_exports", [], |r| r.get(0))?;
            let symbol_indexed_file_count: i64 =
                conn.query_row("SELECT COUNT(*) FROM symbol_index_files", [], |r| r.get(0))?;
            let dependency_count: i64 =
                conn.query_row("SELECT COUNT(*) FROM module_dependencies", [], |r| r.get(0))?;
            let external_dependency_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM module_dependencies WHERE resolution_status = 'resolved_external'",
                [],
                |r| r.get(0),
            )?;
            let unresolved_dependency_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM module_dependencies WHERE resolution_status = 'unresolved'",
                [],
                |r| r.get(0),
            )?;
            let dependency_indexed_file_count: i64 =
                conn.query_row("SELECT COUNT(*) FROM dependency_index_files", [], |r| {
                    r.get(0)
                })?;
            let graph_tracked_file_count: i64 =
                conn.query_row("SELECT COUNT(*) FROM project_graph_file_state", [], |r| {
                    r.get(0)
                })?;
            let knowledge_unit_count: i64 =
                conn.query_row("SELECT COUNT(*) FROM knowledge_units", [], |r| r.get(0))?;
            let stage_count: i64 =
                conn.query_row("SELECT COUNT(*) FROM index_stage_state", [], |r| r.get(0))?;
            let schema_version: u32 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
            Ok(DbCountStats {
                file_count,
                classification_count,
                parse_result_count,
                ast_artifact_count,
                ast_total_bytes,
                symbol_count,
                import_count,
                export_count,
                symbol_indexed_file_count,
                dependency_count,
                external_dependency_count,
                unresolved_dependency_count,
                dependency_indexed_file_count,
                graph_tracked_file_count,
                knowledge_unit_count,
                stage_count,
                schema_version,
            })
        })?
    };

    let cache_stats = instance
        .cache
        .lock()
        .map_err(|_| StorageError::LockPoisoned("cache"))?
        .stats();

    let db_bytes = file_size_or_zero(&instance.db_path);
    let wal_bytes = file_size_or_zero(&wal_path(&instance.db_path));
    let shm_bytes = file_size_or_zero(&shm_path(&instance.db_path));

    Ok(StorageStats {
        project_id: instance.project_id.clone(),
        canonical_root: instance.canonical_root.clone(),
        db_path: instance.db_path.to_string_lossy().into_owned(),
        schema_version: counts.schema_version,
        file_count: counts.file_count,
        classification_count: counts.classification_count,
        parse_result_count: counts.parse_result_count,
        ast_artifact_count: counts.ast_artifact_count,
        ast_total_bytes: counts.ast_total_bytes,
        symbol_count: counts.symbol_count,
        import_count: counts.import_count,
        export_count: counts.export_count,
        symbol_indexed_file_count: counts.symbol_indexed_file_count,
        dependency_count: counts.dependency_count,
        external_dependency_count: counts.external_dependency_count,
        unresolved_dependency_count: counts.unresolved_dependency_count,
        dependency_indexed_file_count: counts.dependency_indexed_file_count,
        graph_tracked_file_count: counts.graph_tracked_file_count,
        knowledge_unit_count: counts.knowledge_unit_count,
        stage_count: counts.stage_count,
        db_bytes,
        wal_bytes,
        shm_bytes,
        cache_entries: cache_stats.entries,
        cache_bytes: cache_stats.bytes,
        cache_max_entries: cache_stats.max_entries,
        cache_max_bytes: cache_stats.max_bytes,
        cache_hits: cache_stats.hits,
        cache_misses: cache_stats.misses,
        cache_evictions: cache_stats.evictions,
        active_operations: instance.active_operations(),
        active_readers: instance.readers.active_readers(),
    })
}
