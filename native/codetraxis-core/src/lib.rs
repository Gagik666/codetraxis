pub mod scanner;
pub mod storage;
pub mod watcher;

use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Result, Task};
use napi_derive::napi;

pub use scanner::{
    get_entry_metadata, scan_project, scan_project_sync, scan_subtree, scan_subtree_sync,
    ScanEntry, ScanIssue, ScanNode, ScanOptions, ScanResult, ScannerError,
};
pub use storage::{
    checkpoint_project_storage, close_all_project_storages, close_project_storage,
    delete_classifications_by_file_ids, delete_dependencies_by_file_ids, delete_files_batch,
    delete_files_by_prefix, delete_parse_results_by_file_ids, delete_symbols_by_file_ids,
    find_importers_by_candidate_paths, find_importers_by_target_file_ids, find_symbols_by_name,
    get_ast_artifact_by_file_id, get_child_symbols, get_classifications_by_file_ids,
    get_dependency_config_state, get_dependency_counts, get_exports_by_file_id, get_file_by_path,
    get_file_dependencies, get_file_dependents, get_files_by_directory, get_files_by_extension,
    get_files_by_paths, get_imports_by_file_id, get_parent_symbol, get_parse_results_by_file_ids,
    get_stage_state, get_storage_stats, get_storage_write_epoch, get_symbol_by_id,
    get_symbol_name_file_frequencies,
    get_symbols_by_file_id, list_classifications, list_dependencies_by_status,
    list_dependency_candidates_cursor, list_exported_symbols, list_files_cursor,
    list_parse_candidates_cursor, list_parse_results, list_stage_states,
    list_symbol_candidates_cursor, list_symbols_by_kind, open_project_storage,
    prune_files_before_revision, remove_project_storage, rename_stored_file,
    replace_file_dependencies_batch, replace_file_symbols_batch, save_dependency_config_state,
    update_stage_state, update_stage_states_batch, upsert_classifications_batch,
    upsert_files_batch, upsert_parse_results_batch, verify_project_storage, AstArtifactInput,
    BatchDeleteResult, BatchUpsertResult, CheckpointResult, ClassificationQueryOptions,
    DependencyCandidateCursorOptions, DependencyCandidateRecord, DependencyConfigStateRecord,
    DependencyCounts, DependencyQueryOptions, DependencyRecordInput, ExportedSymbolQueryOptions,
    FileClassificationInput, FileCursorOptions, FileDependencyBundleInput, FileQueryOptions,
    FileSymbolBundleInput, FileUpsertInput, FilesBatchLookupResult, ModuleExportInput,
    ModuleImportInput, ParseCandidateCursorOptions, ParseCandidateRecord, ParseResultInput,
    ParseResultQueryOptions, ProjectStorageInfo, RemoveStorageResult, StageStateInput,
    StageStateRecord, StorageError, StorageOpenOptions, StorageStats, StorageVerificationResult,
    StoredAstArtifactRecord, StoredClassificationRecord, StoredDependencyRecord, StoredFileRecord,
    StoredModuleExportRecord, StoredModuleImportRecord, StoredParseResultRecord,
    StoredSymbolRecord, SymbolCandidateCursorOptions, SymbolCandidateRecord,
    SymbolKindQueryOptions, SymbolNameFrequencyRecord, SymbolPageOptions, SymbolRecordInput,
    SymbolSearchOptions,
};
pub use watcher::{
    start_project_watcher, start_project_watcher_async, NativeWatcher, WatchEvent, WatchOptions,
    WatcherError,
};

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
