use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags};

use crate::storage::cache::ProjectFileCache;
use crate::storage::errors::StorageError;
use crate::storage::migrations::initialize_and_migrate;
use crate::storage::paths::{normalize_canonical_path, resolve_project_storage_paths};
use crate::storage::schema::{
    check_fts5_available, configure_reader_connection, configure_writer_connection,
};
use crate::storage::types::{
    ProjectStorageInfo, RemoveStorageResult, StorageOpenOptions, SynchronousMode,
    DEFAULT_BUSY_TIMEOUT_MS, DEFAULT_CACHE_MAX_BYTES,
    DEFAULT_CACHE_MAX_ENTRIES, DEFAULT_MAX_READERS, MAX_ALLOWED_READERS,
};

pub fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

struct ReaderPoolState {
    idle: Vec<Connection>,
    checked_out: usize,
    closed: bool,
}

pub struct ReaderPool {
    project_root: String,
    db_path: PathBuf,
    max_readers: usize,
    busy_timeout_ms: u32,
    state: Mutex<ReaderPoolState>,
    cv: Condvar,
}

impl ReaderPool {
    pub fn new(
        project_root: String,
        db_path: PathBuf,
        max_readers: usize,
        busy_timeout_ms: u32,
    ) -> Self {
        Self {
            project_root,
            db_path,
            max_readers: max_readers.max(1),
            busy_timeout_ms,
            state: Mutex::new(ReaderPoolState {
                idle: Vec::with_capacity(max_readers.min(4)),
                checked_out: 0,
                closed: false,
            }),
            cv: Condvar::new(),
        }
    }

    pub fn acquire(&self) -> Result<ReaderLease<'_>, StorageError> {
        let existing_conn = {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| StorageError::LockPoisoned("reader_pool"))?;

            while !guard.closed && guard.idle.is_empty() && guard.checked_out >= self.max_readers {
                guard = self
                    .cv
                    .wait(guard)
                    .map_err(|_| StorageError::LockPoisoned("reader_pool"))?;
            }

            if guard.closed {
                return Err(StorageError::StorageClosed(self.project_root.clone()));
            }

            guard.checked_out += 1;
            guard.idle.pop()
        };

        let conn = match existing_conn {
            Some(c) => c,
            None => {
                let open_res = Connection::open_with_flags(
                    &self.db_path,
                    OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                )
                    .map_err(StorageError::from)
                    .and_then(|c| {
                        configure_reader_connection(&c, self.busy_timeout_ms)?;
                        Ok(c)
                    });

                match open_res {
                    Ok(c) => c,
                    Err(e) => {
                        if let Ok(mut guard) = self.state.lock() {
                            guard.checked_out = guard.checked_out.saturating_sub(1);
                            self.cv.notify_one();
                        }
                        return Err(e);
                    }
                }
            }
        };

        Ok(ReaderLease {
            pool: self,
            conn: Some(conn),
        })
    }

    pub fn active_readers(&self) -> u32 {
        self.state.lock().map(|g| g.checked_out as u32).unwrap_or(0)
    }

    pub fn close(&self) {
        let drained = {
            if let Ok(mut guard) = self.state.lock() {
                guard.closed = true;
                self.cv.notify_all();
                std::mem::take(&mut guard.idle)
            } else {
                Vec::new()
            }
        };
        drop(drained);
    }
}

pub struct ReaderLease<'a> {
    pool: &'a ReaderPool,
    conn: Option<Connection>,
}

impl<'a> ReaderLease<'a> {
    pub fn conn(&self) -> &Connection {
        self.conn
            .as_ref()
            .expect("ReaderLease connection must be present before drop")
    }

    /// Begins a short-lived local `DEFERRED` SQLite read transaction on this leased
    /// connection. The returned `Transaction` rolls back automatically on drop,
    /// releasing the WAL read mark before the connection returns to the pool.
    pub fn begin_read_tx(&mut self) -> Result<rusqlite::Transaction<'_>, StorageError> {
        let conn = self
            .conn
            .as_mut()
            .expect("ReaderLease connection must be present before drop");
        Ok(conn.transaction_with_behavior(rusqlite::TransactionBehavior::Deferred)?)
    }

    /// Executes a multi-statement read inside a short-lived local `DEFERRED` SQLite
    /// read transaction scoped strictly to this single call. The transaction is always
    /// ended on return before the connection is released back to the pool.
    pub fn with_read_tx<T>(
        &mut self,
        f: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<T, StorageError>,
    ) -> Result<T, StorageError> {
        let tx = self.begin_read_tx()?;
        f(&tx)
    }
}

impl Drop for ReaderLease<'_> {
    fn drop(&mut self) {
        let conn = self.conn.take();
        let mut drop_outside_lock = None;
        if let Ok(mut guard) = self.pool.state.lock() {
            guard.checked_out = guard.checked_out.saturating_sub(1);
            if guard.closed {
                drop_outside_lock = conn;
            } else if let Some(c) = conn {
                guard.idle.push(c);
            }
            self.pool.cv.notify_one();
        } else {
            drop_outside_lock = conn;
        }
        drop(drop_outside_lock);
    }
}

pub struct OpGuard<'a> {
    counter: &'a AtomicU32,
}

impl Drop for OpGuard<'_> {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::AcqRel);
    }
}

pub struct WriteEpochCommitGuard<'a> {
    epoch: &'a AtomicU64,
}

impl Drop for WriteEpochCommitGuard<'_> {
    fn drop(&mut self) {
        self.epoch.fetch_add(1, Ordering::SeqCst);
    }
}

pub struct ProjectStorageInstance {
    pub project_id: String,
    pub canonical_root: String,
    pub data_dir: PathBuf,
    pub db_dir: PathBuf,
    pub db_path: PathBuf,
    pub schema_version: u32,
    pub storage_engine_version: String,
    pub sqlite_version: String,
    pub synchronous_mode: SynchronousMode,
    pub fts5_available: bool,
    pub created_at_ms: i64,
    pub last_migration_at_ms: i64,
    pub writer: Mutex<Option<Connection>>,
    pub readers: ReaderPool,
    pub cache: Mutex<ProjectFileCache>,
    pub cache_epoch: AtomicU64,
    pub graph_epoch: AtomicU64,
    pub write_epoch: AtomicU64,
    pub graph_lookup_cache: Mutex<Option<Arc<crate::storage::graph_repository::GraphLookupCache>>>,
    pub active_ops: AtomicU32,
    pub closed: AtomicBool,
}

impl ProjectStorageInstance {
    /// Brackets a writer transaction commit with a SeqLock-style odd/even epoch transition.
    /// Readers observing `epoch_before == epoch_after && epoch_before % 2 == 0` are
    /// guaranteed that no in-process SQLite writer transaction committed in between.
    pub fn begin_write_commit(&self) -> WriteEpochCommitGuard<'_> {
        self.write_epoch.fetch_add(1, Ordering::SeqCst);
        WriteEpochCommitGuard {
            epoch: &self.write_epoch,
        }
    }

    pub fn commit_write_tx(&self, tx: rusqlite::Transaction<'_>) -> Result<(), StorageError> {
        let _guard = self.begin_write_commit();
        tx.commit()?;
        Ok(())
    }

    pub fn current_write_epoch(&self) -> u64 {
        self.write_epoch.load(Ordering::SeqCst)
    }

    pub fn bump_graph_epoch(&self) {
        self.graph_epoch.fetch_add(1, Ordering::SeqCst);
    }

    pub fn current_graph_epoch(&self) -> (u64, u64) {
        (
            self.cache_epoch.load(Ordering::SeqCst),
            self.graph_epoch.load(Ordering::SeqCst),
        )
    }
    pub fn begin_op(&self) -> Result<OpGuard<'_>, StorageError> {
        if self.closed.load(Ordering::Acquire) {
            return Err(StorageError::StorageClosed(self.canonical_root.clone()));
        }
        self.active_ops.fetch_add(1, Ordering::AcqRel);
        if self.closed.load(Ordering::Acquire) {
            self.active_ops.fetch_sub(1, Ordering::AcqRel);
            return Err(StorageError::StorageClosed(self.canonical_root.clone()));
        }
        Ok(OpGuard {
            counter: &self.active_ops,
        })
    }

    pub fn active_operations(&self) -> u32 {
        self.active_ops.load(Ordering::Acquire)
    }

    pub fn info(&self, reopened: bool) -> ProjectStorageInfo {
        ProjectStorageInfo {
            project_id: self.project_id.clone(),
            canonical_root: self.canonical_root.clone(),
            db_path: self.db_path.to_string_lossy().into_owned(),
            schema_version: self.schema_version,
            storage_engine_version: self.storage_engine_version.clone(),
            sqlite_version: self.sqlite_version.clone(),
            synchronous_mode: self.synchronous_mode.as_str().to_string(),
            fts5_available: self.fts5_available,
            created_at_ms: self.created_at_ms,
            last_migration_at_ms: self.last_migration_at_ms,
            reopened,
        }
    }

    pub fn shutdown(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Ok(mut cache) = self.cache.lock() {
            cache.clear();
        }
        if let Ok(mut gl) = self.graph_lookup_cache.lock() {
            *gl = None;
        }
        self.readers.close();
        if let Ok(mut writer_guard) = self.writer.lock() {
            if let Some(conn) = writer_guard.take() {
                let _ = conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE);");
                drop(conn);
            }
        }
    }
}

#[derive(Default)]
struct RegistryState {
    by_canonical_root: HashMap<String, Arc<ProjectStorageInstance>>,
    aliases: HashMap<String, String>,
}

static REGISTRY: OnceLock<Mutex<RegistryState>> = OnceLock::new();

fn registry() -> &'static Mutex<RegistryState> {
    REGISTRY.get_or_init(|| Mutex::new(RegistryState::default()))
}

fn lookup_canonical_key(state: &RegistryState, raw_or_canonical: &str) -> Option<String> {
    if state.by_canonical_root.contains_key(raw_or_canonical) {
        return Some(raw_or_canonical.to_string());
    }
    if let Some(mapped) = state.aliases.get(raw_or_canonical) {
        if state.by_canonical_root.contains_key(mapped) {
            return Some(mapped.clone());
        }
    }
    if let Ok(canonical) = normalize_canonical_path(Path::new(raw_or_canonical)) {
        let canonical_str = canonical.to_string_lossy().into_owned();
        if state.by_canonical_root.contains_key(&canonical_str) {
            return Some(canonical_str);
        }
    }
    None
}

pub fn get_open_instance(project_root: &str) -> Result<Arc<ProjectStorageInstance>, StorageError> {
    let guard = registry()
        .lock()
        .map_err(|_| StorageError::LockPoisoned("storage_registry"))?;
    let key = lookup_canonical_key(&guard, project_root)
        .ok_or_else(|| StorageError::ProjectNotOpen(project_root.to_string()))?;
    guard
        .by_canonical_root
        .get(&key)
        .cloned()
        .ok_or_else(|| StorageError::ProjectNotOpen(project_root.to_string()))
}

pub fn open_project_storage_internal(
    project_root: &str,
    options: Option<StorageOpenOptions>,
) -> Result<ProjectStorageInfo, StorageError> {
    let opts = options.unwrap_or_default();
    let sync_mode = SynchronousMode::from_option(opts.synchronous_mode.as_deref())?;
    let busy_timeout_ms = opts.busy_timeout_ms.unwrap_or(DEFAULT_BUSY_TIMEOUT_MS);
    let max_readers = opts
        .max_readers
        .unwrap_or(DEFAULT_MAX_READERS)
        .clamp(1, MAX_ALLOWED_READERS) as usize;
    let cache_max_entries = opts.cache_max_entries.unwrap_or(DEFAULT_CACHE_MAX_ENTRIES) as usize;
    let cache_max_bytes_raw = opts.cache_max_bytes.unwrap_or(DEFAULT_CACHE_MAX_BYTES);
    if cache_max_bytes_raw < 0 {
        return Err(StorageError::InvalidArgument(
            "cache_max_bytes cannot be negative".to_string(),
        ));
    }
    let cache_max_bytes = cache_max_bytes_raw as usize;

    let resolved = resolve_project_storage_paths(project_root, opts.data_dir.as_deref(), true)?;

    // Fast path if already open under the same canonical root and data directory.
    {
        let mut guard = registry()
            .lock()
            .map_err(|_| StorageError::LockPoisoned("storage_registry"))?;
        if let Some(existing) = guard.by_canonical_root.get(&resolved.canonical_root_str) {
            if existing.db_path != resolved.db_path {
                return Err(StorageError::MetadataMismatch {
                    field: "db_path",
                    expected: existing.db_path.to_string_lossy().into_owned(),
                    actual: resolved.db_path.to_string_lossy().into_owned(),
                });
            }
            let info = existing.info(true);
            guard.aliases.insert(
                project_root.to_string(),
                resolved.canonical_root_str.clone(),
            );
            return Ok(info);
        }
    }

    let mut conn = Connection::open_with_flags(
        &resolved.db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;

    configure_writer_connection(&conn, sync_mode, busy_timeout_ms)?;
    let fts5_available = check_fts5_available(&conn)?;
    let sqlite_version = rusqlite::version().to_string();
    let now_ms = now_unix_ms();
    let (meta, reopened) = initialize_and_migrate(
        &mut conn,
        &resolved.project_id,
        &resolved.canonical_root_str,
        now_ms,
    )?;

    let instance = Arc::new(ProjectStorageInstance {
        project_id: resolved.project_id.clone(),
        canonical_root: resolved.canonical_root_str.clone(),
        data_dir: resolved.data_dir.clone(),
        db_dir: resolved.project_db_dir.clone(),
        db_path: resolved.db_path.clone(),
        schema_version: meta.schema_version,
        storage_engine_version: meta.storage_engine_version,
        sqlite_version,
        synchronous_mode: sync_mode,
        fts5_available,
        created_at_ms: meta.created_at_ms,
        last_migration_at_ms: meta.last_migration_at_ms,
        writer: Mutex::new(Some(conn)),
        readers: ReaderPool::new(
            resolved.canonical_root_str.clone(),
            resolved.db_path.clone(),
            max_readers,
            busy_timeout_ms,
        ),
        cache: Mutex::new(ProjectFileCache::new(cache_max_entries, cache_max_bytes)),
        cache_epoch: AtomicU64::new(1),
        graph_epoch: AtomicU64::new(1),
        write_epoch: AtomicU64::new(0),
        graph_lookup_cache: Mutex::new(None),
        active_ops: AtomicU32::new(0),
        closed: AtomicBool::new(false),
    });

    let mut guard = registry()
        .lock()
        .map_err(|_| StorageError::LockPoisoned("storage_registry"))?;
    if let Some(existing) = guard.by_canonical_root.get(&resolved.canonical_root_str) {
        // Another caller raced us cleanly; discard the new instance and reuse existing.
        let info = existing.info(true);
        instance.shutdown();
        guard.aliases.insert(
            project_root.to_string(),
            resolved.canonical_root_str.clone(),
        );
        return Ok(info);
    }

    let info = instance.info(reopened);
    guard
        .by_canonical_root
        .insert(resolved.canonical_root_str.clone(), instance);
    guard
        .aliases
        .insert(project_root.to_string(), resolved.canonical_root_str);

    Ok(info)
}

pub fn close_project_storage_internal(project_root: &str) -> Result<bool, StorageError> {
    let removed_instance = {
        let mut guard = registry()
            .lock()
            .map_err(|_| StorageError::LockPoisoned("storage_registry"))?;
        let Some(key) = lookup_canonical_key(&guard, project_root) else {
            return Ok(false);
        };
        guard.aliases.retain(|_, v| v != &key);
        guard.by_canonical_root.remove(&key)
    };

    if let Some(instance) = removed_instance {
        instance.shutdown();
        Ok(true)
    } else {
        Ok(false)
    }
}

pub fn close_all_project_storages_internal() -> Result<u32, StorageError> {
    let drained: Vec<Arc<ProjectStorageInstance>> = {
        let mut guard = registry()
            .lock()
            .map_err(|_| StorageError::LockPoisoned("storage_registry"))?;
        guard.aliases.clear();
        guard
            .by_canonical_root
            .drain()
            .map(|(_, inst)| inst)
            .collect()
    };

    let count = drained.len() as u32;
    for inst in drained {
        inst.shutdown();
    }
    Ok(count)
}

pub fn remove_project_storage_internal(
    project_root: &str,
    data_dir_override: Option<&str>,
) -> Result<RemoveStorageResult, StorageError> {
    let _ = close_project_storage_internal(project_root)?;
    let resolved = resolve_project_storage_paths(project_root, data_dir_override, false)?;

    // Double guard: only touch files strictly inside `<data_dir>/indexes/<project_id>`
    let expected_parent = resolved.data_dir.join("indexes");
    if resolved.project_db_dir.parent() != Some(expected_parent.as_path())
        || resolved
            .project_db_dir
            .starts_with(&resolved.canonical_root)
    {
        return Err(StorageError::UnsafeDatabasePath(format!(
            "Refusing to remove unexpected database directory '{}'",
            resolved.project_db_dir.display()
        )));
    }

    let mut removed = false;
    for suffix in ["index.sqlite", "index.sqlite-wal", "index.sqlite-shm"] {
        let file_path = resolved.project_db_dir.join(suffix);
        if file_path.exists() {
            fs::remove_file(&file_path)?;
            removed = true;
        }
    }
    if resolved.project_db_dir.exists() {
        let _ = fs::remove_dir(&resolved.project_db_dir);
    }

    Ok(RemoveStorageResult {
        project_id: resolved.project_id,
        removed,
        db_dir: resolved.project_db_dir.to_string_lossy().into_owned(),
    })
}
