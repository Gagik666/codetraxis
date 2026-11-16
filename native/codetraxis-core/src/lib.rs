pub mod scanner;
pub mod watcher;

use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Result, Task};
use napi_derive::napi;

pub use scanner::{
    get_entry_metadata, scan_project, scan_project_sync, scan_subtree, scan_subtree_sync,
    ScanEntry, ScanNode, ScanOptions, ScanResult, ScannerError,
};
pub use watcher::{start_project_watcher, NativeWatcher, WatchEvent, WatchOptions, WatcherError};

/// Information about the CodeTraxis Rust Core native module.
#[napi(object)]
pub struct CoreInfo {
    pub name: String,
    pub version: String,
    pub runtime: String,
    pub engine: String,
}

/// Smoke-test API: returns core identification information.
///
/// This proves that Node.js can load the compiled Rust native addon
/// and invoke its exported functions.
#[napi]
pub fn get_core_info() -> CoreInfo {
    CoreInfo {
        name: "codetraxis-core".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        runtime: "node".to_string(),
        engine: "rust".to_string(),
    }
}

pub struct TestTask {
    val: String,
}

impl Task for TestTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok(format!("computed: {}", self.val))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn test_async_task(val: String) -> AsyncTask<TestTask> {
    AsyncTask::new(TestTask { val })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn get_core_info_returns_expected_fields() {
        let info = get_core_info();
        assert_eq!(info.name, "codetraxis-core");
        assert!(!info.version.is_empty());
        assert_eq!(info.runtime, "node");
        assert_eq!(info.engine, "rust");
    }
}
