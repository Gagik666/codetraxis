use std::collections::{HashMap, HashSet};
use std::fs;
use std::fs::File;
use std::path::Path;
use std::time::Instant;

use globset::{Glob, GlobSet, GlobSetBuilder};
use ignore::WalkBuilder;

use super::config::ScanOptions;
use super::entry::{ScanEntry, ScanIssue, ScanNode, ScanResult};
use super::error::ScannerError;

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
];

struct RawNode {
    name: String,
    path: String,
    is_dir: bool,
    size: Option<i64>,
    modified_ms: Option<f64>,
    content_hash: Option<String>,
}

fn build_glob_set(patterns: &[String]) -> Result<GlobSet, ScannerError> {
    let mut builder = GlobSetBuilder::new();
    for p in patterns {
        let glob = Glob::new(p).map_err(|e| ScannerError::Pattern(format!("{}: {}", p, e)))?;
        builder.add(glob);
    }
    builder
        .build()
        .map_err(|e| ScannerError::Pattern(e.to_string()))
}

fn to_posix_path(path: &Path) -> String {
    let s = path.to_string_lossy();
    if s.contains('\\') {
        s.replace('\\', "/")
    } else {
        s.into_owned()
    }
}

fn scan_error_path(error: &ignore::Error) -> Option<&Path> {
    match error {
        ignore::Error::WithPath { path, .. } => Some(path.as_path()),
        ignore::Error::WithLineNumber { err, .. } | ignore::Error::WithDepth { err, .. } => {
            scan_error_path(err)
        }
        ignore::Error::Partial(errors) => errors.iter().find_map(scan_error_path),
        ignore::Error::Loop { child, .. } => Some(child.as_path()),
        _ => None,
    }
}

#[cfg(unix)]
fn metadata_snapshot_matches(before: &fs::Metadata, after: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    before.len() == after.len()
        && before.modified().ok() == after.modified().ok()
        && before.ctime() == after.ctime()
        && before.ctime_nsec() == after.ctime_nsec()
}
#[cfg(not(unix))]
fn metadata_snapshot_matches(before: &fs::Metadata, after: &fs::Metadata) -> bool {
    before.len() == after.len() && before.modified().ok() == after.modified().ok()
}

#[cfg(unix)]
fn metadata_identity_matches(left: &fs::Metadata, right: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    left.dev() == right.dev() && left.ino() == right.ino()
}

#[cfg(not(unix))]
fn metadata_identity_matches(left: &fs::Metadata, right: &fs::Metadata) -> bool {
    metadata_snapshot_matches(left, right)
}

pub fn scan_project_internal(
    root_path_str: &str,
    options: Option<ScanOptions>,
) -> Result<ScanResult, ScannerError> {
    scan_dir_internal(root_path_str, None, options)
}

pub fn scan_subtree_internal(
    root_path_str: &str,
    sub_path_str: &str,
    options: Option<ScanOptions>,
) -> Result<ScanResult, ScannerError> {
    scan_dir_internal(root_path_str, Some(sub_path_str), options)
}

fn is_safe_relative_input(rel: &str) -> bool {
    if rel.contains('\0') || rel.contains('\\') {
        return false;
    }
    for seg in rel.split('/') {
        if seg == ".." || seg == "." {
            return false;
        }
    }
    true
}

pub fn get_entry_metadata_internal(
    root_path_str: &str,
    rel_path_str: &str,
) -> Result<Option<ScanNode>, ScannerError> {
    let root_path = Path::new(root_path_str);
    if !root_path.exists() {
        return Err(ScannerError::PathNotFound(root_path_str.to_string()));
    }
    let canonical_root = fs::canonicalize(root_path).unwrap_or_else(|_| root_path.to_path_buf());
    let clean_rel = rel_path_str.trim().trim_matches('/');
    if clean_rel.is_empty() || !is_safe_relative_input(clean_rel) {
        return Ok(None);
    }
    let target_path = canonical_root.join(clean_rel);

    let sym_meta = match fs::symlink_metadata(&target_path) {
        Ok(m) => m,
        Err(_) => return Ok(None),
    };

    // Guard against symlink or lexical traversal outside the canonical project root.
    if sym_meta.file_type().is_symlink() {
        match fs::canonicalize(&target_path) {
            Ok(resolved) if resolved.starts_with(&canonical_root) => {}
            _ => return Ok(None),
        }
    } else if let Ok(Some(p)) = target_path.parent().map(fs::canonicalize).transpose() {
        if !p.starts_with(&canonical_root) {
            return Ok(None);
        }
    }

    let file_name = match target_path.file_name() {
        Some(n) => n.to_string_lossy().into_owned(),
        None => return Ok(None),
    };

    for &excluded in DEFAULT_EXCLUDED_DIRS {
        if file_name == excluded {
            return Ok(None);
        }
    }
    for &excluded in DEFAULT_EXCLUDED_FILES {
        if file_name == excluded {
            return Ok(None);
        }
    }

    let meta = match fs::metadata(&target_path) {
        Ok(m) => m,
        Err(_) => sym_meta,
    };

    let is_dir = meta.is_dir();
    let size = if is_dir {
        None
    } else {
        Some(meta.len() as i64)
    };
    let modified_ms = meta.modified().ok().and_then(|t| {
        t.duration_since(std::time::UNIX_EPOCH)
            .ok()
            .map(|d| d.as_secs_f64() * 1000.0)
    });

    let gitignore_path = canonical_root.join(".gitignore");
    if gitignore_path.is_file() {
        let mut gi_builder = ignore::gitignore::GitignoreBuilder::new(&canonical_root);
        gi_builder.add(gitignore_path);
        if let Ok(gi) = gi_builder.build() {
            if gi
                .matched_path_or_any_parents(&target_path, is_dir)
                .is_ignore()
            {
                return Ok(None);
            }
        }
    }

    let posix_path = clean_rel.replace('\\', "/");

    Ok(Some(ScanNode {
        name: file_name,
        path: posix_path,
        r#type: if is_dir {
            "folder".to_string()
        } else {
            "file".to_string()
        },
        size,
        modified_ms,
        content_hash: None,
        children: None,
    }))
}

pub fn scan_dir_internal(
    root_path_str: &str,
    sub_path_opt: Option<&str>,
    options: Option<ScanOptions>,
) -> Result<ScanResult, ScannerError> {
    let start_time = Instant::now();
    let opts = options.unwrap_or_default();

    let root_path = Path::new(root_path_str);
    if !root_path.exists() {
        return Err(ScannerError::PathNotFound(root_path_str.to_string()));
    }
    if !root_path.is_dir() {
        return Err(ScannerError::NotADirectory(root_path_str.to_string()));
    }

    let canonical_root = fs::canonicalize(root_path).unwrap_or_else(|_| root_path.to_path_buf());

    let target_dir = match sub_path_opt {
        Some(sub) if !sub.trim().is_empty() => {
            let clean_sub = sub.trim().trim_matches('/');
            if !is_safe_relative_input(clean_sub) {
                return Err(ScannerError::Pattern(format!(
                    "Subtree path escapes project root: {}",
                    sub
                )));
            }
            canonical_root.join(clean_sub)
        }
        _ => canonical_root.clone(),
    };

    if !target_dir.exists() {
        let sub_display = sub_path_opt.unwrap_or("");
        return Err(ScannerError::PathNotFound(sub_display.to_string()));
    }
    if !target_dir.is_dir() {
        let sub_display = sub_path_opt.unwrap_or("");
        return Err(ScannerError::NotADirectory(sub_display.to_string()));
    }

    let canonical_target = fs::canonicalize(&target_dir).unwrap_or(target_dir);
    if !canonical_target.starts_with(&canonical_root) {
        return Err(ScannerError::Pattern(format!(
            "Subtree path '{}' resolves outside project root",
            sub_path_opt.unwrap_or("")
        )));
    }

    let mut custom_exclude_dirs: HashSet<String> = HashSet::new();
    let mut glob_patterns: Vec<String> = DEFAULT_EXCLUDED_PATTERNS
        .iter()
        .map(|s| s.to_string())
        .collect();

    if let Some(ref excludes) = opts.exclude {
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

    let glob_set = build_glob_set(&glob_patterns)?;

    let respect_gitignore = opts.respect_gitignore.unwrap_or(true);
    let include_hidden = opts.include_hidden.unwrap_or(true);
    let follow_symlinks = opts.follow_symlinks.unwrap_or(false);
    let include_tree = opts.include_tree.unwrap_or(true);
    let include_content_hashes = opts.include_content_hashes.unwrap_or(false);

    let mut builder = WalkBuilder::new(&canonical_target);
    builder
        .standard_filters(false)
        .hidden(!include_hidden)
        .parents(true)
        .ignore(false)
        .git_ignore(respect_gitignore)
        .git_global(false)
        .git_exclude(false)
        .require_git(false)
        .follow_links(follow_symlinks)
        .same_file_system(false);

    if respect_gitignore {
        let root_gi = canonical_root.join(".gitignore");
        if root_gi.is_file() {
            builder.add_ignore(root_gi);
        }
    }

    if let Some(max_depth) = opts.max_depth {
        builder.max_depth(Some(max_depth as usize));
    }

    let filter_exclude_dirs = custom_exclude_dirs.clone();
    let filter_root = canonical_root.clone();
    let filter_globs = glob_set.clone();

    builder.filter_entry(move |entry| {
        if entry.depth() == 0 {
            return true;
        }

        let file_name = entry.file_name().to_string_lossy();

        for &excluded in DEFAULT_EXCLUDED_DIRS {
            if file_name == excluded {
                return false;
            }
        }

        for &excluded in DEFAULT_EXCLUDED_FILES {
            if file_name == excluded {
                return false;
            }
        }

        if filter_exclude_dirs.contains(file_name.as_ref()) {
            return false;
        }

        if let Ok(rel) = entry.path().strip_prefix(&filter_root) {
            let posix_rel = to_posix_path(rel);
            if filter_globs.is_match(&posix_rel) {
                return false;
            }
        }

        true
    });

    let mut parent_to_children: HashMap<String, Vec<RawNode>> = HashMap::new();
    let mut flat_entries: Option<Vec<ScanEntry>> = if opts.include_entries.unwrap_or(false) {
        Some(Vec::new())
    } else {
        None
    };

    let mut total_files: u32 = 0;
    let mut total_folders: u32 = 0;
    let mut issues: Vec<ScanIssue> = Vec::new();

    for result in builder.build() {
        let entry = match result {
            Ok(e) => e,
            Err(err) => {
                let issue_path = scan_error_path(&err)
                    .and_then(|p| p.strip_prefix(&canonical_root).ok())
                    .map(to_posix_path)
                    .unwrap_or_default();
                issues.push(ScanIssue {
                    path: issue_path,
                    kind: "walk_error".to_string(),
                    message: err.to_string(),
                });
                continue;
            }
        };

        let depth = entry.depth();
        if depth == 0 {
            continue; // Skip project root itself
        }

        let entry_path = entry.path();
        let mut verified_symlink_target = None;
        if !follow_symlinks && entry.path_is_symlink() {
            match fs::canonicalize(entry_path) {
                Ok(resolved) if resolved.starts_with(&canonical_root) => {
                    verified_symlink_target = Some(resolved);
                }
                _ => continue, // Skip external or dangling symlinks escaping root
            }
        }
        let rel_path = match entry_path.strip_prefix(&canonical_root) {
            Ok(p) => p,
            Err(_) => continue,
        };

        let rel_posix = to_posix_path(rel_path);
        let name = entry.file_name().to_string_lossy().into_owned();

        let (is_dir, size, modified_ms) = match entry.metadata() {
            Ok(meta) => {
                let is_dir = meta.is_dir();
                let size = if is_dir {
                    None
                } else {
                    Some(meta.len() as i64)
                };
                let modified_ms = meta.modified().ok().and_then(|t| {
                    t.duration_since(std::time::UNIX_EPOCH)
                        .ok()
                        .map(|d| d.as_secs_f64() * 1000.0)
                });
                (is_dir, size, modified_ms)
            }
            Err(_) => {
                // Fallback via symlink_metadata
                let sym_meta = fs::symlink_metadata(entry_path).ok();
                let is_dir = sym_meta.as_ref().is_some_and(|m| m.is_dir());
                let size =
                    sym_meta
                        .as_ref()
                        .and_then(|m| if is_dir { None } else { Some(m.len() as i64) });
                (is_dir, size, None)
            }
        };
        let content_hash = if include_content_hashes
            && !is_dir
            && size.is_some_and(|bytes| bytes >= 0)
        {
            let verified_hash_path = verified_symlink_target.as_deref().unwrap_or(entry_path);
            match File::open(verified_hash_path).and_then(|mut file| {
                let before = file.metadata()?;
                if before.len() != size.unwrap_or_default() as u64 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "source metadata changed before hashing",
                    ));
                }
                let digest = crate::storage::paths::sha256_reader_exact_hex(
                    &mut file,
                    before.len(),
                    before.len(),
                )?;
                let after = file.metadata()?;
                let path_after = fs::metadata(verified_hash_path)?;
                if let Some(expected_target) = verified_symlink_target.as_deref() {
                    if fs::canonicalize(entry_path)?.as_path() != expected_target {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::InvalidData,
                            "symlink target changed while hashing",
                        ));
                    }
                }
                if !metadata_snapshot_matches(&before, &after)
                    || !metadata_snapshot_matches(&after, &path_after)
                    || !metadata_identity_matches(&after, &path_after)
                {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "source identity or metadata changed while hashing",
                    ));
                }
                Ok(digest)
            }) {
                Ok(digest) => Some(digest),
                Err(err) => {
                    issues.push(ScanIssue {
                        path: rel_posix.clone(),
                        kind: "content_read_error".to_string(),
                        message: err.to_string(),
                    });
                    None
                }
            }
        } else {
            None
        };

        if is_dir {
            total_folders += 1;
        } else {
            total_files += 1;
        }

        if let Some(ref mut entries) = flat_entries {
            entries.push(ScanEntry {
                name: name.clone(),
                path: rel_posix.clone(),
                r#type: if is_dir {
                    "folder".to_string()
                } else {
                    "file".to_string()
                },
                size,
                modified_ms,
                content_hash: content_hash.clone(),
                depth: depth as u32,
            });
        }

        // Determine parent path
        let parent_posix = match rel_posix.rfind('/') {
            Some(idx) => rel_posix[..idx].to_string(),
            None => String::new(),
        };

        let raw = RawNode {
            name,
            path: rel_posix,
            is_dir,
            size,
            modified_ms,
            content_hash,
        };

        if include_tree {
            parent_to_children
                .entry(parent_posix)
                .or_default()
                .push(raw);
        }
    }

    fn assemble_tree(parent_path: &str, map: &mut HashMap<String, Vec<RawNode>>) -> Vec<ScanNode> {
        let Some(mut items) = map.remove(parent_path) else {
            return Vec::new();
        };

        // Deterministic sorting by name
        items.sort_by(|a, b| a.name.cmp(&b.name));

        items
            .into_iter()
            .map(|raw| {
                let children = if raw.is_dir {
                    Some(assemble_tree(&raw.path, map))
                } else {
                    None
                };

                ScanNode {
                    name: raw.name,
                    path: raw.path,
                    r#type: if raw.is_dir {
                        "folder".to_string()
                    } else {
                        "file".to_string()
                    },
                    size: raw.size,
                    modified_ms: raw.modified_ms,
                    content_hash: raw.content_hash,
                    children,
                }
            })
            .collect()
    }

    let root_parent = match canonical_target.strip_prefix(&canonical_root) {
        Ok(p) => to_posix_path(p),
        Err(_) => String::new(),
    };
    let tree = if include_tree {
        assemble_tree(&root_parent, &mut parent_to_children)
    } else {
        Vec::new()
    };
    let duration_ms = start_time.elapsed().as_secs_f64() * 1000.0;

    Ok(ScanResult {
        root_path: to_posix_path(&canonical_root),
        total_files,
        total_folders,
        duration_ms,
        tree,
        entries: flat_entries,
        complete: issues.is_empty(),
        issues,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct TestDir {
        path: PathBuf,
    }

    impl TestDir {
        fn new(prefix: &str) -> Self {
            let unique = format!(
                "codetraxis_test_{}_{}",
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

        fn create_dir(&self, relative: &str) {
            let full = self.path.join(relative);
            fs::create_dir_all(full).unwrap();
        }

        fn path_str(&self) -> String {
            self.path.to_string_lossy().to_string()
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn test_1_path_not_found() {
        let res = scan_project_internal("/path/does/not/exist_xyz_99999", None);
        assert!(matches!(res, Err(ScannerError::PathNotFound(_))));
    }

    #[test]
    fn test_2_not_a_directory() {
        let td = TestDir::new("not_a_dir");
        td.write_file("file.txt", "hello");
        let file_path = td.path.join("file.txt").to_string_lossy().to_string();
        let res = scan_project_internal(&file_path, None);
        assert!(matches!(res, Err(ScannerError::NotADirectory(_))));
    }

    #[test]
    fn test_3_empty_directory() {
        let td = TestDir::new("empty_dir");
        let res = scan_project_internal(&td.path_str(), None).unwrap();
        assert_eq!(res.total_files, 0);
        assert_eq!(res.total_folders, 0);
        assert!(res.tree.is_empty());
    }

    #[test]
    fn test_4_flat_files_deterministic_sorting() {
        let td = TestDir::new("sorting");
        td.write_file("zebra.txt", "z");
        td.write_file("alpha.txt", "a");
        td.write_file("beta.txt", "b");

        let res = scan_project_internal(&td.path_str(), None).unwrap();
        assert_eq!(res.total_files, 3);
        assert_eq!(res.total_folders, 0);
        assert_eq!(res.tree.len(), 3);
        assert_eq!(res.tree[0].name, "alpha.txt");
        assert_eq!(res.tree[1].name, "beta.txt");
        assert_eq!(res.tree[2].name, "zebra.txt");
    }

    #[test]
    fn test_5_nested_hierarchy() {
        let td = TestDir::new("hierarchy");
        td.write_file("README.md", "# test");
        td.write_file("src/index.ts", "console.log(1);");
        td.write_file("src/utils/math.ts", "export const add = (a, b) => a + b;");

        let res = scan_project_internal(&td.path_str(), None).unwrap();
        assert_eq!(res.total_files, 3);
        assert_eq!(res.total_folders, 2);

        // Top level: README.md, src
        assert_eq!(res.tree.len(), 2);
        assert_eq!(res.tree[0].name, "README.md");
        assert_eq!(res.tree[0].r#type, "file");
        assert!(res.tree[0].children.is_none());

        assert_eq!(res.tree[1].name, "src");
        assert_eq!(res.tree[1].r#type, "folder");
        let src_children = res.tree[1].children.as_ref().unwrap();
        assert_eq!(src_children.len(), 2);
        assert_eq!(src_children[0].name, "index.ts");
        assert_eq!(src_children[1].name, "utils");

        let utils_children = src_children[1].children.as_ref().unwrap();
        assert_eq!(utils_children.len(), 1);
        assert_eq!(utils_children[0].name, "math.ts");
        assert_eq!(utils_children[0].path, "src/utils/math.ts");
    }

    #[test]
    fn test_6_empty_subdirectory() {
        let td = TestDir::new("empty_sub");
        td.create_dir("empty_folder");
        let res = scan_project_internal(&td.path_str(), None).unwrap();
        assert_eq!(res.total_files, 0);
        assert_eq!(res.total_folders, 1);
        assert_eq!(res.tree.len(), 1);
        assert_eq!(res.tree[0].name, "empty_folder");
        assert_eq!(res.tree[0].r#type, "folder");
        assert_eq!(res.tree[0].children, Some(Vec::new()));
    }

    #[test]
    fn test_7_hidden_files_included_by_default() {
        let td = TestDir::new("hidden_default");
        td.write_file(".env", "SECRET=1");
        td.write_file(".gitignore", "*.log");
        td.write_file("index.js", "ok");

        let res = scan_project_internal(&td.path_str(), None).unwrap();
        assert_eq!(res.total_files, 3);
        let names: Vec<String> = res.tree.iter().map(|n| n.name.clone()).collect();
        assert!(names.contains(&".env".to_string()));
        assert!(names.contains(&".gitignore".to_string()));
        assert!(names.contains(&"index.js".to_string()));
    }

    #[test]
    fn test_managed_offline_artifacts_are_excluded_without_hiding_user_files() {
        let td = TestDir::new("offline_managed");
        td.write_file(".codetraxis/offline/runtime/internal.js", "managed");
        td.write_file(".codetraxis/snapshots/g-test/index.sqlite", "managed");
        td.write_file(".codetraxis/user-note.md", "user");
        td.write_file(".agents/skills/codetraxis/SKILL.md", "managed");
        td.write_file(".agents/skills/custom/SKILL.md", "user");
        let res = scan_project_internal(
            &td.path_str(),
            Some(ScanOptions {
                include_entries: Some(true),
                ..Default::default()
            }),
        )
        .unwrap();
        let paths: Vec<String> = res
            .entries
            .unwrap()
            .into_iter()
            .map(|entry| entry.path)
            .collect();
        assert!(!paths
            .iter()
            .any(|item| item.starts_with(".codetraxis/offline")));
        assert!(!paths
            .iter()
            .any(|item| item.starts_with(".codetraxis/snapshots")));
        // Skill ownership is determined by the server from a validated metadata marker.
        // The low-level scanner must not hide a same-named user directory by default.
        assert!(paths.contains(&".agents/skills/codetraxis/SKILL.md".to_string()));
        assert!(paths.contains(&".codetraxis/user-note.md".to_string()));
        assert!(paths.contains(&".agents/skills/custom/SKILL.md".to_string()));
    }

    #[test]
    fn test_8_hidden_files_excluded_when_disabled() {
        let td = TestDir::new("hidden_disabled");
        td.write_file(".env", "SECRET=1");
        td.write_file(".hidden_folder/data.txt", "data");
        td.write_file("index.js", "ok");

        let opts = ScanOptions {
            include_hidden: Some(false),
            ..Default::default()
        };
        let res = scan_project_internal(&td.path_str(), Some(opts)).unwrap();
        assert_eq!(res.total_files, 1);
        assert_eq!(res.tree.len(), 1);
        assert_eq!(res.tree[0].name, "index.js");
    }

    #[test]
    fn test_9_node_modules_and_git_excluded_by_default() {
        let td = TestDir::new("default_exclude");
        td.write_file("node_modules/pkg/index.js", "export default 1;");
        td.write_file(".git/config", "[core]");
        td.write_file("src/app.js", "console.log(1);");

        let res = scan_project_internal(&td.path_str(), None).unwrap();
        assert_eq!(res.total_files, 1);
        assert_eq!(res.tree.len(), 1);
        assert_eq!(res.tree[0].name, "src");
    }

    #[test]
    fn test_10_ds_store_excluded_by_default() {
        let td = TestDir::new("ds_store");
        td.write_file(".DS_Store", "binary data");
        td.write_file("sub/.DS_Store", "binary data");
        td.write_file("sub/file.txt", "content");

        let res = scan_project_internal(&td.path_str(), None).unwrap();
        assert_eq!(res.total_files, 1);
        assert_eq!(res.tree.len(), 1);
        assert_eq!(res.tree[0].name, "sub");
        let sub_children = res.tree[0].children.as_ref().unwrap();
        assert_eq!(sub_children.len(), 1);
        assert_eq!(sub_children[0].name, "file.txt");
    }

    #[test]
    fn test_11_socket_files_excluded() {
        let td = TestDir::new("socket_files");
        td.write_file("server.sock", "");
        td.write_file("ipc.socket", "");
        td.write_file("valid.json", "{}");

        let res = scan_project_internal(&td.path_str(), None).unwrap();
        assert_eq!(res.total_files, 1);
        assert_eq!(res.tree[0].name, "valid.json");
    }

    #[test]
    fn test_12_gitignore_basic() {
        let td = TestDir::new("gitignore_basic");
        td.write_file(".gitignore", "*.log\nbuild/\n");
        td.write_file("app.log", "debug");
        td.write_file("app.txt", "text");
        td.write_file("build/bundle.js", "code");
        td.write_file("src/main.js", "main");

        let res = scan_project_internal(&td.path_str(), None).unwrap();
        // .gitignore, app.txt, src/main.js -> 3 files
        let names: Vec<String> = res.tree.iter().map(|n| n.name.clone()).collect();
        assert!(names.contains(&"app.txt".to_string()));
        assert!(names.contains(&"src".to_string()));
        assert!(!names.contains(&"app.log".to_string()));
        assert!(!names.contains(&"build".to_string()));
    }

    #[test]
    fn test_13_gitignore_disabled() {
        let td = TestDir::new("gitignore_off");
        td.write_file(".gitignore", "ignored.txt\n");
        td.write_file("ignored.txt", "content");
        td.write_file("normal.txt", "content");

        let opts = ScanOptions {
            respect_gitignore: Some(false),
            ..Default::default()
        };
        let res = scan_project_internal(&td.path_str(), Some(opts)).unwrap();
        let names: Vec<String> = res.tree.iter().map(|n| n.name.clone()).collect();
        assert!(names.contains(&"ignored.txt".to_string()));
        assert!(names.contains(&"normal.txt".to_string()));
    }

    #[test]
    fn test_14_gitignore_negation_pattern() {
        let td = TestDir::new("gitignore_negation");
        td.write_file(".gitignore", "*.log\n!important.log\n");
        td.write_file("debug.log", "debug");
        td.write_file("important.log", "important");

        let res = scan_project_internal(&td.path_str(), None).unwrap();
        let names: Vec<String> = res.tree.iter().map(|n| n.name.clone()).collect();
        assert!(names.contains(&"important.log".to_string()));
        assert!(!names.contains(&"debug.log".to_string()));
    }

    #[test]
    fn test_15_nested_gitignore() {
        let td = TestDir::new("nested_gitignore");
        td.write_file(".gitignore", "root_ignored.txt\n");
        td.write_file("root_ignored.txt", "skip");
        td.write_file("root_kept.txt", "keep");
        td.write_file("packages/pkg_a/.gitignore", "local_ignored.txt\n");
        td.write_file("packages/pkg_a/local_ignored.txt", "skip");
        td.write_file("packages/pkg_a/index.js", "export const a = 1;");

        let res = scan_project_internal(&td.path_str(), None).unwrap();
        let root_names: Vec<String> = res.tree.iter().map(|n| n.name.clone()).collect();
        assert!(!root_names.contains(&"root_ignored.txt".to_string()));
        assert!(root_names.contains(&"root_kept.txt".to_string()));

        let pkg_node = res.tree.iter().find(|n| n.name == "packages").unwrap();
        let pkg_a_node = pkg_node
            .children
            .as_ref()
            .unwrap()
            .iter()
            .find(|n| n.name == "pkg_a")
            .unwrap();
        let pkg_a_children = pkg_a_node.children.as_ref().unwrap();
        let pkg_a_names: Vec<String> = pkg_a_children.iter().map(|n| n.name.clone()).collect();
        assert!(!pkg_a_names.contains(&"local_ignored.txt".to_string()));
        assert!(pkg_a_names.contains(&"index.js".to_string()));
    }

    #[test]
    fn test_16_custom_exclude_options() {
        let td = TestDir::new("custom_exclude");
        td.write_file("dist/bundle.js", "dist");
        td.write_file("src/app.test.ts", "test");
        td.write_file("src/app.ts", "app");

        let opts = ScanOptions {
            exclude: Some(vec!["dist".into(), "*.test.ts".into()]),
            ..Default::default()
        };
        let res = scan_project_internal(&td.path_str(), Some(opts)).unwrap();
        let names: Vec<String> = res.tree.iter().map(|n| n.name.clone()).collect();
        assert!(!names.contains(&"dist".to_string()));
        let src = res.tree.iter().find(|n| n.name == "src").unwrap();
        let src_children = src.children.as_ref().unwrap();
        let src_names: Vec<String> = src_children.iter().map(|n| n.name.clone()).collect();
        assert!(src_names.contains(&"app.ts".to_string()));
        assert!(!src_names.contains(&"app.test.ts".to_string()));
    }

    #[test]
    fn test_17_max_depth() {
        let td = TestDir::new("max_depth");
        td.write_file("level1.txt", "1");
        td.write_file("dir1/level2.txt", "2");
        td.write_file("dir1/dir2/level3.txt", "3");

        let opts = ScanOptions {
            max_depth: Some(1),
            ..Default::default()
        };
        let res = scan_project_internal(&td.path_str(), Some(opts)).unwrap();
        assert_eq!(res.tree.len(), 2);
        assert_eq!(res.tree[0].name, "dir1");
        assert_eq!(res.tree[1].name, "level1.txt");
        // dir1 at depth 1 should have empty children
        assert_eq!(res.tree[0].children, Some(Vec::new()));
    }

    #[test]
    fn test_18_include_entries_flat_list() {
        let td = TestDir::new("flat_entries");
        td.write_file("README.md", "hello");
        td.write_file("src/index.ts", "console.log(1);");

        let opts = ScanOptions {
            include_entries: Some(true),
            ..Default::default()
        };
        let res = scan_project_internal(&td.path_str(), Some(opts)).unwrap();
        assert!(res.entries.is_some());
        let entries = res.entries.unwrap();
        assert_eq!(entries.len(), 3); // README.md, src, src/index.ts
        let readme = entries.iter().find(|e| e.name == "README.md").unwrap();
        assert_eq!(readme.r#type, "file");
        assert_eq!(readme.depth, 1);
        assert_eq!(readme.size, Some(5));

        let src = entries.iter().find(|e| e.name == "src").unwrap();
        assert_eq!(src.r#type, "folder");
        assert_eq!(src.depth, 1);
        assert_eq!(src.size, None);
    }

    #[test]
    fn test_19_get_entry_metadata() {
        let td = TestDir::new("get_entry_meta");
        td.write_file("src/App.tsx", "const App = () => null;");
        td.create_dir("src/components");

        let meta_file = get_entry_metadata_internal(&td.path_str(), "src/App.tsx").unwrap();
        assert!(meta_file.is_some());
        let file_node = meta_file.unwrap();
        assert_eq!(file_node.name, "App.tsx");
        assert_eq!(file_node.path, "src/App.tsx");
        assert_eq!(file_node.r#type, "file");
        assert!(file_node.size.unwrap() > 0);
        assert!(file_node.modified_ms.is_some());

        let meta_dir = get_entry_metadata_internal(&td.path_str(), "src/components").unwrap();
        assert!(meta_dir.is_some());
        let dir_node = meta_dir.unwrap();
        assert_eq!(dir_node.name, "components");
        assert_eq!(dir_node.path, "src/components");
        assert_eq!(dir_node.r#type, "folder");
        assert!(dir_node.size.is_none());

        let missing = get_entry_metadata_internal(&td.path_str(), "does/not/exist.ts").unwrap();
        assert!(missing.is_none());
    }

    #[test]
    fn test_20_scan_subtree() {
        let td = TestDir::new("scan_subtree");
        td.write_file("src/components/Button.tsx", "export const Button = 1;");
        td.write_file("src/components/Icon.tsx", "export const Icon = 2;");
        td.write_file("src/utils/math.ts", "export const add = 1;");

        let res = scan_subtree_internal(&td.path_str(), "src/components", None).unwrap();
        assert_eq!(res.total_files, 2);
        assert_eq!(res.total_folders, 0);
        let names: Vec<String> = res.tree.iter().map(|n| n.name.clone()).collect();
        assert!(names.contains(&"Button.tsx".to_string()));
        assert!(names.contains(&"Icon.tsx".to_string()));
        assert_eq!(res.tree[0].path, "src/components/Button.tsx");
    }

    #[test]
    fn test_21_external_symlinks_and_escape_paths_blocked() {
        let td = TestDir::new("symlink_escape");
        let outside = TestDir::new("outside_target");
        outside.write_file("secret.txt", "top secret");
        td.write_file("src/ok.ts", "export const ok = 1;");

        #[cfg(unix)]
        {
            let link_path = td.path.join("outside_link.txt");
            std::os::unix::fs::symlink(outside.path.join("secret.txt"), &link_path).unwrap();
            assert!(
                get_entry_metadata_internal(&td.path_str(), "outside_link.txt")
                    .unwrap()
                    .is_none()
            );
        }

        assert!(
            get_entry_metadata_internal(&td.path_str(), "../outside_target/secret.txt")
                .unwrap()
                .is_none()
        );
        assert!(scan_subtree_internal(&td.path_str(), "../outside_target", None).is_err());

        let scan = scan_project_internal(&td.path_str(), None).unwrap();
        assert_eq!(scan.total_files, 1);
    }

    #[test]
    fn test_22_entries_only_avoids_duplicate_tree() {
        let td = TestDir::new("entries_only");
        td.write_file("src/index.ts", "export const value = 1;");
        let result = scan_project_internal(
            &td.path_str(),
            Some(ScanOptions {
                include_entries: Some(true),
                include_tree: Some(false),
                include_content_hashes: Some(true),
                ..Default::default()
            }),
        )
        .unwrap();
        assert!(result.complete);
        assert!(result.issues.is_empty());
        assert!(result.tree.is_empty());
        let entries = result.entries.unwrap();
        assert_eq!(entries.len(), 2);
        let source = entries
            .iter()
            .find(|entry| entry.path == "src/index.ts")
            .unwrap();
        assert_eq!(
            source.content_hash.as_deref(),
            Some(crate::storage::paths::sha256_hex(b"export const value = 1;").as_str())
        );
    }

    #[cfg(unix)]
    #[test]
    fn test_23_unreadable_subtree_marks_scan_incomplete() {
        use std::os::unix::fs::PermissionsExt;

        let td = TestDir::new("unreadable_subtree");
        td.write_file("visible.ts", "export const visible = true;");
        td.write_file("private/hidden.ts", "export const hidden = true;");
        let private_dir = td.path.join("private");
        fs::set_permissions(&private_dir, fs::Permissions::from_mode(0o000)).unwrap();

        let result = scan_project_internal(&td.path_str(), None).unwrap();
        fs::set_permissions(&private_dir, fs::Permissions::from_mode(0o700)).unwrap();

        assert!(!result.complete);
        assert!(!result.issues.is_empty());
        assert!(result.tree.iter().any(|node| node.name == "visible.ts"));
    }
}
