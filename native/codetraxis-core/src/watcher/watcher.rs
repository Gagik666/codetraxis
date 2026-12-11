use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, UNIX_EPOCH};

use globset::{Glob, GlobSet, GlobSetBuilder};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use notify::event::{CreateKind, ModifyKind, RemoveKind, RenameMode};
#[cfg(target_os = "linux")]
use notify::RecursiveMode;
use notify::{Event, EventKind, RecommendedWatcher, Watcher};

use super::config::WatchOptions;
use super::error::WatcherError;
use super::event::WatchEvent;

const DEFAULT_EXCLUDED_DIRS: &[&str] = &["node_modules", ".git"];
const DEFAULT_EXCLUDED_FILES: &[&str] = &[".DS_Store"];
const DEFAULT_EXCLUDED_PATTERNS: &[&str] = &[
    "**/*.sock",
    "**/*.socket",
    "**/com.apple.launchd.*",
    ".codetraxis/snapshots",
    ".codetraxis/snapshots/**",
    ".codetraxis/offline",
    ".codetraxis/offline/**",
    ".agents/skills/codetraxis",
    ".agents/skills/codetraxis/**",
    ".claude/skills/codetraxis",
    ".claude/skills/codetraxis/**",
    ".cursor/skills/codetraxis",
    ".cursor/skills/codetraxis/**",
    ".kiro/skills/codetraxis",
    ".kiro/skills/codetraxis/**",
];

fn to_posix_path(path: &Path) -> String {
    let s = path.to_string_lossy();
    if s.contains('\\') {
        s.replace('\\', "/")
    } else {
        s.into_owned()
    }
}

pub struct IgnoreState {
    root_path: PathBuf,
    respect_gitignore: bool,
    glob_set: GlobSet,
    custom_exclude_dirs: HashSet<String>,
    gitignore: Gitignore,
    max_depth: usize,
}

impl IgnoreState {
    pub fn new(root_path: &Path, options: &WatchOptions) -> Result<Self, WatcherError> {
        let respect_gitignore = options.respect_gitignore.unwrap_or(true);
        let max_depth = options.max_depth.unwrap_or(24) as usize;

        let mut custom_exclude_dirs = HashSet::new();
        let mut glob_patterns: Vec<String> = DEFAULT_EXCLUDED_PATTERNS
            .iter()
            .map(|s| s.to_string())
            .collect();

        if let Some(ref excludes) = options.exclude {
            for pattern in excludes {
                let trimmed = pattern.trim().trim_end_matches('/');
                if trimmed.contains('*') || trimmed.contains('?') || trimmed.contains('[') {
                    glob_patterns.push(trimmed.to_string());
                    if !trimmed.starts_with("**/") && !trimmed.starts_with('/') {
                        glob_patterns.push(format!("**/{}", trimmed));
                    }
                } else {
                    custom_exclude_dirs.insert(trimmed.to_string());
                    glob_patterns.push(format!("**/{}", trimmed));
                    glob_patterns.push(format!("**/{}/**", trimmed));
                }
            }
        }

        let mut glob_builder = GlobSetBuilder::new();
        for p in &glob_patterns {
            let glob = Glob::new(p).map_err(|e| WatcherError::Pattern(format!("{}: {}", p, e)))?;
            glob_builder.add(glob);
        }
        let glob_set = glob_builder
            .build()
            .map_err(|e| WatcherError::Pattern(e.to_string()))?;

        let gitignore = Self::build_gitignore(
            root_path,
            respect_gitignore,
            max_depth,
            &glob_set,
            &custom_exclude_dirs,
        );

        Ok(Self {
            root_path: root_path.to_path_buf(),
            respect_gitignore,
            glob_set,
            custom_exclude_dirs,
            gitignore,
            max_depth,
        })
    }

    fn build_gitignore(
        root_path: &Path,
        respect_gitignore: bool,
        max_depth: usize,
        glob_set: &GlobSet,
        custom_exclude_dirs: &HashSet<String>,
    ) -> Gitignore {
        if !respect_gitignore {
            return Gitignore::empty();
        }

        let mut builder = GitignoreBuilder::new(root_path);
        let root_ignore = root_path.join(".gitignore");
        let mut root_only_builder = GitignoreBuilder::new(root_path);
        if root_ignore.is_file() {
            let _ = builder.add(&root_ignore);
            let _ = root_only_builder.add(&root_ignore);
        }
        let root_gi = root_only_builder
            .build()
            .unwrap_or_else(|_| Gitignore::empty());

        // Recursively find nested .gitignore files up to max_depth (default: 24),
        // pruning excluded and root-gitignored directories (e.g., node_modules, .git, target).
        Self::find_nested_gitignores(
            root_path,
            root_path,
            &mut builder,
            &root_gi,
            glob_set,
            custom_exclude_dirs,
            0,
            max_depth,
        );

        builder.build().unwrap_or_else(|_| Gitignore::empty())
    }

    #[allow(clippy::too_many_arguments)]
    fn find_nested_gitignores(
        root_path: &Path,
        dir: &Path,
        builder: &mut GitignoreBuilder,
        root_gi: &Gitignore,
        glob_set: &GlobSet,
        custom_exclude_dirs: &HashSet<String>,
        depth: usize,
        max_depth: usize,
    ) {
        if depth > max_depth {
            return;
        }

        let entries = match fs::read_dir(dir) {
            Ok(e) => e,
            Err(_) => return,
        };

        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            let name_str = name.to_string_lossy();

            if DEFAULT_EXCLUDED_DIRS.contains(&name_str.as_ref())
                || custom_exclude_dirs.contains(name_str.as_ref())
            {
                continue;
            }

            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                if let Ok(rel) = path.strip_prefix(root_path) {
                    let rel_str = to_posix_path(rel);
                    if !rel_str.is_empty()
                        && (glob_set.is_match(&rel_str)
                            || root_gi.matched_path_or_any_parents(rel, true).is_ignore())
                    {
                        continue;
                    }
                }
                let sub_ignore = path.join(".gitignore");
                if sub_ignore.is_file() {
                    let _ = builder.add(&sub_ignore);
                }
                Self::find_nested_gitignores(
                    root_path,
                    &path,
                    builder,
                    root_gi,
                    glob_set,
                    custom_exclude_dirs,
                    depth + 1,
                    max_depth,
                );
            }
        }
    }

    pub fn reload_gitignore(&mut self) {
        self.gitignore = Self::build_gitignore(
            &self.root_path,
            self.respect_gitignore,
            self.max_depth,
            &self.glob_set,
            &self.custom_exclude_dirs,
        );
    }

    pub fn max_depth(&self) -> usize {
        self.max_depth
    }

    pub fn is_ignored(&self, rel_path_str: &str, is_dir: bool) -> bool {
        // Never ignore .gitignore itself so changes can be tracked
        if rel_path_str == ".gitignore" || rel_path_str.ends_with("/.gitignore") {
            return false;
        }

        // Check path components against default & custom excluded directories
        for segment in rel_path_str.split('/') {
            if DEFAULT_EXCLUDED_DIRS.contains(&segment)
                || DEFAULT_EXCLUDED_FILES.contains(&segment)
                || self.custom_exclude_dirs.contains(segment)
            {
                return true;
            }
        }

        // Check glob patterns
        if self.glob_set.is_match(rel_path_str) {
            return true;
        }

        // Check gitignore rules
        if self.respect_gitignore {
            let p = Path::new(rel_path_str);
            if self
                .gitignore
                .matched_path_or_any_parents(p, is_dir)
                .is_ignore()
            {
                return true;
            }
        }

        false
    }
}

/// Bounded, ignore-aware polling fallback used only if OS-native watching fails.
/// Compares metadata (mtime + size) without reading file contents and stops promptly via Condvar.
pub struct BoundedPollHandle {
    stop_signal: Arc<(Mutex<bool>, Condvar)>,
    join_handle: Option<JoinHandle<()>>,
}

impl BoundedPollHandle {
    pub fn stop(&mut self) {
        let (lock, cvar) = &*self.stop_signal;
        if let Ok(mut stopped) = lock.lock() {
            *stopped = true;
            cvar.notify_all();
        }
        if let Some(handle) = self.join_handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for BoundedPollHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct PollEntryMeta {
    is_dir: bool,
    size: u64,
    modified_ns: u128,
    content_fingerprint: u64,
}

const MAX_BOUNDED_POLL_ENTRIES: usize = 100_000;
const MAX_POLL_HASHED_FILE_BYTES: u64 = 2 * 1024 * 1024;

/// Fast, zero-dependency 64-bit FNV-1a content fingerprint used by the bounded
/// polling fallback so same-size edits with preserved mtimes are never missed.
fn fingerprint_file_contents(path: &Path, size: u64) -> u64 {
    if size > MAX_POLL_HASHED_FILE_BYTES {
        return size;
    }
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(_) => return 0,
    };
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in bytes {
        hash ^= byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn collect_bounded_poll_snapshot(
    root: &Path,
    ignore_state: &Mutex<IgnoreState>,
) -> (HashMap<String, PollEntryMeta>, bool) {
    let mut entries = HashMap::new();
    let max_depth = ignore_state
        .lock()
        .map(|ig| ig.max_depth())
        .unwrap_or(24);
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
    let mut truncated = false;

    while let Some((dir, depth)) = stack.pop() {
        if depth > max_depth {
            continue;
        }
        let read = match fs::read_dir(&dir) {
            Ok(r) => r,
            Err(_) => continue,
        };
        for item in read.flatten() {
            let path = item.path();
            let rel = match path.strip_prefix(root) {
                Ok(r) => to_posix_path(r),
                Err(_) => continue,
            };
            if rel.is_empty() {
                continue;
            }
            let meta = match fs::symlink_metadata(&path) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            let is_dir = meta.is_dir();
            let ignored = ignore_state
                .lock()
                .map(|ig| ig.is_ignored(&rel, is_dir))
                .unwrap_or(false);
            if ignored {
                continue;
            }
            if entries.len() >= MAX_BOUNDED_POLL_ENTRIES {
                truncated = true;
                break;
            }
            let modified_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let file_size = if is_dir { 0 } else { meta.len() };
            let content_fingerprint = if is_dir {
                0
            } else {
                fingerprint_file_contents(&path, file_size)
            };
            entries.insert(
                rel,
                PollEntryMeta {
                    is_dir,
                    size: file_size,
                    modified_ns,
                    content_fingerprint,
                },
            );
            if is_dir {
                stack.push((path, depth + 1));
            }
        }
        if truncated {
            break;
        }
    }

    (entries, truncated)
}

pub fn spawn_bounded_poll_watcher<F>(
    inner: Arc<InnerWatcher>,
    interval: Duration,
    on_event: F,
) -> BoundedPollHandle
where
    F: Fn(WatchEvent) + Send + 'static,
{
    let stop_signal = Arc::new((Mutex::new(false), Condvar::new()));
    let signal_clone = Arc::clone(&stop_signal);
    let root = inner.root_path.clone();

    // Capture initial baseline synchronously (already ignore-pruned, bounded).
    let (mut prev, initial_truncated) = collect_bounded_poll_snapshot(&root, &inner.ignore_state);
    if initial_truncated {
        inner.rescan_needed.store(true, Ordering::SeqCst);
        on_event(WatchEvent {
            kind: "rescan".to_string(),
            path: String::new(),
            old_path: None,
            is_dir: false,
            message: Some(
                "Bounded poll watcher initial snapshot hit entry limit; coverage is incomplete."
                    .to_string(),
            ),
        });
    }

    let join_handle = std::thread::Builder::new()
        .name("codetraxis-bounded-poll".to_string())
        .spawn(move || {
            let (lock, cvar) = &*signal_clone;
            loop {
                {
                    let guard = match lock.lock() {
                        Ok(g) => g,
                        Err(_) => break,
                    };
                    if *guard || !inner.is_active() {
                        break;
                    }
                    let (guard, _) = match cvar.wait_timeout(guard, interval) {
                        Ok(res) => res,
                        Err(_) => break,
                    };
                    if *guard || !inner.is_active() {
                        break;
                    }
                }

                let (curr, truncated) = collect_bounded_poll_snapshot(&root, &inner.ignore_state);
                if !inner.is_active() {
                    break;
                }
                if truncated {
                    inner.rescan_needed.store(true, Ordering::SeqCst);
                    on_event(WatchEvent {
                        kind: "rescan".to_string(),
                        path: String::new(),
                        old_path: None,
                        is_dir: false,
                        message: Some(
                            "Bounded poll watcher entry limit reached; triggering rescan."
                                .to_string(),
                        ),
                    });
                    prev = curr;
                    continue;
                }

                // Detect additions and modifications
                for (rel, meta) in &curr {
                    match prev.get(rel) {
                        None => {
                            if rel == ".gitignore" || rel.ends_with("/.gitignore") {
                                if let Ok(mut ig) = inner.ignore_state.lock() {
                                    ig.reload_gitignore();
                                }
                            }
                            on_event(WatchEvent {
                                kind: if meta.is_dir { "addDir" } else { "add" }.to_string(),
                                path: rel.clone(),
                                old_path: None,
                                is_dir: meta.is_dir,
                                message: None,
                            });
                        }
                        Some(old_meta) => {
                            if !meta.is_dir
                                && (old_meta.size != meta.size
                                    || old_meta.modified_ns != meta.modified_ns
                                    || old_meta.content_fingerprint != meta.content_fingerprint)
                            {
                                if rel == ".gitignore" || rel.ends_with("/.gitignore") {
                                    if let Ok(mut ig) = inner.ignore_state.lock() {
                                        ig.reload_gitignore();
                                    }
                                }
                                on_event(WatchEvent {
                                    kind: "change".to_string(),
                                    path: rel.clone(),
                                    old_path: None,
                                    is_dir: false,
                                    message: None,
                                });
                            }
                        }
                    }
                }

                // Detect deletions
                for (rel, old_meta) in &prev {
                    if !curr.contains_key(rel) {
                        if rel == ".gitignore" || rel.ends_with("/.gitignore") {
                            if let Ok(mut ig) = inner.ignore_state.lock() {
                                ig.reload_gitignore();
                            }
                        }
                        on_event(WatchEvent {
                            kind: if old_meta.is_dir {
                                "unlinkDir"
                            } else {
                                "unlink"
                            }
                            .to_string(),
                            path: rel.clone(),
                            old_path: None,
                            is_dir: old_meta.is_dir,
                            message: None,
                        });
                    }
                }

                prev = curr;
            }
        })
        .ok();

    BoundedPollHandle {
        stop_signal,
        join_handle,
    }
}

pub enum WatcherBackend {
    Native(RecommendedWatcher),
    BoundedPoll(BoundedPollHandle),
}

pub struct InnerWatcher {
    pub root_path: PathBuf,
    pub is_active: AtomicBool,
    pub rescan_needed: AtomicBool,
    pub ignore_state: Mutex<IgnoreState>,
    pub watcher: Mutex<Option<WatcherBackend>>,
}

impl InnerWatcher {
    pub fn new(root_path: PathBuf, ignore_state: IgnoreState) -> Self {
        Self {
            root_path,
            is_active: AtomicBool::new(true),
            rescan_needed: AtomicBool::new(false),
            ignore_state: Mutex::new(ignore_state),
            watcher: Mutex::new(None),
        }
    }

    /// Registers a newly created non-ignored directory on platforms using non-recursive
    /// per-directory watches (Linux inotify). No-op on macOS FSEvents and Windows.
    #[cfg(target_os = "linux")]
    pub fn watch_new_directory(&self, dir_path: &Path) {
        if !self.is_active() {
            return;
        }
        let max_depth = self
            .ignore_state
            .lock()
            .map(|ig| ig.max_depth())
            .unwrap_or(24);
        let mut dirs_to_watch = Vec::new();
        let mut stack = vec![dir_path.to_path_buf()];
        while let Some(curr) = stack.pop() {
            let rel = match curr.strip_prefix(&self.root_path) {
                Ok(r) => to_posix_path(r),
                Err(_) => continue,
            };
            let depth = rel.split('/').filter(|s| !s.is_empty()).count();
            if depth > max_depth {
                continue;
            }
            if !rel.is_empty() {
                let ignored = self
                    .ignore_state
                    .lock()
                    .map(|ig| ig.is_ignored(&rel, true))
                    .unwrap_or(false);
                if ignored {
                    continue;
                }
            }
            dirs_to_watch.push(curr.clone());
            if let Ok(entries) = fs::read_dir(&curr) {
                for entry in entries.flatten() {
                    if entry.file_type().is_ok_and(|t| t.is_dir()) {
                        stack.push(entry.path());
                    }
                }
            }
        }
        if let Ok(mut lock) = self.watcher.lock() {
            if let Some(WatcherBackend::Native(ref mut w)) = *lock {
                for d in dirs_to_watch {
                    if let Err(err) = w.watch(&d, RecursiveMode::NonRecursive) {
                        let msg = err.to_string().to_lowercase();
                        if matches!(err.kind, notify::ErrorKind::MaxFilesWatch)
                            || msg.contains("enospc")
                            || msg.contains("no space left")
                            || msg.contains("max_user_watches")
                        {
                            self.rescan_needed.store(true, Ordering::SeqCst);
                            break;
                        }
                    }
                }
            }
        }
    }

    #[cfg(not(target_os = "linux"))]
    pub fn watch_new_directory(&self, _dir_path: &Path) {}

    pub fn stop(&self) {
        self.is_active.store(false, Ordering::SeqCst);
        // Take the backend out of the mutex before stopping/dropping so we never hold
        // the lock across OS unwatch or thread join.
        let taken = match self.watcher.lock() {
            Ok(mut lock) => lock.take(),
            Err(poisoned) => poisoned.into_inner().take(),
        };
        if let Some(backend) = taken {
            match backend {
                WatcherBackend::Native(mut w) => {
                    let _ = w.unwatch(&self.root_path);
                    drop(w);
                }
                WatcherBackend::BoundedPoll(mut poll) => {
                    poll.stop();
                }
            }
        }
    }

    pub fn is_active(&self) -> bool {
        self.is_active.load(Ordering::SeqCst)
    }

    pub fn is_rescan_needed(&self) -> bool {
        self.rescan_needed.load(Ordering::SeqCst)
    }

    pub fn clear_rescan_flag(&self) {
        self.rescan_needed.store(false, Ordering::SeqCst);
    }

    pub fn process_event(&self, event_res: notify::Result<Event>) -> Vec<WatchEvent> {
        if !self.is_active() {
            return Vec::new();
        }

        let event = match event_res {
            Ok(e) => e,
            Err(err) => {
                let err_str = err.to_string().to_lowercase();
                if err_str.contains("no such file or directory") || err_str.contains("os error 2") {
                    return Vec::new();
                }
                let is_overflow_or_limit = matches!(err.kind, notify::ErrorKind::MaxFilesWatch)
                    || err_str.contains("overflow")
                    || err_str.contains("enospc")
                    || err_str.contains("no space left")
                    || err_str.contains("max_user_watches");

                if is_overflow_or_limit {
                    self.rescan_needed.store(true, Ordering::SeqCst);
                    return vec![WatchEvent {
                        kind: "rescan".to_string(),
                        path: String::new(),
                        old_path: None,
                        is_dir: false,
                        message: Some(format!(
                            "Watcher queue overflow or Linux inotify limit reached: {}. Triggering rescan.",
                            err
                        )),
                    }];
                }

                return vec![WatchEvent {
                    kind: "error".to_string(),
                    path: String::new(),
                    old_path: None,
                    is_dir: false,
                    message: Some(err.to_string()),
                }];
            }
        };

        // Handle OS-level rescan / event-drop flags (e.g., macOS FSEvents MustScanSubDirs)
        if event.need_rescan() {
            self.rescan_needed.store(true, Ordering::SeqCst);
            return vec![WatchEvent {
                kind: "rescan".to_string(),
                path: String::new(),
                old_path: None,
                is_dir: false,
                message: Some(
                    "OS watcher reported dropped or coalesced events; triggering rescan."
                        .to_string(),
                ),
            }];
        }

        // Ignore access events
        if event.kind.is_access() {
            return Vec::new();
        }

        if matches!(
            event.kind,
            EventKind::Modify(ModifyKind::Name(RenameMode::Both))
        ) && event.paths.len() == 2
        {
            let old_path = &event.paths[0];
            let new_path = &event.paths[1];
            if let (Ok(old_rel), Ok(new_rel)) = (
                old_path.strip_prefix(&self.root_path),
                new_path.strip_prefix(&self.root_path),
            ) {
                let old_rel = to_posix_path(old_rel);
                let new_rel = to_posix_path(new_rel);
                if !old_rel.is_empty() && !new_rel.is_empty() {
                    let is_dir = fs::symlink_metadata(new_path)
                        .map(|m| m.is_dir())
                        .unwrap_or(false);
                    if new_rel == ".gitignore"
                        || new_rel.ends_with("/.gitignore")
                        || old_rel == ".gitignore"
                        || old_rel.ends_with("/.gitignore")
                    {
                        if let Ok(mut ig_lock) = self.ignore_state.lock() {
                            ig_lock.reload_gitignore();
                        }
                    }
                    let (old_ignored, new_ignored) = self
                        .ignore_state
                        .lock()
                        .map(|ig| {
                            (
                                ig.is_ignored(&old_rel, is_dir),
                                ig.is_ignored(&new_rel, is_dir),
                            )
                        })
                        .unwrap_or((false, false));

                    if !old_ignored && !new_ignored {
                        if is_dir {
                            self.watch_new_directory(new_path);
                        }
                        return vec![WatchEvent {
                            kind: "rename".to_string(),
                            path: new_rel,
                            old_path: Some(old_rel),
                            is_dir,
                            message: None,
                        }];
                    } else if old_ignored && !new_ignored {
                        // Atomic editor save from an ignored temp file onto a tracked target
                        if is_dir {
                            self.watch_new_directory(new_path);
                        }
                        return vec![WatchEvent {
                            kind: if is_dir { "addDir" } else { "change" }.to_string(),
                            path: new_rel,
                            old_path: None,
                            is_dir,
                            message: None,
                        }];
                    } else if !old_ignored && new_ignored {
                        return vec![WatchEvent {
                            kind: if is_dir { "unlinkDir" } else { "unlink" }.to_string(),
                            path: old_rel,
                            old_path: None,
                            is_dir,
                            message: None,
                        }];
                    } else {
                        return Vec::new();
                    }
                }
            }
        }

        let mut results = Vec::new();

        for path in event.paths {
            let rel_path = match path.strip_prefix(&self.root_path) {
                Ok(p) => p,
                Err(_) => continue,
            };

            let rel_str = to_posix_path(rel_path);
            if rel_str.is_empty() {
                continue;
            }

            let meta = fs::symlink_metadata(&path).ok();
            let exists = meta.is_some();

            // Determine if directory
            let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false)
                || matches!(
                    event.kind,
                    EventKind::Create(CreateKind::Folder) | EventKind::Remove(RemoveKind::Folder)
                );

            // Handle .gitignore creation / modification / deletion
            if rel_str == ".gitignore" || rel_str.ends_with("/.gitignore") {
                if let Ok(mut ig_lock) = self.ignore_state.lock() {
                    ig_lock.reload_gitignore();
                }
            } else {
                let is_ignored = self
                    .ignore_state
                    .lock()
                    .map(|ig| ig.is_ignored(&rel_str, is_dir))
                    .unwrap_or(false);

                if is_ignored {
                    continue;
                }
            }

            // Normalize kind to CodeTraxis event strings:
            // "add", "addDir", "unlink", "unlinkDir", "change", "rename"
            let kind_str = match event.kind {
                EventKind::Create(CreateKind::Folder) => "addDir",
                EventKind::Create(_) => {
                    if is_dir {
                        "addDir"
                    } else {
                        "add"
                    }
                }
                EventKind::Remove(RemoveKind::Folder) => "unlinkDir",
                EventKind::Remove(_) => {
                    if is_dir {
                        "unlinkDir"
                    } else {
                        "unlink"
                    }
                }
                EventKind::Modify(ModifyKind::Name(RenameMode::Both))
                | EventKind::Modify(ModifyKind::Name(RenameMode::From))
                | EventKind::Modify(ModifyKind::Name(RenameMode::To))
                | EventKind::Modify(ModifyKind::Name(RenameMode::Any)) => {
                    if !exists {
                        if is_dir {
                            "unlinkDir"
                        } else {
                            "unlink"
                        }
                    } else {
                        "rename"
                    }
                }
                EventKind::Modify(_) => {
                    if !exists {
                        if is_dir {
                            "unlinkDir"
                        } else {
                            "unlink"
                        }
                    } else {
                        "change"
                    }
                }
                _ => {
                    if exists {
                        if is_dir {
                            "addDir"
                        } else {
                            "change"
                        }
                    } else if is_dir {
                        "unlinkDir"
                    } else {
                        "unlink"
                    }
                }
            };

            if is_dir && exists && (kind_str == "addDir" || kind_str == "rename") {
                self.watch_new_directory(&path);
            }

            results.push(WatchEvent {
                kind: kind_str.to_string(),
                path: rel_str,
                old_path: None,
                is_dir,
                message: None,
            });
        }

        results
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    struct TestDir {
        path: PathBuf,
    }

    impl TestDir {
        fn new(prefix: &str) -> Self {
            let unique = format!(
                "codetraxis_watcher_test_{}_{}",
                prefix,
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            );
            let path = std::env::temp_dir().join(unique);
            fs::create_dir_all(&path).unwrap();
            TestDir { path }
        }

        fn write_file(&self, relative: &str, content: &str) {
            let full = self.path.join(relative);
            if let Some(parent) = full.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(full, content).unwrap();
        }

        fn delete_file(&self, relative: &str) {
            let full = self.path.join(relative);
            let _ = fs::remove_file(full);
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn test_ignore_state_builtins() {
        let td = TestDir::new("builtins");
        let opts = WatchOptions::default();
        let state = IgnoreState::new(&td.path, &opts).unwrap();

        // Built-ins: node_modules, .git, .DS_Store, socket files
        assert!(state.is_ignored("node_modules/pkg/index.js", false));
        assert!(state.is_ignored(".git/HEAD", false));
        assert!(state.is_ignored(".DS_Store", false));
        assert!(state.is_ignored("sub/.DS_Store", false));
        assert!(state.is_ignored("server.sock", false));
        assert!(state.is_ignored("sub/ipc.socket", false));
        assert!(state.is_ignored(".codetraxis/offline/runtime/internal.js", false));
        assert!(state.is_ignored(".codetraxis/snapshots/g-test/index.sqlite", false));
        assert!(state.is_ignored(".agents/skills/codetraxis/SKILL.md", false));

        // Normal files should not be ignored
        assert!(!state.is_ignored("src/index.ts", false));
        assert!(!state.is_ignored("README.md", false));
        assert!(!state.is_ignored(".codetraxis/user-note.md", false));
        assert!(!state.is_ignored(".agents/skills/custom/SKILL.md", false));

        // .gitignore itself must NEVER be ignored
        assert!(!state.is_ignored(".gitignore", false));
        assert!(!state.is_ignored("packages/sub/.gitignore", false));
    }

    #[test]
    fn test_ignore_state_custom_excludes() {
        let td = TestDir::new("custom_ex");
        let opts = WatchOptions {
            exclude: Some(vec!["dist".into(), "coverage".into(), "*.log".into()]),
            ..Default::default()
        };
        let state = IgnoreState::new(&td.path, &opts).unwrap();

        assert!(state.is_ignored("dist/bundle.js", false));
        assert!(state.is_ignored("dist/bundle.js.map", false));
        assert!(state.is_ignored("coverage/lcov.info", false));
        assert!(state.is_ignored("app.log", false));
        assert!(state.is_ignored("logs/error.log", false));

        assert!(!state.is_ignored("src/app.ts", false));
    }

    #[test]
    fn test_ignore_state_gitignore_patterns() {
        let td = TestDir::new("gitignore_pats");
        td.write_file(".gitignore", "*.tmp\nbuild/\n!keep.tmp\n");

        let opts = WatchOptions::default();
        let state = IgnoreState::new(&td.path, &opts).unwrap();

        assert!(state.is_ignored("scratch.tmp", false));
        assert!(state.is_ignored("build/app.js", false));
        assert!(state.is_ignored("build", true));

        // Negation pattern !keep.tmp
        assert!(!state.is_ignored("keep.tmp", false));
        assert!(!state.is_ignored("src/app.ts", false));
    }

    #[test]
    fn test_ignore_state_dynamic_reload() {
        let td = TestDir::new("dynamic_reload");
        td.write_file(".gitignore", "initial.txt\n");

        let opts = WatchOptions::default();
        let mut state = IgnoreState::new(&td.path, &opts).unwrap();

        assert!(state.is_ignored("initial.txt", false));
        assert!(!state.is_ignored("secondary.txt", false));

        // Update .gitignore to also ignore secondary.txt
        td.write_file(".gitignore", "initial.txt\nsecondary.txt\n");
        state.reload_gitignore();

        assert!(state.is_ignored("initial.txt", false));
        assert!(state.is_ignored("secondary.txt", false));

        // Delete .gitignore
        td.delete_file(".gitignore");
        state.reload_gitignore();

        assert!(!state.is_ignored("initial.txt", false));
        assert!(!state.is_ignored("secondary.txt", false));
    }

    #[test]
    fn test_inner_watcher_lifecycle_and_process_event() {
        let td = TestDir::new("inner_watcher");
        td.write_file(".gitignore", "*.log\n");

        let opts = WatchOptions::default();
        let state = IgnoreState::new(&td.path, &opts).unwrap();
        let inner = InnerWatcher::new(td.path.clone(), state);

        assert!(inner.is_active());

        // Process create file event
        let file_path = td.path.join("src/index.ts");
        td.write_file("src/index.ts", "export const value = 1;");
        let event = Event {
            kind: EventKind::Create(CreateKind::File),
            paths: vec![file_path.clone()],
            attrs: Default::default(),
        };

        let res = inner.process_event(Ok(event));
        assert_eq!(res.len(), 1);
        assert_eq!(res[0].kind, "add");
        assert_eq!(res[0].path, "src/index.ts");
        assert!(!res[0].is_dir);

        // Ignored file should produce no events
        let log_path = td.path.join("debug.log");
        let log_event = Event {
            kind: EventKind::Create(CreateKind::File),
            paths: vec![log_path],
            attrs: Default::default(),
        };
        let log_res = inner.process_event(Ok(log_event));
        assert!(log_res.is_empty());

        let renamed_path = td.path.join("src/renamed.ts");
        fs::rename(&file_path, &renamed_path).unwrap();
        let rename_res = inner.process_event(Ok(Event {
            kind: EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
            paths: vec![file_path.clone(), renamed_path],
            attrs: Default::default(),
        }));
        assert_eq!(rename_res.len(), 1);
        assert_eq!(rename_res[0].kind, "rename");
        assert_eq!(rename_res[0].old_path.as_deref(), Some("src/index.ts"));
        assert_eq!(rename_res[0].path, "src/renamed.ts");

        // Stop watcher
        inner.stop();
        assert!(!inner.is_active());

        // Inactive watcher should produce no events
        let stopped_res = inner.process_event(Ok(Event {
            kind: EventKind::Modify(ModifyKind::Any),
            paths: vec![file_path],
            attrs: Default::default(),
        }));
        assert!(stopped_res.is_empty());
    }

    #[test]
    fn test_ignore_state_deep_nested_gitignore() {
        let td = TestDir::new("deep_nested_gi");
        // Create an 8-level deep directory hierarchy
        let deep_dir = "a/b/c/d/e/f/g";
        td.write_file(&format!("{}/.gitignore", deep_dir), "*.deepsecret\n");
        td.write_file(&format!("{}/secret.deepsecret", deep_dir), "hidden");
        td.write_file(&format!("{}/normal.ts", deep_dir), "visible");

        let opts = WatchOptions {
            max_depth: Some(20),
            ..Default::default()
        };
        let state = IgnoreState::new(&td.path, &opts).unwrap();

        // Level 7 nested .gitignore rule MUST be respected
        assert!(state.is_ignored(&format!("{}/secret.deepsecret", deep_dir), false));
        assert!(!state.is_ignored(&format!("{}/normal.ts", deep_dir), false));
    }

    #[test]
    fn test_inner_watcher_overflow_triggers_rescan() {
        let td = TestDir::new("overflow_test");
        let opts = WatchOptions::default();
        let state = IgnoreState::new(&td.path, &opts).unwrap();
        let inner = InnerWatcher::new(td.path.clone(), state);

        assert!(!inner.is_rescan_needed());

        // Simulate notify returning MaxFilesWatch error
        let notify_err = notify::Error::generic("OS watch limit reached: no space left on device");
        let events = inner.process_event(Err(notify_err));

        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, "rescan");
        assert!(inner.is_rescan_needed());

        inner.clear_rescan_flag();
        assert!(!inner.is_rescan_needed());
    }

    #[test]
    fn test_inner_watcher_rescan_flag_event_triggers_rescan() {
        let td = TestDir::new("rescan_flag");
        let opts = WatchOptions::default();
        let state = IgnoreState::new(&td.path, &opts).unwrap();
        let inner = InnerWatcher::new(td.path.clone(), state);

        let mut ev = Event::new(EventKind::Other);
        ev = ev.set_flag(notify::event::Flag::Rescan);
        let events = inner.process_event(Ok(ev));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, "rescan");
        assert!(inner.is_rescan_needed());
    }

    #[test]
    fn test_atomic_save_from_ignored_temp_file() {
        let td = TestDir::new("atomic_save");
        td.write_file(".gitignore", "*.tmp\n");
        let target = td.path.join("src/app.ts");
        td.write_file("src/app.ts", "export const v = 2;");
        let tmp = td.path.join("src/.app.ts.tmp");

        let opts = WatchOptions::default();
        let state = IgnoreState::new(&td.path, &opts).unwrap();
        let inner = InnerWatcher::new(td.path.clone(), state);

        let res = inner.process_event(Ok(Event {
            kind: EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
            paths: vec![tmp, target],
            attrs: Default::default(),
        }));
        assert_eq!(res.len(), 1);
        assert_eq!(res[0].kind, "change");
        assert_eq!(res[0].path, "src/app.ts");
        assert!(res[0].old_path.is_none());
    }

    #[test]
    fn test_bounded_poll_watcher_detects_changes_and_stops_fast() {
        let td = TestDir::new("bounded_poll");
        td.write_file(".gitignore", "ignored_dir/\n");
        td.write_file("ignored_dir/huge.txt", "ignored");

        let opts = WatchOptions::default();
        let state = IgnoreState::new(&td.path, &opts).unwrap();
        let inner = Arc::new(InnerWatcher::new(td.path.clone(), state));
        let received = Arc::new(Mutex::new(Vec::<WatchEvent>::new()));
        let rx_clone = Arc::clone(&received);

        let mut handle = spawn_bounded_poll_watcher(
            Arc::clone(&inner),
            Duration::from_millis(40),
            move |ev| {
                rx_clone.lock().unwrap().push(ev);
            },
        );

        td.write_file("tracked.ts", "export const a = 1;");
        td.write_file("ignored_dir/more.txt", "still ignored");
        std::thread::sleep(Duration::from_millis(140));

        let stop_start = std::time::Instant::now();
        inner.is_active.store(false, Ordering::SeqCst);
        handle.stop();
        assert!(stop_start.elapsed() < Duration::from_millis(250));

        let evs = received.lock().unwrap();
        assert!(evs.iter().any(|e| e.kind == "add" && e.path == "tracked.ts"));
        assert!(!evs.iter().any(|e| e.path.starts_with("ignored_dir")));
    }

    #[test]
    fn test_bounded_poll_watcher_detects_same_size_same_mtime_change() {
        let td = TestDir::new("bounded_poll_same_mtime");
        let file_path = td.path.join("same.ts");
        td.write_file("same.ts", "export const v = 1;");
        let orig_mtime = fs::metadata(&file_path).unwrap().modified().unwrap();

        let opts = WatchOptions::default();
        let state = IgnoreState::new(&td.path, &opts).unwrap();
        let inner = Arc::new(InnerWatcher::new(td.path.clone(), state));
        let received = Arc::new(Mutex::new(Vec::<WatchEvent>::new()));
        let rx_clone = Arc::clone(&received);

        let mut handle = spawn_bounded_poll_watcher(
            Arc::clone(&inner),
            Duration::from_millis(40),
            move |ev| {
                rx_clone.lock().unwrap().push(ev);
            },
        );

        // Overwrite with identical byte length and restore the exact original mtime
        fs::write(&file_path, "export const v = 2;").unwrap();
        let file = fs::File::options().write(true).open(&file_path).unwrap();
        file.set_modified(orig_mtime).unwrap();
        drop(file);

        std::thread::sleep(Duration::from_millis(160));
        inner.is_active.store(false, Ordering::SeqCst);
        handle.stop();

        let evs = received.lock().unwrap();
        assert!(
            evs.iter().any(|e| e.kind == "change" && e.path == "same.ts"),
            "Expected bounded poll fallback to detect same-size same-mtime edit, got: {:?}",
            *evs
        );
    }
}
