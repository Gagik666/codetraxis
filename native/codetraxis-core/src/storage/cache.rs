use std::collections::{HashMap, VecDeque};
use std::mem::size_of;

use crate::storage::types::StoredFileRecord;

#[derive(Clone, Debug)]
struct CachedEntry {
    record: StoredFileRecord,
    estimated_bytes: usize,
}

#[derive(Clone, Copy, Debug)]
pub struct CacheSnapshotStats {
    pub entries: u32,
    pub bytes: i64,
    pub max_entries: u32,
    pub max_bytes: i64,
    pub hits: i64,
    pub misses: i64,
    pub evictions: i64,
}

/// Bounded FIFO metadata cache per project instance.
/// Bounded strictly by both entry count and estimated byte size.
pub struct ProjectFileCache {
    max_entries: usize,
    max_bytes: usize,
    entries: HashMap<String, CachedEntry>,
    order: VecDeque<String>,
    estimated_bytes: usize,
    hits: u64,
    misses: u64,
    evictions: u64,
}

impl ProjectFileCache {
    pub fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            max_entries,
            max_bytes,
            entries: HashMap::with_capacity(max_entries.min(256)),
            order: VecDeque::with_capacity(max_entries.min(256)),
            estimated_bytes: 0,
            hits: 0,
            misses: 0,
            evictions: 0,
        }
    }

    fn estimate_record_bytes(rec: &StoredFileRecord) -> usize {
        // Struct + String heap capacities + HashMap/VecDeque node overhead (~96B)
        size_of::<CachedEntry>()
            + rec.relative_path.len() * 2
            + rec.file_name.len()
            + rec.parent_dir.len()
            + rec.extension.len()
            + rec.entry_type.len()
            + rec.content_hash.as_ref().map_or(0, |s| s.len())
            + 96
    }

    pub fn get(&mut self, relative_path: &str) -> Option<StoredFileRecord> {
        if self.max_entries == 0 || self.max_bytes == 0 {
            self.misses += 1;
            return None;
        }
        if let Some(entry) = self.entries.get(relative_path) {
            self.hits += 1;
            Some(entry.record.clone())
        } else {
            self.misses += 1;
            None
        }
    }

    /// Inserts a record read from SQLite only if no write commit happened since the read began
    /// (`expected_epoch == current_epoch`), preventing stale cache population.
    pub fn insert_if_epoch(
        &mut self,
        record: StoredFileRecord,
        expected_epoch: u64,
        current_epoch: u64,
    ) {
        if expected_epoch != current_epoch || self.max_entries == 0 || self.max_bytes == 0 {
            return;
        }
        let entry_bytes = Self::estimate_record_bytes(&record);
        if entry_bytes > self.max_bytes {
            return;
        }

        let key = record.relative_path.clone();

        if let Some(prev) = self.entries.remove(&key) {
            self.estimated_bytes = self.estimated_bytes.saturating_sub(prev.estimated_bytes);
        } else {
            self.order.push_back(key.clone());
        }

        while (!self.entries.is_empty())
            && (self.entries.len() >= self.max_entries
                || self.estimated_bytes.saturating_add(entry_bytes) > self.max_bytes)
        {
            if !self.evict_oldest() {
                break;
            }
        }

        self.estimated_bytes = self.estimated_bytes.saturating_add(entry_bytes);
        self.entries.insert(
            key,
            CachedEntry {
                record,
                estimated_bytes: entry_bytes,
            },
        );
    }

    fn evict_oldest(&mut self) -> bool {
        while let Some(oldest_key) = self.order.pop_front() {
            if let Some(removed) = self.entries.remove(&oldest_key) {
                self.estimated_bytes = self.estimated_bytes.saturating_sub(removed.estimated_bytes);
                self.evictions += 1;
                return true;
            }
        }
        false
    }

    pub fn invalidate_paths<'a, I>(&mut self, paths: I)
    where
        I: IntoIterator<Item = &'a str>,
    {
        for p in paths {
            if let Some(removed) = self.entries.remove(p) {
                self.estimated_bytes = self.estimated_bytes.saturating_sub(removed.estimated_bytes);
            }
        }
    }

    pub fn invalidate_prefixes<'a, I>(&mut self, prefixes: I)
    where
        I: IntoIterator<Item = &'a str>,
    {
        let prefix_list: Vec<String> = prefixes
            .into_iter()
            .map(|p| p.trim_end_matches('/').to_string())
            .collect();
        if prefix_list.is_empty() {
            return;
        }
        let mut removed_bytes = 0usize;
        self.entries.retain(|key, val| {
            let matches = prefix_list.iter().any(|pref| {
                key == pref
                    || (key.len() > pref.len()
                        && key.starts_with(pref.as_str())
                        && key.as_bytes()[pref.len()] == b'/')
            });
            if matches {
                removed_bytes = removed_bytes.saturating_add(val.estimated_bytes);
                false
            } else {
                true
            }
        });
        self.estimated_bytes = self.estimated_bytes.saturating_sub(removed_bytes);
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
        self.estimated_bytes = 0;
    }

    pub fn stats(&self) -> CacheSnapshotStats {
        CacheSnapshotStats {
            entries: self.entries.len() as u32,
            bytes: self.estimated_bytes as i64,
            max_entries: self.max_entries as u32,
            max_bytes: self.max_bytes as i64,
            hits: self.hits as i64,
            misses: self.misses as i64,
            evictions: self.evictions as i64,
        }
    }
}
