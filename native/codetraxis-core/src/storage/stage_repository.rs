use rusqlite::{params, OptionalExtension, Row, TransactionBehavior};

use crate::storage::connection_manager::{now_unix_ms, ProjectStorageInstance};
use crate::storage::errors::StorageError;
use crate::storage::types::{
    StageStateInput, StageStateRecord, MAX_CHECKPOINT_META_BYTES, MAX_ERROR_INFO_BYTES,
    MAX_STAGE_BATCH_RECORDS,
};

fn validate_stage_status(status: &str) -> Result<(), StorageError> {
    match status {
        "pending" | "queued" | "running" | "completed" | "failed" | "cancelled" | "stale"
        | "blocked" => Ok(()),
        _ => Err(StorageError::InvalidArgument(format!(
            "Invalid stage status '{}'; expected pending|queued|running|completed|failed|cancelled|stale|blocked",
            status
        ))),
    }
}

fn validate_stage_id(stage_id: &str) -> Result<(), StorageError> {
    let trimmed = stage_id.trim();
    if trimmed.is_empty() || trimmed != stage_id || trimmed.len() > 128 {
        return Err(StorageError::InvalidArgument(format!(
            "Invalid stage_id '{}'",
            stage_id
        )));
    }
    Ok(())
}

fn validate_stage_input(input: &StageStateInput) -> Result<(), StorageError> {
    validate_stage_id(&input.stage_id)?;
    validate_stage_status(&input.status)?;
    if let Some(ref meta) = input.checkpoint_meta {
        if meta.len() > MAX_CHECKPOINT_META_BYTES {
            return Err(StorageError::InputLimitExceeded {
                operation: "checkpoint_meta",
                limit: MAX_CHECKPOINT_META_BYTES,
                actual: meta.len(),
            });
        }
    }
    if let Some(ref err_info) = input.error_info {
        if err_info.len() > MAX_ERROR_INFO_BYTES {
            return Err(StorageError::InputLimitExceeded {
                operation: "error_info",
                limit: MAX_ERROR_INFO_BYTES,
                actual: err_info.len(),
            });
        }
    }
    Ok(())
}

fn map_stage_row(row: &Row<'_>) -> rusqlite::Result<StageStateRecord> {
    Ok(StageStateRecord {
        stage_id: row.get(0)?,
        project_id: row.get(1)?,
        stage_version: row.get(2)?,
        input_revision: row.get(3)?,
        input_fingerprint: row.get(4)?,
        output_revision: row.get(5)?,
        status: row.get(6)?,
        started_at_ms: row.get(7)?,
        completed_at_ms: row.get(8)?,
        error_info: row.get(9)?,
        retry_count: row.get(10)?,
        invalidation_reason: row.get(11)?,
        checkpoint_meta: row.get(12)?,
        updated_at_ms: row.get(13)?,
    })
}

const SELECT_STAGE_COLUMNS: &str =
    "stage_id, project_id, stage_version, input_revision, input_fingerprint,
    output_revision, status, started_at_ms, completed_at_ms, error_info,
    retry_count, invalidation_reason, checkpoint_meta, updated_at_ms";

pub fn get_stage_state_internal(
    instance: &ProjectStorageInstance,
    stage_id: &str,
) -> Result<Option<StageStateRecord>, StorageError> {
    let _op = instance.begin_op()?;
    validate_stage_id(stage_id)?;

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {SELECT_STAGE_COLUMNS}
         FROM index_stage_state
         WHERE stage_id = ?1"
    ))?;
    let rec = stmt
        .query_row(params![stage_id], map_stage_row)
        .optional()?;
    Ok(rec)
}

pub fn list_stage_states_internal(
    instance: &ProjectStorageInstance,
) -> Result<Vec<StageStateRecord>, StorageError> {
    let _op = instance.begin_op()?;

    let lease = instance.readers.acquire()?;
    let conn = lease.conn();
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {SELECT_STAGE_COLUMNS}
         FROM index_stage_state
         ORDER BY stage_id ASC"
    ))?;
    let rows = stmt.query_map([], map_stage_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

pub fn update_stage_state_internal(
    instance: &ProjectStorageInstance,
    input: StageStateInput,
) -> Result<StageStateRecord, StorageError> {
    let mut results = update_stage_states_batch_internal(instance, vec![input])?;
    results.pop().ok_or_else(|| {
        StorageError::InvalidArgument("Expected updated stage record after upsert".to_string())
    })
}

pub fn update_stage_states_batch_internal(
    instance: &ProjectStorageInstance,
    inputs: Vec<StageStateInput>,
) -> Result<Vec<StageStateRecord>, StorageError> {
    let _op = instance.begin_op()?;
    if inputs.len() > MAX_STAGE_BATCH_RECORDS {
        return Err(StorageError::InputLimitExceeded {
            operation: "update_stage_states_batch",
            limit: MAX_STAGE_BATCH_RECORDS,
            actual: inputs.len(),
        });
    }
    if inputs.is_empty() {
        return Ok(Vec::new());
    }

    for input in &inputs {
        validate_stage_input(input)?;
    }

    let now_ms = now_unix_ms();

    let mut writer_guard = instance
        .writer
        .lock()
        .map_err(|_| StorageError::LockPoisoned("writer"))?;
    let conn = writer_guard
        .as_mut()
        .ok_or_else(|| StorageError::StorageClosed(instance.canonical_root.clone()))?;

    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut records = Vec::with_capacity(inputs.len());
    {
        let mut stmt_upsert = tx.prepare_cached(
            "INSERT INTO index_stage_state (
                stage_id, project_id, stage_version, input_revision, input_fingerprint,
                output_revision, status, started_at_ms, completed_at_ms, error_info,
                retry_count, invalidation_reason, checkpoint_meta, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
             ON CONFLICT(stage_id) DO UPDATE SET
                project_id = excluded.project_id,
                stage_version = excluded.stage_version,
                input_revision = excluded.input_revision,
                input_fingerprint = excluded.input_fingerprint,
                output_revision = excluded.output_revision,
                status = excluded.status,
                started_at_ms = excluded.started_at_ms,
                completed_at_ms = excluded.completed_at_ms,
                error_info = excluded.error_info,
                retry_count = excluded.retry_count,
                invalidation_reason = excluded.invalidation_reason,
                checkpoint_meta = excluded.checkpoint_meta,
                updated_at_ms = excluded.updated_at_ms",
        )?;

        let mut stmt_get = tx.prepare_cached(&format!(
            "SELECT {SELECT_STAGE_COLUMNS}
             FROM index_stage_state WHERE stage_id = ?1"
        ))?;

        for input in &inputs {
            let fingerprint = input.input_fingerprint.as_deref().unwrap_or("");
            let retry_count = input.retry_count.unwrap_or(0);
            stmt_upsert.execute(params![
                input.stage_id,
                instance.project_id,
                input.stage_version,
                input.input_revision,
                fingerprint,
                input.output_revision,
                input.status,
                input.started_at_ms,
                input.completed_at_ms,
                input.error_info,
                retry_count,
                input.invalidation_reason,
                input.checkpoint_meta,
                now_ms
            ])?;
            records.push(stmt_get.query_row(params![input.stage_id], map_stage_row)?);
        }
    }
    instance.commit_write_tx(tx)?;
    Ok(records)
}
