use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

use rusqlite::{params, OptionalExtension, Row, TransactionBehavior};

use crate::storage::connection_manager::{now_unix_ms, ProjectStorageInstance};
use crate::storage::errors::StorageError;
use crate::storage::schema::check_fts5_available;
use crate::storage::types::{
    BatchDeleteResult, BatchUpsertResult, KnowledgeIndexStats, KnowledgeSearchHit,
    KnowledgeSearchOptions, KnowledgeSearchPage, KnowledgeUnitInput, KnowledgeUnitTypeCount,
    StoredKnowledgeUnitRecord, DEFAULT_KNOWLEDGE_SEARCH_LIMIT, MAX_CURSOR_LIMIT,
    MAX_KNOWLEDGE_BATCH_UNITS, MAX_KNOWLEDGE_SEARCH_LIMIT,
};

const SELECT_KU_COLUMNS: &str =
    "unit_id, project_id, unit_type, entity_type, entity_id, file_id, title, relative_path,
     searchable_text, summary_text, metadata_json, source_ref_json, knowledge_version,
     input_fingerprint, updated_at_ms";

fn map_ku_row(row: &Row<'_>, offset: usize) -> rusqlite::Result<StoredKnowledgeUnitRecord> {
    Ok(StoredKnowledgeUnitRecord {
        unit_id: row.get(offset)?,
        project_id: row.get(offset + 1)?,
        unit_type: row.get(offset + 2)?,
        entity_type: row.get(offset + 3)?,
        entity_id: row.get(offset + 4)?,
        file_id: row.get(offset + 5)?,
        title: row.get(offset + 6)?,
        relative_path: row.get(offset + 7)?,
        searchable_text: row.get(offset + 8)?,
        summary_text: row.get(offset + 9)?,
        metadata_json: row.get(offset + 10)?,
        source_ref_json: row.get(offset + 11)?,
        knowledge_version: row.get(offset + 12)?,
        input_fingerprint: row.get(offset + 13)?,
        updated_at_ms: row.get(offset + 14)?,
    })
}

fn validate_unit_type(unit_type: &str) -> Result<(), StorageError> {
    match unit_type {
        "project_overview" | "directory" | "file" | "symbol" | "module" | "external_package"
        | "documentation" => Ok(()),
        other => Err(StorageError::InvalidArgument(format!(
            "Unsupported knowledge unit_type '{other}'"
        ))),
    }
}

pub fn upsert_knowledge_units_batch_internal(
    instance: &ProjectStorageInstance,
    replace_file_ids: Vec<i64>,
    units: Vec<KnowledgeUnitInput>,
) -> Result<BatchUpsertResult, StorageError> {
    let _op = instance.begin_op()?;
    if units.len() > MAX_KNOWLEDGE_BATCH_UNITS {
        return Err(StorageError::InputLimitExceeded {
            operation: "upsert_knowledge_units_batch",
            limit: MAX_KNOWLEDGE_BATCH_UNITS,
            actual: units.len(),
        });
    }
    let started = std::time::Instant::now();
    for u in &units {
        if u.unit_id.trim().is_empty() {
            return Err(StorageError::InvalidArgument(
                "knowledge unit_id cannot be empty".to_string(),
            ));
        }
        validate_unit_type(&u.unit_type)?;
    }

    let now_ms = now_unix_ms();
    let mut inserted: u32 = 0;
    let mut updated: u32 = 0;
    let mut unchanged: u32 = 0;
    let incoming_ids: HashSet<String> = units.iter().map(|u| u.unit_id.clone()).collect();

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
            // Remove obsolete units belonging to replaced file_ids (those no longer produced)
            let mut stmt_existing_for_file =
                tx.prepare_cached("SELECT unit_id FROM knowledge_units WHERE file_id = ?1")?;
            let mut stmt_del_by_id =
                tx.prepare_cached("DELETE FROM knowledge_units WHERE unit_id = ?1")?;
            for fid in &replace_file_ids {
                let mut rows = stmt_existing_for_file.query(params![fid])?;
                let mut obsolete = Vec::new();
                while let Some(r) = rows.next()? {
                    let uid: String = r.get(0)?;
                    if !incoming_ids.contains(&uid) {
                        obsolete.push(uid);
                    }
                }
                drop(rows);
                for uid in obsolete {
                    stmt_del_by_id.execute(params![uid])?;
                }
            }

            let mut stmt_check = tx.prepare_cached(
                "SELECT knowledge_version, input_fingerprint FROM knowledge_units WHERE unit_id = ?1",
            )?;
            let mut stmt_insert = tx.prepare_cached(
                "INSERT INTO knowledge_units (
                    unit_id, project_id, unit_type, entity_type, entity_id, file_id,
                    title, relative_path, searchable_text, summary_text,
                    metadata_json, source_ref_json, knowledge_version, input_fingerprint, updated_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            )?;
            let mut stmt_update = tx.prepare_cached(
                "UPDATE knowledge_units
                 SET project_id = ?2,
                     unit_type = ?3,
                     entity_type = ?4,
                     entity_id = ?5,
                     file_id = ?6,
                     title = ?7,
                     relative_path = ?8,
                     searchable_text = ?9,
                     summary_text = ?10,
                     metadata_json = ?11,
                     source_ref_json = ?12,
                     knowledge_version = ?13,
                     input_fingerprint = ?14,
                     updated_at_ms = ?15
                 WHERE unit_id = ?1",
            )?;

            for u in &units {
                let prev: Option<(u32, String)> = stmt_check
                    .query_row(params![u.unit_id], |r| Ok((r.get(0)?, r.get(1)?)))
                    .optional()?;
                match prev {
                    None => {
                        stmt_insert.execute(params![
                            u.unit_id,
                            instance.project_id,
                            u.unit_type,
                            u.entity_type,
                            u.entity_id,
                            u.file_id,
                            u.title,
                            u.relative_path,
                            u.searchable_text,
                            u.summary_text,
                            u.metadata_json,
                            u.source_ref_json,
                            u.knowledge_version,
                            u.input_fingerprint,
                            now_ms,
                        ])?;
                        inserted += 1;
                    }
                    Some((prev_ver, prev_fp))
                        if prev_ver == u.knowledge_version && prev_fp == u.input_fingerprint =>
                    {
                        unchanged += 1;
                    }
                    Some(_) => {
                        stmt_update.execute(params![
                            u.unit_id,
                            instance.project_id,
                            u.unit_type,
                            u.entity_type,
                            u.entity_id,
                            u.file_id,
                            u.title,
                            u.relative_path,
                            u.searchable_text,
                            u.summary_text,
                            u.metadata_json,
                            u.source_ref_json,
                            u.knowledge_version,
                            u.input_fingerprint,
                            now_ms,
                        ])?;
                        updated += 1;
                    }
                }
            }
        }
        instance.commit_write_tx(tx)?;
    }

    if inserted > 0 || updated > 0 {
        instance.bump_graph_epoch();
    }

    Ok(BatchUpsertResult {
        inserted,
        updated,
        unchanged,
        processed: units.len() as u32,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

pub fn delete_knowledge_units_by_ids_internal(
    instance: &ProjectStorageInstance,
    unit_ids: Vec<String>,
) -> Result<BatchDeleteResult, StorageError> {
    let _op = instance.begin_op()?;
    let started = std::time::Instant::now();
    if unit_ids.is_empty() {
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
            let mut stmt = tx.prepare_cached("DELETE FROM knowledge_units WHERE unit_id = ?1")?;
            for uid in &unit_ids {
                let n = stmt.execute(params![uid])?;
                if n > 0 {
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

pub fn prune_stale_knowledge_units_internal(
    instance: &ProjectStorageInstance,
    current_version: u32,
    valid_unit_ids_non_file: Option<Vec<String>>,
) -> Result<BatchDeleteResult, StorageError> {
    let _op = instance.begin_op()?;
    let started = std::time::Instant::now();
    let mut deleted: u32 = 0;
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
            deleted += tx.execute(
                "DELETE FROM knowledge_units WHERE knowledge_version != ?1",
                params![current_version],
            )? as u32;

            if let Some(valid_ids) = valid_unit_ids_non_file {
                let valid_set: HashSet<String> = valid_ids.into_iter().collect();
                let mut stmt =
                    tx.prepare_cached("SELECT unit_id FROM knowledge_units WHERE file_id IS NULL")?;
                let mut rows = stmt.query([])?;
                let mut stale = Vec::new();
                while let Some(r) = rows.next()? {
                    let uid: String = r.get(0)?;
                    if !valid_set.contains(&uid) {
                        stale.push(uid);
                    }
                }
                drop(rows);
                let mut del_stmt =
                    tx.prepare_cached("DELETE FROM knowledge_units WHERE unit_id = ?1")?;
                for uid in stale {
                    deleted += del_stmt.execute(params![uid])? as u32;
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
        not_found: 0,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

pub fn get_knowledge_unit_internal(
    instance: &ProjectStorageInstance,
    unit_id: &str,
) -> Result<Option<StoredKnowledgeUnitRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {SELECT_KU_COLUMNS} FROM knowledge_units WHERE unit_id = ?1"
    ))?;
    let rec = stmt
        .query_row(params![unit_id], |r| map_ku_row(r, 0))
        .optional()?;
    Ok(rec)
}

pub fn get_knowledge_units_by_entity_internal(
    instance: &ProjectStorageInstance,
    entity_type: &str,
    entity_id: &str,
) -> Result<Vec<StoredKnowledgeUnitRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {SELECT_KU_COLUMNS} FROM knowledge_units WHERE entity_type = ?1 AND entity_id = ?2 ORDER BY unit_id ASC"
    ))?;
    let mut rows = stmt.query(params![entity_type, entity_id])?;
    let mut out = Vec::new();
    while let Some(r) = rows.next()? {
        out.push(map_ku_row(r, 0)?);
    }
    Ok(out)
}

pub fn list_knowledge_units_cursor_internal(
    instance: &ProjectStorageInstance,
    unit_type: Option<String>,
    after_unit_id: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<StoredKnowledgeUnitRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let lim = limit.unwrap_or(200).clamp(1, MAX_CURSOR_LIMIT) as i64;
    let lease = instance.readers.acquire()?;
    let conn = lease.conn();

    let mut sql = format!("SELECT {SELECT_KU_COLUMNS} FROM knowledge_units WHERE 1=1");
    let mut bind_vals: Vec<rusqlite::types::Value> = Vec::new();
    if let Some(ut) = unit_type {
        bind_vals.push(ut.into());
        let _ = write!(&mut sql, " AND unit_type = ?{}", bind_vals.len());
    }
    if let Some(after) = after_unit_id {
        bind_vals.push(after.into());
        let _ = write!(&mut sql, " AND unit_id > ?{}", bind_vals.len());
    }
    bind_vals.push(lim.into());
    let lim_idx = bind_vals.len();
    let _ = write!(&mut sql, " ORDER BY unit_id ASC LIMIT ?{lim_idx}");

    let mut stmt = conn.prepare(&sql)?;
    let refs: Vec<&dyn rusqlite::ToSql> = bind_vals
        .iter()
        .map(|v| v as &dyn rusqlite::ToSql)
        .collect();
    let mut rows = stmt.query(refs.as_slice())?;
    let mut out = Vec::new();
    while let Some(r) = rows.next()? {
        out.push(map_ku_row(r, 0)?);
    }
    Ok(out)
}

pub fn search_knowledge_units_internal(
    instance: &ProjectStorageInstance,
    options: KnowledgeSearchOptions,
) -> Result<Vec<KnowledgeSearchHit>, StorageError> {
    Ok(search_knowledge_units_page_internal(instance, options)?.hits)
}

const MAX_SEARCH_LANES: usize = 12;
const DEFAULT_PER_LANE_LIMIT: usize = 24;
const MAX_PER_LANE_LIMIT: usize = 60;

struct MergedSearchHit {
    unit: StoredKnowledgeUnitRecord,
    bm25_rank: f64,
    match_source: String,
    matched_lanes: Vec<String>,
    conjunctive_hits: u32,
    exact_hit: bool,
}

impl MergedSearchHit {
    fn record_hit(&mut self, bm25_rank: f64, match_source: &str, lane_id: &str) {
        if bm25_rank < self.bm25_rank {
            self.bm25_rank = bm25_rank;
        }
        if match_source == "exact" {
            self.match_source = "exact".to_string();
            self.exact_hit = true;
        } else if self.match_source != "exact" && match_source == "fts5" {
            self.match_source = "fts5".to_string();
        }
        if !self.matched_lanes.iter().any(|l| l == lane_id) {
            self.matched_lanes.push(lane_id.to_string());
            if lane_id.starts_with("conjunctive") {
                self.conjunctive_hits = self.conjunctive_hits.saturating_add(1);
            }
        }
    }

    fn effective_sort_rank(&self) -> f64 {
        let lane_bonus = if self.matched_lanes.len() > 1 {
            (self.matched_lanes.len() as f64 - 1.0) * 12.0
        } else {
            0.0
        };
        let conj_bonus = (self.conjunctive_hits as f64) * 28.0;
        let exact_bonus = if self.exact_hit { 60.0 } else { 0.0 };
        self.bm25_rank - lane_bonus - conj_bonus - exact_bonus
    }
}

fn upsert_merged_hit(
    results_by_id: &mut HashMap<String, MergedSearchHit>,
    unit: StoredKnowledgeUnitRecord,
    bm25_rank: f64,
    match_source: &str,
    lane_id: &str,
) {
    if let Some(existing) = results_by_id.get_mut(&unit.unit_id) {
        existing.record_hit(bm25_rank, match_source, lane_id);
    } else {
        let mut hit = MergedSearchHit {
            unit,
            bm25_rank,
            match_source: match_source.to_string(),
            matched_lanes: vec![lane_id.to_string()],
            conjunctive_hits: if lane_id.starts_with("conjunctive") { 1 } else { 0 },
            exact_hit: match_source == "exact",
        };
        if lane_id.is_empty() {
            hit.matched_lanes.clear();
        }
        results_by_id.insert(hit.unit.unit_id.clone(), hit);
    }
}

pub fn search_knowledge_units_page_internal(
    instance: &ProjectStorageInstance,
    options: KnowledgeSearchOptions,
) -> Result<KnowledgeSearchPage, StorageError> {
    let _op = instance.begin_op()?;
    let limit = options
        .limit
        .unwrap_or(DEFAULT_KNOWLEDGE_SEARCH_LIMIT)
        .clamp(1, MAX_KNOWLEDGE_SEARCH_LIMIT) as usize;
    let offset = options.offset.unwrap_or(0) as usize;
    let requested_fetch = offset.saturating_add(limit).saturating_add(1);
    let query_limit = requested_fetch.min(MAX_CURSOR_LIMIT as usize);
    let mut source_truncated = requested_fetch > query_limit;
    let mut lease = instance.readers.acquire()?;
    let tx = lease.begin_read_tx()?;
    let conn: &rusqlite::Connection = &tx;

    let mut results_by_id: HashMap<String, MergedSearchHit> = HashMap::new();
    let has_multi_lanes = options
        .lanes
        .as_ref()
        .map(|l| !l.is_empty())
        .unwrap_or(false);

    // 1. Exact term matching against title and relative_path using COLLATE NOCASE indexes
    if let Some(ref exact_terms) = options.exact_terms {
        for raw in exact_terms {
            let term = raw.trim();
            if term.is_empty() {
                continue;
            }
            let mut sql = format!(
                "SELECT {SELECT_KU_COLUMNS} FROM knowledge_units
                 WHERE (title = ?1 COLLATE NOCASE OR relative_path = ?1 COLLATE NOCASE)"
            );
            let mut vals: Vec<rusqlite::types::Value> = vec![term.to_string().into()];
            if let Some(ref types) = options.unit_types {
                if !types.is_empty() {
                    let mut placeholders = Vec::with_capacity(types.len());
                    for t in types {
                        vals.push(t.clone().into());
                        placeholders.push(format!("?{}", vals.len()));
                    }
                    let _ = write!(&mut sql, " AND unit_type IN ({})", placeholders.join(","));
                }
            }
            vals.push((query_limit as i64).into());
            let _ = write!(&mut sql, " ORDER BY unit_id ASC LIMIT ?{}", vals.len());
            let mut stmt = conn.prepare(&sql)?;
            let refs: Vec<&dyn rusqlite::ToSql> =
                vals.iter().map(|v| v as &dyn rusqlite::ToSql).collect();
            let mut rows = stmt.query(refs.as_slice())?;
            let mut lane_count = 0usize;
            while let Some(r) = rows.next()? {
                let unit = map_ku_row(r, 0)?;
                lane_count += 1;
                upsert_merged_hit(&mut results_by_id, unit, -100.0, "exact", "exact");
            }
            source_truncated |= lane_count == query_limit;
        }
    }

    // 2. FTS5 availability check
    let has_fts = check_fts5_available(conn)?
        && conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_units_fts'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0)
            > 0;

    // 2a. Bounded multi-lane retrieval (conjunctive FTS, per-concept FTS, and path/title lanes)
    if let Some(ref lanes) = options.lanes {
        if lanes.len() > MAX_SEARCH_LANES {
            source_truncated = true;
        }
        for lane in lanes.iter().take(MAX_SEARCH_LANES) {
            let lane_id = lane.lane_id.trim();
            if lane_id.is_empty() {
                continue;
            }
            let lane_limit = lane
                .limit
                .unwrap_or(DEFAULT_PER_LANE_LIMIT as u32)
                .clamp(1, MAX_PER_LANE_LIMIT as u32) as usize;

            if has_fts {
                if let Some(ref fts_q) = lane.fts_query {
                    let q_trimmed = fts_q.trim();
                    if !q_trimmed.is_empty() {
                        let mut sql = String::from(
                            "SELECT bm25(knowledge_units_fts, 4.0, 2.5, 1.0) AS rank,
                                    k.unit_id, k.project_id, k.unit_type, k.entity_type, k.entity_id,
                                    k.file_id, k.title, k.relative_path, k.searchable_text, k.summary_text,
                                    k.metadata_json, k.source_ref_json, k.knowledge_version,
                                    k.input_fingerprint, k.updated_at_ms
                             FROM knowledge_units_fts
                             JOIN knowledge_units k ON k.ku_rowid = knowledge_units_fts.rowid
                             WHERE knowledge_units_fts MATCH ?1",
                        );
                        let mut vals: Vec<rusqlite::types::Value> =
                            vec![q_trimmed.to_string().into()];
                        if let Some(ref types) = options.unit_types {
                            if !types.is_empty() {
                                let mut placeholders = Vec::with_capacity(types.len());
                                for t in types {
                                    vals.push(t.clone().into());
                                    placeholders.push(format!("?{}", vals.len()));
                                }
                                let _ = write!(
                                    &mut sql,
                                    " AND k.unit_type IN ({})",
                                    placeholders.join(",")
                                );
                            }
                        }
                        vals.push((lane_limit as i64).into());
                        let _ = write!(
                            &mut sql,
                            " ORDER BY rank ASC, k.unit_id ASC LIMIT ?{}",
                            vals.len()
                        );
                        let mut stmt = conn.prepare(&sql)?;
                        let refs: Vec<&dyn rusqlite::ToSql> =
                            vals.iter().map(|v| v as &dyn rusqlite::ToSql).collect();
                        let rows_res = stmt.query(refs.as_slice());
                        if let Ok(mut rows) = rows_res {
                            let mut lane_count = 0usize;
                            while let Some(r) = rows.next()? {
                                lane_count += 1;
                                let bm25_rank: f64 = r.get(0)?;
                                let unit = map_ku_row(r, 1)?;
                                upsert_merged_hit(
                                    &mut results_by_id,
                                    unit,
                                    bm25_rank,
                                    "fts5",
                                    lane_id,
                                );
                            }
                            source_truncated |= lane_count == lane_limit;
                        }
                    }
                }
            }

            if let Some(ref path_terms) = lane.path_terms {
                let clean_terms: Vec<&str> = path_terms
                    .iter()
                    .map(|s| s.trim())
                    .filter(|s| s.len() >= 2)
                    .take(4)
                    .collect();
                if !clean_terms.is_empty() {
                    let mut sql =
                        format!("SELECT {SELECT_KU_COLUMNS} FROM knowledge_units WHERE (");
                    let mut vals: Vec<rusqlite::types::Value> = Vec::new();
                    let mut clauses: Vec<String> = Vec::new();
                    for term in clean_terms {
                        let escaped = term.replace('%', "\\%").replace('_', "\\_");
                        let pat = format!("%{escaped}%");
                        vals.push(pat.into());
                        let idx = vals.len();
                        clauses.push(format!(
                            "title LIKE ?{idx} ESCAPE '\\' COLLATE NOCASE OR relative_path LIKE ?{idx} ESCAPE '\\' COLLATE NOCASE"
                        ));
                    }
                    sql.push_str(&clauses.join(" OR "));
                    sql.push(')');
                    if let Some(ref types) = options.unit_types {
                        if !types.is_empty() {
                            let mut placeholders = Vec::with_capacity(types.len());
                            for t in types {
                                vals.push(t.clone().into());
                                placeholders.push(format!("?{}", vals.len()));
                            }
                            let _ = write!(
                                &mut sql,
                                " AND unit_type IN ({})",
                                placeholders.join(",")
                            );
                        }
                    } else {
                        sql.push_str(" AND unit_type IN ('file', 'symbol')");
                    }
                    vals.push((lane_limit as i64).into());
                    let _ = write!(
                        &mut sql,
                        " ORDER BY CASE unit_type WHEN 'file' THEN 0 WHEN 'symbol' THEN 1 ELSE 2 END ASC, unit_id ASC LIMIT ?{}",
                        vals.len()
                    );
                    let mut stmt = conn.prepare(&sql)?;
                    let refs: Vec<&dyn rusqlite::ToSql> =
                        vals.iter().map(|v| v as &dyn rusqlite::ToSql).collect();
                    let mut rows = stmt.query(refs.as_slice())?;
                    let mut lane_count = 0usize;
                    while let Some(r) = rows.next()? {
                        lane_count += 1;
                        let unit = map_ku_row(r, 0)?;
                        upsert_merged_hit(
                            &mut results_by_id,
                            unit,
                            -6.0,
                            "path_lane",
                            lane_id,
                        );
                    }
                    source_truncated |= lane_count == lane_limit;
                }
            }
        }
    }

    // 2b. Broad FTS5 BM25 lexical lane
    if has_fts {
        if let Some(ref fts_q) = options.fts_query {
            let q_trimmed = fts_q.trim();
            if !q_trimmed.is_empty() {
                let mut sql = String::from(
                    "SELECT bm25(knowledge_units_fts, 4.0, 2.5, 1.0) AS rank,
                            k.unit_id, k.project_id, k.unit_type, k.entity_type, k.entity_id,
                            k.file_id, k.title, k.relative_path, k.searchable_text, k.summary_text,
                            k.metadata_json, k.source_ref_json, k.knowledge_version,
                            k.input_fingerprint, k.updated_at_ms
                     FROM knowledge_units_fts
                     JOIN knowledge_units k ON k.ku_rowid = knowledge_units_fts.rowid
                     WHERE knowledge_units_fts MATCH ?1",
                );
                let mut vals: Vec<rusqlite::types::Value> = vec![q_trimmed.to_string().into()];
                if let Some(ref types) = options.unit_types {
                    if !types.is_empty() {
                        let mut placeholders = Vec::with_capacity(types.len());
                        for t in types {
                            vals.push(t.clone().into());
                            placeholders.push(format!("?{}", vals.len()));
                        }
                        let _ =
                            write!(&mut sql, " AND k.unit_type IN ({})", placeholders.join(","));
                    }
                }
                let broad_limit = if has_multi_lanes {
                    query_limit.min(60)
                } else {
                    query_limit
                };
                vals.push((broad_limit as i64).into());
                let _ = write!(
                    &mut sql,
                    " ORDER BY rank ASC, k.unit_id ASC LIMIT ?{}",
                    vals.len()
                );
                let mut stmt = conn.prepare(&sql)?;
                let refs: Vec<&dyn rusqlite::ToSql> =
                    vals.iter().map(|v| v as &dyn rusqlite::ToSql).collect();
                let rows_res = stmt.query(refs.as_slice());
                if let Ok(mut rows) = rows_res {
                    let mut lane_count = 0usize;
                    while let Some(r) = rows.next()? {
                        lane_count += 1;
                        let bm25_rank: f64 = r.get(0)?;
                        let unit = map_ku_row(r, 1)?;
                        upsert_merged_hit(
                            &mut results_by_id,
                            unit,
                            bm25_rank,
                            "fts5",
                            "broad_fts",
                        );
                    }
                    source_truncated |= lane_count == broad_limit;
                }
            }
        }
    }

    // 3. Bounded LIKE fallback (only when FTS5 is unavailable, OR FTS5+exact yielded zero hits for substring fallback)
    if (!has_fts || results_by_id.is_empty()) && options.like_terms.is_some() {
        let like_terms = options.like_terms.unwrap_or_default();
        if !like_terms.is_empty() {
            let mut sql = format!("SELECT {SELECT_KU_COLUMNS} FROM knowledge_units WHERE 1=1");
            let mut vals: Vec<rusqlite::types::Value> = Vec::new();
            for term in like_terms.iter().take(5) {
                let escaped = term.replace('%', "\\%").replace('_', "\\_");
                let pat = format!("%{escaped}%");
                vals.push(pat.into());
                let idx = vals.len();
                let _ = write!(
                    &mut sql,
                    " AND (title LIKE ?{idx} ESCAPE '\\' COLLATE NOCASE OR relative_path LIKE ?{idx} ESCAPE '\\' COLLATE NOCASE OR searchable_text LIKE ?{idx} ESCAPE '\\' COLLATE NOCASE)"
                );
            }
            if let Some(ref types) = options.unit_types {
                if !types.is_empty() {
                    let mut placeholders = Vec::with_capacity(types.len());
                    for t in types {
                        vals.push(t.clone().into());
                        placeholders.push(format!("?{}", vals.len()));
                    }
                    let _ = write!(&mut sql, " AND unit_type IN ({})", placeholders.join(","));
                }
            }
            vals.push((query_limit as i64).into());
            let _ = write!(
                &mut sql,
                " ORDER BY unit_type ASC, title ASC LIMIT ?{}",
                vals.len()
            );
            let mut stmt = conn.prepare(&sql)?;
            let refs: Vec<&dyn rusqlite::ToSql> =
                vals.iter().map(|v| v as &dyn rusqlite::ToSql).collect();
            let mut rows = stmt.query(refs.as_slice())?;
            let mut lane_count = 0usize;
            while let Some(r) = rows.next()? {
                lane_count += 1;
                let unit = map_ku_row(r, 0)?;
                upsert_merged_hit(
                    &mut results_by_id,
                    unit,
                    0.0,
                    "like_fallback",
                    "like_fallback",
                );
            }
            source_truncated |= lane_count == query_limit;
        }
    }

    let mut out: Vec<MergedSearchHit> = results_by_id.into_values().collect();
    out.sort_by(|a, b| {
        let rank_a = if has_multi_lanes {
            a.effective_sort_rank()
        } else {
            a.bm25_rank
        };
        let rank_b = if has_multi_lanes {
            b.effective_sort_rank()
        } else {
            b.bm25_rank
        };
        rank_a
            .partial_cmp(&rank_b)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.unit.unit_id.cmp(&b.unit.unit_id))
    });
    let has_more = out.len() > offset.saturating_add(limit);
    let truncated = has_more || source_truncated;
    let hits = out
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|m| {
            let distinct = m.matched_lanes.len() as u32;
            KnowledgeSearchHit {
                unit: m.unit,
                bm25_rank: m.bm25_rank,
                match_source: m.match_source,
                matched_lanes: if has_multi_lanes || !m.matched_lanes.is_empty() {
                    Some(m.matched_lanes)
                } else {
                    None
                },
                distinct_lane_count: Some(distinct),
            }
        })
        .collect();
    Ok(KnowledgeSearchPage {
        hits,
        has_more,
        truncated,
    })
}

pub fn get_knowledge_index_stats_internal(
    instance: &ProjectStorageInstance,
) -> Result<KnowledgeIndexStats, StorageError> {
    let _op = instance.begin_op()?;
    let mut lease = instance.readers.acquire()?;
    lease.with_read_tx(|conn| {
        let total_units: i64 =
            conn.query_row("SELECT COUNT(*) FROM knowledge_units", [], |r| r.get(0))?;
        let tracked_files: i64 = conn.query_row(
            "SELECT COUNT(DISTINCT file_id) FROM knowledge_units WHERE file_id IS NOT NULL",
            [],
            |r| r.get(0),
        )?;
        let fts5_enabled = check_fts5_available(conn)?
            && conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_units_fts'",
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap_or(0)
                > 0;

        let mut stmt = conn.prepare_cached(
            "SELECT unit_type, COUNT(*) FROM knowledge_units GROUP BY unit_type ORDER BY unit_type ASC",
        )?;
        let mut rows = stmt.query([])?;
        let mut by_type = Vec::new();
        while let Some(r) = rows.next()? {
            by_type.push(KnowledgeUnitTypeCount {
                unit_type: r.get(0)?,
                count: r.get(1)?,
            });
        }

        Ok(KnowledgeIndexStats {
            project_id: instance.project_id.clone(),
            total_units,
            tracked_files,
            fts5_enabled,
            by_type,
        })
    })
}
