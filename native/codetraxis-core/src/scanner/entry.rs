use napi_derive::napi;

/// A node in the hierarchical file tree returned by CodeTraxis Rust Core.
#[napi(object)]
#[derive(Clone, Debug, PartialEq)]
pub struct ScanNode {
    /// Base name of the file or directory (e.g. "package.json", "src").
    pub name: String,
    /// POSIX relative path from the project root (e.g. "src/index.ts").
    pub path: String,
    /// Entry type: "file" or "folder".
    pub r#type: String,
    /// File size in bytes (None for folders).
    pub size: Option<i64>,
    /// Last modification timestamp in milliseconds since Unix epoch.
    pub modified_ms: Option<f64>,
    /// SHA-256 content fingerprint when explicitly requested and safely bounded.
    pub content_hash: Option<String>,
    /// Child nodes (Some(vec) for folders, None for files).
    pub children: Option<Vec<ScanNode>>,
}

/// A flat filesystem entry record.
#[napi(object)]
#[derive(Clone, Debug, PartialEq)]
pub struct ScanEntry {
    pub name: String,
    pub path: String,
    pub r#type: String,
    pub size: Option<i64>,
    pub modified_ms: Option<f64>,
    pub content_hash: Option<String>,
    pub depth: u32,
}

/// A filesystem location that could not be inspected during a scan.
/// Its absence from `tree`/`entries` must not be interpreted as deletion.
#[napi(object)]
#[derive(Clone, Debug, PartialEq)]
pub struct ScanIssue {
    /// POSIX path relative to the project root when it can be determined.
    pub path: String,
    /// Stable, coarse failure category suitable for programmatic handling.
    pub kind: String,
    /// Human-readable filesystem error without changing scan control flow.
    pub message: String,
}

/// Overall result returned by the project directory scanner.
#[napi(object)]
#[derive(Clone, Debug)]
pub struct ScanResult {
    /// Normalized absolute path of the scanned project root.
    pub root_path: String,
    /// Total number of files discovered (excluding ignored).
    pub total_files: u32,
    /// Total number of folders discovered (excluding ignored).
    pub total_folders: u32,
    /// Wall-clock scan execution duration in milliseconds.
    pub duration_ms: f64,
    /// Top-level hierarchical tree of files and directories.
    pub tree: Vec<ScanNode>,
    /// Optional flat list of all discovered entries (when include_entries = true).
    pub entries: Option<Vec<ScanEntry>>,
    /// True only when every non-ignored directory entry was inspected successfully.
    pub complete: bool,
    /// Locations whose contents or metadata could not be inspected.
    pub issues: Vec<ScanIssue>,
}
