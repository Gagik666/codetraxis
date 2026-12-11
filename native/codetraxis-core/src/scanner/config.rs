use napi_derive::napi;

/// Options for configuring the directory scanner.
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct ScanOptions {
    /// Whether to respect .gitignore rules found in the project (default: true).
    pub respect_gitignore: Option<bool>,
    /// Additional directory names or glob patterns to exclude from scanning.
    pub exclude: Option<Vec<String>>,
    /// Whether to include hidden files/directories (starting with a dot) in results (default: true).
    pub include_hidden: Option<bool>,
    /// Whether to follow directory symlinks (default: false to avoid cycles).
    pub follow_symlinks: Option<bool>,
    /// Maximum directory traversal depth (None for unlimited).
    pub max_depth: Option<u32>,
    /// Whether to also return a flat list of all discovered entries (default: false).
    pub include_entries: Option<bool>,
    /// Whether to build the hierarchical tree (default: true).
    /// Discovery callers that only need flat entries can disable it to avoid duplication.
    pub include_tree: Option<bool>,
    /// Compute SHA-256 for files within the indexable source-size bound (default: false).
    pub include_content_hashes: Option<bool>,
}
