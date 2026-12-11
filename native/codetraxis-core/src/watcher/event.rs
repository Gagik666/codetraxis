use napi_derive::napi;

/// A normalized filesystem watch event passed from Rust Core to Node.js.
#[napi(object)]
#[derive(Clone, Debug, PartialEq)]
pub struct WatchEvent {
    /// Event kind: "add" | "change" | "unlink" | "addDir" | "unlinkDir" | "rename" | "rescan" | "error"
    pub kind: String,
    /// POSIX relative path from the project root (empty for "rescan" or global "error")
    pub path: String,
    /// Previous POSIX relative path when notify supplies a verified rename pair.
    pub old_path: Option<String>,
    /// Whether the affected entry is a directory
    pub is_dir: bool,
    /// Optional error message (when kind == "error")
    pub message: Option<String>,
}
