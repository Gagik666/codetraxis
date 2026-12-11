use std::collections::HashSet;
use std::time::Instant;

use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row, TransactionBehavior};

use crate::storage::connection_manager::{now_unix_ms, ProjectStorageInstance};
use crate::storage::errors::StorageError;
use crate::storage::types::{
    BatchDeleteResult, BatchUpsertResult, ExportedSymbolQueryOptions, FileSymbolBundleInput,
    StoredModuleExportRecord, StoredModuleImportRecord, StoredSymbolRecord,
    SymbolCandidateCursorOptions, SymbolCandidateRecord, SymbolKindQueryOptions,
    SymbolNameFrequencyRecord, SymbolPageOptions, SymbolSearchOptions, DEFAULT_LIST_LIMIT,
    MAX_CURSOR_LIMIT, MAX_LIST_LIMIT, MAX_SYMBOLS_PER_BATCH, MAX_SYMBOL_BATCH_FILES,
};

const SELECT_SYMBOL_COLUMNS: &str =
    "project_id, symbol_id, file_id, parent_symbol_id, name, qualified_name, kind,
     semantic_role, semantic_confidence, semantic_evidence, language,
     start_offset, end_offset, start_line, start_column, end_line, end_column,
     is_exported, is_default_export, is_async, is_static, is_abstract,
     visibility, confidence, extractor_version, input_fingerprint, extracted_at_ms";

const SELECT_SYMBOL_COLUMNS_ALIASED: &str =
    "s.project_id, s.symbol_id, s.file_id, s.parent_symbol_id, s.name, s.qualified_name, s.kind,
     s.semantic_role, s.semantic_confidence, s.semantic_evidence, s.language,
     s.start_offset, s.end_offset, s.start_line, s.start_column, s.end_line, s.end_column,
     s.is_exported, s.is_default_export, s.is_async, s.is_static, s.is_abstract,
     s.visibility, s.confidence, s.extractor_version, s.input_fingerprint, s.extracted_at_ms";

pub fn split_identifier_tokens(name: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let chars: Vec<char> = name.chars().collect();
    let mut current = String::new();

    for (i, &ch) in chars.iter().enumerate() {
        if !ch.is_alphanumeric() {
            if !current.is_empty() {
                tokens.push(current.to_lowercase());
                current.clear();
            }
            continue;
        }

        if !current.is_empty() {
            let prev = chars[i - 1];
            let next = chars.get(i + 1).copied();
            let boundary = ((prev.is_lowercase() || prev.is_ascii_digit()) && ch.is_uppercase())
                || (prev.is_uppercase()
                    && ch.is_uppercase()
                    && next.map(|n| n.is_lowercase()).unwrap_or(false));
            if boundary {
                tokens.push(current.to_lowercase());
                current.clear();
            }
        }

        current.push(ch);
    }

    if !current.is_empty() {
        tokens.push(current.to_lowercase());
    }

    tokens
}

pub fn normalize_symbol_search_fields(name: &str) -> (String, String) {
    let name_lower = name.to_lowercase();
    let tokens = split_identifier_tokens(name);
    let name_tokens = if tokens.is_empty() {
        name_lower.clone()
    } else {
        tokens.join(" ")
    };
    (name_lower, name_tokens)
}

fn quote_fts_phrase(raw: &str) -> String {
    let escaped = raw.replace('"', "\"\"");
    format!("\"{escaped}\"")
}

fn build_fts_token_query(tokens: &[String]) -> Option<String> {
    if tokens.is_empty() {
        return None;
    }
    let last_idx = tokens.len() - 1;
    let parts: Vec<String> = tokens
        .iter()
        .enumerate()
        .map(|(i, tok)| {
            let quoted = quote_fts_phrase(tok);
            if i == last_idx {
                format!("name_tokens : {quoted}*")
            } else {
                format!("name_tokens : {quoted}")
            }
        })
        .collect();
    Some(parts.join(" AND "))
}

fn has_sqlite_table(conn: &Connection, table_name: &str) -> Result<bool, StorageError> {
    let exists: i64 = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        params![table_name],
        |row| row.get(0),
    )?;
    Ok(exists == 1)
}

const SELECT_IMPORT_COLUMNS: &str =
    "project_id, import_id, file_id, source_specifier, import_kind, imported_name, local_name,
     is_type_only, start_offset, end_offset, start_line, start_column, end_line, end_column,
     extractor_version, input_fingerprint";

const SELECT_EXPORT_COLUMNS: &str =
    "project_id, export_id, file_id, exported_name, local_name, local_symbol_id,
     source_specifier, export_kind, is_type_only, start_offset, end_offset,
     start_line, start_column, end_line, end_column, extractor_version, input_fingerprint";

fn is_valid_symbol_kind(kind: &str) -> bool {
    matches!(
        kind,
        "function"
            | "arrow_function"
            | "class"
            | "method"
            | "constructor"
            | "variable"
            | "constant"
            | "interface"
            | "type_alias"
            | "enum"
            | "enum_member"
            | "namespace"
            | "parameter"
            | "property"
            | "getter"
            | "setter"
    )
}

fn is_valid_semantic_role(role: &str) -> bool {
    matches!(role, "component" | "custom_hook")
}

fn is_valid_visibility(v: &str) -> bool {
    matches!(v, "public" | "protected" | "private")
}

fn is_valid_import_kind(k: &str) -> bool {
    matches!(
        k,
        "default"
            | "named"
            | "namespace"
            | "side_effect"
            | "equals"
            | "dynamic_import"
            | "dynamic_import_nonliteral"
            | "require"
            | "require_nonliteral"
    )
}

fn is_valid_export_kind(k: &str) -> bool {
    matches!(
        k,
        "named" | "default" | "re_export" | "export_all" | "export_all_as" | "type_assignment"
    )
}

fn map_candidate_row(row: &Row<'_>) -> rusqlite::Result<SymbolCandidateRecord> {
    Ok(SymbolCandidateRecord {
        file_id: row.get(0)?,
        relative_path: row.get(1)?,
        parse_status: row.get(2)?,
        parser_id: row.get(3)?,
        parser_version: row.get(4)?,
        ast_normalization_version: row.get(5)?,
        parse_language: row.get(6)?,
        parse_fingerprint: row.get(7)?,
        parsed_at_ms: row.get(8)?,
        indexed_parse_fingerprint: row.get(9)?,
        indexed_extractor_version: row.get(10)?,
        indexed_input_fingerprint: row.get(11)?,
    })
}

fn map_symbol_row(row: &Row<'_>) -> rusqlite::Result<StoredSymbolRecord> {
    Ok(StoredSymbolRecord {
        project_id: row.get(0)?,
        symbol_id: row.get(1)?,
        file_id: row.get(2)?,
        parent_symbol_id: row.get(3)?,
        name: row.get(4)?,
        qualified_name: row.get(5)?,
        kind: row.get(6)?,
        semantic_role: row.get(7)?,
        semantic_confidence: row.get(8)?,
        semantic_evidence: row.get(9)?,
        language: row.get(10)?,
        start_offset: row.get(11)?,
        end_offset: row.get(12)?,
        start_line: row.get(13)?,
        start_column: row.get(14)?,
        end_line: row.get(15)?,
        end_column: row.get(16)?,
        is_exported: row.get::<_, i64>(17)? != 0,
        is_default_export: row.get::<_, i64>(18)? != 0,
        is_async: row.get::<_, i64>(19)? != 0,
        is_static: row.get::<_, i64>(20)? != 0,
        is_abstract: row.get::<_, i64>(21)? != 0,
        visibility: row.get(22)?,
        confidence: row.get(23)?,
        extractor_version: row.get(24)?,
        input_fingerprint: row.get(25)?,
        extracted_at_ms: row.get(26)?,
        match_tier: None,
    })
}

fn map_import_row(row: &Row<'_>) -> rusqlite::Result<StoredModuleImportRecord> {
    Ok(StoredModuleImportRecord {
        project_id: row.get(0)?,
        import_id: row.get(1)?,
        file_id: row.get(2)?,
        source_specifier: row.get(3)?,
        import_kind: row.get(4)?,
        imported_name: row.get(5)?,
        local_name: row.get(6)?,
        is_type_only: row.get::<_, i64>(7)? != 0,
        start_offset: row.get(8)?,
        end_offset: row.get(9)?,
        start_line: row.get(10)?,
        start_column: row.get(11)?,
        end_line: row.get(12)?,
        end_column: row.get(13)?,
        extractor_version: row.get(14)?,
        input_fingerprint: row.get(15)?,
    })
}

fn map_export_row(row: &Row<'_>) -> rusqlite::Result<StoredModuleExportRecord> {
    Ok(StoredModuleExportRecord {
        project_id: row.get(0)?,
        export_id: row.get(1)?,
        file_id: row.get(2)?,
        exported_name: row.get(3)?,
        local_name: row.get(4)?,
        local_symbol_id: row.get(5)?,
        source_specifier: row.get(6)?,
        export_kind: row.get(7)?,
        is_type_only: row.get::<_, i64>(8)? != 0,
        start_offset: row.get(9)?,
        end_offset: row.get(10)?,
        start_line: row.get(11)?,
        start_column: row.get(12)?,
        end_line: row.get(13)?,
        end_column: row.get(14)?,
        extractor_version: row.get(15)?,
        input_fingerprint: row.get(16)?,
    })
}

fn validate_bundle(bundle: &FileSymbolBundleInput) -> Result<(), StorageError> {
    if bundle.file_id <= 0 {
        return Err(StorageError::InvalidArgument(format!(
            "file_id must be positive, got {}",
            bundle.file_id
        )));
    }
    if bundle.extractor_version == 0
        || bundle.parse_fingerprint.trim().is_empty()
        || bundle.input_fingerprint.trim().is_empty()
    {
        return Err(StorageError::InvalidArgument(format!(
            "Invalid fingerprint/version metadata for file_id {}",
            bundle.file_id
        )));
    }
    for sym in &bundle.symbols {
        if sym.symbol_id.trim().is_empty() || sym.name.is_empty() {
            return Err(StorageError::InvalidArgument(format!(
                "Symbol identity/name cannot be empty for file_id {}",
                bundle.file_id
            )));
        }
        if !is_valid_symbol_kind(&sym.kind) {
            return Err(StorageError::InvalidArgument(format!(
                "Invalid symbol kind '{}' for symbol '{}'",
                sym.kind, sym.symbol_id
            )));
        }
        if let Some(role) = &sym.semantic_role {
            if !is_valid_semantic_role(role) {
                return Err(StorageError::InvalidArgument(format!(
                    "Invalid semantic_role '{}' for symbol '{}'",
                    role, sym.symbol_id
                )));
            }
        }
        if let Some(vis) = &sym.visibility {
            if !is_valid_visibility(vis) {
                return Err(StorageError::InvalidArgument(format!(
                    "Invalid visibility '{}' for symbol '{}'",
                    vis, sym.symbol_id
                )));
            }
        }
        if !sym.confidence.is_finite() || !(0.0..=1.0).contains(&sym.confidence) {
            return Err(StorageError::InvalidArgument(format!(
                "Invalid confidence {} for symbol '{}'",
                sym.confidence, sym.symbol_id
            )));
        }
        if sym.start_offset < 0 || sym.end_offset < sym.start_offset {
            return Err(StorageError::InvalidArgument(format!(
                "Invalid offsets [{}, {}] for symbol '{}'",
                sym.start_offset, sym.end_offset, sym.symbol_id
            )));
        }
    }
    for imp in &bundle.imports {
        if imp.import_id.trim().is_empty() || imp.source_specifier.is_empty() {
            return Err(StorageError::InvalidArgument(format!(
                "Import id/specifier cannot be empty for file_id {}",
                bundle.file_id
            )));
        }
        if !is_valid_import_kind(&imp.import_kind) {
            return Err(StorageError::InvalidArgument(format!(
                "Invalid import_kind '{}' for import '{}'",
                imp.import_kind, imp.import_id
            )));
        }
    }
    for exp in &bundle.exports {
        if exp.export_id.trim().is_empty() {
            return Err(StorageError::InvalidArgument(format!(
                "Export id cannot be empty for file_id {}",
                bundle.file_id
            )));
        }
        if !is_valid_export_kind(&exp.export_kind) {
            return Err(StorageError::InvalidArgument(format!(
                "Invalid export_kind '{}' for export '{}'",
                exp.export_kind, exp.export_id
            )));
        }
    }
    Ok(())
}

pub fn list_symbol_candidates_cursor_internal(
    instance: &ProjectStorageInstance,
    options: Option<SymbolCandidateCursorOptions>,
) -> Result<Vec<SymbolCandidateRecord>, StorageError> {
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
             p.file_id, f.relative_path, p.status, p.parser_id, p.parser_version,
             p.ast_normalization_version, p.language, p.parse_fingerprint, p.parsed_at_ms,
             s.parse_fingerprint, s.extractor_version, s.input_fingerprint
         FROM parse_results p
         INNER JOIN files f ON f.file_id = p.file_id
         LEFT JOIN symbol_index_files s ON s.file_id = p.file_id
         WHERE f.entry_type = 'file' AND p.file_id > ?1
         ORDER BY p.file_id ASC
         LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![after_file_id, limit], map_candidate_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn replace_file_symbols_batch_internal(
    instance: &ProjectStorageInstance,
    bundles: Vec<FileSymbolBundleInput>,
) -> Result<BatchUpsertResult, StorageError> {
    let _op = instance.begin_op()?;
    if bundles.len() > MAX_SYMBOL_BATCH_FILES {
        return Err(StorageError::InputLimitExceeded {
            operation: "replace_file_symbols_batch",
            limit: MAX_SYMBOL_BATCH_FILES,
            actual: bundles.len(),
        });
    }

    let total_symbols: usize = bundles.iter().map(|b| b.symbols.len()).sum();
    if total_symbols > MAX_SYMBOLS_PER_BATCH {
        return Err(StorageError::InputLimitExceeded {
            operation: "replace_file_symbols_batch.symbols",
            limit: MAX_SYMBOLS_PER_BATCH,
            actual: total_symbols,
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
                "SELECT input_fingerprint, extractor_version FROM symbol_index_files WHERE file_id = ?1",
            )?;
            let mut mark_refs_stale = tx.prepare_cached(
                "UPDATE reference_index_files
                 SET index_status = 'stale'
                 WHERE file_id = ?1
                    OR file_id IN (
                        SELECT DISTINCT file_id
                        FROM symbol_references
                        WHERE target_file_id = ?1
                           OR target_symbol_id IN (SELECT symbol_id FROM symbols WHERE file_id = ?1)
                    )",
            )?;
            let mut del_symbols = tx.prepare_cached("DELETE FROM symbols WHERE file_id = ?1")?;
            let mut del_imports =
                tx.prepare_cached("DELETE FROM module_imports WHERE file_id = ?1")?;
            let mut del_exports =
                tx.prepare_cached("DELETE FROM module_exports WHERE file_id = ?1")?;

            let mut ins_symbol = tx.prepare_cached(
                "INSERT INTO symbols (
                    project_id, symbol_id, file_id, parent_symbol_id, name, name_lower, name_tokens, qualified_name, kind,
                    semantic_role, semantic_confidence, semantic_evidence, language,
                    start_offset, end_offset, start_line, start_column, end_line, end_column,
                    is_exported, is_default_export, is_async, is_static, is_abstract,
                    visibility, confidence, extractor_version, input_fingerprint, extracted_at_ms
                 ) VALUES (
                    ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9,
                    ?10, ?11, ?12, ?13,
                    ?14, ?15, ?16, ?17, ?18, ?19,
                    ?20, ?21, ?22, ?23, ?24,
                    ?25, ?26, ?27, ?28, ?29
                 )",
            )?;
            let mut ins_import = tx.prepare_cached(
                "INSERT INTO module_imports (
                    project_id, import_id, file_id, source_specifier, import_kind,
                    imported_name, local_name, is_type_only, start_offset, end_offset,
                    start_line, start_column, end_line, end_column, extractor_version, input_fingerprint
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            )?;
            let mut ins_export = tx.prepare_cached(
                "INSERT INTO module_exports (
                    project_id, export_id, file_id, exported_name, local_name, local_symbol_id,
                    source_specifier, export_kind, is_type_only, start_offset, end_offset,
                    start_line, start_column, end_line, end_column, extractor_version, input_fingerprint
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
            )?;
            let mut upsert_state = tx.prepare_cached(
                "INSERT INTO symbol_index_files (
                    file_id, project_id, parse_fingerprint, extractor_version, input_fingerprint,
                    symbol_count, import_count, export_count, indexed_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(file_id) DO UPDATE SET
                    project_id = excluded.project_id,
                    parse_fingerprint = excluded.parse_fingerprint,
                    extractor_version = excluded.extractor_version,
                    input_fingerprint = excluded.input_fingerprint,
                    symbol_count = excluded.symbol_count,
                    import_count = excluded.import_count,
                    export_count = excluded.export_count,
                    indexed_at_ms = excluded.indexed_at_ms",
            )?;

            for b in &bundles {
                let existing: Option<(String, u32)> = select_existing
                    .query_row(params![b.file_id], |row| Ok((row.get(0)?, row.get(1)?)))
                    .optional()?;

                match existing {
                    Some((ex_fp, ex_ver))
                        if ex_fp == b.input_fingerprint && ex_ver == b.extractor_version =>
                    {
                        unchanged += 1;
                        continue;
                    }
                    Some(_) => updated += 1,
                    None => inserted += 1,
                }

                mark_refs_stale.execute(params![b.file_id])?;
                del_symbols.execute(params![b.file_id])?;
                del_imports.execute(params![b.file_id])?;
                del_exports.execute(params![b.file_id])?;

                for s in &b.symbols {
                    let (name_lower, name_tokens) = normalize_symbol_search_fields(&s.name);
                    ins_symbol.execute(params![
                        &instance.project_id,
                        &s.symbol_id,
                        b.file_id,
                        &s.parent_symbol_id,
                        &s.name,
                        &name_lower,
                        &name_tokens,
                        &s.qualified_name,
                        &s.kind,
                        &s.semantic_role,
                        s.semantic_confidence,
                        &s.semantic_evidence,
                        &s.language,
                        s.start_offset,
                        s.end_offset,
                        s.start_line,
                        s.start_column,
                        s.end_line,
                        s.end_column,
                        if s.is_exported { 1i64 } else { 0i64 },
                        if s.is_default_export { 1i64 } else { 0i64 },
                        if s.is_async { 1i64 } else { 0i64 },
                        if s.is_static { 1i64 } else { 0i64 },
                        if s.is_abstract { 1i64 } else { 0i64 },
                        &s.visibility,
                        s.confidence,
                        b.extractor_version,
                        &b.input_fingerprint,
                        now_ms,
                    ])?;
                }

                for imp in &b.imports {
                    ins_import.execute(params![
                        &instance.project_id,
                        &imp.import_id,
                        b.file_id,
                        &imp.source_specifier,
                        &imp.import_kind,
                        &imp.imported_name,
                        &imp.local_name,
                        if imp.is_type_only { 1i64 } else { 0i64 },
                        imp.start_offset,
                        imp.end_offset,
                        imp.start_line,
                        imp.start_column,
                        imp.end_line,
                        imp.end_column,
                        b.extractor_version,
                        &b.input_fingerprint,
                    ])?;
                }

                for exp in &b.exports {
                    ins_export.execute(params![
                        &instance.project_id,
                        &exp.export_id,
                        b.file_id,
                        &exp.exported_name,
                        &exp.local_name,
                        &exp.local_symbol_id,
                        &exp.source_specifier,
                        &exp.export_kind,
                        if exp.is_type_only { 1i64 } else { 0i64 },
                        exp.start_offset,
                        exp.end_offset,
                        exp.start_line,
                        exp.start_column,
                        exp.end_line,
                        exp.end_column,
                        b.extractor_version,
                        &b.input_fingerprint,
                    ])?;
                }

                upsert_state.execute(params![
                    b.file_id,
                    &instance.project_id,
                    &b.parse_fingerprint,
                    b.extractor_version,
                    &b.input_fingerprint,
                    b.symbols.len() as i64,
                    b.imports.len() as i64,
                    b.exports.len() as i64,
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

pub fn delete_symbols_by_file_ids_internal(
    instance: &ProjectStorageInstance,
    file_ids: Vec<i64>,
) -> Result<BatchDeleteResult, StorageError> {
    let _op = instance.begin_op()?;
    if file_ids.len() > MAX_SYMBOL_BATCH_FILES * 5 {
        return Err(StorageError::InputLimitExceeded {
            operation: "delete_symbols_by_file_ids",
            limit: MAX_SYMBOL_BATCH_FILES * 5,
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
            let mut mark_refs_stale = tx.prepare_cached(
                "UPDATE reference_index_files
                 SET index_status = 'stale'
                 WHERE file_id = ?1
                    OR file_id IN (
                        SELECT DISTINCT file_id
                        FROM symbol_references
                        WHERE target_file_id = ?1
                           OR target_symbol_id IN (SELECT symbol_id FROM symbols WHERE file_id = ?1)
                    )",
            )?;
            let mut del_sym = tx.prepare_cached("DELETE FROM symbols WHERE file_id = ?1")?;
            let mut del_imp = tx.prepare_cached("DELETE FROM module_imports WHERE file_id = ?1")?;
            let mut del_exp = tx.prepare_cached("DELETE FROM module_exports WHERE file_id = ?1")?;
            let mut del_state =
                tx.prepare_cached("DELETE FROM symbol_index_files WHERE file_id = ?1")?;

            for id in file_ids {
                mark_refs_stale.execute(params![id])?;
                let s = del_sym.execute(params![id])?;
                let i = del_imp.execute(params![id])?;
                let e = del_exp.execute(params![id])?;
                let st = del_state.execute(params![id])?;
                if s + i + e + st > 0 {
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

pub fn get_symbols_by_file_id_internal(
    instance: &ProjectStorageInstance,
    file_id: i64,
    options: Option<SymbolPageOptions>,
) -> Result<Vec<StoredSymbolRecord>, StorageError> {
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

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let sql = format!(
        "SELECT {SELECT_SYMBOL_COLUMNS}
         FROM symbols
         WHERE file_id = ?1
         ORDER BY start_offset ASC, symbol_id ASC
         LIMIT ?2 OFFSET ?3"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map(params![file_id, limit, offset], map_symbol_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn get_symbol_by_id_internal(
    instance: &ProjectStorageInstance,
    symbol_id: &str,
) -> Result<Option<StoredSymbolRecord>, StorageError> {
    let _op = instance.begin_op()?;
    if symbol_id.trim().is_empty() {
        return Err(StorageError::InvalidArgument(
            "symbol_id cannot be empty".to_string(),
        ));
    }
    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let sql = format!("SELECT {SELECT_SYMBOL_COLUMNS} FROM symbols WHERE symbol_id = ?1");
    let mut stmt = conn.prepare_cached(&sql)?;
    stmt.query_row(params![symbol_id], map_symbol_row)
        .optional()
        .map_err(Into::into)
}

fn compute_prefix_upper_bound(prefix: &str) -> Option<String> {
    let mut chars: Vec<char> = prefix.chars().collect();
    while let Some(last) = chars.pop() {
        if let Some(next_ch) = char::from_u32((last as u32).saturating_add(1)) {
            let mut upper: String = chars.into_iter().collect();
            upper.push(next_ch);
            return Some(upper);
        }
    }
    None
}

fn push_tiered_rows(
    rows: rusqlite::MappedRows<'_, impl FnMut(&Row<'_>) -> rusqlite::Result<StoredSymbolRecord>>,
    tier_rank: u8,
    tier_label: &str,
    seen_ids: &mut HashSet<String>,
    out: &mut Vec<(u8, StoredSymbolRecord)>,
) -> Result<(), StorageError> {
    for r in rows {
        let mut rec = r?;
        if seen_ids.insert(rec.symbol_id.clone()) {
            rec.match_tier = Some(tier_label.to_string());
            out.push((tier_rank, rec));
        }
    }
    Ok(())
}

pub fn find_symbols_by_name_internal(
    instance: &ProjectStorageInstance,
    options: SymbolSearchOptions,
) -> Result<Vec<StoredSymbolRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let query_trimmed = options.name.trim();
    if query_trimmed.is_empty() {
        return Err(StorageError::InvalidArgument(
            "Search name cannot be empty".to_string(),
        ));
    }
    let exact = options.exact.unwrap_or(true);
    let limit = options
        .limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_LIST_LIMIT) as i64;
    let offset = options.offset.unwrap_or(0) as i64;
    let exported_only = if options.exported_only.unwrap_or(false) {
        Some(1i64)
    } else {
        None
    };

    let mut lease = instance.readers.acquire()?;
    let tx = lease.begin_read_tx()?;
    let conn: &Connection = &tx;

    if exact {
        let sql = format!(
            "SELECT {SELECT_SYMBOL_COLUMNS}
             FROM symbols
             WHERE name = ?1
               AND (?2 IS NULL OR (?2 = 'function' AND kind IN ('function', 'arrow_function', 'function_expression', 'method')) OR kind = ?2)
               AND (?3 IS NULL OR semantic_role = ?3)
               AND (?4 IS NULL OR is_exported = ?4)
             ORDER BY is_exported DESC, name ASC, file_id ASC, start_offset ASC
             LIMIT ?5 OFFSET ?6"
        );
        let mut stmt = conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(
            params![
                query_trimmed,
                options.kind,
                options.semantic_role,
                exported_only,
                limit,
                offset
            ],
            map_symbol_row,
        )?;
        let mut out = Vec::new();
        for r in rows {
            let mut rec = r?;
            rec.match_tier = Some("exact_case".to_string());
            out.push(rec);
        }
        return Ok(out);
    }

    let needed = (offset as usize).saturating_add(limit as usize);
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut ranked: Vec<(u8, StoredSymbolRecord)> = Vec::new();

    // Tier 0: exact case-sensitive match via idx_symbols_name
    {
        let lane_limit = needed as i64;
        let sql = format!(
            "SELECT {SELECT_SYMBOL_COLUMNS}
             FROM symbols
             WHERE name = ?1
               AND (?2 IS NULL OR (?2 = 'function' AND kind IN ('function', 'arrow_function', 'function_expression', 'method')) OR kind = ?2)
               AND (?3 IS NULL OR semantic_role = ?3)
               AND (?4 IS NULL OR is_exported = ?4)
             ORDER BY is_exported DESC, name ASC, file_id ASC, start_offset ASC
             LIMIT ?5"
        );
        let mut stmt = conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(
            params![
                query_trimmed,
                options.kind,
                options.semantic_role,
                exported_only,
                lane_limit
            ],
            map_symbol_row,
        )?;
        push_tiered_rows(rows, 0, "exact_case", &mut seen_ids, &mut ranked)?;
    }

    let query_lower = query_trimmed.to_lowercase();

    // Tier 1: exact case-insensitive match via idx_symbols_name_lower
    if ranked.len() < needed {
        let lane_limit = (needed + seen_ids.len()) as i64;
        let sql = format!(
            "SELECT {SELECT_SYMBOL_COLUMNS}
             FROM symbols
             WHERE name_lower = ?1
               AND (?2 IS NULL OR (?2 = 'function' AND kind IN ('function', 'arrow_function', 'function_expression', 'method')) OR kind = ?2)
               AND (?3 IS NULL OR semantic_role = ?3)
               AND (?4 IS NULL OR is_exported = ?4)
             ORDER BY is_exported DESC, name ASC, file_id ASC, start_offset ASC
             LIMIT ?5"
        );
        let mut stmt = conn.prepare_cached(&sql)?;
        let rows = stmt.query_map(
            params![
                &query_lower,
                options.kind,
                options.semantic_role,
                exported_only,
                lane_limit
            ],
            map_symbol_row,
        )?;
        push_tiered_rows(rows, 1, "exact_nocase", &mut seen_ids, &mut ranked)?;
    }

    // Tier 2: case-insensitive prefix match via idx_symbols_name_lower range scan
    if ranked.len() < needed {
        let lane_limit = (needed + seen_ids.len()) as i64;
        if let Some(upper) = compute_prefix_upper_bound(&query_lower) {
            let sql = format!(
                "SELECT {SELECT_SYMBOL_COLUMNS}
                 FROM symbols
                 WHERE name_lower >= ?1 AND name_lower < ?2
                   AND (?3 IS NULL OR (?3 = 'function' AND kind IN ('function', 'arrow_function', 'function_expression', 'method')) OR kind = ?3)
                   AND (?4 IS NULL OR semantic_role = ?4)
                   AND (?5 IS NULL OR is_exported = ?5)
                 ORDER BY is_exported DESC, name ASC, file_id ASC, start_offset ASC
                 LIMIT ?6"
            );
            let mut stmt = conn.prepare_cached(&sql)?;
            let rows = stmt.query_map(
                params![
                    &query_lower,
                    upper,
                    options.kind,
                    options.semantic_role,
                    exported_only,
                    lane_limit
                ],
                map_symbol_row,
            )?;
            push_tiered_rows(rows, 2, "prefix", &mut seen_ids, &mut ranked)?;
        } else {
            let sql = format!(
                "SELECT {SELECT_SYMBOL_COLUMNS}
                 FROM symbols
                 WHERE name_lower >= ?1
                   AND (?2 IS NULL OR (?2 = 'function' AND kind IN ('function', 'arrow_function', 'function_expression', 'method')) OR kind = ?2)
                   AND (?3 IS NULL OR semantic_role = ?3)
                   AND (?4 IS NULL OR is_exported = ?4)
                 ORDER BY is_exported DESC, name ASC, file_id ASC, start_offset ASC
                 LIMIT ?5"
            );
            let mut stmt = conn.prepare_cached(&sql)?;
            let rows = stmt.query_map(
                params![
                    &query_lower,
                    options.kind,
                    options.semantic_role,
                    exported_only,
                    lane_limit
                ],
                map_symbol_row,
            )?;
            push_tiered_rows(rows, 2, "prefix", &mut seen_ids, &mut ranked)?;
        }
    }

    // Tier 3: camelCase / snake_case token match via symbols_fts (unicode61)
    if ranked.len() < needed && has_sqlite_table(conn, "symbols_fts")? {
        let query_tokens = split_identifier_tokens(query_trimmed);
        if let Some(fts_query) = build_fts_token_query(&query_tokens) {
            let lane_limit = (needed + seen_ids.len()) as i64;
            let sql = format!(
                "SELECT {SELECT_SYMBOL_COLUMNS_ALIASED}
                 FROM symbols_fts f
                 JOIN symbols s ON s.rowid = f.rowid
                 WHERE symbols_fts MATCH ?1
                   AND (?2 IS NULL OR (?2 = 'function' AND s.kind IN ('function', 'arrow_function', 'function_expression', 'method')) OR s.kind = ?2)
                   AND (?3 IS NULL OR s.semantic_role = ?3)
                   AND (?4 IS NULL OR s.is_exported = ?4)
                 ORDER BY s.is_exported DESC, s.name ASC, s.file_id ASC, s.start_offset ASC
                 LIMIT ?5"
            );
            let mut stmt = conn.prepare_cached(&sql)?;
            let rows = stmt.query_map(
                params![
                    fts_query,
                    options.kind,
                    options.semantic_role,
                    exported_only,
                    lane_limit
                ],
                map_symbol_row,
            )?;
            push_tiered_rows(rows, 3, "token", &mut seen_ids, &mut ranked)?;
        }
    }

    ranked.sort_by(|(tier_a, a), (tier_b, b)| {
        tier_a
            .cmp(tier_b)
            .then_with(|| b.is_exported.cmp(&a.is_exported))
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.file_id.cmp(&b.file_id))
            .then_with(|| a.start_offset.cmp(&b.start_offset))
    });

    Ok(ranked
        .into_iter()
        .skip(offset as usize)
        .take(limit as usize)
        .map(|(_, rec)| rec)
        .collect())
}

pub fn list_symbols_by_kind_internal(
    instance: &ProjectStorageInstance,
    options: SymbolKindQueryOptions,
) -> Result<Vec<StoredSymbolRecord>, StorageError> {
    let _op = instance.begin_op()?;
    if !is_valid_symbol_kind(&options.kind) {
        return Err(StorageError::InvalidArgument(format!(
            "Invalid symbol kind '{}'",
            options.kind
        )));
    }
    let limit = options
        .limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_LIST_LIMIT) as i64;
    let offset = options.offset.unwrap_or(0) as i64;
    let exported_only = if options.exported_only.unwrap_or(false) {
        Some(1i64)
    } else {
        None
    };

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let sql = format!(
        "SELECT {SELECT_SYMBOL_COLUMNS}
         FROM symbols
         WHERE kind = ?1
           AND (?2 IS NULL OR semantic_role = ?2)
           AND (?3 IS NULL OR is_exported = ?3)
         ORDER BY file_id ASC, start_offset ASC
         LIMIT ?4 OFFSET ?5"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map(
        params![
            options.kind,
            options.semantic_role,
            exported_only,
            limit,
            offset
        ],
        map_symbol_row,
    )?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn list_exported_symbols_internal(
    instance: &ProjectStorageInstance,
    options: Option<ExportedSymbolQueryOptions>,
) -> Result<Vec<StoredSymbolRecord>, StorageError> {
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
        "SELECT {SELECT_SYMBOL_COLUMNS}
         FROM symbols
         WHERE is_exported = 1
           AND (?1 IS NULL OR file_id = ?1)
         ORDER BY file_id ASC, start_offset ASC
         LIMIT ?2 OFFSET ?3"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map(params![opts.file_id, limit, offset], map_symbol_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn get_child_symbols_internal(
    instance: &ProjectStorageInstance,
    parent_symbol_id: &str,
    options: Option<SymbolPageOptions>,
) -> Result<Vec<StoredSymbolRecord>, StorageError> {
    let _op = instance.begin_op()?;
    if parent_symbol_id.trim().is_empty() {
        return Err(StorageError::InvalidArgument(
            "parent_symbol_id cannot be empty".to_string(),
        ));
    }
    let opts = options.unwrap_or_default();
    let limit = opts
        .limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_LIST_LIMIT) as i64;
    let offset = opts.offset.unwrap_or(0) as i64;

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let sql = format!(
        "SELECT {SELECT_SYMBOL_COLUMNS}
         FROM symbols
         WHERE parent_symbol_id = ?1
         ORDER BY start_offset ASC, symbol_id ASC
         LIMIT ?2 OFFSET ?3"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map(params![parent_symbol_id, limit, offset], map_symbol_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn get_parent_symbol_internal(
    instance: &ProjectStorageInstance,
    symbol_id: &str,
) -> Result<Option<StoredSymbolRecord>, StorageError> {
    let _op = instance.begin_op()?;
    if symbol_id.trim().is_empty() {
        return Err(StorageError::InvalidArgument(
            "symbol_id cannot be empty".to_string(),
        ));
    }

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let sql = format!(
        "SELECT {SELECT_SYMBOL_COLUMNS}
         FROM symbols
         WHERE symbol_id = (
             SELECT parent_symbol_id FROM symbols WHERE symbol_id = ?1
         )"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    stmt.query_row(params![symbol_id], map_symbol_row)
        .optional()
        .map_err(Into::into)
}

pub fn get_imports_by_file_id_internal(
    instance: &ProjectStorageInstance,
    file_id: i64,
    options: Option<SymbolPageOptions>,
) -> Result<Vec<StoredModuleImportRecord>, StorageError> {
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

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let sql = format!(
        "SELECT {SELECT_IMPORT_COLUMNS}
         FROM module_imports
         WHERE file_id = ?1
         ORDER BY start_offset ASC, import_id ASC
         LIMIT ?2 OFFSET ?3"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map(params![file_id, limit, offset], map_import_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn get_exports_by_file_id_internal(
    instance: &ProjectStorageInstance,
    file_id: i64,
    options: Option<SymbolPageOptions>,
) -> Result<Vec<StoredModuleExportRecord>, StorageError> {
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

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let sql = format!(
        "SELECT {SELECT_EXPORT_COLUMNS}
         FROM module_exports
         WHERE file_id = ?1
         ORDER BY start_offset ASC, export_id ASC
         LIMIT ?2 OFFSET ?3"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map(params![file_id, limit, offset], map_export_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub const MAX_SYMBOL_FREQUENCY_BATCH: usize = 200;

pub fn get_symbol_name_file_frequencies_internal(
    instance: &ProjectStorageInstance,
    names_lower: &[String],
) -> Result<Vec<SymbolNameFrequencyRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let mut seen = HashSet::new();
    let mut bounded_names = Vec::new();
    for raw in names_lower {
        let lower = raw.trim().to_lowercase();
        if lower.is_empty() {
            continue;
        }
        if seen.insert(lower.clone()) {
            bounded_names.push(lower);
            if bounded_names.len() >= MAX_SYMBOL_FREQUENCY_BATCH {
                break;
            }
        }
    }
    if bounded_names.is_empty() {
        return Ok(Vec::new());
    }

    let placeholders: Vec<String> = (1..=bounded_names.len()).map(|i| format!("?{i}")).collect();
    let sql = format!(
        "SELECT name_lower, COUNT(DISTINCT file_id) AS df
         FROM symbols
         WHERE name_lower IN ({})
         GROUP BY name_lower",
        placeholders.join(", ")
    );

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(bounded_names.iter()), |row| {
        let name_lower: String = row.get(0)?;
        let df: i64 = row.get(1)?;
        Ok(SymbolNameFrequencyRecord {
            name_lower,
            distinct_file_count: df.max(0) as u32,
        })
    })?;

    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}
