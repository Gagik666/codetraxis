use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use globset::{Glob, GlobSet, GlobSetBuilder};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use notify::event::{CreateKind, ModifyKind, RemoveKind, RenameMode};
use notify::{Event, EventKind, RecommendedWatcher, Watcher};

use super::config::WatchOptions;
use super::error::WatcherError;
use super::event::WatchEvent;

const DEFAULT_EXCLUDED_DIRS: &[&str] = &["node_modules", ".git"];
const DEFAULT_EXCLUDED_FILES: &[&str] = &[".DS_Store"];
const DEFAULT_EXCLUDED_PATTERNS: &[&str] = &["**/*.sock", "**/*.socket", "**/com.apple.launchd.*"];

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

        let gitignore = Self::build_gitignore(root_path, respect_gitignore, max_depth);

        Ok(Self {
            root_path: root_path.to_path_buf(),
            respect_gitignore,
            glob_set,
            custom_exclude_dirs,
            gitignore,
            max_depth,
        })
    }

    fn build_gitignore(root_path: &Path, respect_gitignore: bool, max_depth: usize) -> Gitignore {
        if !respect_gitignore {
            return Gitignore::empty();
        }

        let mut builder = GitignoreBuilder::new(root_path);
        let root_ignore = root_path.join(".gitignore");
        if root_ignore.is_file() {
            let _ = builder.add(&root_ignore);
        }

        // Recursively find nested .gitignore files up to max_depth (default: 24)
        Self::find_nested_gitignores(root_path, &mut builder, 0, max_depth);

        builder.build().unwrap_or_else(|_| Gitignore::empty())
    }

    fn find_nested_gitignores(
        dir: &Path,
        builder: &mut GitignoreBuilder,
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

            if DEFAULT_EXCLUDED_DIRS.contains(&name_str.as_ref()) {
                continue;
            }

            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                let sub_ignore = path.join(".gitignore");
                if sub_ignore.is_file() {
                    let _ = builder.add(&sub_ignore);
                }
                Self::find_nested_gitignores(&path, builder, depth + 1, max_depth);
            }
        }
    }

    pub fn reload_gitignore(&mut self) {
        self.gitignore =
            Self::build_gitignore(&self.root_path, self.respect_gitignore, self.max_depth);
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

pub struct InnerWatcher {
    pub root_path: PathBuf,
    pub is_active: AtomicBool,
    pub rescan_needed: AtomicBool,
    pub ignore_state: Mutex<IgnoreState>,
    pub watcher: Mutex<Option<RecommendedWatcher>>,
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

    pub fn stop(&self) {
        self.is_active.store(false, Ordering::SeqCst);
        let mut lock = self.watcher.lock().unwrap();
        if let Some(mut w) = lock.take() {
            let _ = w.unwatch(&self.root_path);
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
                    is_dir: false,
                    message: Some(err.to_string()),
                }];
            }
        };

        // Ignore access events
        if event.kind.is_access() {
            return Vec::new();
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

            // Determine if directory
            let is_dir = path.is_dir()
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
                | EventKind::Modify(ModifyKind::Name(RenameMode::Any)) => "rename",
                EventKind::Modify(_) => "change",
                _ => {
                    if path.exists() {
                        if is_dir {
                            "addDir"
                        } else {
                            "change"
                        }
                    } else {
                        "unlink"
                    }
                }
            };

            results.push(WatchEvent {
                kind: kind_str.to_string(),
                path: rel_str,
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

        // Normal files should not be ignored
        assert!(!state.is_ignored("src/index.ts", false));
        assert!(!state.is_ignored("README.md", false));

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
}
