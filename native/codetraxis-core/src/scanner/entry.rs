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
    pub depth: u32,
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
}
