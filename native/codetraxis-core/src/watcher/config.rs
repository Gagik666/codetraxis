use napi_derive::napi;

/// Configuration options for the native filesystem watcher.
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct WatchOptions {
    /// Whether to respect .gitignore files found in the project (default: true).
    pub respect_gitignore: Option<bool>,
    /// Additional directory names or glob patterns to exclude from watching.
    pub exclude: Option<Vec<String>>,
    /// Debounce delay in milliseconds before batching events (default: 200).
    pub debounce_ms: Option<u32>,
    /// Maximum event queue size before requesting a rescan (default: 4096).
    pub max_queue_size: Option<u32>,
    /// Maximum directory depth for nested .gitignore discovery (default: 24).
    pub max_depth: Option<u32>,
}
