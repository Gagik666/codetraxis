pub mod config;
pub mod entry;
pub mod error;
pub mod walker;

use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Result as NapiResult, Task};
use napi_derive::napi;

pub use config::ScanOptions;
pub use entry::{ScanEntry, ScanIssue, ScanNode, ScanResult};
pub use error::ScannerError;

pub struct ScanTask {
    root_path: String,
    options: Option<ScanOptions>,
}

impl Task for ScanTask {
    type Output = ScanResult;
    type JsValue = ScanResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        walker::scan_project_internal(&self.root_path, self.options.clone()).map_err(|e| e.into())
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

/// Asynchronously scans a project directory on a libuv background thread.
/// Returns a Promise resolving to ScanResult.
#[napi]
pub fn scan_project(root_path: String, options: Option<ScanOptions>) -> AsyncTask<ScanTask> {
    AsyncTask::new(ScanTask { root_path, options })
}

/// Synchronously scans a project directory on the current thread.
#[napi]
pub fn scan_project_sync(
    root_path: String,
    options: Option<ScanOptions>,
) -> NapiResult<ScanResult> {
    walker::scan_project_internal(&root_path, options).map_err(|e| e.into())
}

pub struct ScanSubtreeTask {
    root_path: String,
    sub_path: String,
    options: Option<ScanOptions>,
}

impl Task for ScanSubtreeTask {
    type Output = ScanResult;
    type JsValue = ScanResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        walker::scan_subtree_internal(&self.root_path, &self.sub_path, self.options.clone())
            .map_err(|e| e.into())
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

/// Asynchronously scans a subdirectory within a project on a libuv background thread.
#[napi]
pub fn scan_subtree(
    root_path: String,
    sub_path: String,
    options: Option<ScanOptions>,
) -> AsyncTask<ScanSubtreeTask> {
    AsyncTask::new(ScanSubtreeTask {
        root_path,
        sub_path,
        options,
    })
}

/// Synchronously scans a subdirectory within a project on the current thread.
#[napi]
pub fn scan_subtree_sync(
    root_path: String,
    sub_path: String,
    options: Option<ScanOptions>,
) -> NapiResult<ScanResult> {
    walker::scan_subtree_internal(&root_path, &sub_path, options).map_err(|e| e.into())
}

/// Fast metadata retrieval for an individual entry without directory traversal.
#[napi]
pub fn get_entry_metadata(root_path: String, rel_path: String) -> NapiResult<Option<ScanNode>> {
    walker::get_entry_metadata_internal(&root_path, &rel_path).map_err(|e| e.into())
}
