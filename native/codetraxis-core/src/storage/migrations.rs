use rusqlite::{params, Connection, TransactionBehavior};

use crate::storage::errors::StorageError;
use crate::storage::schema::{
    ensure_knowledge_fts5, ensure_symbols_fts5, LITERAL_INDEX_DDL, MIGRATE_V10_TO_V11_SQL,
    MIGRATE_V1_TO_V2_SQL, MIGRATE_V2_TO_V3_SQL, MIGRATE_V3_TO_V4_SQL, MIGRATE_V4_TO_V5_SQL,
    MIGRATE_V5_TO_V6_SQL, MIGRATE_V6_TO_V7_SQL, MIGRATE_V7_TO_V8_SQL, MIGRATE_V8_TO_V9_SQL,
    MIGRATE_V9_TO_V10_SQL, REFERENCE_GRAPH_INDEX_DDL, SCHEMA_V1_DDL,
};
use crate::storage::symbol_repository::normalize_symbol_search_fields;
use crate::storage::types::{CURRENT_SCHEMA_VERSION, STORAGE_ENGINE_VERSION};

#[derive(Clone, Debug)]
pub struct StorageMetadataRow {
    pub schema_version: u32,
    pub storage_engine_version: String,
    pub project_id: String,
    pub canonical_root: String,
    pub created_at_ms: i64,
    pub last_migration_at_ms: i64,
}

fn verify_migration_metadata(
    tx: &Connection,
    project_id: &str,
    canonical_root: &str,
) -> Result<(), StorageError> {
    let existing_root: String = tx.query_row(
        "SELECT canonical_root FROM storage_metadata WHERE id = 1",
        [],
        |row| row.get(0),
    )?;
    let existing_project_id: String = tx.query_row(
        "SELECT project_id FROM storage_metadata WHERE id = 1",
        [],
        |row| row.get(0),
    )?;
    if existing_project_id != project_id {
        return Err(StorageError::MetadataMismatch {
            field: "project_id",
            expected: project_id.to_string(),
            actual: existing_project_id,
        });
    }
    if existing_root != canonical_root {
        return Err(StorageError::MetadataMismatch {
            field: "canonical_root",
            expected: canonical_root.to_string(),
            actual: existing_root,
        });
    }
    Ok(())
}

fn sqlite_object_exists(
    conn: &Connection,
    object_type: &str,
    name: &str,
) -> Result<bool, StorageError> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = ?1 AND name = ?2",
        params![object_type, name],
        |row| row.get(0),
    )?;
    Ok(count == 1)
}

/// Read-only verification that the SQLite schema on disk actually matches the
/// stamped `schema_version`, detecting prematurely stamped or partially applied
/// databases without mutating them.
fn verify_schema_integrity(conn: &Connection, schema_version: u32) -> Result<(), StorageError> {
    if schema_version == 0 {
        return Ok(());
    }

    let mut missing_tables: Vec<&str> = Vec::new();
    let mut missing_indexes: Vec<&str> = Vec::new();

    for table in [
        "schema_migrations",
        "storage_metadata",
        "files",
        "index_stage_state",
    ] {
        if !sqlite_object_exists(conn, "table", table)? {
            missing_tables.push(table);
        }
    }

    if schema_version >= 10 {
        for table in ["reference_index_files", "symbol_references"] {
            if !sqlite_object_exists(conn, "table", table)? {
                missing_tables.push(table);
            }
        }
    }

    if schema_version >= 12 {
        for table in [
            "file_classifications",
            "parse_results",
            "ast_artifacts",
            "symbol_index_files",
            "symbols",
            "module_imports",
            "module_exports",
            "dependency_config_state",
            "dependency_index_files",
            "module_dependencies",
            "dependency_candidate_paths",
            "project_graph_file_state",
            "knowledge_units",
            "literal_index_files",
            "source_literals",
        ] {
            if !sqlite_object_exists(conn, "table", table)? {
                missing_tables.push(table);
            }
        }

        for index in [
            "idx_ref_idx_status",
            "idx_symref_source_file",
            "idx_symref_graph_outgoing",
            "idx_symref_graph_incoming",
            "idx_literal_files_status",
            "idx_literals_file_order",
            "idx_literals_raw",
            "idx_literals_decoded",
            "idx_literals_alias",
            "idx_literals_owner",
        ] {
            if !sqlite_object_exists(conn, "index", index)? {
                missing_indexes.push(index);
            }
        }
    }

    if !missing_tables.is_empty() || !missing_indexes.is_empty() {
        return Err(StorageError::SchemaInconsistency(format!(
            "database claims schema_version {} but is missing required objects (tables: [{}], indexes: [{}])",
            schema_version,
            missing_tables.join(", "),
            missing_indexes.join(", "),
        )));
    }

    if schema_version >= 11 {
        let symref_sql: Option<String> = conn.query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'symbol_references'",
            [],
            |row| row.get(0),
        )?;
        if !symref_sql
            .as_deref()
            .is_some_and(|sql| sql.contains("'ident_read'"))
        {
            return Err(StorageError::SchemaInconsistency(format!(
                "database claims schema_version {} but table 'symbol_references' does not allow v11 'ident_read' provenance",
                schema_version
            )));
        }
    }

    Ok(())
}

/// Initializes or migrates the database inside explicit transactions.
/// Returns `(metadata, reopened)`.
pub fn initialize_and_migrate(
    conn: &mut Connection,
    project_id: &str,
    canonical_root: &str,
    now_ms: i64,
) -> Result<(StorageMetadataRow, bool), StorageError> {
    let mut current_version: u32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;

    if current_version > CURRENT_SCHEMA_VERSION {
        return Err(StorageError::UnsupportedSchemaVersion {
            found: current_version,
            supported: CURRENT_SCHEMA_VERSION,
        });
    }

    if current_version > 0 {
        verify_schema_integrity(conn, current_version)?;
    }

    if current_version == 0 {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(SCHEMA_V1_DDL)?;
        tx.execute_batch(REFERENCE_GRAPH_INDEX_DDL)?;
        tx.execute_batch(LITERAL_INDEX_DDL)?;
        tx.execute(
            "INSERT INTO schema_migrations (version, description, applied_at_ms)
             VALUES (?1, ?2, ?3)",
            params![
                1u32,
                "Initial project storage core schema (metadata, files, index_stage_state)",
                now_ms
            ],
        )?;
        tx.execute(
            "INSERT INTO schema_migrations (version, description, applied_at_ms)
             VALUES (?1, ?2, ?3)",
            params![
                2u32,
                "Extend index_stage_state with input_fingerprint, retry_count, checkpoint_meta, and pipeline states",
                now_ms
            ],
        )?;
        tx.execute(
            "INSERT INTO schema_migrations (version, description, applied_at_ms)
             VALUES (?1, ?2, ?3)",
            params![
                3u32,
                "Add file_classifications table with cascading FK to files",
                now_ms
            ],
        )?;
        tx.execute(
            "INSERT INTO schema_migrations (version, description, applied_at_ms)
             VALUES (?1, ?2, ?3)",
            params![
                4u32,
                "Add parse_results and ast_artifacts tables with cascading FK to files",
                now_ms
            ],
        )?;
        tx.execute(
            "INSERT INTO schema_migrations (version, description, applied_at_ms)
             VALUES (?1, ?2, ?3)",
            params![
                5u32,
                "Add symbols, module_imports, module_exports, and symbol_index_files tables",
                now_ms
            ],
        )?;
        tx.execute(
            "INSERT INTO schema_migrations (version, description, applied_at_ms)
             VALUES (?1, ?2, ?3)",
            params![
                6u32,
                "Add module_dependencies, candidate_paths, dependency_config_state, and dynamic import kinds",
                now_ms
            ],
        )?;
        tx.execute(
            "INSERT INTO schema_migrations (version, description, applied_at_ms)
             VALUES (?1, ?2, ?3)",
            params![
                7u32,
                "Add project_graph_file_state tracking table for incremental project graph stage",
                now_ms
            ],
        )?;
        tx.execute(
            "INSERT INTO schema_migrations (version, description, applied_at_ms)
             VALUES (?1, ?2, ?3)",
            params![
                8u32,
                "Add knowledge_units and optional FTS5 index for Phase 7 AI Knowledge Layer",
                now_ms
            ],
        )?;
        tx.execute(
            "INSERT INTO schema_migrations (version, description, applied_at_ms)
             VALUES (?1, ?2, ?3)",
            params![
                9u32,
                "Add indexed name_lower, name_tokens, and FTS5 symbol search indexes",
                now_ms
            ],
        )?;
        tx.execute(
            "INSERT INTO schema_migrations (version, description, applied_at_ms)
             VALUES (?1, ?2, ?3)",
            params![
                10u32,
                "Add persistent symbol_references and reference_index_files tables",
                now_ms
            ],
        )?;
        tx.execute(
            "INSERT INTO schema_migrations (version, description, applied_at_ms)
             VALUES (?1, ?2, ?3)",
            params![
                11u32,
                "Allow identifier-read provenance for lexical references",
                now_ms
            ],
        )?;
        tx.execute(
            "INSERT INTO schema_migrations (version, description, applied_at_ms)
             VALUES (?1, ?2, ?3)",
            params![
                CURRENT_SCHEMA_VERSION,
                "Add incremental source literal index",
                now_ms
            ],
        )?;
        let _ = ensure_knowledge_fts5(&tx)?;
        let _ = ensure_symbols_fts5(&tx, false)?;
        tx.execute(
            "INSERT INTO storage_metadata (
                id, schema_version, storage_engine_version, project_id, canonical_root,
                created_at_ms, last_migration_at_ms, updated_at_ms
             ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?5, ?5)",
            params![
                CURRENT_SCHEMA_VERSION,
                STORAGE_ENGINE_VERSION,
                project_id,
                canonical_root,
                now_ms
            ],
        )?;
        tx.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION)?;
        tx.commit()?;

        return Ok((
            StorageMetadataRow {
                schema_version: CURRENT_SCHEMA_VERSION,
                storage_engine_version: STORAGE_ENGINE_VERSION.to_string(),
                project_id: project_id.to_string(),
                canonical_root: canonical_root.to_string(),
                created_at_ms: now_ms,
                last_migration_at_ms: now_ms,
            },
            false,
        ));
    }

    if current_version == 1 {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let existing_root: String = tx.query_row(
                "SELECT canonical_root FROM storage_metadata WHERE id = 1",
                [],
                |row| row.get(0),
            )?;
            let existing_project_id: String = tx.query_row(
                "SELECT project_id FROM storage_metadata WHERE id = 1",
                [],
                |row| row.get(0),
            )?;
            if existing_project_id != project_id {
                return Err(StorageError::MetadataMismatch {
                    field: "project_id",
                    expected: project_id.to_string(),
                    actual: existing_project_id,
                });
            }
            if existing_root != canonical_root {
                return Err(StorageError::MetadataMismatch {
                    field: "canonical_root",
                    expected: canonical_root.to_string(),
                    actual: existing_root,
                });
            }

            tx.execute_batch(MIGRATE_V1_TO_V2_SQL)?;
            tx.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, description, applied_at_ms)
                 VALUES (?1, ?2, ?3)",
                params![
                    2u32,
                    "Extend index_stage_state with input_fingerprint, retry_count, checkpoint_meta, and pipeline states",
                    now_ms
                ],
            )?;
            tx.execute(
                "UPDATE storage_metadata
                 SET schema_version = ?1,
                     storage_engine_version = ?2,
                     last_migration_at_ms = ?3,
                     updated_at_ms = ?3
                 WHERE id = 1",
                params![2u32, STORAGE_ENGINE_VERSION, now_ms],
            )?;
            tx.pragma_update(None, "user_version", 2u32)?;
        }
        tx.commit()?;
        current_version = 2;
    }

    if current_version == 2 {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let existing_root: String = tx.query_row(
                "SELECT canonical_root FROM storage_metadata WHERE id = 1",
                [],
                |row| row.get(0),
            )?;
            let existing_project_id: String = tx.query_row(
                "SELECT project_id FROM storage_metadata WHERE id = 1",
                [],
                |row| row.get(0),
            )?;
            if existing_project_id != project_id {
                return Err(StorageError::MetadataMismatch {
                    field: "project_id",
                    expected: project_id.to_string(),
                    actual: existing_project_id,
                });
            }
            if existing_root != canonical_root {
                return Err(StorageError::MetadataMismatch {
                    field: "canonical_root",
                    expected: canonical_root.to_string(),
                    actual: existing_root,
                });
            }

            tx.execute_batch(MIGRATE_V2_TO_V3_SQL)?;
            tx.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, description, applied_at_ms)
                 VALUES (?1, ?2, ?3)",
                params![
                    3u32,
                    "Add file_classifications table with cascading FK to files",
                    now_ms
                ],
            )?;
            tx.execute(
                "UPDATE storage_metadata
                 SET schema_version = ?1,
                     storage_engine_version = ?2,
                     last_migration_at_ms = ?3,
                     updated_at_ms = ?3
                 WHERE id = 1",
                params![3u32, STORAGE_ENGINE_VERSION, now_ms],
            )?;
            tx.pragma_update(None, "user_version", 3u32)?;
        }
        tx.commit()?;
        current_version = 3;
    }

    if current_version == 3 {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let existing_root: String = tx.query_row(
                "SELECT canonical_root FROM storage_metadata WHERE id = 1",
                [],
                |row| row.get(0),
            )?;
            let existing_project_id: String = tx.query_row(
                "SELECT project_id FROM storage_metadata WHERE id = 1",
                [],
                |row| row.get(0),
            )?;
            if existing_project_id != project_id {
                return Err(StorageError::MetadataMismatch {
                    field: "project_id",
                    expected: project_id.to_string(),
                    actual: existing_project_id,
                });
            }
            if existing_root != canonical_root {
                return Err(StorageError::MetadataMismatch {
                    field: "canonical_root",
                    expected: canonical_root.to_string(),
                    actual: existing_root,
                });
            }

            tx.execute_batch(MIGRATE_V3_TO_V4_SQL)?;
            tx.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, description, applied_at_ms)
                 VALUES (?1, ?2, ?3)",
                params![
                    4u32,
                    "Add parse_results and ast_artifacts tables with cascading FK to files",
                    now_ms
                ],
            )?;
            tx.execute(
                "UPDATE storage_metadata
                 SET schema_version = ?1,
                     storage_engine_version = ?2,
                     last_migration_at_ms = ?3,
                     updated_at_ms = ?3
                 WHERE id = 1",
                params![4u32, STORAGE_ENGINE_VERSION, now_ms],
            )?;
            tx.pragma_update(None, "user_version", 4u32)?;
        }
        tx.commit()?;
        current_version = 4;
    }

    if current_version == 4 {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let existing_root: String = tx.query_row(
                "SELECT canonical_root FROM storage_metadata WHERE id = 1",
                [],
                |row| row.get(0),
            )?;
            let existing_project_id: String = tx.query_row(
                "SELECT project_id FROM storage_metadata WHERE id = 1",
                [],
                |row| row.get(0),
            )?;
            if existing_project_id != project_id {
                return Err(StorageError::MetadataMismatch {
                    field: "project_id",
                    expected: project_id.to_string(),
                    actual: existing_project_id,
                });
            }
            if existing_root != canonical_root {
                return Err(StorageError::MetadataMismatch {
                    field: "canonical_root",
                    expected: canonical_root.to_string(),
                    actual: existing_root,
                });
            }

            tx.execute_batch(MIGRATE_V4_TO_V5_SQL)?;
            tx.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, description, applied_at_ms)
                 VALUES (?1, ?2, ?3)",
                params![
                    5u32,
                    "Add symbols, module_imports, module_exports, and symbol_index_files tables",
                    now_ms
                ],
            )?;
            tx.execute(
                "UPDATE storage_metadata
                 SET schema_version = ?1,
                     storage_engine_version = ?2,
                     last_migration_at_ms = ?3,
                     updated_at_ms = ?3
                 WHERE id = 1",
                params![5u32, STORAGE_ENGINE_VERSION, now_ms],
            )?;
            tx.pragma_update(None, "user_version", 5u32)?;
        }
        tx.commit()?;
        current_version = 5;
    }

    if current_version == 5 {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let existing_root: String = tx.query_row(
                "SELECT canonical_root FROM storage_metadata WHERE id = 1",
                [],
                |row| row.get(0),
            )?;
            let existing_project_id: String = tx.query_row(
                "SELECT project_id FROM storage_metadata WHERE id = 1",
                [],
                |row| row.get(0),
            )?;
            if existing_project_id != project_id {
                return Err(StorageError::MetadataMismatch {
                    field: "project_id",
                    expected: project_id.to_string(),
                    actual: existing_project_id,
                });
            }
            if existing_root != canonical_root {
                return Err(StorageError::MetadataMismatch {
                    field: "canonical_root",
                    expected: canonical_root.to_string(),
                    actual: existing_root,
                });
            }

            tx.execute_batch(MIGRATE_V5_TO_V6_SQL)?;
            tx.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, description, applied_at_ms)
                 VALUES (?1, ?2, ?3)",
                params![
                    6u32,
                    "Add module_dependencies, candidate_paths, dependency_config_state, and dynamic import kinds",
                    now_ms
                ],
            )?;
            tx.execute(
                "UPDATE storage_metadata
                 SET schema_version = ?1,
                     storage_engine_version = ?2,
                     last_migration_at_ms = ?3,
                     updated_at_ms = ?3
                 WHERE id = 1",
                params![6u32, STORAGE_ENGINE_VERSION, now_ms],
            )?;
            tx.pragma_update(None, "user_version", 6u32)?;
        }
        tx.commit()?;
        current_version = 6;
    }

    if current_version == 6 {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let existing_root: String = tx.query_row(
                "SELECT canonical_root FROM storage_metadata WHERE id = 1",
                [],
                |row| row.get(0),
            )?;
            let existing_project_id: String = tx.query_row(
                "SELECT project_id FROM storage_metadata WHERE id = 1",
                [],
                |row| row.get(0),
            )?;
            if existing_project_id != project_id {
                return Err(StorageError::MetadataMismatch {
                    field: "project_id",
                    expected: project_id.to_string(),
                    actual: existing_project_id,
                });
            }
            if existing_root != canonical_root {
                return Err(StorageError::MetadataMismatch {
                    field: "canonical_root",
                    expected: canonical_root.to_string(),
                    actual: existing_root,
                });
            }

            tx.execute_batch(MIGRATE_V6_TO_V7_SQL)?;
            tx.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, description, applied_at_ms)
                 VALUES (?1, ?2, ?3)",
                params![
                    7u32,
                    "Add project_graph_file_state tracking table for incremental project graph stage",
                    now_ms
                ],
            )?;
            tx.execute(
                "UPDATE storage_metadata
                 SET schema_version = ?1,
                     storage_engine_version = ?2,
                     last_migration_at_ms = ?3,
                     updated_at_ms = ?3
                 WHERE id = 1",
                params![7u32, STORAGE_ENGINE_VERSION, now_ms],
            )?;
            tx.pragma_update(None, "user_version", 7u32)?;
        }
        tx.commit()?;
        current_version = 7;
    }

    if current_version == 7 {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let existing_root: String = tx.query_row(
                "SELECT canonical_root FROM storage_metadata WHERE id = 1",
                [],
                |row| row.get(0),
            )?;
            let existing_project_id: String = tx.query_row(
                "SELECT project_id FROM storage_metadata WHERE id = 1",
                [],
                |row| row.get(0),
            )?;
            if existing_project_id != project_id {
                return Err(StorageError::MetadataMismatch {
                    field: "project_id",
                    expected: project_id.to_string(),
                    actual: existing_project_id,
                });
            }
            if existing_root != canonical_root {
                return Err(StorageError::MetadataMismatch {
                    field: "canonical_root",
                    expected: canonical_root.to_string(),
                    actual: existing_root,
                });
            }

            tx.execute_batch(MIGRATE_V7_TO_V8_SQL)?;
            let _ = ensure_knowledge_fts5(&tx)?;
            tx.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, description, applied_at_ms)
                 VALUES (?1, ?2, ?3)",
                params![
                    8u32,
                    "Add knowledge_units and optional FTS5 index for Phase 7 AI Knowledge Layer",
                    now_ms
                ],
            )?;
            tx.execute(
                "UPDATE storage_metadata
                 SET schema_version = ?1,
                     storage_engine_version = ?2,
                     last_migration_at_ms = ?3,
                     updated_at_ms = ?3
                 WHERE id = 1",
                params![8u32, STORAGE_ENGINE_VERSION, now_ms],
            )?;
            tx.pragma_update(None, "user_version", 8u32)?;
        }
        tx.commit()?;
        current_version = 8;
    }

    if current_version == 8 {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let existing_root: String = tx.query_row(
                "SELECT canonical_root FROM storage_metadata WHERE id = 1",
                [],
                |row| row.get(0),
            )?;
            let existing_project_id: String = tx.query_row(
                "SELECT project_id FROM storage_metadata WHERE id = 1",
                [],
                |row| row.get(0),
            )?;
            if existing_project_id != project_id {
                return Err(StorageError::MetadataMismatch {
                    field: "project_id",
                    expected: project_id.to_string(),
                    actual: existing_project_id,
                });
            }
            if existing_root != canonical_root {
                return Err(StorageError::MetadataMismatch {
                    field: "canonical_root",
                    expected: canonical_root.to_string(),
                    actual: existing_root,
                });
            }

            tx.execute_batch(MIGRATE_V8_TO_V9_SQL)?;

            let rows_to_backfill: Vec<(i64, String)> = {
                let mut stmt = tx.prepare("SELECT rowid, name FROM symbols")?;
                let mapped = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
                let mut items = Vec::new();
                for item in mapped {
                    items.push(item?);
                }
                items
            };
            {
                let mut upd = tx.prepare_cached(
                    "UPDATE symbols SET name_lower = ?1, name_tokens = ?2 WHERE rowid = ?3",
                )?;
                for (rowid, sym_name) in rows_to_backfill {
                    let (name_lower, name_tokens) = normalize_symbol_search_fields(&sym_name);
                    upd.execute(params![name_lower, name_tokens, rowid])?;
                }
            }

            let _ = ensure_symbols_fts5(&tx, true)?;
            tx.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, description, applied_at_ms)
                 VALUES (?1, ?2, ?3)",
                params![
                    9u32,
                    "Add indexed name_lower, name_tokens, and FTS5 symbol search indexes",
                    now_ms
                ],
            )?;
            tx.execute(
                "UPDATE storage_metadata
                 SET schema_version = ?1,
                     storage_engine_version = ?2,
                     last_migration_at_ms = ?3,
                     updated_at_ms = ?3
                 WHERE id = 1",
                params![9u32, "codetraxis-storage/9 (sqlite-wal)", now_ms],
            )?;
            tx.pragma_update(None, "user_version", 9u32)?;
        }
        tx.commit()?;
        current_version = 9;
    }

    if current_version == 9 {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            verify_migration_metadata(&tx, project_id, canonical_root)?;

            tx.execute_batch(MIGRATE_V9_TO_V10_SQL)?;

            tx.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, description, applied_at_ms)
                 VALUES (?1, ?2, ?3)",
                params![
                    10u32,
                    "Add persistent symbol_references and reference_index_files tables",
                    now_ms
                ],
            )?;
            tx.execute(
                "UPDATE storage_metadata
                 SET schema_version = ?1,
                     storage_engine_version = ?2,
                     last_migration_at_ms = ?3,
                     updated_at_ms = ?3
                 WHERE id = 1",
                params![10u32, "codetraxis-storage/10 (sqlite-wal)", now_ms],
            )?;
            tx.pragma_update(None, "user_version", 10u32)?;
        }
        tx.commit()?;
        current_version = 10;
    }

    if current_version == 10 {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            verify_migration_metadata(&tx, project_id, canonical_root)?;

            tx.execute_batch(MIGRATE_V10_TO_V11_SQL)?;
            tx.execute_batch(REFERENCE_GRAPH_INDEX_DDL)?;
            tx.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, description, applied_at_ms)
                 VALUES (?1, ?2, ?3)",
                params![
                    11u32,
                    "Allow identifier-read provenance for lexical references",
                    now_ms
                ],
            )?;
            tx.execute(
                "UPDATE storage_metadata
                 SET schema_version = ?1,
                     storage_engine_version = ?2,
                     last_migration_at_ms = ?3,
                     updated_at_ms = ?3
                 WHERE id = 1",
                params![11u32, "codetraxis-storage/11 (sqlite-wal)", now_ms],
            )?;
            tx.pragma_update(None, "user_version", 11u32)?;
        }
        tx.commit()?;
        current_version = 11;
    }

    if current_version == 11 {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            verify_migration_metadata(&tx, project_id, canonical_root)?;

            tx.execute_batch(LITERAL_INDEX_DDL)?;
            tx.execute_batch(REFERENCE_GRAPH_INDEX_DDL)?;
            tx.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, description, applied_at_ms)
                 VALUES (?1, ?2, ?3)",
                params![12u32, "Add incremental source literal index", now_ms],
            )?;
            tx.execute(
                "UPDATE storage_metadata
                 SET schema_version = ?1,
                     storage_engine_version = ?2,
                     last_migration_at_ms = ?3,
                     updated_at_ms = ?3
                 WHERE id = 1",
                params![12u32, STORAGE_ENGINE_VERSION, now_ms],
            )?;
            tx.pragma_update(None, "user_version", 12u32)?;
        }
        tx.commit()?;
        current_version = 12;
    }

    // Future schema migrations (v1 -> v2, etc.) plug cleanly here inside a single transaction.
    let meta = conn.query_row(
        "SELECT schema_version, storage_engine_version, project_id, canonical_root,
                created_at_ms, last_migration_at_ms
         FROM storage_metadata WHERE id = 1",
        [],
        |row| {
            Ok(StorageMetadataRow {
                schema_version: row.get(0)?,
                storage_engine_version: row.get(1)?,
                project_id: row.get(2)?,
                canonical_root: row.get(3)?,
                created_at_ms: row.get(4)?,
                last_migration_at_ms: row.get(5)?,
            })
        },
    )?;

    if meta.schema_version != current_version {
        return Err(StorageError::MetadataMismatch {
            field: "schema_version",
            expected: current_version.to_string(),
            actual: meta.schema_version.to_string(),
        });
    }
    if meta.project_id != project_id {
        return Err(StorageError::MetadataMismatch {
            field: "project_id",
            expected: project_id.to_string(),
            actual: meta.project_id,
        });
    }
    if meta.canonical_root != canonical_root {
        return Err(StorageError::MetadataMismatch {
            field: "canonical_root",
            expected: canonical_root.to_string(),
            actual: meta.canonical_root,
        });
    }

    verify_schema_integrity(conn, current_version)?;

    Ok((meta, true))
}
