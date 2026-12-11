pub mod cache;
pub mod classification_repository;
pub mod connection_manager;
pub mod database;
pub mod dependency_repository;
pub mod errors;
pub mod file_repository;
pub mod graph_repository;
pub mod knowledge_repository;
pub mod literal_repository;
pub mod migrations;
pub mod parse_repository;
pub mod paths;
pub mod reference_repository;
pub mod schema;
pub mod stage_repository;
pub mod symbol_repository;
pub mod types;

use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Result as NapiResult, Task};
use napi_derive::napi;

pub use errors::StorageError;
pub use types::{
    AstArtifactInput, BatchDeleteResult, BatchUpsertResult, CheckpointResult,
    ClassificationQueryOptions, DependencyCandidateCursorOptions, DependencyCandidateRecord,
    DependencyConfigStateRecord, DependencyCounts, DependencyQueryOptions, DependencyRecordInput,
    DirectoryEntryStats, ExportedSymbolQueryOptions, FileClassificationInput, FileCursorOptions,
    FileDependencyBundleInput, FileLiteralBundleInput, FilePrefixCursorOptions, FileQueryOptions,
    FileReferenceBundleInput, FileSymbolBundleInput, FileUpsertInput, FilesBatchLookupResult,
    GraphEdge, GraphEdgePageResult, GraphEdgeQueryOptions, GraphNeighborhoodOptions,
    GraphNeighborhoodResult, GraphNode, GraphNodeDegreeRecord, GraphPathOptions, GraphPathResult,
    GraphQueryFilterOptions, GraphRelatedFileRecord, GraphStatsResult, GraphSyncBatchResult,
    GraphUnresolvedDependencyRecord, GraphVerificationResult, KnowledgeIndexStats,
    KnowledgeSearchHit, KnowledgeSearchOptions, KnowledgeSearchPage, KnowledgeUnitInput,
    KnowledgeUnitTypeCount, LanguageCount, LiteralIndexFileRecord, LiteralReplaceResult,
    LiteralSearchOptions, LiteralSearchPage, ModuleExportInput, ModuleImportInput,
    OwnedParseResultInput, OwnedStoredAstArtifactRecord, ParseCandidateCursorOptions,
    ParseCandidateRecord, ParseResultInput, ParseResultQueryOptions, ProjectStorageInfo,
    ReferenceBatchReplaceResult, ReferenceDeleteResult, ReferenceIndexFileRecord,
    ReferenceQueryOptions, RemoveStorageResult, StageStateInput, StageStateRecord,
    StorageOpenOptions, StorageStats, StorageVerificationResult, StoredAstArtifactRecord,
    StoredClassificationRecord, StoredDependencyRecord, StoredFileRecord,
    StoredKnowledgeUnitRecord, StoredModuleExportRecord, StoredModuleImportRecord,
    StoredParseResultRecord, StoredSourceLiteralRecord, StoredSymbolRecord,
    StoredSymbolReferenceRecord, SymbolCandidateCursorOptions, SymbolCandidateRecord,
    SymbolKindQueryOptions, SymbolNameFrequencyRecord, SymbolPageOptions, SymbolRecordInput,
    SymbolReferenceInput, SymbolSearchOptions,
};

use reference_repository::{
    delete_references_by_file_ids_internal, get_reference_index_file_internal,
    list_reference_index_files_internal, query_incoming_references_by_file_internal,
    query_incoming_references_by_symbol_internal, query_outgoing_references_internal,
    replace_file_references_batch_internal, replace_file_references_internal,
};

use knowledge_repository::{
    delete_knowledge_units_by_ids_internal, get_knowledge_index_stats_internal,
    get_knowledge_unit_internal, get_knowledge_units_by_entity_internal,
    list_knowledge_units_cursor_internal, prune_stale_knowledge_units_internal,
    search_knowledge_units_internal, search_knowledge_units_page_internal,
    upsert_knowledge_units_batch_internal,
};
use literal_repository::{
    delete_literals_by_file_ids_internal, list_literal_index_files_internal,
    replace_file_literals_batch_internal, search_literals_page_internal,
};

use graph_repository::{
    find_graph_path_internal, get_files_related_to_symbol_internal, get_graph_edges_internal,
    get_graph_edges_page_internal, get_graph_neighborhood_internal,
    get_graph_node_by_entity_internal, get_graph_node_internal, get_graph_stats_internal,
    get_symbols_in_file_internal, list_graph_state_candidates_cursor_internal,
    list_high_degree_nodes_internal, list_isolated_files_internal,
    list_unresolved_dependencies_graph_internal, sync_graph_file_states_batch_internal,
    verify_project_graph_internal,
};

use classification_repository::{
    delete_classifications_by_file_ids_internal, get_classifications_by_file_ids_internal,
    get_language_counts_internal, list_classifications_internal,
    upsert_classifications_batch_internal,
};
use connection_manager::{
    close_all_project_storages_internal, close_project_storage_internal, get_open_instance,
    open_project_storage_internal,
    remove_project_storage_internal,
};
use database::{
    checkpoint_project_storage_internal, get_storage_stats_internal,
    verify_project_storage_internal,
};
use dependency_repository::{
    delete_dependencies_by_file_ids_internal, find_importers_by_candidate_paths_internal,
    find_importers_by_target_file_ids_internal, get_dependency_config_state_internal,
    get_dependency_counts_internal, get_file_dependencies_internal, get_file_dependents_internal,
    list_dependencies_by_status_internal, list_dependency_candidates_cursor_internal,
    list_external_packages_cursor_internal, replace_file_dependencies_batch_internal,
    save_dependency_config_state_internal,
};
use file_repository::{
    delete_files_batch_internal, delete_files_by_prefix_internal,
    get_directory_entry_stats_internal, get_file_by_path_internal, get_files_by_directory_internal,
    get_files_by_extension_internal, get_files_by_paths_internal,
    list_files_by_prefix_cursor_internal, list_files_cursor_internal,
    prune_files_before_revision_internal, rename_stored_file_internal, upsert_files_batch_internal,
};
use parse_repository::{
    delete_parse_results_by_file_ids_internal, get_ast_artifact_by_file_id_internal,
    get_parse_results_by_file_ids_internal, list_parse_candidates_cursor_internal,
    list_parse_results_internal, upsert_parse_results_batch_internal,
};
use stage_repository::{
    get_stage_state_internal, list_stage_states_internal, update_stage_state_internal,
    update_stage_states_batch_internal,
};
use symbol_repository::{
    delete_symbols_by_file_ids_internal, find_symbols_by_name_internal, get_child_symbols_internal,
    get_exports_by_file_id_internal, get_imports_by_file_id_internal, get_parent_symbol_internal,
    get_symbol_by_id_internal, get_symbol_name_file_frequencies_internal,
    get_symbols_by_file_id_internal, list_exported_symbols_internal,
    list_symbol_candidates_cursor_internal, list_symbols_by_kind_internal,
    replace_file_symbols_batch_internal,
};

// ── NAPI AsyncTask Definitions ────────────────────────────────────────────────

pub struct OpenProjectStorageTask {
    project_root: String,
    options: Option<StorageOpenOptions>,
}

impl Task for OpenProjectStorageTask {
    type Output = ProjectStorageInfo;
    type JsValue = ProjectStorageInfo;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        open_project_storage_internal(&self.project_root, self.options.clone()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn open_project_storage(
    project_root: String,
    options: Option<StorageOpenOptions>,
) -> AsyncTask<OpenProjectStorageTask> {
    AsyncTask::new(OpenProjectStorageTask {
        project_root,
        options,
    })
}


pub struct CloseProjectStorageTask {
    project_root: String,
}

impl Task for CloseProjectStorageTask {
    type Output = bool;
    type JsValue = bool;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        close_project_storage_internal(&self.project_root).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn close_project_storage(project_root: String) -> AsyncTask<CloseProjectStorageTask> {
    AsyncTask::new(CloseProjectStorageTask { project_root })
}

pub struct CloseAllProjectStoragesTask;

impl Task for CloseAllProjectStoragesTask {
    type Output = u32;
    type JsValue = u32;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        close_all_project_storages_internal().map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn close_all_project_storages() -> AsyncTask<CloseAllProjectStoragesTask> {
    AsyncTask::new(CloseAllProjectStoragesTask)
}

pub struct RemoveProjectStorageTask {
    project_root: String,
    data_dir: Option<String>,
}

impl Task for RemoveProjectStorageTask {
    type Output = RemoveStorageResult;
    type JsValue = RemoveStorageResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        remove_project_storage_internal(&self.project_root, self.data_dir.as_deref())
            .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn remove_project_storage(
    project_root: String,
    data_dir: Option<String>,
) -> AsyncTask<RemoveProjectStorageTask> {
    AsyncTask::new(RemoveProjectStorageTask {
        project_root,
        data_dir,
    })
}

pub struct UpsertFilesBatchTask {
    project_root: String,
    files: Vec<FileUpsertInput>,
}

impl Task for UpsertFilesBatchTask {
    type Output = BatchUpsertResult;
    type JsValue = BatchUpsertResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let files = std::mem::take(&mut self.files);
        upsert_files_batch_internal(&inst, files).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn upsert_files_batch(
    project_root: String,
    files: Vec<FileUpsertInput>,
) -> AsyncTask<UpsertFilesBatchTask> {
    AsyncTask::new(UpsertFilesBatchTask {
        project_root,
        files,
    })
}

pub struct DeleteFilesBatchTask {
    project_root: String,
    relative_paths: Vec<String>,
}

impl Task for DeleteFilesBatchTask {
    type Output = BatchDeleteResult;
    type JsValue = BatchDeleteResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let paths = std::mem::take(&mut self.relative_paths);
        delete_files_batch_internal(&inst, paths).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn delete_files_batch(
    project_root: String,
    relative_paths: Vec<String>,
) -> AsyncTask<DeleteFilesBatchTask> {
    AsyncTask::new(DeleteFilesBatchTask {
        project_root,
        relative_paths,
    })
}

pub struct DeleteFilesByPrefixTask {
    project_root: String,
    prefixes: Vec<String>,
}

impl Task for DeleteFilesByPrefixTask {
    type Output = BatchDeleteResult;
    type JsValue = BatchDeleteResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let prefixes = std::mem::take(&mut self.prefixes);
        delete_files_by_prefix_internal(&inst, prefixes).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn delete_files_by_prefix(
    project_root: String,
    prefixes: Vec<String>,
) -> AsyncTask<DeleteFilesByPrefixTask> {
    AsyncTask::new(DeleteFilesByPrefixTask {
        project_root,
        prefixes,
    })
}

pub struct PruneFilesBeforeRevisionTask {
    project_root: String,
    min_revision: i64,
}

impl Task for PruneFilesBeforeRevisionTask {
    type Output = u32;
    type JsValue = u32;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        prune_files_before_revision_internal(&inst, self.min_revision).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn prune_files_before_revision(
    project_root: String,
    min_revision: i64,
) -> AsyncTask<PruneFilesBeforeRevisionTask> {
    AsyncTask::new(PruneFilesBeforeRevisionTask {
        project_root,
        min_revision,
    })
}

pub struct RenameStoredFileTask {
    project_root: String,
    old_relative_path: String,
    new_relative_path: String,
    new_file_name: String,
    new_parent_dir: String,
    new_extension: String,
    last_observed_revision: i64,
}

impl Task for RenameStoredFileTask {
    type Output = Option<StoredFileRecord>;
    type JsValue = Option<StoredFileRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        rename_stored_file_internal(
            &inst,
            &self.old_relative_path,
            &self.new_relative_path,
            &self.new_file_name,
            &self.new_parent_dir,
            &self.new_extension,
            self.last_observed_revision,
        )
        .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub fn rename_stored_file(
    project_root: String,
    old_relative_path: String,
    new_relative_path: String,
    new_file_name: String,
    new_parent_dir: String,
    new_extension: String,
    last_observed_revision: i64,
) -> AsyncTask<RenameStoredFileTask> {
    AsyncTask::new(RenameStoredFileTask {
        project_root,
        old_relative_path,
        new_relative_path,
        new_file_name,
        new_parent_dir,
        new_extension,
        last_observed_revision,
    })
}

pub struct GetFileByPathTask {
    project_root: String,
    relative_path: String,
}

impl Task for GetFileByPathTask {
    type Output = Option<StoredFileRecord>;
    type JsValue = Option<StoredFileRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_file_by_path_internal(&inst, &self.relative_path).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_file_by_path(
    project_root: String,
    relative_path: String,
) -> AsyncTask<GetFileByPathTask> {
    AsyncTask::new(GetFileByPathTask {
        project_root,
        relative_path,
    })
}

pub struct GetFilesByPathsTask {
    project_root: String,
    relative_paths: Vec<String>,
}

impl Task for GetFilesByPathsTask {
    type Output = FilesBatchLookupResult;
    type JsValue = FilesBatchLookupResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let paths = std::mem::take(&mut self.relative_paths);
        get_files_by_paths_internal(&inst, paths).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_files_by_paths(
    project_root: String,
    relative_paths: Vec<String>,
) -> AsyncTask<GetFilesByPathsTask> {
    AsyncTask::new(GetFilesByPathsTask {
        project_root,
        relative_paths,
    })
}

pub struct GetFilesByDirectoryTask {
    project_root: String,
    parent_dir: String,
    options: Option<FileQueryOptions>,
}

impl Task for GetFilesByDirectoryTask {
    type Output = Vec<StoredFileRecord>;
    type JsValue = Vec<StoredFileRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_files_by_directory_internal(&inst, &self.parent_dir, self.options.clone())
            .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_files_by_directory(
    project_root: String,
    parent_dir: String,
    options: Option<FileQueryOptions>,
) -> AsyncTask<GetFilesByDirectoryTask> {
    AsyncTask::new(GetFilesByDirectoryTask {
        project_root,
        parent_dir,
        options,
    })
}

pub struct GetFilesByExtensionTask {
    project_root: String,
    extension: String,
    options: Option<FileQueryOptions>,
}

impl Task for GetFilesByExtensionTask {
    type Output = Vec<StoredFileRecord>;
    type JsValue = Vec<StoredFileRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_files_by_extension_internal(&inst, &self.extension, self.options.clone())
            .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_files_by_extension(
    project_root: String,
    extension: String,
    options: Option<FileQueryOptions>,
) -> AsyncTask<GetFilesByExtensionTask> {
    AsyncTask::new(GetFilesByExtensionTask {
        project_root,
        extension,
        options,
    })
}

pub struct ListFilesCursorTask {
    project_root: String,
    options: Option<FileCursorOptions>,
}

impl Task for ListFilesCursorTask {
    type Output = Vec<StoredFileRecord>;
    type JsValue = Vec<StoredFileRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_files_cursor_internal(&inst, self.options.clone()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_files_cursor(
    project_root: String,
    options: Option<FileCursorOptions>,
) -> AsyncTask<ListFilesCursorTask> {
    AsyncTask::new(ListFilesCursorTask {
        project_root,
        options,
    })
}

pub struct ListFilesByPrefixCursorTask {
    project_root: String,
    options: Option<FilePrefixCursorOptions>,
}

impl Task for ListFilesByPrefixCursorTask {
    type Output = Vec<StoredFileRecord>;
    type JsValue = Vec<StoredFileRecord>;
    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_files_by_prefix_cursor_internal(&inst, self.options.take().unwrap_or_default())
            .map_err(Into::into)
    }
    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_files_by_prefix_cursor(
    project_root: String,
    options: FilePrefixCursorOptions,
) -> AsyncTask<ListFilesByPrefixCursorTask> {
    AsyncTask::new(ListFilesByPrefixCursorTask {
        project_root,
        options: Some(options),
    })
}

pub struct GetDirectoryEntryStatsTask {
    project_root: String,
    parent_dir: String,
}
impl Task for GetDirectoryEntryStatsTask {
    type Output = DirectoryEntryStats;
    type JsValue = DirectoryEntryStats;
    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_directory_entry_stats_internal(&inst, &self.parent_dir).map_err(Into::into)
    }
    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}
#[napi]
pub fn get_directory_entry_stats(
    project_root: String,
    parent_dir: String,
) -> AsyncTask<GetDirectoryEntryStatsTask> {
    AsyncTask::new(GetDirectoryEntryStatsTask {
        project_root,
        parent_dir,
    })
}

pub struct UpsertClassificationsBatchTask {
    project_root: String,
    records: Vec<FileClassificationInput>,
}

impl Task for UpsertClassificationsBatchTask {
    type Output = BatchUpsertResult;
    type JsValue = BatchUpsertResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let records = std::mem::take(&mut self.records);
        upsert_classifications_batch_internal(&inst, records).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn upsert_classifications_batch(
    project_root: String,
    records: Vec<FileClassificationInput>,
) -> AsyncTask<UpsertClassificationsBatchTask> {
    AsyncTask::new(UpsertClassificationsBatchTask {
        project_root,
        records,
    })
}

pub struct GetClassificationsByFileIdsTask {
    project_root: String,
    file_ids: Vec<i64>,
}

impl Task for GetClassificationsByFileIdsTask {
    type Output = Vec<StoredClassificationRecord>;
    type JsValue = Vec<StoredClassificationRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let ids = std::mem::take(&mut self.file_ids);
        get_classifications_by_file_ids_internal(&inst, ids).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_classifications_by_file_ids(
    project_root: String,
    file_ids: Vec<i64>,
) -> AsyncTask<GetClassificationsByFileIdsTask> {
    AsyncTask::new(GetClassificationsByFileIdsTask {
        project_root,
        file_ids,
    })
}

pub struct ListClassificationsTask {
    project_root: String,
    options: Option<ClassificationQueryOptions>,
}

impl Task for ListClassificationsTask {
    type Output = Vec<StoredClassificationRecord>;
    type JsValue = Vec<StoredClassificationRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_classifications_internal(&inst, self.options.clone()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_classifications(
    project_root: String,
    options: Option<ClassificationQueryOptions>,
) -> AsyncTask<ListClassificationsTask> {
    AsyncTask::new(ListClassificationsTask {
        project_root,
        options,
    })
}

pub struct GetLanguageCountsTask {
    project_root: String,
}
impl Task for GetLanguageCountsTask {
    type Output = Vec<LanguageCount>;
    type JsValue = Vec<LanguageCount>;
    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_language_counts_internal(&inst).map_err(Into::into)
    }
    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}
#[napi]
pub fn get_language_counts(project_root: String) -> AsyncTask<GetLanguageCountsTask> {
    AsyncTask::new(GetLanguageCountsTask { project_root })
}

pub struct DeleteClassificationsByFileIdsTask {
    project_root: String,
    file_ids: Vec<i64>,
}

impl Task for DeleteClassificationsByFileIdsTask {
    type Output = BatchDeleteResult;
    type JsValue = BatchDeleteResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let ids = std::mem::take(&mut self.file_ids);
        delete_classifications_by_file_ids_internal(&inst, ids).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn delete_classifications_by_file_ids(
    project_root: String,
    file_ids: Vec<i64>,
) -> AsyncTask<DeleteClassificationsByFileIdsTask> {
    AsyncTask::new(DeleteClassificationsByFileIdsTask {
        project_root,
        file_ids,
    })
}

pub struct GetStageStateTask {
    project_root: String,
    stage_id: String,
}

impl Task for GetStageStateTask {
    type Output = Option<StageStateRecord>;
    type JsValue = Option<StageStateRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_stage_state_internal(&inst, &self.stage_id).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_stage_state(project_root: String, stage_id: String) -> AsyncTask<GetStageStateTask> {
    AsyncTask::new(GetStageStateTask {
        project_root,
        stage_id,
    })
}

pub struct ListStageStatesTask {
    project_root: String,
}

impl Task for ListStageStatesTask {
    type Output = Vec<StageStateRecord>;
    type JsValue = Vec<StageStateRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_stage_states_internal(&inst).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_stage_states(project_root: String) -> AsyncTask<ListStageStatesTask> {
    AsyncTask::new(ListStageStatesTask { project_root })
}

pub struct UpdateStageStateTask {
    project_root: String,
    state: StageStateInput,
}

impl Task for UpdateStageStateTask {
    type Output = StageStateRecord;
    type JsValue = StageStateRecord;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        update_stage_state_internal(&inst, self.state.clone()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn update_stage_state(
    project_root: String,
    state: StageStateInput,
) -> AsyncTask<UpdateStageStateTask> {
    AsyncTask::new(UpdateStageStateTask {
        project_root,
        state,
    })
}

pub struct UpdateStageStatesBatchTask {
    project_root: String,
    states: Vec<StageStateInput>,
}

impl Task for UpdateStageStatesBatchTask {
    type Output = Vec<StageStateRecord>;
    type JsValue = Vec<StageStateRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let states = std::mem::take(&mut self.states);
        update_stage_states_batch_internal(&inst, states).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn update_stage_states_batch(
    project_root: String,
    states: Vec<StageStateInput>,
) -> AsyncTask<UpdateStageStatesBatchTask> {
    AsyncTask::new(UpdateStageStatesBatchTask {
        project_root,
        states,
    })
}

pub struct CheckpointProjectStorageTask {
    project_root: String,
    mode: Option<String>,
}

impl Task for CheckpointProjectStorageTask {
    type Output = CheckpointResult;
    type JsValue = CheckpointResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        checkpoint_project_storage_internal(&inst, self.mode.as_deref()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn checkpoint_project_storage(
    project_root: String,
    mode: Option<String>,
) -> AsyncTask<CheckpointProjectStorageTask> {
    AsyncTask::new(CheckpointProjectStorageTask { project_root, mode })
}

pub struct VerifyProjectStorageTask {
    project_root: String,
}

impl Task for VerifyProjectStorageTask {
    type Output = StorageVerificationResult;
    type JsValue = StorageVerificationResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        verify_project_storage_internal(&inst).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn verify_project_storage(project_root: String) -> AsyncTask<VerifyProjectStorageTask> {
    AsyncTask::new(VerifyProjectStorageTask { project_root })
}

pub struct GetStorageStatsTask {
    project_root: String,
}

impl Task for GetStorageStatsTask {
    type Output = StorageStats;
    type JsValue = StorageStats;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_storage_stats_internal(&inst).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_storage_stats(project_root: String) -> AsyncTask<GetStorageStatsTask> {
    AsyncTask::new(GetStorageStatsTask { project_root })
}

pub struct ListParseCandidatesCursorTask {
    project_root: String,
    options: Option<ParseCandidateCursorOptions>,
}

impl Task for ListParseCandidatesCursorTask {
    type Output = Vec<ParseCandidateRecord>;
    type JsValue = Vec<ParseCandidateRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_parse_candidates_cursor_internal(&inst, self.options.clone()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_parse_candidates_cursor(
    project_root: String,
    options: Option<ParseCandidateCursorOptions>,
) -> AsyncTask<ListParseCandidatesCursorTask> {
    AsyncTask::new(ListParseCandidatesCursorTask {
        project_root,
        options,
    })
}

pub struct UpsertParseResultsBatchTask {
    project_root: String,
    records: Vec<OwnedParseResultInput>,
}

impl Task for UpsertParseResultsBatchTask {
    type Output = BatchUpsertResult;
    type JsValue = BatchUpsertResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let records = std::mem::take(&mut self.records);
        upsert_parse_results_batch_internal(&inst, records).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn upsert_parse_results_batch(
    project_root: String,
    records: Vec<ParseResultInput>,
) -> AsyncTask<UpsertParseResultsBatchTask> {
    let owned: Vec<OwnedParseResultInput> = records.into_iter().map(Into::into).collect();
    AsyncTask::new(UpsertParseResultsBatchTask {
        project_root,
        records: owned,
    })
}

pub struct GetParseResultsByFileIdsTask {
    project_root: String,
    file_ids: Vec<i64>,
}

impl Task for GetParseResultsByFileIdsTask {
    type Output = Vec<StoredParseResultRecord>;
    type JsValue = Vec<StoredParseResultRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let ids = std::mem::take(&mut self.file_ids);
        get_parse_results_by_file_ids_internal(&inst, ids).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_parse_results_by_file_ids(
    project_root: String,
    file_ids: Vec<i64>,
) -> AsyncTask<GetParseResultsByFileIdsTask> {
    AsyncTask::new(GetParseResultsByFileIdsTask {
        project_root,
        file_ids,
    })
}

pub struct ListParseResultsTask {
    project_root: String,
    options: Option<ParseResultQueryOptions>,
}

impl Task for ListParseResultsTask {
    type Output = Vec<StoredParseResultRecord>;
    type JsValue = Vec<StoredParseResultRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_parse_results_internal(&inst, self.options.clone()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_parse_results(
    project_root: String,
    options: Option<ParseResultQueryOptions>,
) -> AsyncTask<ListParseResultsTask> {
    AsyncTask::new(ListParseResultsTask {
        project_root,
        options,
    })
}

pub struct GetAstArtifactByFileIdTask {
    project_root: String,
    file_id: i64,
}

impl Task for GetAstArtifactByFileIdTask {
    type Output = Option<OwnedStoredAstArtifactRecord>;
    type JsValue = Option<StoredAstArtifactRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_ast_artifact_by_file_id_internal(&inst, self.file_id).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output.map(Into::into))
    }
}

#[napi]
pub fn get_ast_artifact_by_file_id(
    project_root: String,
    file_id: i64,
) -> AsyncTask<GetAstArtifactByFileIdTask> {
    AsyncTask::new(GetAstArtifactByFileIdTask {
        project_root,
        file_id,
    })
}

pub struct DeleteParseResultsByFileIdsTask {
    project_root: String,
    file_ids: Vec<i64>,
}

impl Task for DeleteParseResultsByFileIdsTask {
    type Output = BatchDeleteResult;
    type JsValue = BatchDeleteResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let ids = std::mem::take(&mut self.file_ids);
        delete_parse_results_by_file_ids_internal(&inst, ids).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn delete_parse_results_by_file_ids(
    project_root: String,
    file_ids: Vec<i64>,
) -> AsyncTask<DeleteParseResultsByFileIdsTask> {
    AsyncTask::new(DeleteParseResultsByFileIdsTask {
        project_root,
        file_ids,
    })
}

pub struct ListSymbolCandidatesCursorTask {
    project_root: String,
    options: Option<SymbolCandidateCursorOptions>,
}

impl Task for ListSymbolCandidatesCursorTask {
    type Output = Vec<SymbolCandidateRecord>;
    type JsValue = Vec<SymbolCandidateRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_symbol_candidates_cursor_internal(&inst, self.options.clone()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_symbol_candidates_cursor(
    project_root: String,
    options: Option<SymbolCandidateCursorOptions>,
) -> AsyncTask<ListSymbolCandidatesCursorTask> {
    AsyncTask::new(ListSymbolCandidatesCursorTask {
        project_root,
        options,
    })
}

pub struct ReplaceFileSymbolsBatchTask {
    project_root: String,
    bundles: Vec<FileSymbolBundleInput>,
}

impl Task for ReplaceFileSymbolsBatchTask {
    type Output = BatchUpsertResult;
    type JsValue = BatchUpsertResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let bundles = std::mem::take(&mut self.bundles);
        replace_file_symbols_batch_internal(&inst, bundles).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn replace_file_symbols_batch(
    project_root: String,
    bundles: Vec<FileSymbolBundleInput>,
) -> AsyncTask<ReplaceFileSymbolsBatchTask> {
    AsyncTask::new(ReplaceFileSymbolsBatchTask {
        project_root,
        bundles,
    })
}

pub struct DeleteSymbolsByFileIdsTask {
    project_root: String,
    file_ids: Vec<i64>,
}

impl Task for DeleteSymbolsByFileIdsTask {
    type Output = BatchDeleteResult;
    type JsValue = BatchDeleteResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let ids = std::mem::take(&mut self.file_ids);
        delete_symbols_by_file_ids_internal(&inst, ids).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn delete_symbols_by_file_ids(
    project_root: String,
    file_ids: Vec<i64>,
) -> AsyncTask<DeleteSymbolsByFileIdsTask> {
    AsyncTask::new(DeleteSymbolsByFileIdsTask {
        project_root,
        file_ids,
    })
}

pub struct GetSymbolsByFileIdTask {
    project_root: String,
    file_id: i64,
    options: Option<SymbolPageOptions>,
}

impl Task for GetSymbolsByFileIdTask {
    type Output = Vec<StoredSymbolRecord>;
    type JsValue = Vec<StoredSymbolRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_symbols_by_file_id_internal(&inst, self.file_id, self.options.clone())
            .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_symbols_by_file_id(
    project_root: String,
    file_id: i64,
    options: Option<SymbolPageOptions>,
) -> AsyncTask<GetSymbolsByFileIdTask> {
    AsyncTask::new(GetSymbolsByFileIdTask {
        project_root,
        file_id,
        options,
    })
}

pub struct GetSymbolByIdTask {
    project_root: String,
    symbol_id: String,
}

impl Task for GetSymbolByIdTask {
    type Output = Option<StoredSymbolRecord>;
    type JsValue = Option<StoredSymbolRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_symbol_by_id_internal(&inst, &self.symbol_id).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_symbol_by_id(project_root: String, symbol_id: String) -> AsyncTask<GetSymbolByIdTask> {
    AsyncTask::new(GetSymbolByIdTask {
        project_root,
        symbol_id,
    })
}

pub struct FindSymbolsByNameTask {
    project_root: String,
    options: SymbolSearchOptions,
}

impl Task for FindSymbolsByNameTask {
    type Output = Vec<StoredSymbolRecord>;
    type JsValue = Vec<StoredSymbolRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        find_symbols_by_name_internal(&inst, self.options.clone()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn find_symbols_by_name(
    project_root: String,
    options: SymbolSearchOptions,
) -> AsyncTask<FindSymbolsByNameTask> {
    AsyncTask::new(FindSymbolsByNameTask {
        project_root,
        options,
    })
}

pub struct GetSymbolNameFileFrequenciesTask {
    project_root: String,
    names_lower: Vec<String>,
}

impl Task for GetSymbolNameFileFrequenciesTask {
    type Output = Vec<SymbolNameFrequencyRecord>;
    type JsValue = Vec<SymbolNameFrequencyRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_symbol_name_file_frequencies_internal(&inst, &self.names_lower).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_symbol_name_file_frequencies(
    project_root: String,
    names_lower: Vec<String>,
) -> AsyncTask<GetSymbolNameFileFrequenciesTask> {
    AsyncTask::new(GetSymbolNameFileFrequenciesTask {
        project_root,
        names_lower,
    })
}

pub struct ListSymbolsByKindTask {
    project_root: String,
    options: SymbolKindQueryOptions,
}

impl Task for ListSymbolsByKindTask {
    type Output = Vec<StoredSymbolRecord>;
    type JsValue = Vec<StoredSymbolRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_symbols_by_kind_internal(&inst, self.options.clone()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_symbols_by_kind(
    project_root: String,
    options: SymbolKindQueryOptions,
) -> AsyncTask<ListSymbolsByKindTask> {
    AsyncTask::new(ListSymbolsByKindTask {
        project_root,
        options,
    })
}

pub struct ListExportedSymbolsTask {
    project_root: String,
    options: Option<ExportedSymbolQueryOptions>,
}

impl Task for ListExportedSymbolsTask {
    type Output = Vec<StoredSymbolRecord>;
    type JsValue = Vec<StoredSymbolRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_exported_symbols_internal(&inst, self.options.clone()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_exported_symbols(
    project_root: String,
    options: Option<ExportedSymbolQueryOptions>,
) -> AsyncTask<ListExportedSymbolsTask> {
    AsyncTask::new(ListExportedSymbolsTask {
        project_root,
        options,
    })
}

pub struct GetChildSymbolsTask {
    project_root: String,
    parent_symbol_id: String,
    options: Option<SymbolPageOptions>,
}

impl Task for GetChildSymbolsTask {
    type Output = Vec<StoredSymbolRecord>;
    type JsValue = Vec<StoredSymbolRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_child_symbols_internal(&inst, &self.parent_symbol_id, self.options.clone())
            .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_child_symbols(
    project_root: String,
    parent_symbol_id: String,
    options: Option<SymbolPageOptions>,
) -> AsyncTask<GetChildSymbolsTask> {
    AsyncTask::new(GetChildSymbolsTask {
        project_root,
        parent_symbol_id,
        options,
    })
}

pub struct GetParentSymbolTask {
    project_root: String,
    symbol_id: String,
}

impl Task for GetParentSymbolTask {
    type Output = Option<StoredSymbolRecord>;
    type JsValue = Option<StoredSymbolRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_parent_symbol_internal(&inst, &self.symbol_id).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_parent_symbol(
    project_root: String,
    symbol_id: String,
) -> AsyncTask<GetParentSymbolTask> {
    AsyncTask::new(GetParentSymbolTask {
        project_root,
        symbol_id,
    })
}

pub struct GetImportsByFileIdTask {
    project_root: String,
    file_id: i64,
    options: Option<SymbolPageOptions>,
}

impl Task for GetImportsByFileIdTask {
    type Output = Vec<StoredModuleImportRecord>;
    type JsValue = Vec<StoredModuleImportRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_imports_by_file_id_internal(&inst, self.file_id, self.options.clone())
            .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_imports_by_file_id(
    project_root: String,
    file_id: i64,
    options: Option<SymbolPageOptions>,
) -> AsyncTask<GetImportsByFileIdTask> {
    AsyncTask::new(GetImportsByFileIdTask {
        project_root,
        file_id,
        options,
    })
}

pub struct GetExportsByFileIdTask {
    project_root: String,
    file_id: i64,
    options: Option<SymbolPageOptions>,
}

impl Task for GetExportsByFileIdTask {
    type Output = Vec<StoredModuleExportRecord>;
    type JsValue = Vec<StoredModuleExportRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_exports_by_file_id_internal(&inst, self.file_id, self.options.clone())
            .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_exports_by_file_id(
    project_root: String,
    file_id: i64,
    options: Option<SymbolPageOptions>,
) -> AsyncTask<GetExportsByFileIdTask> {
    AsyncTask::new(GetExportsByFileIdTask {
        project_root,
        file_id,
        options,
    })
}

pub struct ListDependencyCandidatesCursorTask {
    project_root: String,
    options: Option<DependencyCandidateCursorOptions>,
}

impl Task for ListDependencyCandidatesCursorTask {
    type Output = Vec<DependencyCandidateRecord>;
    type JsValue = Vec<DependencyCandidateRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_dependency_candidates_cursor_internal(&inst, self.options.clone()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_dependency_candidates_cursor(
    project_root: String,
    options: Option<DependencyCandidateCursorOptions>,
) -> AsyncTask<ListDependencyCandidatesCursorTask> {
    AsyncTask::new(ListDependencyCandidatesCursorTask {
        project_root,
        options,
    })
}

pub struct ReplaceFileDependenciesBatchTask {
    project_root: String,
    bundles: Vec<FileDependencyBundleInput>,
}

impl Task for ReplaceFileDependenciesBatchTask {
    type Output = BatchUpsertResult;
    type JsValue = BatchUpsertResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let bundles = std::mem::take(&mut self.bundles);
        replace_file_dependencies_batch_internal(&inst, bundles).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn replace_file_dependencies_batch(
    project_root: String,
    bundles: Vec<FileDependencyBundleInput>,
) -> AsyncTask<ReplaceFileDependenciesBatchTask> {
    AsyncTask::new(ReplaceFileDependenciesBatchTask {
        project_root,
        bundles,
    })
}

pub struct DeleteDependenciesByFileIdsTask {
    project_root: String,
    file_ids: Vec<i64>,
}

impl Task for DeleteDependenciesByFileIdsTask {
    type Output = BatchDeleteResult;
    type JsValue = BatchDeleteResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let ids = std::mem::take(&mut self.file_ids);
        delete_dependencies_by_file_ids_internal(&inst, ids).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn delete_dependencies_by_file_ids(
    project_root: String,
    file_ids: Vec<i64>,
) -> AsyncTask<DeleteDependenciesByFileIdsTask> {
    AsyncTask::new(DeleteDependenciesByFileIdsTask {
        project_root,
        file_ids,
    })
}

pub struct GetDependencyConfigStateTask {
    project_root: String,
}

impl Task for GetDependencyConfigStateTask {
    type Output = Option<DependencyConfigStateRecord>;
    type JsValue = Option<DependencyConfigStateRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_dependency_config_state_internal(&inst).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_dependency_config_state(
    project_root: String,
) -> AsyncTask<GetDependencyConfigStateTask> {
    AsyncTask::new(GetDependencyConfigStateTask { project_root })
}

pub struct SaveDependencyConfigStateTask {
    project_root: String,
    config_fingerprint: String,
    resolution_mode: String,
    config_json: String,
    diagnostics_json: Option<String>,
}

impl Task for SaveDependencyConfigStateTask {
    type Output = DependencyConfigStateRecord;
    type JsValue = DependencyConfigStateRecord;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        save_dependency_config_state_internal(
            &inst,
            &self.config_fingerprint,
            &self.resolution_mode,
            &self.config_json,
            self.diagnostics_json.as_deref(),
        )
        .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn save_dependency_config_state(
    project_root: String,
    config_fingerprint: String,
    resolution_mode: String,
    config_json: String,
    diagnostics_json: Option<String>,
) -> AsyncTask<SaveDependencyConfigStateTask> {
    AsyncTask::new(SaveDependencyConfigStateTask {
        project_root,
        config_fingerprint,
        resolution_mode,
        config_json,
        diagnostics_json,
    })
}

pub struct GetFileDependenciesTask {
    project_root: String,
    file_id: i64,
    options: Option<DependencyQueryOptions>,
}

impl Task for GetFileDependenciesTask {
    type Output = Vec<StoredDependencyRecord>;
    type JsValue = Vec<StoredDependencyRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_file_dependencies_internal(&inst, self.file_id, self.options.clone())
            .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_file_dependencies(
    project_root: String,
    file_id: i64,
    options: Option<DependencyQueryOptions>,
) -> AsyncTask<GetFileDependenciesTask> {
    AsyncTask::new(GetFileDependenciesTask {
        project_root,
        file_id,
        options,
    })
}

pub struct GetFileDependentsTask {
    project_root: String,
    target_file_id: i64,
    options: Option<DependencyQueryOptions>,
}

impl Task for GetFileDependentsTask {
    type Output = Vec<StoredDependencyRecord>;
    type JsValue = Vec<StoredDependencyRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_file_dependents_internal(&inst, self.target_file_id, self.options.clone())
            .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_file_dependents(
    project_root: String,
    target_file_id: i64,
    options: Option<DependencyQueryOptions>,
) -> AsyncTask<GetFileDependentsTask> {
    AsyncTask::new(GetFileDependentsTask {
        project_root,
        target_file_id,
        options,
    })
}

pub struct ListDependenciesByStatusTask {
    project_root: String,
    options: Option<DependencyQueryOptions>,
}

impl Task for ListDependenciesByStatusTask {
    type Output = Vec<StoredDependencyRecord>;
    type JsValue = Vec<StoredDependencyRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_dependencies_by_status_internal(&inst, self.options.clone()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_dependencies_by_status(
    project_root: String,
    options: Option<DependencyQueryOptions>,
) -> AsyncTask<ListDependenciesByStatusTask> {
    AsyncTask::new(ListDependenciesByStatusTask {
        project_root,
        options,
    })
}

pub struct GetDependencyCountsTask {
    project_root: String,
    file_id: Option<i64>,
}

impl Task for GetDependencyCountsTask {
    type Output = DependencyCounts;
    type JsValue = DependencyCounts;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_dependency_counts_internal(&inst, self.file_id).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_dependency_counts(
    project_root: String,
    file_id: Option<i64>,
) -> AsyncTask<GetDependencyCountsTask> {
    AsyncTask::new(GetDependencyCountsTask {
        project_root,
        file_id,
    })
}

pub struct ListExternalPackagesCursorTask {
    project_root: String,
    after_package_name: Option<String>,
    limit: Option<u32>,
}
impl Task for ListExternalPackagesCursorTask {
    type Output = Vec<String>;
    type JsValue = Vec<String>;
    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_external_packages_cursor_internal(&inst, self.after_package_name.take(), self.limit)
            .map_err(Into::into)
    }
    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}
#[napi]
pub fn list_external_packages_cursor(
    project_root: String,
    after_package_name: Option<String>,
    limit: Option<u32>,
) -> AsyncTask<ListExternalPackagesCursorTask> {
    AsyncTask::new(ListExternalPackagesCursorTask {
        project_root,
        after_package_name,
        limit,
    })
}

pub struct FindImportersByCandidatePathsTask {
    project_root: String,
    paths: Vec<String>,
    limit: Option<u32>,
    after_importer_file_id: Option<i64>,
}

impl Task for FindImportersByCandidatePathsTask {
    type Output = Vec<i64>;
    type JsValue = Vec<i64>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let paths = std::mem::take(&mut self.paths);
        find_importers_by_candidate_paths_internal(
            &inst,
            paths,
            self.limit,
            self.after_importer_file_id,
        )
        .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn find_importers_by_candidate_paths(
    project_root: String,
    paths: Vec<String>,
    limit: Option<u32>,
    after_importer_file_id: Option<i64>,
) -> AsyncTask<FindImportersByCandidatePathsTask> {
    AsyncTask::new(FindImportersByCandidatePathsTask {
        project_root,
        paths,
        limit,
        after_importer_file_id,
    })
}

pub struct FindImportersByTargetFileIdsTask {
    project_root: String,
    target_file_ids: Vec<i64>,
    limit: Option<u32>,
    after_importer_file_id: Option<i64>,
}

impl Task for FindImportersByTargetFileIdsTask {
    type Output = Vec<i64>;
    type JsValue = Vec<i64>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let ids = std::mem::take(&mut self.target_file_ids);
        find_importers_by_target_file_ids_internal(
            &inst,
            ids,
            self.limit,
            self.after_importer_file_id,
        )
        .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn find_importers_by_target_file_ids(
    project_root: String,
    target_file_ids: Vec<i64>,
    limit: Option<u32>,
    after_importer_file_id: Option<i64>,
) -> AsyncTask<FindImportersByTargetFileIdsTask> {
    AsyncTask::new(FindImportersByTargetFileIdsTask {
        project_root,
        target_file_ids,
        limit,
        after_importer_file_id,
    })
}

// ── Phase 6: Project Graph Engine NAPI AsyncTasks ─────────────────────────────

pub struct GetGraphNodeTask {
    project_root: String,
    node_id: String,
}

impl Task for GetGraphNodeTask {
    type Output = Option<GraphNode>;
    type JsValue = Option<GraphNode>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_graph_node_internal(&inst, &self.node_id).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_graph_node(project_root: String, node_id: String) -> AsyncTask<GetGraphNodeTask> {
    AsyncTask::new(GetGraphNodeTask {
        project_root,
        node_id,
    })
}

pub struct GetGraphNodeByEntityTask {
    project_root: String,
    entity_type: String,
    entity_id: String,
}

impl Task for GetGraphNodeByEntityTask {
    type Output = Option<GraphNode>;
    type JsValue = Option<GraphNode>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_graph_node_by_entity_internal(&inst, &self.entity_type, &self.entity_id)
            .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_graph_node_by_entity(
    project_root: String,
    entity_type: String,
    entity_id: String,
) -> AsyncTask<GetGraphNodeByEntityTask> {
    AsyncTask::new(GetGraphNodeByEntityTask {
        project_root,
        entity_type,
        entity_id,
    })
}

pub struct GetGraphEdgesTask {
    project_root: String,
    node_id: String,
    options: Option<GraphEdgeQueryOptions>,
}

impl Task for GetGraphEdgesTask {
    type Output = Vec<GraphEdge>;
    type JsValue = Vec<GraphEdge>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_graph_edges_internal(&inst, &self.node_id, self.options.take()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_graph_edges(
    project_root: String,
    node_id: String,
    options: Option<GraphEdgeQueryOptions>,
) -> AsyncTask<GetGraphEdgesTask> {
    AsyncTask::new(GetGraphEdgesTask {
        project_root,
        node_id,
        options,
    })
}

pub struct GetGraphEdgesPageTask {
    project_root: String,
    node_id: String,
    options: Option<GraphEdgeQueryOptions>,
}

impl Task for GetGraphEdgesPageTask {
    type Output = GraphEdgePageResult;
    type JsValue = GraphEdgePageResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_graph_edges_page_internal(&inst, &self.node_id, self.options.take()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_graph_edges_page(
    project_root: String,
    node_id: String,
    options: Option<GraphEdgeQueryOptions>,
) -> AsyncTask<GetGraphEdgesPageTask> {
    AsyncTask::new(GetGraphEdgesPageTask {
        project_root,
        node_id,
        options,
    })
}

pub struct GetGraphNeighborhoodTask {
    project_root: String,
    options: Option<GraphNeighborhoodOptions>,
}

impl Task for GetGraphNeighborhoodTask {
    type Output = GraphNeighborhoodResult;
    type JsValue = GraphNeighborhoodResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let opts = self.options.take().unwrap_or_default();
        get_graph_neighborhood_internal(&inst, opts).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_graph_neighborhood(
    project_root: String,
    options: GraphNeighborhoodOptions,
) -> AsyncTask<GetGraphNeighborhoodTask> {
    AsyncTask::new(GetGraphNeighborhoodTask {
        project_root,
        options: Some(options),
    })
}

pub struct FindGraphPathTask {
    project_root: String,
    options: Option<GraphPathOptions>,
}

impl Task for FindGraphPathTask {
    type Output = GraphPathResult;
    type JsValue = GraphPathResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let opts = self.options.take().unwrap_or_default();
        find_graph_path_internal(&inst, opts).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn find_graph_path(
    project_root: String,
    options: GraphPathOptions,
) -> AsyncTask<FindGraphPathTask> {
    AsyncTask::new(FindGraphPathTask {
        project_root,
        options: Some(options),
    })
}

pub struct GetGraphStatsTask {
    project_root: String,
}

impl Task for GetGraphStatsTask {
    type Output = GraphStatsResult;
    type JsValue = GraphStatsResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_graph_stats_internal(&inst).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_graph_stats(project_root: String) -> AsyncTask<GetGraphStatsTask> {
    AsyncTask::new(GetGraphStatsTask { project_root })
}

pub struct ListIsolatedFilesTask {
    project_root: String,
    options: Option<GraphQueryFilterOptions>,
}

impl Task for ListIsolatedFilesTask {
    type Output = Vec<GraphNode>;
    type JsValue = Vec<GraphNode>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_isolated_files_internal(&inst, self.options.take()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_isolated_files(
    project_root: String,
    options: Option<GraphQueryFilterOptions>,
) -> AsyncTask<ListIsolatedFilesTask> {
    AsyncTask::new(ListIsolatedFilesTask {
        project_root,
        options,
    })
}

pub struct ListHighDegreeNodesTask {
    project_root: String,
    options: Option<GraphQueryFilterOptions>,
}

impl Task for ListHighDegreeNodesTask {
    type Output = Vec<GraphNodeDegreeRecord>;
    type JsValue = Vec<GraphNodeDegreeRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_high_degree_nodes_internal(&inst, self.options.take()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_high_degree_nodes(
    project_root: String,
    options: Option<GraphQueryFilterOptions>,
) -> AsyncTask<ListHighDegreeNodesTask> {
    AsyncTask::new(ListHighDegreeNodesTask {
        project_root,
        options,
    })
}

pub struct GetSymbolsInFileTask {
    project_root: String,
    file_id: i64,
    limit: Option<u32>,
    offset: Option<u32>,
}

impl Task for GetSymbolsInFileTask {
    type Output = Vec<GraphNode>;
    type JsValue = Vec<GraphNode>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_symbols_in_file_internal(&inst, self.file_id, self.limit, self.offset)
            .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_symbols_in_file(
    project_root: String,
    file_id: i64,
    limit: Option<u32>,
    offset: Option<u32>,
) -> AsyncTask<GetSymbolsInFileTask> {
    AsyncTask::new(GetSymbolsInFileTask {
        project_root,
        file_id,
        limit,
        offset,
    })
}

pub struct GetFilesRelatedToSymbolTask {
    project_root: String,
    symbol_id: String,
    limit: Option<u32>,
}

impl Task for GetFilesRelatedToSymbolTask {
    type Output = Vec<GraphRelatedFileRecord>;
    type JsValue = Vec<GraphRelatedFileRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_files_related_to_symbol_internal(&inst, &self.symbol_id, self.limit).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_files_related_to_symbol(
    project_root: String,
    symbol_id: String,
    limit: Option<u32>,
) -> AsyncTask<GetFilesRelatedToSymbolTask> {
    AsyncTask::new(GetFilesRelatedToSymbolTask {
        project_root,
        symbol_id,
        limit,
    })
}

pub struct ListUnresolvedDependenciesGraphTask {
    project_root: String,
    options: Option<GraphQueryFilterOptions>,
}

impl Task for ListUnresolvedDependenciesGraphTask {
    type Output = Vec<GraphUnresolvedDependencyRecord>;
    type JsValue = Vec<GraphUnresolvedDependencyRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_unresolved_dependencies_graph_internal(&inst, self.options.take()).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_unresolved_dependencies_graph(
    project_root: String,
    options: Option<GraphQueryFilterOptions>,
) -> AsyncTask<ListUnresolvedDependenciesGraphTask> {
    AsyncTask::new(ListUnresolvedDependenciesGraphTask {
        project_root,
        options,
    })
}

pub struct ListGraphStateCandidatesCursorTask {
    project_root: String,
    after_file_id: Option<i64>,
    limit: Option<u32>,
}

impl Task for ListGraphStateCandidatesCursorTask {
    type Output = Vec<i64>;
    type JsValue = Vec<i64>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_graph_state_candidates_cursor_internal(&inst, self.after_file_id, self.limit)
            .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_graph_state_candidates_cursor(
    project_root: String,
    after_file_id: Option<i64>,
    limit: Option<u32>,
) -> AsyncTask<ListGraphStateCandidatesCursorTask> {
    AsyncTask::new(ListGraphStateCandidatesCursorTask {
        project_root,
        after_file_id,
        limit,
    })
}

pub struct SyncGraphFileStatesBatchTask {
    project_root: String,
    file_ids: Vec<i64>,
    graph_version: u32,
}

impl Task for SyncGraphFileStatesBatchTask {
    type Output = GraphSyncBatchResult;
    type JsValue = GraphSyncBatchResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let ids = std::mem::take(&mut self.file_ids);
        sync_graph_file_states_batch_internal(&inst, ids, self.graph_version).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn sync_graph_file_states_batch(
    project_root: String,
    file_ids: Vec<i64>,
    graph_version: u32,
) -> AsyncTask<SyncGraphFileStatesBatchTask> {
    AsyncTask::new(SyncGraphFileStatesBatchTask {
        project_root,
        file_ids,
        graph_version,
    })
}

pub struct VerifyProjectGraphTask {
    project_root: String,
    expected_graph_version: u32,
}

impl Task for VerifyProjectGraphTask {
    type Output = GraphVerificationResult;
    type JsValue = GraphVerificationResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        verify_project_graph_internal(&inst, self.expected_graph_version).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn verify_project_graph(
    project_root: String,
    expected_graph_version: u32,
) -> AsyncTask<VerifyProjectGraphTask> {
    AsyncTask::new(VerifyProjectGraphTask {
        project_root,
        expected_graph_version,
    })
}

// ── Phase 7: Knowledge Index Engine NAPI AsyncTasks ───────────────────────────

pub struct UpsertKnowledgeUnitsBatchTask {
    project_root: String,
    replace_file_ids: Vec<i64>,
    units: Vec<KnowledgeUnitInput>,
}

impl Task for UpsertKnowledgeUnitsBatchTask {
    type Output = BatchUpsertResult;
    type JsValue = BatchUpsertResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let fids = std::mem::take(&mut self.replace_file_ids);
        let units = std::mem::take(&mut self.units);
        upsert_knowledge_units_batch_internal(&inst, fids, units).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn upsert_knowledge_units_batch(
    project_root: String,
    replace_file_ids: Vec<i64>,
    units: Vec<KnowledgeUnitInput>,
) -> AsyncTask<UpsertKnowledgeUnitsBatchTask> {
    AsyncTask::new(UpsertKnowledgeUnitsBatchTask {
        project_root,
        replace_file_ids,
        units,
    })
}

pub struct DeleteKnowledgeUnitsByIdsTask {
    project_root: String,
    unit_ids: Vec<String>,
}

impl Task for DeleteKnowledgeUnitsByIdsTask {
    type Output = BatchDeleteResult;
    type JsValue = BatchDeleteResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let ids = std::mem::take(&mut self.unit_ids);
        delete_knowledge_units_by_ids_internal(&inst, ids).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn delete_knowledge_units_by_ids(
    project_root: String,
    unit_ids: Vec<String>,
) -> AsyncTask<DeleteKnowledgeUnitsByIdsTask> {
    AsyncTask::new(DeleteKnowledgeUnitsByIdsTask {
        project_root,
        unit_ids,
    })
}

pub struct PruneStaleKnowledgeUnitsTask {
    project_root: String,
    current_version: u32,
    valid_non_file_unit_ids: Option<Vec<String>>,
}

impl Task for PruneStaleKnowledgeUnitsTask {
    type Output = BatchDeleteResult;
    type JsValue = BatchDeleteResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let ids = self.valid_non_file_unit_ids.take();
        prune_stale_knowledge_units_internal(&inst, self.current_version, ids).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn prune_stale_knowledge_units(
    project_root: String,
    current_version: u32,
    valid_non_file_unit_ids: Option<Vec<String>>,
) -> AsyncTask<PruneStaleKnowledgeUnitsTask> {
    AsyncTask::new(PruneStaleKnowledgeUnitsTask {
        project_root,
        current_version,
        valid_non_file_unit_ids,
    })
}

pub struct GetKnowledgeUnitTask {
    project_root: String,
    unit_id: String,
}

impl Task for GetKnowledgeUnitTask {
    type Output = Option<StoredKnowledgeUnitRecord>;
    type JsValue = Option<StoredKnowledgeUnitRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_knowledge_unit_internal(&inst, &self.unit_id).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_knowledge_unit(
    project_root: String,
    unit_id: String,
) -> AsyncTask<GetKnowledgeUnitTask> {
    AsyncTask::new(GetKnowledgeUnitTask {
        project_root,
        unit_id,
    })
}

pub struct GetKnowledgeUnitsByEntityTask {
    project_root: String,
    entity_type: String,
    entity_id: String,
}

impl Task for GetKnowledgeUnitsByEntityTask {
    type Output = Vec<StoredKnowledgeUnitRecord>;
    type JsValue = Vec<StoredKnowledgeUnitRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_knowledge_units_by_entity_internal(&inst, &self.entity_type, &self.entity_id)
            .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_knowledge_units_by_entity(
    project_root: String,
    entity_type: String,
    entity_id: String,
) -> AsyncTask<GetKnowledgeUnitsByEntityTask> {
    AsyncTask::new(GetKnowledgeUnitsByEntityTask {
        project_root,
        entity_type,
        entity_id,
    })
}

pub struct ListKnowledgeUnitsCursorTask {
    project_root: String,
    unit_type: Option<String>,
    after_unit_id: Option<String>,
    limit: Option<u32>,
}

impl Task for ListKnowledgeUnitsCursorTask {
    type Output = Vec<StoredKnowledgeUnitRecord>;
    type JsValue = Vec<StoredKnowledgeUnitRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_knowledge_units_cursor_internal(
            &inst,
            self.unit_type.take(),
            self.after_unit_id.take(),
            self.limit,
        )
        .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_knowledge_units_cursor(
    project_root: String,
    unit_type: Option<String>,
    after_unit_id: Option<String>,
    limit: Option<u32>,
) -> AsyncTask<ListKnowledgeUnitsCursorTask> {
    AsyncTask::new(ListKnowledgeUnitsCursorTask {
        project_root,
        unit_type,
        after_unit_id,
        limit,
    })
}

pub struct SearchKnowledgeUnitsTask {
    project_root: String,
    options: Option<KnowledgeSearchOptions>,
}

impl Task for SearchKnowledgeUnitsTask {
    type Output = Vec<KnowledgeSearchHit>;
    type JsValue = Vec<KnowledgeSearchHit>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        let opts = self.options.take().unwrap_or_default();
        search_knowledge_units_internal(&inst, opts).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn search_knowledge_units(
    project_root: String,
    options: KnowledgeSearchOptions,
) -> AsyncTask<SearchKnowledgeUnitsTask> {
    AsyncTask::new(SearchKnowledgeUnitsTask {
        project_root,
        options: Some(options),
    })
}

pub struct SearchKnowledgeUnitsPageTask {
    project_root: String,
    options: Option<KnowledgeSearchOptions>,
}
impl Task for SearchKnowledgeUnitsPageTask {
    type Output = KnowledgeSearchPage;
    type JsValue = KnowledgeSearchPage;
    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        search_knowledge_units_page_internal(&inst, self.options.take().unwrap_or_default())
            .map_err(Into::into)
    }
    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}
#[napi]
pub fn search_knowledge_units_page(
    project_root: String,
    options: KnowledgeSearchOptions,
) -> AsyncTask<SearchKnowledgeUnitsPageTask> {
    AsyncTask::new(SearchKnowledgeUnitsPageTask {
        project_root,
        options: Some(options),
    })
}

pub struct GetKnowledgeIndexStatsTask {
    project_root: String,
}

impl Task for GetKnowledgeIndexStatsTask {
    type Output = KnowledgeIndexStats;
    type JsValue = KnowledgeIndexStats;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_knowledge_index_stats_internal(&inst).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_knowledge_index_stats(project_root: String) -> AsyncTask<GetKnowledgeIndexStatsTask> {
    AsyncTask::new(GetKnowledgeIndexStatsTask { project_root })
}

// ── v10 Symbol Reference Repository N-API Exports ─────────────────────────────

pub struct ReplaceFileReferencesTask {
    project_root: String,
    bundle: FileReferenceBundleInput,
}

impl Task for ReplaceFileReferencesTask {
    type Output = ReferenceBatchReplaceResult;
    type JsValue = ReferenceBatchReplaceResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        replace_file_references_internal(&inst, &self.bundle).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn replace_file_references(
    project_root: String,
    bundle: FileReferenceBundleInput,
) -> AsyncTask<ReplaceFileReferencesTask> {
    AsyncTask::new(ReplaceFileReferencesTask {
        project_root,
        bundle,
    })
}

pub struct ReplaceFileReferencesBatchTask {
    project_root: String,
    bundles: Vec<FileReferenceBundleInput>,
}

impl Task for ReplaceFileReferencesBatchTask {
    type Output = ReferenceBatchReplaceResult;
    type JsValue = ReferenceBatchReplaceResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        replace_file_references_batch_internal(&inst, &self.bundles).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn replace_file_references_batch(
    project_root: String,
    bundles: Vec<FileReferenceBundleInput>,
) -> AsyncTask<ReplaceFileReferencesBatchTask> {
    AsyncTask::new(ReplaceFileReferencesBatchTask {
        project_root,
        bundles,
    })
}

pub struct DeleteReferencesByFileIdsTask {
    project_root: String,
    file_ids: Vec<i64>,
}

impl Task for DeleteReferencesByFileIdsTask {
    type Output = ReferenceDeleteResult;
    type JsValue = ReferenceDeleteResult;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        delete_references_by_file_ids_internal(&inst, &self.file_ids).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn delete_references_by_file_ids(
    project_root: String,
    file_ids: Vec<i64>,
) -> AsyncTask<DeleteReferencesByFileIdsTask> {
    AsyncTask::new(DeleteReferencesByFileIdsTask {
        project_root,
        file_ids,
    })
}

pub struct QueryOutgoingReferencesTask {
    project_root: String,
    file_id: i64,
    options: Option<ReferenceQueryOptions>,
}

impl Task for QueryOutgoingReferencesTask {
    type Output = Vec<StoredSymbolReferenceRecord>;
    type JsValue = Vec<StoredSymbolReferenceRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        query_outgoing_references_internal(&inst, self.file_id, self.options.clone())
            .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn query_outgoing_references(
    project_root: String,
    file_id: i64,
    options: Option<ReferenceQueryOptions>,
) -> AsyncTask<QueryOutgoingReferencesTask> {
    AsyncTask::new(QueryOutgoingReferencesTask {
        project_root,
        file_id,
        options,
    })
}

pub struct QueryIncomingReferencesBySymbolTask {
    project_root: String,
    target_symbol_id: String,
    options: Option<ReferenceQueryOptions>,
}

impl Task for QueryIncomingReferencesBySymbolTask {
    type Output = Vec<StoredSymbolReferenceRecord>;
    type JsValue = Vec<StoredSymbolReferenceRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        query_incoming_references_by_symbol_internal(
            &inst,
            &self.target_symbol_id,
            self.options.clone(),
        )
        .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn query_incoming_references_by_symbol(
    project_root: String,
    target_symbol_id: String,
    options: Option<ReferenceQueryOptions>,
) -> AsyncTask<QueryIncomingReferencesBySymbolTask> {
    AsyncTask::new(QueryIncomingReferencesBySymbolTask {
        project_root,
        target_symbol_id,
        options,
    })
}

pub struct QueryIncomingReferencesByFileTask {
    project_root: String,
    target_file_id: i64,
    options: Option<ReferenceQueryOptions>,
}

impl Task for QueryIncomingReferencesByFileTask {
    type Output = Vec<StoredSymbolReferenceRecord>;
    type JsValue = Vec<StoredSymbolReferenceRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        query_incoming_references_by_file_internal(&inst, self.target_file_id, self.options.clone())
            .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn query_incoming_references_by_file(
    project_root: String,
    target_file_id: i64,
    options: Option<ReferenceQueryOptions>,
) -> AsyncTask<QueryIncomingReferencesByFileTask> {
    AsyncTask::new(QueryIncomingReferencesByFileTask {
        project_root,
        target_file_id,
        options,
    })
}

pub struct GetReferenceIndexFileTask {
    project_root: String,
    file_id: i64,
}

impl Task for GetReferenceIndexFileTask {
    type Output = Option<ReferenceIndexFileRecord>;
    type JsValue = Option<ReferenceIndexFileRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        get_reference_index_file_internal(&inst, self.file_id).map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn get_reference_index_file(
    project_root: String,
    file_id: i64,
) -> AsyncTask<GetReferenceIndexFileTask> {
    AsyncTask::new(GetReferenceIndexFileTask {
        project_root,
        file_id,
    })
}

pub struct ListReferenceIndexFilesTask {
    project_root: String,
    index_status: Option<String>,
    after_file_id: Option<i64>,
    limit: Option<u32>,
}

impl Task for ListReferenceIndexFilesTask {
    type Output = Vec<ReferenceIndexFileRecord>;
    type JsValue = Vec<ReferenceIndexFileRecord>;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_reference_index_files_internal(
            &inst,
            self.index_status.as_deref(),
            self.after_file_id,
            self.limit,
        )
        .map_err(Into::into)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn list_reference_index_files(
    project_root: String,
    index_status: Option<String>,
    after_file_id: Option<i64>,
    limit: Option<u32>,
) -> AsyncTask<ListReferenceIndexFilesTask> {
    AsyncTask::new(ListReferenceIndexFilesTask {
        project_root,
        index_status,
        after_file_id,
        limit,
    })
}

// ── v12 Source Literal Index N-API Exports ───────────────────────────────────

pub struct ReplaceFileLiteralsBatchTask {
    project_root: String,
    bundles: Vec<FileLiteralBundleInput>,
}
impl Task for ReplaceFileLiteralsBatchTask {
    type Output = LiteralReplaceResult;
    type JsValue = LiteralReplaceResult;
    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        replace_file_literals_batch_internal(&inst, self.bundles.clone()).map_err(Into::into)
    }
    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}
#[napi]
pub fn replace_file_literals_batch(
    project_root: String,
    bundles: Vec<FileLiteralBundleInput>,
) -> AsyncTask<ReplaceFileLiteralsBatchTask> {
    AsyncTask::new(ReplaceFileLiteralsBatchTask {
        project_root,
        bundles,
    })
}

pub struct DeleteLiteralsByFileIdsTask {
    project_root: String,
    file_ids: Vec<i64>,
}
impl Task for DeleteLiteralsByFileIdsTask {
    type Output = u32;
    type JsValue = u32;
    fn compute(&mut self) -> NapiResult<u32> {
        let inst = get_open_instance(&self.project_root)?;
        delete_literals_by_file_ids_internal(&inst, self.file_ids.clone()).map_err(Into::into)
    }
    fn resolve(&mut self, _: Env, output: u32) -> NapiResult<u32> {
        Ok(output)
    }
}
#[napi]
pub fn delete_literals_by_file_ids(
    project_root: String,
    file_ids: Vec<i64>,
) -> AsyncTask<DeleteLiteralsByFileIdsTask> {
    AsyncTask::new(DeleteLiteralsByFileIdsTask {
        project_root,
        file_ids,
    })
}

pub struct ListLiteralIndexFilesTask {
    project_root: String,
    offset: u32,
    limit: u32,
}
impl Task for ListLiteralIndexFilesTask {
    type Output = Vec<LiteralIndexFileRecord>;
    type JsValue = Vec<LiteralIndexFileRecord>;
    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        list_literal_index_files_internal(&inst, self.offset, self.limit).map_err(Into::into)
    }
    fn resolve(&mut self, _: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}
#[napi]
pub fn list_literal_index_files(
    project_root: String,
    offset: Option<u32>,
    limit: Option<u32>,
) -> AsyncTask<ListLiteralIndexFilesTask> {
    AsyncTask::new(ListLiteralIndexFilesTask {
        project_root,
        offset: offset.unwrap_or(0),
        limit: limit.unwrap_or(200),
    })
}

pub struct SearchLiteralsPageTask {
    project_root: String,
    options: LiteralSearchOptions,
}
impl Task for SearchLiteralsPageTask {
    type Output = LiteralSearchPage;
    type JsValue = LiteralSearchPage;
    fn compute(&mut self) -> NapiResult<Self::Output> {
        let inst = get_open_instance(&self.project_root)?;
        search_literals_page_internal(&inst, self.options.clone()).map_err(Into::into)
    }
    fn resolve(&mut self, _: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}
#[napi]
pub fn search_literals_page(
    project_root: String,
    options: LiteralSearchOptions,
) -> AsyncTask<SearchLiteralsPageTask> {
    AsyncTask::new(SearchLiteralsPageTask {
        project_root,
        options,
    })
}

pub fn get_storage_write_epoch_internal(project_root: &str) -> Result<u64, StorageError> {
    let inst = get_open_instance(project_root)?;
    let _op = inst.begin_op()?;
    Ok(inst.current_write_epoch())
}

#[napi]
pub fn get_storage_write_epoch(project_root: String) -> napi::Result<i64> {
    let epoch = get_storage_write_epoch_internal(&project_root).map_err(napi::Error::from)?;
    Ok(epoch as i64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;
    use std::thread;

    use crate::storage::paths::{sha256_hex, validate_relative_path};
    use crate::storage::types::{SourceLiteralInput, CURRENT_SCHEMA_VERSION, STORAGE_ENGINE_VERSION};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TempSandbox {
        base: PathBuf,
        project_a: PathBuf,
        project_b: PathBuf,
        data_dir: PathBuf,
    }

    impl TempSandbox {
        fn new(label: &str) -> Self {
            let id = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
            let pid = std::process::id();
            let base = std::env::temp_dir().join(format!("codetraxis_p51_{label}_{pid}_{id}"));
            let project_a = base.join("project_a");
            let project_b = base.join("project_b");
            let data_dir = base.join("appdata");
            fs::create_dir_all(&project_a).unwrap();
            fs::create_dir_all(&project_b).unwrap();
            fs::create_dir_all(&data_dir).unwrap();
            Self {
                base,
                project_a,
                project_b,
                data_dir,
            }
        }
    }

    impl Drop for TempSandbox {
        fn drop(&mut self) {
            let _ = close_project_storage_internal(&self.project_a.to_string_lossy());
            let _ = close_project_storage_internal(&self.project_b.to_string_lossy());
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    fn make_file(
        path: &str,
        name: &str,
        parent: &str,
        ext: &str,
        size: i64,
        rev: i64,
    ) -> FileUpsertInput {
        FileUpsertInput {
            relative_path: path.to_string(),
            file_name: name.to_string(),
            parent_dir: parent.to_string(),
            extension: ext.to_string(),
            entry_type: "file".to_string(),
            size_bytes: size,
            modified_ms: 1_700_000_000_000,
            content_hash: Some(format!("hash_{path}_{rev}")),
            last_observed_revision: rev,
        }
    }

    #[test]
    fn test_sha256_fips_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn test_path_safety_and_isolation() {
        let sb = TempSandbox::new("path_safety");
        let inside_data = sb.project_a.join(".codetraxis");
        fs::create_dir_all(&inside_data).unwrap();

        let err = open_project_storage_internal(
            &sb.project_a.to_string_lossy(),
            Some(StorageOpenOptions {
                data_dir: Some(inside_data.to_string_lossy().into_owned()),
                ..Default::default()
            }),
        )
        .unwrap_err();
        assert!(matches!(err, StorageError::UnsafeDatabasePath(_)));

        assert!(validate_relative_path("src/index.ts").is_ok());
        assert!(validate_relative_path("").is_err());
        assert!(validate_relative_path("../escape.ts").is_err());
        assert!(validate_relative_path("/abs/path.ts").is_err());
        assert!(validate_relative_path("win\\slash.ts").is_err());
        assert!(validate_relative_path("a//b.ts").is_err());
    }

    #[test]
    fn test_lifecycle_reopen_future_version_and_rollback() {
        let sb = TempSandbox::new("lifecycle");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();

        let info1 = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str.clone()),
                ..Default::default()
            }),
        )
        .unwrap();
        assert!(!info1.reopened);
        assert!(info1.fts5_available);
        assert_eq!(info1.schema_version, CURRENT_SCHEMA_VERSION);
        assert!(!Path::new(&info1.db_path).starts_with(&sb.project_a));

        // Repeated open while open reuses instance cleanly
        let info_dup = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str.clone()),
                ..Default::default()
            }),
        )
        .unwrap();
        assert!(info_dup.reopened);
        assert_eq!(info1.project_id, info_dup.project_id);

        let inst = get_open_instance(&root_a).unwrap();
        let up = upsert_files_batch_internal(
            &inst,
            vec![
                make_file("src/a.ts", "a.ts", "src", ".TS", 120, 1),
                make_file("src/b.rs", "b.rs", "src", "rs", 240, 1),
            ],
        )
        .unwrap();
        assert_eq!(up.inserted, 2);
        assert_eq!(up.updated, 0);

        // Atomic rollback if batch contains invalid row
        let bad_res = upsert_files_batch_internal(
            &inst,
            vec![
                make_file("src/c.ts", "c.ts", "src", "ts", 50, 1),
                make_file("../bad.ts", "bad.ts", "..", "ts", 50, 1),
            ],
        );
        assert!(bad_res.is_err());
        assert!(get_file_by_path_internal(&inst, "src/c.ts")
            .unwrap()
            .is_none());

        // Close and reopen preserves records
        assert!(close_project_storage_internal(&root_a).unwrap());
        assert!(get_open_instance(&root_a).is_err());

        let info2 = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str.clone()),
                ..Default::default()
            }),
        )
        .unwrap();
        assert!(info2.reopened);
        let inst2 = get_open_instance(&root_a).unwrap();
        assert!(get_file_by_path_internal(&inst2, "src/a.ts")
            .unwrap()
            .is_some());

        // Simulate unsupported future schema version
        close_project_storage_internal(&root_a).unwrap();
        {
            let conn = rusqlite::Connection::open(&info1.db_path).unwrap();
            conn.pragma_update(None, "user_version", 99u32).unwrap();
        }
        let ver_err = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                ..Default::default()
            }),
        )
        .unwrap_err();
        assert!(matches!(
            ver_err,
            StorageError::UnsupportedSchemaVersion {
                found: 99,
                supported: CURRENT_SCHEMA_VERSION
            }
        ));
    }

    #[test]
    fn test_batch_crud_rename_queries_and_cache() {
        let sb = TempSandbox::new("crud_cache");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();

        open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                cache_max_entries: Some(2),
                cache_max_bytes: Some(16_384),
                ..Default::default()
            }),
        )
        .unwrap();
        let inst = get_open_instance(&root_a).unwrap();

        let batch1 = vec![
            make_file("src/a.ts", "a.ts", "src", ".TS", 10, 1),
            make_file("src/b.ts", "b.ts", "src", "ts", 20, 1),
            make_file("src/c.rs", "c.rs", "src", "rs", 30, 1),
        ];
        let r1 = upsert_files_batch_internal(&inst, batch1.clone()).unwrap();
        assert_eq!((r1.inserted, r1.updated, r1.unchanged), (3, 0, 0));

        // Repeat identical batch -> 100% unchanged
        let r2 = upsert_files_batch_internal(&inst, batch1).unwrap();
        assert_eq!((r2.inserted, r2.updated, r2.unchanged), (0, 0, 3));

        // Populate cache and force FIFO eviction (max_entries = 2)
        assert!(get_file_by_path_internal(&inst, "src/a.ts")
            .unwrap()
            .is_some());
        assert!(get_file_by_path_internal(&inst, "src/b.ts")
            .unwrap()
            .is_some());
        assert!(get_file_by_path_internal(&inst, "src/c.rs")
            .unwrap()
            .is_some());
        // Cache hit on b.ts & c.rs, miss on evicted a.ts
        let batch_lookup = get_files_by_paths_internal(
            &inst,
            vec![
                "src/b.ts".to_string(),
                "src/c.rs".to_string(),
                "src/missing.ts".to_string(),
            ],
        )
        .unwrap();
        assert_eq!(batch_lookup.cache_hits, 2);
        assert_eq!(batch_lookup.db_hits, 0);
        assert_eq!(batch_lookup.missing_paths, vec!["src/missing.ts"]);

        let stats = get_storage_stats_internal(&inst).unwrap();
        assert!(stats.cache_evictions >= 1);
        assert!(stats.cache_hits >= 2);
        assert!(stats.cache_entries <= 2);

        // Update invalidates stale cache entry immediately
        let original_b = get_file_by_path_internal(&inst, "src/b.ts")
            .unwrap()
            .unwrap();
        upsert_files_batch_internal(
            &inst,
            vec![make_file("src/b.ts", "b.ts", "src", "ts", 999, 2)],
        )
        .unwrap();
        let refreshed_b = get_file_by_path_internal(&inst, "src/b.ts")
            .unwrap()
            .unwrap();
        assert_eq!(refreshed_b.file_id, original_b.file_id);
        assert_eq!(refreshed_b.size_bytes, 999);

        // Rename preserves file_id and clears old path from cache & DB
        let moved = rename_stored_file_internal(
            &inst,
            "src/b.ts",
            "src/b_renamed.ts",
            "b_renamed.ts",
            "src",
            "ts",
            3,
        )
        .unwrap()
        .unwrap();
        assert_eq!(moved.file_id, original_b.file_id);
        assert!(get_file_by_path_internal(&inst, "src/b.ts")
            .unwrap()
            .is_none());

        // Directory & extension filters
        let ts_files = get_files_by_extension_internal(&inst, ".ts", None).unwrap();
        assert_eq!(ts_files.len(), 2);
        let dir_files = get_files_by_directory_internal(&inst, "src", None).unwrap();
        assert_eq!(dir_files.len(), 3);

        // Delete batch
        let del = delete_files_batch_internal(
            &inst,
            vec!["src/a.ts".to_string(), "src/never.ts".to_string()],
        )
        .unwrap();
        assert_eq!((del.deleted, del.not_found), (1, 1));
    }

    #[test]
    fn test_stage_state_isolation_concurrency_and_verify() {
        let sb = TempSandbox::new("concurrent");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();
        let root_b = sb.project_b.to_string_lossy().into_owned();

        // Keep an actual user source file to confirm remove_project_storage never touches it
        let user_file_a = sb.project_a.join("keep_me.ts");
        fs::write(&user_file_a, "export const keep = true;\n").unwrap();

        open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str.clone()),
                max_readers: Some(4),
                ..Default::default()
            }),
        )
        .unwrap();
        open_project_storage_internal(
            &root_b,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str.clone()),
                ..Default::default()
            }),
        )
        .unwrap();

        let inst_a = get_open_instance(&root_a).unwrap();
        let inst_b = get_open_instance(&root_b).unwrap();
        assert_ne!(inst_a.project_id, inst_b.project_id);

        upsert_files_batch_internal(
            &inst_a,
            vec![make_file("only_a.ts", "only_a.ts", "", "ts", 10, 1)],
        )
        .unwrap();
        assert!(get_file_by_path_internal(&inst_b, "only_a.ts")
            .unwrap()
            .is_none());

        let stage = update_stage_state_internal(
            &inst_a,
            StageStateInput {
                stage_id: "discovery".to_string(),
                stage_version: 1,
                input_revision: 1,
                input_fingerprint: Some("fp_v1_rev1".to_string()),
                output_revision: 1,
                status: "completed".to_string(),
                started_at_ms: Some(100),
                completed_at_ms: Some(115),
                error_info: None,
                retry_count: Some(0),
                invalidation_reason: None,
                checkpoint_meta: Some("{\"count\":1}".to_string()),
            },
        )
        .unwrap();
        assert_eq!(stage.status, "completed");
        assert_eq!(stage.project_id, inst_a.project_id);
        assert_eq!(stage.input_fingerprint, "fp_v1_rev1");
        assert_eq!(stage.checkpoint_meta.as_deref(), Some("{\"count\":1}"));
        assert_eq!(list_stage_states_internal(&inst_a).unwrap().len(), 1);
        assert_eq!(list_stage_states_internal(&inst_b).unwrap().len(), 0);

        // Enforce bounded checkpoint_meta size (no AST/source payloads)
        let huge_meta = "x".repeat(types::MAX_CHECKPOINT_META_BYTES + 1);
        let too_large = update_stage_state_internal(
            &inst_a,
            StageStateInput {
                stage_id: "discovery".to_string(),
                stage_version: 1,
                input_revision: 2,
                input_fingerprint: Some("fp".to_string()),
                output_revision: 1,
                status: "running".to_string(),
                started_at_ms: Some(200),
                completed_at_ms: None,
                error_info: None,
                retry_count: Some(1),
                invalidation_reason: None,
                checkpoint_meta: Some(huge_meta),
            },
        );
        assert!(matches!(
            too_large,
            Err(StorageError::InputLimitExceeded {
                operation: "checkpoint_meta",
                ..
            })
        ));

        // Concurrent 1 writer + 4 readers on project A
        thread::scope(|s| {
            let w_inst = Arc::clone(&inst_a);
            s.spawn(move || {
                for b in 0..10 {
                    let mut batch = Vec::with_capacity(25);
                    for i in 0..25 {
                        let p = format!("mod/f_{b}_{i}.ts");
                        batch.push(make_file(
                            &p,
                            &format!("f_{b}_{i}.ts"),
                            "mod",
                            "ts",
                            128,
                            b + 2,
                        ));
                    }
                    upsert_files_batch_internal(&w_inst, batch).unwrap();
                }
            });
            for _ in 0..4 {
                let r_inst = Arc::clone(&inst_a);
                s.spawn(move || {
                    for _ in 0..30 {
                        let _ = get_file_by_path_internal(&r_inst, "only_a.ts").unwrap();
                        let _ = get_files_by_directory_internal(&r_inst, "mod", None).unwrap();
                    }
                });
            }
        });

        let cp = checkpoint_project_storage_internal(&inst_a, Some("truncate")).unwrap();
        assert_eq!(cp.busy, 0);

        let verify = verify_project_storage_internal(&inst_a).unwrap();
        assert!(verify.ok);
        assert_eq!(verify.integrity_check.to_ascii_lowercase(), "ok");
        assert_eq!(verify.journal_mode.to_ascii_lowercase(), "wal");
        assert!(verify.fts5_available);

        // Removing project A index must not close B or delete user source files in A
        let rm = remove_project_storage_internal(&root_a, Some(&data_dir_str)).unwrap();
        assert!(rm.removed);
        assert!(user_file_a.exists());
        assert!(get_open_instance(&root_b).is_ok());
    }

    #[test]
    fn test_v1_to_v2_migration_preserves_files_and_maps_invalidated_to_stale() {
        let sb = TempSandbox::new("migrate_v1_v2");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();
        let resolved =
            paths::resolve_project_storage_paths(&root_a, Some(&data_dir_str), true).unwrap();

        {
            let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE schema_migrations (
                     version INTEGER PRIMARY KEY,
                     description TEXT NOT NULL,
                     applied_at_ms INTEGER NOT NULL
                 );
                 CREATE TABLE storage_metadata (
                     id INTEGER PRIMARY KEY CHECK (id = 1),
                     schema_version INTEGER NOT NULL,
                     storage_engine_version TEXT NOT NULL,
                     project_id TEXT NOT NULL,
                     canonical_root TEXT NOT NULL,
                     created_at_ms INTEGER NOT NULL,
                     last_migration_at_ms INTEGER NOT NULL,
                     updated_at_ms INTEGER NOT NULL
                 );
                 CREATE TABLE files (
                     file_id INTEGER PRIMARY KEY AUTOINCREMENT,
                     relative_path TEXT NOT NULL UNIQUE,
                     file_name TEXT NOT NULL,
                     parent_dir TEXT NOT NULL,
                     extension TEXT NOT NULL,
                     entry_type TEXT NOT NULL,
                     size_bytes INTEGER NOT NULL,
                     modified_ms INTEGER NOT NULL,
                     content_hash TEXT,
                     last_observed_revision INTEGER NOT NULL,
                     created_at_ms INTEGER NOT NULL,
                     updated_at_ms INTEGER NOT NULL
                 );
                 CREATE TABLE index_stage_state (
                     stage_id TEXT PRIMARY KEY,
                     stage_version INTEGER NOT NULL,
                     input_revision INTEGER NOT NULL,
                     output_revision INTEGER NOT NULL,
                     status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed', 'invalidated')),
                     started_at_ms INTEGER,
                     completed_at_ms INTEGER,
                     error_info TEXT,
                     invalidation_reason TEXT,
                     updated_at_ms INTEGER NOT NULL
                 );
                 PRAGMA user_version = 1;",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO schema_migrations (version, description, applied_at_ms) VALUES (1, 'v1', 100)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO storage_metadata VALUES (1, 1, 'v1', ?1, ?2, 100, 100, 100)",
                rusqlite::params![resolved.project_id, resolved.canonical_root_str],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO files (relative_path, file_name, parent_dir, extension, entry_type, size_bytes, modified_ms, content_hash, last_observed_revision, created_at_ms, updated_at_ms)
                 VALUES ('src/keep.ts', 'keep.ts', 'src', 'ts', 'file', 42, 100, 'h1', 1, 100, 100)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO index_stage_state VALUES ('project_discovery', 1, 1, 1, 'invalidated', 10, 20, NULL, 'file changed', 100)",
                [],
            )
            .unwrap();
        }

        let info = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(info.schema_version, CURRENT_SCHEMA_VERSION);
        assert!(info.reopened);

        let inst = get_open_instance(&root_a).unwrap();
        let file = get_file_by_path_internal(&inst, "src/keep.ts")
            .unwrap()
            .unwrap();
        assert_eq!(file.size_bytes, 42);

        let migrated_stage = get_stage_state_internal(&inst, "project_discovery")
            .unwrap()
            .unwrap();
        assert_eq!(migrated_stage.status, "stale");
        assert_eq!(migrated_stage.project_id, resolved.project_id);
        assert_eq!(migrated_stage.retry_count, 0);

        // Verify all Phase 5.2 statuses work post-migration
        let queued = update_stage_state_internal(
            &inst,
            StageStateInput {
                stage_id: "file_classification".to_string(),
                stage_version: 1,
                input_revision: 1,
                input_fingerprint: Some("fp2".to_string()),
                output_revision: 0,
                status: "blocked".to_string(),
                started_at_ms: None,
                completed_at_ms: None,
                error_info: None,
                retry_count: Some(0),
                invalidation_reason: Some("upstream stale".to_string()),
                checkpoint_meta: None,
            },
        )
        .unwrap();
        assert_eq!(queued.status, "blocked");
    }

    #[test]
    fn test_prefix_delete_and_prune_before_revision() {
        let sb = TempSandbox::new("prefix_prune");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();

        open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                ..Default::default()
            }),
        )
        .unwrap();
        let inst = get_open_instance(&root_a).unwrap();

        upsert_files_batch_internal(
            &inst,
            vec![
                make_file("src/a.ts", "a.ts", "src", "ts", 10, 1),
                make_file("src/nested/b.ts", "b.ts", "src/nested", "ts", 20, 1),
                make_file("src/nested2/c.ts", "c.ts", "src/nested2", "ts", 30, 1),
                make_file("keep/d.ts", "d.ts", "keep", "ts", 40, 2),
            ],
        )
        .unwrap();

        // Populate cache to verify prefix invalidation
        assert!(get_file_by_path_internal(&inst, "src/nested/b.ts")
            .unwrap()
            .is_some());
        assert!(get_file_by_path_internal(&inst, "src/nested2/c.ts")
            .unwrap()
            .is_some());

        // Delete "src/nested" subtree: must NOT delete "src/nested2/c.ts"!
        let del = delete_files_by_prefix_internal(&inst, vec!["src/nested".to_string()]).unwrap();
        assert_eq!(del.deleted, 1);
        assert!(get_file_by_path_internal(&inst, "src/nested/b.ts")
            .unwrap()
            .is_none());
        assert!(get_file_by_path_internal(&inst, "src/nested2/c.ts")
            .unwrap()
            .is_some());

        // Prune records older than revision 2 -> removes rev 1 entries ("src/a.ts", "src/nested2/c.ts")
        let pruned = prune_files_before_revision_internal(&inst, 2).unwrap();
        assert_eq!(pruned, 2);
        assert!(get_file_by_path_internal(&inst, "keep/d.ts")
            .unwrap()
            .is_some());
        assert_eq!(get_storage_stats_internal(&inst).unwrap().file_count, 1);
    }

    #[test]
    fn test_v2_to_v3_migration_and_classification_fk_cascade_and_rollback() {
        let sb = TempSandbox::new("v2_to_v3_class");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();
        let resolved =
            paths::resolve_project_storage_paths(&root_a, Some(&data_dir_str), true).unwrap();

        // Construct a real Phase 5.2 schema v2 database on disk
        {
            let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE schema_migrations (
                     version INTEGER PRIMARY KEY,
                     description TEXT NOT NULL,
                     applied_at_ms INTEGER NOT NULL
                 );
                 CREATE TABLE storage_metadata (
                     id INTEGER PRIMARY KEY CHECK (id = 1),
                     schema_version INTEGER NOT NULL,
                     storage_engine_version TEXT NOT NULL,
                     project_id TEXT NOT NULL,
                     canonical_root TEXT NOT NULL,
                     created_at_ms INTEGER NOT NULL,
                     last_migration_at_ms INTEGER NOT NULL,
                     updated_at_ms INTEGER NOT NULL
                 );
                 CREATE TABLE files (
                     file_id INTEGER PRIMARY KEY AUTOINCREMENT,
                     relative_path TEXT NOT NULL UNIQUE,
                     file_name TEXT NOT NULL,
                     parent_dir TEXT NOT NULL,
                     extension TEXT NOT NULL,
                     entry_type TEXT NOT NULL,
                     size_bytes INTEGER NOT NULL,
                     modified_ms INTEGER NOT NULL,
                     content_hash TEXT,
                     last_observed_revision INTEGER NOT NULL,
                     created_at_ms INTEGER NOT NULL,
                     updated_at_ms INTEGER NOT NULL
                 );
                 CREATE TABLE index_stage_state (
                     stage_id TEXT PRIMARY KEY,
                     project_id TEXT NOT NULL,
                     stage_version INTEGER NOT NULL,
                     input_revision INTEGER NOT NULL,
                     input_fingerprint TEXT NOT NULL DEFAULT '',
                     output_revision INTEGER NOT NULL,
                     status TEXT NOT NULL,
                     started_at_ms INTEGER,
                     completed_at_ms INTEGER,
                     error_info TEXT,
                     retry_count INTEGER NOT NULL DEFAULT 0,
                     invalidation_reason TEXT,
                     checkpoint_meta TEXT,
                     updated_at_ms INTEGER NOT NULL
                 );
                 PRAGMA user_version = 2;",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO schema_migrations VALUES (1, 'v1', 100), (2, 'v2', 100)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO storage_metadata VALUES (1, 2, 'v2', ?1, ?2, 100, 100, 100)",
                rusqlite::params![resolved.project_id, resolved.canonical_root_str],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO files (relative_path, file_name, parent_dir, extension, entry_type, size_bytes, modified_ms, content_hash, last_observed_revision, created_at_ms, updated_at_ms)
                 VALUES ('src/Button.tsx', 'Button.tsx', 'src', 'tsx', 'file', 120, 100, NULL, 1, 100, 100)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO index_stage_state VALUES ('project-discovery', ?1, 1, 1, 'fp1', 1, 'completed', 10, 20, NULL, 0, NULL, NULL, 100)",
                rusqlite::params![resolved.project_id],
            )
            .unwrap();
        }

        let info = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(info.schema_version, CURRENT_SCHEMA_VERSION);
        let inst = get_open_instance(&root_a).unwrap();

        // Keyset cursor pagination
        let cursor_rows = list_files_cursor_internal(
            &inst,
            Some(FileCursorOptions {
                after_file_id: Some(0),
                limit: Some(10),
                entry_type: Some("file".to_string()),
            }),
        )
        .unwrap();
        assert_eq!(cursor_rows.len(), 1);
        let fid = cursor_rows[0].file_id;

        // Upsert classification + unchanged skip
        let cls_in = FileClassificationInput {
            file_id: fid,
            classifier_version: 1,
            file_role: "source".to_string(),
            language: "TSX".to_string(),
            artifact_kind: "component".to_string(),
            is_generated: false,
            is_declaration: false,
            is_test: false,
            is_configuration: false,
            confidence: 0.9,
            classification_reason: "rule:react-component".to_string(),
            input_fingerprint: "fp_cls_1".to_string(),
        };
        let up1 = upsert_classifications_batch_internal(&inst, vec![cls_in.clone()]).unwrap();
        assert_eq!((up1.inserted, up1.updated, up1.unchanged), (1, 0, 0));
        let up_dup = upsert_classifications_batch_internal(&inst, vec![cls_in.clone()]).unwrap();
        assert_eq!(
            (up_dup.inserted, up_dup.updated, up_dup.unchanged),
            (0, 0, 1)
        );

        // Atomic rollback if referencing non-existent file_id (FK violation)
        let bad_cls = upsert_classifications_batch_internal(
            &inst,
            vec![
                FileClassificationInput {
                    classifier_version: 2,
                    input_fingerprint: "fp_cls_2".to_string(),
                    ..cls_in
                },
                FileClassificationInput {
                    file_id: 999_999,
                    classifier_version: 2,
                    file_role: "source".to_string(),
                    language: "TSX".to_string(),
                    artifact_kind: "component".to_string(),
                    is_generated: false,
                    is_declaration: false,
                    is_test: false,
                    is_configuration: false,
                    confidence: 0.9,
                    classification_reason: "missing".to_string(),
                    input_fingerprint: "bad".to_string(),
                },
            ],
        );
        assert!(bad_cls.is_err());
        let fetched = get_classifications_by_file_ids_internal(&inst, vec![fid]).unwrap();
        assert_eq!(fetched.len(), 1);
        assert_eq!(fetched[0].classifier_version, 1);

        // Deleting file from `files` cascades to delete classification automatically!
        delete_files_batch_internal(&inst, vec!["src/Button.tsx".to_string()]).unwrap();
        assert_eq!(list_classifications_internal(&inst, None).unwrap().len(), 0);
    }

    #[test]
    fn test_v3_to_v4_migration_and_parse_repository() {
        let sb = TempSandbox::new("mig_v3_v4");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();
        let resolved =
            paths::resolve_project_storage_paths(&root_a, Some(&data_dir_str), true).unwrap();

        {
            let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            conn.execute_batch(
                "PRAGMA foreign_keys = ON;
                 CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, description TEXT NOT NULL, applied_at_ms INTEGER NOT NULL);
                 CREATE TABLE storage_metadata (id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL, storage_engine_version TEXT NOT NULL, project_id TEXT NOT NULL, canonical_root TEXT NOT NULL, created_at_ms INTEGER NOT NULL, last_migration_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE files (file_id INTEGER PRIMARY KEY AUTOINCREMENT, relative_path TEXT NOT NULL UNIQUE, file_name TEXT NOT NULL, parent_dir TEXT NOT NULL, extension TEXT NOT NULL, entry_type TEXT NOT NULL CHECK (entry_type IN ('file', 'folder')), size_bytes INTEGER NOT NULL, modified_ms INTEGER NOT NULL, content_hash TEXT, last_observed_revision INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE index_stage_state (stage_id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT '', stage_version INTEGER NOT NULL, input_revision INTEGER NOT NULL, input_fingerprint TEXT NOT NULL DEFAULT '', output_revision INTEGER NOT NULL, status TEXT NOT NULL, started_at_ms INTEGER, completed_at_ms INTEGER, error_info TEXT, retry_count INTEGER NOT NULL DEFAULT 0, invalidation_reason TEXT, checkpoint_meta TEXT, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE file_classifications (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, classifier_version INTEGER NOT NULL, file_role TEXT NOT NULL, language TEXT NOT NULL, artifact_kind TEXT NOT NULL, is_generated INTEGER NOT NULL, is_declaration INTEGER NOT NULL, is_test INTEGER NOT NULL, is_configuration INTEGER NOT NULL, confidence REAL NOT NULL, classification_reason TEXT NOT NULL, input_fingerprint TEXT NOT NULL, classified_at_ms INTEGER NOT NULL);
                 PRAGMA user_version = 3;",
            ).unwrap();
            conn.execute(
                "INSERT INTO storage_metadata VALUES (1, 3, 'v3', ?1, ?2, 100, 100, 100)",
                rusqlite::params![resolved.project_id, resolved.canonical_root_str],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO files (relative_path, file_name, parent_dir, extension, entry_type, size_bytes, modified_ms, content_hash, last_observed_revision, created_at_ms, updated_at_ms)
                 VALUES ('src/app.ts', 'app.ts', 'src', 'ts', 'file', 256, 500, NULL, 1, 100, 100)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO file_classifications VALUES (1, ?1, 1, 'source', 'TypeScript', 'source-module', 0, 0, 0, 0, 0.9, 'ext:ts', 'fp', 100)",
                rusqlite::params![resolved.project_id],
            )
            .unwrap();
        }

        let info = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(info.schema_version, CURRENT_SCHEMA_VERSION);

        let inst = get_open_instance(&root_a).unwrap();
        let candidates = list_parse_candidates_cursor_internal(&inst, None).unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].language.as_deref(), Some("TypeScript"));
        let fid = candidates[0].file_id;

        let parse_in = OwnedParseResultInput {
            file_id: fid,
            parser_id: "babel".to_string(),
            parser_version: "7.29.2".to_string(),
            parser_config_fingerprint: "cfg1".to_string(),
            ast_normalization_version: 1,
            language: "typescript".to_string(),
            status: "completed".to_string(),
            content_hash: Some("abc123".to_string()),
            file_size_bytes: 256,
            modified_ms: 500,
            parse_fingerprint: "pfp1".to_string(),
            diagnostics_json: None,
            diagnostics_count: 0,
            node_count: 12,
            parse_duration_ms: 1.5,
            ast_artifact: Some(types::OwnedAstArtifactInput {
                ast_format: "normalized-ast-v1".to_string(),
                ast_normalization_version: 1,
                compression: "deflate".to_string(),
                uncompressed_bytes: 40,
                node_count: 12,
                payload: vec![1, 2, 3, 4],
            }),
        };

        let r1 = upsert_parse_results_batch_internal(&inst, vec![parse_in.clone()]).unwrap();
        assert_eq!((r1.inserted, r1.updated, r1.unchanged), (1, 0, 0));

        let r_dup = upsert_parse_results_batch_internal(&inst, vec![parse_in.clone()]).unwrap();
        assert_eq!((r_dup.inserted, r_dup.updated, r_dup.unchanged), (0, 0, 1));

        let loaded_art = get_ast_artifact_by_file_id_internal(&inst, fid)
            .unwrap()
            .unwrap();
        assert_eq!(loaded_art.payload, vec![1, 2, 3, 4]);

        // Atomic rollback when one item hits FK error
        let bad = upsert_parse_results_batch_internal(
            &inst,
            vec![
                OwnedParseResultInput {
                    status: "syntax_error".to_string(),
                    parse_fingerprint: "pfp_err".to_string(),
                    diagnostics_json: Some("[]".to_string()),
                    ast_artifact: None,
                    ..parse_in
                },
                OwnedParseResultInput {
                    file_id: 999_999,
                    status: "unsupported".to_string(),
                    parse_fingerprint: "pfp_missing".to_string(),
                    diagnostics_json: None,
                    ast_artifact: None,
                    parser_id: "babel".to_string(),
                    parser_version: "7.29.2".to_string(),
                    parser_config_fingerprint: "cfg1".to_string(),
                    ast_normalization_version: 1,
                    language: "unknown".to_string(),
                    content_hash: None,
                    file_size_bytes: 0,
                    modified_ms: 0,
                    diagnostics_count: 0,
                    node_count: 0,
                    parse_duration_ms: 0.0,
                },
            ],
        );
        assert!(bad.is_err());
        let check_res = get_parse_results_by_file_ids_internal(&inst, vec![fid]).unwrap();
        assert_eq!(check_res.len(), 1);
        assert_eq!(check_res[0].status, "completed");

        // Deleting file cascades to parse_results and ast_artifacts
        delete_files_batch_internal(&inst, vec!["src/app.ts".to_string()]).unwrap();
        assert_eq!(list_parse_results_internal(&inst, None).unwrap().len(), 0);
        assert!(get_ast_artifact_by_file_id_internal(&inst, fid)
            .unwrap()
            .is_none());
    }

    #[test]
    fn test_v4_to_v5_migration_and_symbol_repository() {
        let sb = TempSandbox::new("mig_v4_v5");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();
        let resolved =
            paths::resolve_project_storage_paths(&root_a, Some(&data_dir_str), true).unwrap();

        {
            let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            conn.execute_batch(
                "PRAGMA foreign_keys = ON;
                 CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, description TEXT NOT NULL, applied_at_ms INTEGER NOT NULL);
                 CREATE TABLE storage_metadata (id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL, storage_engine_version TEXT NOT NULL, project_id TEXT NOT NULL, canonical_root TEXT NOT NULL, created_at_ms INTEGER NOT NULL, last_migration_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE files (file_id INTEGER PRIMARY KEY AUTOINCREMENT, relative_path TEXT NOT NULL UNIQUE, file_name TEXT NOT NULL, parent_dir TEXT NOT NULL, extension TEXT NOT NULL, entry_type TEXT NOT NULL CHECK (entry_type IN ('file', 'folder')), size_bytes INTEGER NOT NULL, modified_ms INTEGER NOT NULL, content_hash TEXT, last_observed_revision INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE index_stage_state (stage_id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT '', stage_version INTEGER NOT NULL, input_revision INTEGER NOT NULL, input_fingerprint TEXT NOT NULL DEFAULT '', output_revision INTEGER NOT NULL, status TEXT NOT NULL, started_at_ms INTEGER, completed_at_ms INTEGER, error_info TEXT, retry_count INTEGER NOT NULL DEFAULT 0, invalidation_reason TEXT, checkpoint_meta TEXT, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE file_classifications (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, classifier_version INTEGER NOT NULL, file_role TEXT NOT NULL, language TEXT NOT NULL, artifact_kind TEXT NOT NULL, is_generated INTEGER NOT NULL, is_declaration INTEGER NOT NULL, is_test INTEGER NOT NULL, is_configuration INTEGER NOT NULL, confidence REAL NOT NULL, classification_reason TEXT NOT NULL, input_fingerprint TEXT NOT NULL, classified_at_ms INTEGER NOT NULL);
                 CREATE TABLE parse_results (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, parser_id TEXT NOT NULL, parser_version TEXT NOT NULL, parser_config_fingerprint TEXT NOT NULL, ast_normalization_version INTEGER NOT NULL, language TEXT NOT NULL, status TEXT NOT NULL, content_hash TEXT, file_size_bytes INTEGER NOT NULL, modified_ms INTEGER NOT NULL, parse_fingerprint TEXT NOT NULL, diagnostics_json TEXT, diagnostics_count INTEGER NOT NULL DEFAULT 0, node_count INTEGER NOT NULL DEFAULT 0, parse_duration_ms REAL NOT NULL DEFAULT 0.0, parsed_at_ms INTEGER NOT NULL);
                 CREATE TABLE ast_artifacts (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, ast_format TEXT NOT NULL, ast_normalization_version INTEGER NOT NULL, compression TEXT NOT NULL, uncompressed_bytes INTEGER NOT NULL, stored_bytes INTEGER NOT NULL, node_count INTEGER NOT NULL, payload BLOB NOT NULL, updated_at_ms INTEGER NOT NULL);
                 PRAGMA user_version = 4;",
            ).unwrap();
            conn.execute(
                "INSERT INTO storage_metadata VALUES (1, 4, 'v4', ?1, ?2, 100, 100, 100)",
                rusqlite::params![resolved.project_id, resolved.canonical_root_str],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO files (relative_path, file_name, parent_dir, extension, entry_type, size_bytes, modified_ms, content_hash, last_observed_revision, created_at_ms, updated_at_ms)
                 VALUES ('src/User.tsx', 'User.tsx', 'src', 'tsx', 'file', 300, 500, 'h1', 1, 100, 100)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO parse_results VALUES (1, ?1, 'babel', '7.29.2', 'cfg', 1, 'tsx', 'completed', 'h1', 300, 500, 'pfp_user', NULL, 0, 20, 1.0, 100)",
                rusqlite::params![resolved.project_id],
            )
            .unwrap();
        }

        let info = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(info.schema_version, CURRENT_SCHEMA_VERSION);
        let inst = get_open_instance(&root_a).unwrap();

        let cands = list_symbol_candidates_cursor_internal(&inst, None).unwrap();
        assert_eq!(cands.len(), 1);
        let fid = cands[0].file_id;
        assert!(cands[0].indexed_parse_fingerprint.is_none());

        let bundle = FileSymbolBundleInput {
            file_id: fid,
            parse_fingerprint: "pfp_user".to_string(),
            extractor_version: 1,
            input_fingerprint: "sym_ifp_1".to_string(),
            symbols: vec![
                SymbolRecordInput {
                    symbol_id: "sym_cls".to_string(),
                    parent_symbol_id: None,
                    name: "UserCard".to_string(),
                    qualified_name: "UserCard".to_string(),
                    kind: "function".to_string(),
                    semantic_role: Some("component".to_string()),
                    semantic_confidence: Some(0.92),
                    semantic_evidence: Some("jsx-return,react-import".to_string()),
                    language: "tsx".to_string(),
                    start_offset: 0,
                    end_offset: 120,
                    start_line: 1,
                    start_column: 0,
                    end_line: 5,
                    end_column: 1,
                    is_exported: true,
                    is_default_export: false,
                    is_async: false,
                    is_static: false,
                    is_abstract: false,
                    visibility: None,
                    confidence: 1.0,
                },
                SymbolRecordInput {
                    symbol_id: "sym_inner".to_string(),
                    parent_symbol_id: Some("sym_cls".to_string()),
                    name: "label".to_string(),
                    qualified_name: "UserCard.label".to_string(),
                    kind: "constant".to_string(),
                    semantic_role: None,
                    semantic_confidence: None,
                    semantic_evidence: None,
                    language: "tsx".to_string(),
                    start_offset: 40,
                    end_offset: 60,
                    start_line: 2,
                    start_column: 2,
                    end_line: 2,
                    end_column: 22,
                    is_exported: false,
                    is_default_export: false,
                    is_async: false,
                    is_static: false,
                    is_abstract: false,
                    visibility: None,
                    confidence: 1.0,
                },
            ],
            imports: vec![ModuleImportInput {
                import_id: "imp_react".to_string(),
                source_specifier: "react".to_string(),
                import_kind: "default".to_string(),
                imported_name: Some("default".to_string()),
                local_name: Some("React".to_string()),
                is_type_only: false,
                start_offset: 0,
                end_offset: 25,
                start_line: 1,
                start_column: 0,
                end_line: 1,
                end_column: 25,
            }],
            exports: vec![ModuleExportInput {
                export_id: "exp_user".to_string(),
                exported_name: Some("UserCard".to_string()),
                local_name: Some("UserCard".to_string()),
                local_symbol_id: Some("sym_cls".to_string()),
                source_specifier: None,
                export_kind: "named".to_string(),
                is_type_only: false,
                start_offset: 0,
                end_offset: 120,
                start_line: 1,
                start_column: 0,
                end_line: 5,
                end_column: 1,
            }],
        };

        let r1 = replace_file_symbols_batch_internal(&inst, vec![bundle.clone()]).unwrap();
        assert_eq!((r1.inserted, r1.updated, r1.unchanged), (1, 0, 0));
        let r_dup = replace_file_symbols_batch_internal(&inst, vec![bundle.clone()]).unwrap();
        assert_eq!((r_dup.inserted, r_dup.updated, r_dup.unchanged), (0, 0, 1));

        // Exact & prefix name search, children & parent lookups
        assert_eq!(
            find_symbols_by_name_internal(
                &inst,
                SymbolSearchOptions {
                    name: "UserCard".to_string(),
                    exact: Some(true),
                    kind: None,
                    semantic_role: None,
                    exported_only: Some(true),
                    limit: None,
                    offset: None,
                }
            )
            .unwrap()
            .len(),
            1
        );
        assert_eq!(
            find_symbols_by_name_internal(
                &inst,
                SymbolSearchOptions {
                    name: "User".to_string(),
                    exact: Some(false),
                    kind: None,
                    semantic_role: None,
                    exported_only: None,
                    limit: None,
                    offset: None,
                }
            )
            .unwrap()
            .len(),
            1
        );
        assert_eq!(
            get_child_symbols_internal(&inst, "sym_cls", None)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            get_parent_symbol_internal(&inst, "sym_inner")
                .unwrap()
                .unwrap()
                .symbol_id,
            "sym_cls"
        );
        assert_eq!(
            get_imports_by_file_id_internal(&inst, fid, None)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            get_exports_by_file_id_internal(&inst, fid, None)
                .unwrap()
                .len(),
            1
        );

        // Atomic rollback on FK error
        let bad = replace_file_symbols_batch_internal(
            &inst,
            vec![
                FileSymbolBundleInput {
                    input_fingerprint: "sym_ifp_2".to_string(),
                    symbols: vec![],
                    imports: vec![],
                    exports: vec![],
                    ..bundle
                },
                FileSymbolBundleInput {
                    file_id: 999_999,
                    parse_fingerprint: "bad".to_string(),
                    extractor_version: 1,
                    input_fingerprint: "bad".to_string(),
                    symbols: vec![],
                    imports: vec![],
                    exports: vec![],
                },
            ],
        );
        assert!(bad.is_err());
        assert_eq!(
            get_symbols_by_file_id_internal(&inst, fid, None)
                .unwrap()
                .len(),
            2
        );

        // Cascade delete on files removal
        delete_files_batch_internal(&inst, vec!["src/User.tsx".to_string()]).unwrap();
        assert_eq!(
            get_symbols_by_file_id_internal(&inst, fid, None)
                .unwrap()
                .len(),
            0
        );
        assert_eq!(
            get_imports_by_file_id_internal(&inst, fid, None)
                .unwrap()
                .len(),
            0
        );
        assert_eq!(
            get_exports_by_file_id_internal(&inst, fid, None)
                .unwrap()
                .len(),
            0
        );
    }

    #[test]
    fn test_v5_to_v6_migration_and_dependency_repository() {
        let sb = TempSandbox::new("mig_v5_v6");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();
        let resolved =
            paths::resolve_project_storage_paths(&root_a, Some(&data_dir_str), true).unwrap();

        {
            let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            conn.execute_batch(
                "PRAGMA foreign_keys = ON;
                 CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, description TEXT NOT NULL, applied_at_ms INTEGER NOT NULL);
                 CREATE TABLE storage_metadata (id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL, storage_engine_version TEXT NOT NULL, project_id TEXT NOT NULL, canonical_root TEXT NOT NULL, created_at_ms INTEGER NOT NULL, last_migration_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE files (file_id INTEGER PRIMARY KEY AUTOINCREMENT, relative_path TEXT NOT NULL UNIQUE, file_name TEXT NOT NULL, parent_dir TEXT NOT NULL, extension TEXT NOT NULL, entry_type TEXT NOT NULL CHECK (entry_type IN ('file', 'folder')), size_bytes INTEGER NOT NULL, modified_ms INTEGER NOT NULL, content_hash TEXT, last_observed_revision INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE index_stage_state (stage_id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT '', stage_version INTEGER NOT NULL, input_revision INTEGER NOT NULL, input_fingerprint TEXT NOT NULL DEFAULT '', output_revision INTEGER NOT NULL, status TEXT NOT NULL, started_at_ms INTEGER, completed_at_ms INTEGER, error_info TEXT, retry_count INTEGER NOT NULL DEFAULT 0, invalidation_reason TEXT, checkpoint_meta TEXT, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE file_classifications (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, classifier_version INTEGER NOT NULL, file_role TEXT NOT NULL, language TEXT NOT NULL, artifact_kind TEXT NOT NULL, is_generated INTEGER NOT NULL, is_declaration INTEGER NOT NULL, is_test INTEGER NOT NULL, is_configuration INTEGER NOT NULL, confidence REAL NOT NULL, classification_reason TEXT NOT NULL, input_fingerprint TEXT NOT NULL, classified_at_ms INTEGER NOT NULL);
                 CREATE TABLE parse_results (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, parser_id TEXT NOT NULL, parser_version TEXT NOT NULL, parser_config_fingerprint TEXT NOT NULL, ast_normalization_version INTEGER NOT NULL, language TEXT NOT NULL, status TEXT NOT NULL, content_hash TEXT, file_size_bytes INTEGER NOT NULL, modified_ms INTEGER NOT NULL, parse_fingerprint TEXT NOT NULL, diagnostics_json TEXT, diagnostics_count INTEGER NOT NULL DEFAULT 0, node_count INTEGER NOT NULL DEFAULT 0, parse_duration_ms REAL NOT NULL DEFAULT 0.0, parsed_at_ms INTEGER NOT NULL);
                 CREATE TABLE ast_artifacts (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, ast_format TEXT NOT NULL, ast_normalization_version INTEGER NOT NULL, compression TEXT NOT NULL, uncompressed_bytes INTEGER NOT NULL, stored_bytes INTEGER NOT NULL, node_count INTEGER NOT NULL, payload BLOB NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE symbol_index_files (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, parse_fingerprint TEXT NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, symbol_count INTEGER NOT NULL, import_count INTEGER NOT NULL, export_count INTEGER NOT NULL, indexed_at_ms INTEGER NOT NULL);
                 CREATE TABLE symbols (project_id TEXT NOT NULL, symbol_id TEXT PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, parent_symbol_id TEXT, name TEXT NOT NULL, qualified_name TEXT NOT NULL, kind TEXT NOT NULL, semantic_role TEXT, semantic_confidence REAL, semantic_evidence TEXT, language TEXT NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, is_exported INTEGER NOT NULL, is_default_export INTEGER NOT NULL, is_async INTEGER NOT NULL, is_static INTEGER NOT NULL, is_abstract INTEGER NOT NULL, visibility TEXT, confidence REAL NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, extracted_at_ms INTEGER NOT NULL);
                 CREATE TABLE module_imports (project_id TEXT NOT NULL, import_id TEXT PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, source_specifier TEXT NOT NULL, import_kind TEXT NOT NULL CHECK (import_kind IN ('default', 'named', 'namespace', 'side_effect', 'equals')), imported_name TEXT, local_name TEXT, is_type_only INTEGER NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL);
                 CREATE TABLE module_exports (project_id TEXT NOT NULL, export_id TEXT PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, exported_name TEXT, local_name TEXT, local_symbol_id TEXT, source_specifier TEXT, export_kind TEXT NOT NULL, is_type_only INTEGER NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL);
                 PRAGMA user_version = 5;",
            ).unwrap();
            conn.execute(
                "INSERT INTO storage_metadata VALUES (1, 5, 'v5', ?1, ?2, 100, 100, 100)",
                rusqlite::params![resolved.project_id, resolved.canonical_root_str],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO files (relative_path, file_name, parent_dir, extension, entry_type, size_bytes, modified_ms, content_hash, last_observed_revision, created_at_ms, updated_at_ms)
                 VALUES ('src/a.ts', 'a.ts', 'src', 'ts', 'file', 100, 100, 'ha', 1, 100, 100),
                        ('src/b.ts', 'b.ts', 'src', 'ts', 'file', 100, 100, 'hb', 1, 100, 100)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO symbol_index_files VALUES (1, ?1, 'pa', 1, 'sa', 0, 1, 0, 100)",
                rusqlite::params![resolved.project_id],
            )
            .unwrap();
        }

        let info = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(info.schema_version, CURRENT_SCHEMA_VERSION);
        let inst = get_open_instance(&root_a).unwrap();

        let bundle = FileDependencyBundleInput {
            file_id: 1,
            symbol_input_fingerprint: "sa".to_string(),
            config_fingerprint: "cfg1".to_string(),
            resolver_version: 1,
            input_fingerprint: "dfp1".to_string(),
            dependencies: vec![
                DependencyRecordInput {
                    dependency_id: "dep_b".to_string(),
                    target_file_id: Some(2),
                    source_specifier: "./b".to_string(),
                    dependency_kind: "static_import".to_string(),
                    resolution_status: "resolved_internal".to_string(),
                    resolution_mode: "ts_bundler".to_string(),
                    is_type_only: false,
                    imported_name: Some("B".to_string()),
                    local_name: Some("B".to_string()),
                    source_export_name: None,
                    start_offset: 0,
                    end_offset: 20,
                    start_line: 1,
                    start_column: 0,
                    end_line: 1,
                    end_column: 20,
                    resolved_package_name: None,
                    resolved_subpath: None,
                    diagnostic: None,
                    candidate_paths: vec!["src/b.ts".to_string(), "src/b.tsx".to_string()],
                },
                DependencyRecordInput {
                    dependency_id: "dep_missing".to_string(),
                    target_file_id: None,
                    source_specifier: "./missing".to_string(),
                    dependency_kind: "static_import".to_string(),
                    resolution_status: "unresolved".to_string(),
                    resolution_mode: "ts_bundler".to_string(),
                    is_type_only: false,
                    imported_name: None,
                    local_name: None,
                    source_export_name: None,
                    start_offset: 21,
                    end_offset: 45,
                    start_line: 2,
                    start_column: 0,
                    end_line: 2,
                    end_column: 24,
                    resolved_package_name: None,
                    resolved_subpath: None,
                    diagnostic: Some("module_not_found".to_string()),
                    candidate_paths: vec!["src/missing.ts".to_string()],
                },
            ],
        };

        let r1 = replace_file_dependencies_batch_internal(&inst, vec![bundle.clone()]).unwrap();
        assert_eq!((r1.inserted, r1.updated, r1.unchanged), (1, 0, 0));
        let r_dup = replace_file_dependencies_batch_internal(&inst, vec![bundle]).unwrap();
        assert_eq!((r_dup.inserted, r_dup.updated, r_dup.unchanged), (0, 0, 1));

        assert_eq!(
            get_file_dependencies_internal(&inst, 1, None)
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            get_file_dependents_internal(&inst, 2, None).unwrap().len(),
            1
        );
        assert_eq!(
            find_importers_by_candidate_paths_internal(
                &inst,
                vec!["src/missing.ts".to_string()],
                None,
                None
            )
            .unwrap(),
            vec![1]
        );
        let counts = get_dependency_counts_internal(&inst, None).unwrap();
        assert_eq!(
            (counts.total, counts.resolved_internal, counts.unresolved),
            (2, 1, 1)
        );

        // Deleting target `src/b.ts` sets target_file_id = NULL without losing candidate index
        delete_files_batch_internal(&inst, vec!["src/b.ts".to_string()]).unwrap();
        assert_eq!(
            get_file_dependents_internal(&inst, 2, None).unwrap().len(),
            0
        );
        assert_eq!(
            find_importers_by_candidate_paths_internal(
                &inst,
                vec!["src/b.ts".to_string()],
                None,
                None,
            )
            .unwrap(),
            vec![1]
        );

        // Deleting importer `src/a.ts` cascades outgoing dependencies completely
        delete_files_batch_internal(&inst, vec!["src/a.ts".to_string()]).unwrap();
        assert_eq!(
            get_file_dependencies_internal(&inst, 1, None)
                .unwrap()
                .len(),
            0
        );
    }

    #[test]
    fn test_v6_to_v7_migration_and_project_graph() {
        let sb = TempSandbox::new("v6_to_v7_graph");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();
        let resolved =
            paths::resolve_project_storage_paths(&root_a, Some(&data_dir_str), true).unwrap();

        {
            let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            conn.execute_batch(
                "PRAGMA foreign_keys = ON;
                 CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, description TEXT NOT NULL, applied_at_ms INTEGER NOT NULL);
                 CREATE TABLE storage_metadata (id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL, storage_engine_version TEXT NOT NULL, project_id TEXT NOT NULL, canonical_root TEXT NOT NULL, created_at_ms INTEGER NOT NULL, last_migration_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE files (file_id INTEGER PRIMARY KEY AUTOINCREMENT, relative_path TEXT NOT NULL UNIQUE, file_name TEXT NOT NULL, parent_dir TEXT NOT NULL, extension TEXT NOT NULL, entry_type TEXT NOT NULL CHECK (entry_type IN ('file', 'folder')), size_bytes INTEGER NOT NULL, modified_ms INTEGER NOT NULL, content_hash TEXT, last_observed_revision INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE index_stage_state (stage_id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT '', stage_version INTEGER NOT NULL, input_revision INTEGER NOT NULL, input_fingerprint TEXT NOT NULL DEFAULT '', output_revision INTEGER NOT NULL, status TEXT NOT NULL, started_at_ms INTEGER, completed_at_ms INTEGER, error_info TEXT, retry_count INTEGER NOT NULL DEFAULT 0, invalidation_reason TEXT, checkpoint_meta TEXT, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE file_classifications (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, classifier_version INTEGER NOT NULL, file_role TEXT NOT NULL, language TEXT NOT NULL, artifact_kind TEXT NOT NULL, is_generated INTEGER NOT NULL, is_declaration INTEGER NOT NULL, is_test INTEGER NOT NULL, is_configuration INTEGER NOT NULL, confidence REAL NOT NULL, classification_reason TEXT NOT NULL, input_fingerprint TEXT NOT NULL, classified_at_ms INTEGER NOT NULL);
                 CREATE TABLE parse_results (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, parser_id TEXT NOT NULL, parser_version TEXT NOT NULL, parser_config_fingerprint TEXT NOT NULL, ast_normalization_version INTEGER NOT NULL, language TEXT NOT NULL, status TEXT NOT NULL, content_hash TEXT, file_size_bytes INTEGER NOT NULL, modified_ms INTEGER NOT NULL, parse_fingerprint TEXT NOT NULL, diagnostics_json TEXT, diagnostics_count INTEGER NOT NULL DEFAULT 0, node_count INTEGER NOT NULL DEFAULT 0, parse_duration_ms REAL NOT NULL DEFAULT 0.0, parsed_at_ms INTEGER NOT NULL);
                 CREATE TABLE ast_artifacts (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, ast_format TEXT NOT NULL, ast_normalization_version INTEGER NOT NULL, compression TEXT NOT NULL, uncompressed_bytes INTEGER NOT NULL, stored_bytes INTEGER NOT NULL, node_count INTEGER NOT NULL, payload BLOB NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE symbol_index_files (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, parse_fingerprint TEXT NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, symbol_count INTEGER NOT NULL, import_count INTEGER NOT NULL, export_count INTEGER NOT NULL, indexed_at_ms INTEGER NOT NULL);
                 CREATE TABLE symbols (project_id TEXT NOT NULL, symbol_id TEXT PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, parent_symbol_id TEXT, name TEXT NOT NULL, qualified_name TEXT NOT NULL, kind TEXT NOT NULL, semantic_role TEXT, semantic_confidence REAL, semantic_evidence TEXT, language TEXT NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, is_exported INTEGER NOT NULL, is_default_export INTEGER NOT NULL, is_async INTEGER NOT NULL, is_static INTEGER NOT NULL, is_abstract INTEGER NOT NULL, visibility TEXT, confidence REAL NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, extracted_at_ms INTEGER NOT NULL);
                 CREATE TABLE module_imports (project_id TEXT NOT NULL, import_id TEXT PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, source_specifier TEXT NOT NULL, import_kind TEXT NOT NULL, imported_name TEXT, local_name TEXT, is_type_only INTEGER NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL);
                 CREATE TABLE module_exports (project_id TEXT NOT NULL, export_id TEXT PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, exported_name TEXT, local_name TEXT, local_symbol_id TEXT, source_specifier TEXT, export_kind TEXT NOT NULL, is_type_only INTEGER NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL);
                 CREATE TABLE dependency_config_state (project_id TEXT PRIMARY KEY, config_fingerprint TEXT NOT NULL, resolution_mode TEXT NOT NULL, config_json TEXT NOT NULL, diagnostics_json TEXT, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE dependency_index_files (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, symbol_input_fingerprint TEXT NOT NULL, config_fingerprint TEXT NOT NULL, resolver_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, dep_count INTEGER NOT NULL, unresolved_count INTEGER NOT NULL, indexed_at_ms INTEGER NOT NULL);
                 CREATE TABLE module_dependencies (project_id TEXT NOT NULL, dependency_id TEXT PRIMARY KEY, importer_file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, target_file_id INTEGER REFERENCES files(file_id) ON DELETE SET NULL, source_specifier TEXT NOT NULL, dependency_kind TEXT NOT NULL, resolution_status TEXT NOT NULL, resolution_mode TEXT NOT NULL, is_type_only INTEGER NOT NULL, imported_name TEXT, local_name TEXT, source_export_name TEXT, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, resolved_package_name TEXT, resolved_subpath TEXT, diagnostic TEXT, resolver_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, resolved_at_ms INTEGER NOT NULL);
                 CREATE TABLE dependency_candidate_paths (candidate_path TEXT NOT NULL, importer_file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, dependency_id TEXT NOT NULL REFERENCES module_dependencies(dependency_id) ON DELETE CASCADE, PRIMARY KEY (candidate_path, dependency_id));
                 PRAGMA user_version = 6;",
            ).unwrap();
            conn.execute(
                "INSERT INTO storage_metadata VALUES (1, 6, 'v6', ?1, ?2, 100, 100, 100)",
                rusqlite::params![resolved.project_id, resolved.canonical_root_str],
            )
            .unwrap();
        }

        let info = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(info.schema_version, CURRENT_SCHEMA_VERSION);
        let inst = get_open_instance(&root_a).unwrap();

        upsert_files_batch_internal(
            &inst,
            vec![
                FileUpsertInput {
                    relative_path: "src".to_string(),
                    file_name: "src".to_string(),
                    parent_dir: "".to_string(),
                    extension: "".to_string(),
                    entry_type: "folder".to_string(),
                    size_bytes: 0,
                    modified_ms: 100,
                    content_hash: None,
                    last_observed_revision: 1,
                },
                make_file("src/a.ts", "a.ts", "src", "ts", 100, 1),
                make_file("src/b.ts", "b.ts", "src", "ts", 100, 1),
                make_file("README.md", "README.md", "", "md", 50, 1),
            ],
        )
        .unwrap();

        let file_a = get_file_by_path_internal(&inst, "src/a.ts")
            .unwrap()
            .unwrap();
        let file_b = get_file_by_path_internal(&inst, "src/b.ts")
            .unwrap()
            .unwrap();
        let readme = get_file_by_path_internal(&inst, "README.md")
            .unwrap()
            .unwrap();

        replace_file_symbols_batch_internal(
            &inst,
            vec![FileSymbolBundleInput {
                file_id: file_b.file_id,
                parse_fingerprint: "p_b".to_string(),
                extractor_version: 2,
                input_fingerprint: "s_b".to_string(),
                symbols: vec![
                    SymbolRecordInput {
                        symbol_id: "sym_class_b".to_string(),
                        parent_symbol_id: None,
                        name: "ServiceB".to_string(),
                        qualified_name: "ServiceB".to_string(),
                        kind: "class".to_string(),
                        semantic_role: None,
                        semantic_confidence: None,
                        semantic_evidence: None,
                        language: "typescript".to_string(),
                        start_offset: 0,
                        end_offset: 40,
                        start_line: 1,
                        start_column: 0,
                        end_line: 3,
                        end_column: 1,
                        is_exported: true,
                        is_default_export: false,
                        is_async: false,
                        is_static: false,
                        is_abstract: false,
                        visibility: Some("public".to_string()),
                        confidence: 1.0,
                    },
                    SymbolRecordInput {
                        symbol_id: "sym_method_b".to_string(),
                        parent_symbol_id: Some("sym_class_b".to_string()),
                        name: "run".to_string(),
                        qualified_name: "ServiceB.run".to_string(),
                        kind: "method".to_string(),
                        semantic_role: None,
                        semantic_confidence: None,
                        semantic_evidence: None,
                        language: "typescript".to_string(),
                        start_offset: 20,
                        end_offset: 38,
                        start_line: 2,
                        start_column: 2,
                        end_line: 2,
                        end_column: 20,
                        is_exported: false,
                        is_default_export: false,
                        is_async: false,
                        is_static: false,
                        is_abstract: false,
                        visibility: Some("public".to_string()),
                        confidence: 1.0,
                    },
                ],
                imports: vec![],
                exports: vec![ModuleExportInput {
                    export_id: "exp_b".to_string(),
                    exported_name: Some("ServiceB".to_string()),
                    local_name: Some("ServiceB".to_string()),
                    local_symbol_id: Some("sym_class_b".to_string()),
                    source_specifier: None,
                    export_kind: "named".to_string(),
                    is_type_only: false,
                    start_offset: 0,
                    end_offset: 40,
                    start_line: 1,
                    start_column: 0,
                    end_line: 3,
                    end_column: 1,
                }],
            }],
        )
        .unwrap();

        replace_file_dependencies_batch_internal(
            &inst,
            vec![
                FileDependencyBundleInput {
                    file_id: file_a.file_id,
                    symbol_input_fingerprint: "sa".to_string(),
                    config_fingerprint: "c1".to_string(),
                    resolver_version: 1,
                    input_fingerprint: "da".to_string(),
                    dependencies: vec![
                        DependencyRecordInput {
                            dependency_id: "dep_a_b".to_string(),
                            target_file_id: Some(file_b.file_id),
                            source_specifier: "./b".to_string(),
                            dependency_kind: "static_import".to_string(),
                            resolution_status: "resolved_internal".to_string(),
                            resolution_mode: "ts".to_string(),
                            is_type_only: false,
                            imported_name: Some("ServiceB".to_string()),
                            local_name: Some("ServiceB".to_string()),
                            source_export_name: Some("ServiceB".to_string()),
                            start_offset: 0,
                            end_offset: 20,
                            start_line: 1,
                            start_column: 0,
                            end_line: 1,
                            end_column: 20,
                            resolved_package_name: None,
                            resolved_subpath: None,
                            diagnostic: None,
                            candidate_paths: vec![],
                        },
                        DependencyRecordInput {
                            dependency_id: "dep_a_react".to_string(),
                            target_file_id: None,
                            source_specifier: "react".to_string(),
                            dependency_kind: "package_import".to_string(),
                            resolution_status: "resolved_external".to_string(),
                            resolution_mode: "node".to_string(),
                            is_type_only: false,
                            imported_name: Some("useState".to_string()),
                            local_name: Some("useState".to_string()),
                            source_export_name: Some("useState".to_string()),
                            start_offset: 21,
                            end_offset: 45,
                            start_line: 2,
                            start_column: 0,
                            end_line: 2,
                            end_column: 24,
                            resolved_package_name: Some("react".to_string()),
                            resolved_subpath: None,
                            diagnostic: None,
                            candidate_paths: vec![],
                        },
                        DependencyRecordInput {
                            dependency_id: "dep_a_missing".to_string(),
                            target_file_id: None,
                            source_specifier: "./missing".to_string(),
                            dependency_kind: "static_import".to_string(),
                            resolution_status: "unresolved".to_string(),
                            resolution_mode: "ts".to_string(),
                            is_type_only: false,
                            imported_name: None,
                            local_name: None,
                            source_export_name: None,
                            start_offset: 46,
                            end_offset: 70,
                            start_line: 3,
                            start_column: 0,
                            end_line: 3,
                            end_column: 24,
                            resolved_package_name: None,
                            resolved_subpath: None,
                            diagnostic: Some("module_not_found".to_string()),
                            candidate_paths: vec!["src/missing.ts".to_string()],
                        },
                    ],
                },
                // Cycle b -> a
                FileDependencyBundleInput {
                    file_id: file_b.file_id,
                    symbol_input_fingerprint: "s_b".to_string(),
                    config_fingerprint: "c1".to_string(),
                    resolver_version: 1,
                    input_fingerprint: "db".to_string(),
                    dependencies: vec![DependencyRecordInput {
                        dependency_id: "dep_b_a".to_string(),
                        target_file_id: Some(file_a.file_id),
                        source_specifier: "./a".to_string(),
                        dependency_kind: "static_import".to_string(),
                        resolution_status: "resolved_internal".to_string(),
                        resolution_mode: "ts".to_string(),
                        is_type_only: false,
                        imported_name: None,
                        local_name: None,
                        source_export_name: None,
                        start_offset: 0,
                        end_offset: 15,
                        start_line: 1,
                        start_column: 0,
                        end_line: 1,
                        end_column: 15,
                        resolved_package_name: None,
                        resolved_subpath: None,
                        diagnostic: None,
                        candidate_paths: vec![],
                    }],
                },
            ],
        )
        .unwrap();

        let all_ids =
            graph_repository::list_graph_state_candidates_cursor_internal(&inst, None, None)
                .unwrap();
        let sync_res =
            graph_repository::sync_graph_file_states_batch_internal(&inst, all_ids, 1).unwrap();
        assert_eq!(sync_res.inserted, 4);

        // Modifying non-structural metadata on README.md must keep graph fingerprints unchanged
        upsert_files_batch_internal(
            &inst,
            vec![make_file("README.md", "README.md", "", "md", 999, 2)],
        )
        .unwrap();
        let sync_readme =
            graph_repository::sync_graph_file_states_batch_internal(&inst, vec![readme.file_id], 1)
                .unwrap();
        assert_eq!(
            (
                sync_readme.inserted,
                sync_readme.updated,
                sync_readme.unchanged
            ),
            (0, 0, 1)
        );

        let stats = graph_repository::get_graph_stats_internal(&inst).unwrap();
        assert_eq!(stats.directory_node_count, 1);
        assert_eq!(stats.file_node_count, 3);
        assert_eq!(stats.symbol_node_count, 2);
        assert_eq!(stats.external_package_node_count, 1);
        assert_eq!(stats.imports_module_edge_count, 2);
        assert_eq!(stats.depends_on_package_edge_count, 1);
        assert_eq!(stats.imports_symbol_edge_count, 1);
        assert_eq!(stats.contains_symbol_edge_count, 1);
        assert_eq!(stats.unresolved_dependency_count, 1);

        // Cycle-safe BFS neighborhood from src/a.ts
        let file_a_nid = graph_repository::make_file_node_id(file_a.file_id);
        let file_b_nid = graph_repository::make_file_node_id(file_b.file_id);
        let bfs = graph_repository::get_graph_neighborhood_internal(
            &inst,
            GraphNeighborhoodOptions {
                root_node_id: file_a_nid.clone(),
                depth: Some(4),
                direction: Some("outgoing".to_string()),
                edge_types: Some(vec![
                    "imports_module".to_string(),
                    "imports_symbol".to_string(),
                ]),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(bfs.nodes.iter().any(|n| n.node_id == file_b_nid));
        assert!(bfs.nodes.iter().any(|n| n.node_id == "sym:sym_class_b"));

        // Path finding a -> b -> sym_method_b
        let path_res = graph_repository::find_graph_path_internal(
            &inst,
            GraphPathOptions {
                from_node_id: file_a_nid.clone(),
                to_node_id: "sym:sym_method_b".to_string(),
                max_depth: Some(4),
                direction: Some("outgoing".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(path_res.found);
        assert_eq!(path_res.hop_count, 2);

        // Isolated files includes README.md
        let isolated = graph_repository::list_isolated_files_internal(&inst, None).unwrap();
        assert_eq!(isolated.len(), 1);
        assert_eq!(isolated[0].label, "README.md");

        // Unresolved dependency explicitly exposed without fake file node
        let unres =
            graph_repository::list_unresolved_dependencies_graph_internal(&inst, None).unwrap();
        assert_eq!(unres.len(), 1);
        assert_eq!(unres[0].source_specifier, "./missing");

        // Verification passes
        let verify = graph_repository::verify_project_graph_internal(&inst, 1).unwrap();
        assert!(verify.valid);

        // Renaming file preserves file:<id>
        let renamed = rename_stored_file_internal(
            &inst,
            "src/a.ts",
            "src/a_renamed.ts",
            "a_renamed.ts",
            "src",
            "ts",
            3,
        )
        .unwrap()
        .unwrap();
        assert_eq!(renamed.file_id, file_a.file_id);
        let node_after_rename = graph_repository::get_graph_node_internal(&inst, &file_a_nid)
            .unwrap()
            .unwrap();
        assert_eq!(node_after_rename.label, "a_renamed.ts");
    }

    #[test]
    fn test_v7_to_v8_migration_and_knowledge_repository() {
        let sb = TempSandbox::new("v7_to_v8_knowledge");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();
        let resolved =
            paths::resolve_project_storage_paths(&root_a, Some(&data_dir_str), true).unwrap();

        {
            let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            conn.execute_batch(
                "PRAGMA foreign_keys = ON;
                 CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, description TEXT NOT NULL, applied_at_ms INTEGER NOT NULL);
                 CREATE TABLE storage_metadata (id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL, storage_engine_version TEXT NOT NULL, project_id TEXT NOT NULL, canonical_root TEXT NOT NULL, created_at_ms INTEGER NOT NULL, last_migration_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE files (file_id INTEGER PRIMARY KEY AUTOINCREMENT, relative_path TEXT NOT NULL UNIQUE, file_name TEXT NOT NULL, parent_dir TEXT NOT NULL, extension TEXT NOT NULL, entry_type TEXT NOT NULL CHECK (entry_type IN ('file', 'folder')), size_bytes INTEGER NOT NULL, modified_ms INTEGER NOT NULL, content_hash TEXT, last_observed_revision INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE index_stage_state (stage_id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT '', stage_version INTEGER NOT NULL, input_revision INTEGER NOT NULL, input_fingerprint TEXT NOT NULL DEFAULT '', output_revision INTEGER NOT NULL, status TEXT NOT NULL, started_at_ms INTEGER, completed_at_ms INTEGER, error_info TEXT, retry_count INTEGER NOT NULL DEFAULT 0, invalidation_reason TEXT, checkpoint_meta TEXT, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE file_classifications (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, classifier_version INTEGER NOT NULL, file_role TEXT NOT NULL, language TEXT NOT NULL, artifact_kind TEXT NOT NULL, is_generated INTEGER NOT NULL, is_declaration INTEGER NOT NULL, is_test INTEGER NOT NULL, is_configuration INTEGER NOT NULL, confidence REAL NOT NULL, classification_reason TEXT NOT NULL, input_fingerprint TEXT NOT NULL, classified_at_ms INTEGER NOT NULL);
                 CREATE TABLE parse_results (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, parser_id TEXT NOT NULL, parser_version TEXT NOT NULL, parser_config_fingerprint TEXT NOT NULL, ast_normalization_version INTEGER NOT NULL, language TEXT NOT NULL, status TEXT NOT NULL, content_hash TEXT, file_size_bytes INTEGER NOT NULL, modified_ms INTEGER NOT NULL, parse_fingerprint TEXT NOT NULL, diagnostics_json TEXT, diagnostics_count INTEGER NOT NULL DEFAULT 0, node_count INTEGER NOT NULL DEFAULT 0, parse_duration_ms REAL NOT NULL DEFAULT 0.0, parsed_at_ms INTEGER NOT NULL);
                 CREATE TABLE ast_artifacts (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, ast_format TEXT NOT NULL, ast_normalization_version INTEGER NOT NULL, compression TEXT NOT NULL, uncompressed_bytes INTEGER NOT NULL, stored_bytes INTEGER NOT NULL, node_count INTEGER NOT NULL, payload BLOB NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE symbol_index_files (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, parse_fingerprint TEXT NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, symbol_count INTEGER NOT NULL, import_count INTEGER NOT NULL, export_count INTEGER NOT NULL, indexed_at_ms INTEGER NOT NULL);
                 CREATE TABLE symbols (project_id TEXT NOT NULL, symbol_id TEXT PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, parent_symbol_id TEXT, name TEXT NOT NULL, qualified_name TEXT NOT NULL, kind TEXT NOT NULL, semantic_role TEXT, semantic_confidence REAL, semantic_evidence TEXT, language TEXT NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, is_exported INTEGER NOT NULL, is_default_export INTEGER NOT NULL, is_async INTEGER NOT NULL, is_static INTEGER NOT NULL, is_abstract INTEGER NOT NULL, visibility TEXT, confidence REAL NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, extracted_at_ms INTEGER NOT NULL);
                 CREATE TABLE module_imports (project_id TEXT NOT NULL, import_id TEXT PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, source_specifier TEXT NOT NULL, import_kind TEXT NOT NULL, imported_name TEXT, local_name TEXT, is_type_only INTEGER NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL);
                 CREATE TABLE module_exports (project_id TEXT NOT NULL, export_id TEXT PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, exported_name TEXT, local_name TEXT, local_symbol_id TEXT, source_specifier TEXT, export_kind TEXT NOT NULL, is_type_only INTEGER NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL);
                 CREATE TABLE dependency_config_state (project_id TEXT PRIMARY KEY, config_fingerprint TEXT NOT NULL, resolution_mode TEXT NOT NULL, config_json TEXT NOT NULL, diagnostics_json TEXT, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE dependency_index_files (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, symbol_input_fingerprint TEXT NOT NULL, config_fingerprint TEXT NOT NULL, resolver_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, dep_count INTEGER NOT NULL, unresolved_count INTEGER NOT NULL, indexed_at_ms INTEGER NOT NULL);
                 CREATE TABLE module_dependencies (project_id TEXT NOT NULL, dependency_id TEXT PRIMARY KEY, importer_file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, target_file_id INTEGER REFERENCES files(file_id) ON DELETE SET NULL, source_specifier TEXT NOT NULL, dependency_kind TEXT NOT NULL, resolution_status TEXT NOT NULL, resolution_mode TEXT NOT NULL, is_type_only INTEGER NOT NULL, imported_name TEXT, local_name TEXT, source_export_name TEXT, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, resolved_package_name TEXT, resolved_subpath TEXT, diagnostic TEXT, resolver_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, resolved_at_ms INTEGER NOT NULL);
                 CREATE TABLE dependency_candidate_paths (candidate_path TEXT NOT NULL, importer_file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, dependency_id TEXT NOT NULL REFERENCES module_dependencies(dependency_id) ON DELETE CASCADE, PRIMARY KEY (candidate_path, dependency_id));
                 CREATE TABLE project_graph_file_state (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, graph_version INTEGER NOT NULL, structural_fingerprint TEXT NOT NULL, semantic_fingerprint TEXT NOT NULL, symbol_count INTEGER NOT NULL DEFAULT 0, dependency_count INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER NOT NULL);
                 PRAGMA user_version = 7;",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO storage_metadata VALUES (1, 7, 'v7', ?1, ?2, 100, 100, 100)",
                rusqlite::params![resolved.project_id, resolved.canonical_root_str],
            )
            .unwrap();
        }

        let info = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(info.schema_version, CURRENT_SCHEMA_VERSION);
        let inst = get_open_instance(&root_a).unwrap();

        upsert_files_batch_internal(
            &inst,
            vec![make_file(
                "src/auth/verifyJwt.ts",
                "verifyJwt.ts",
                "src/auth",
                "ts",
                200,
                1,
            )],
        )
        .unwrap();
        let f = get_file_by_path_internal(&inst, "src/auth/verifyJwt.ts")
            .unwrap()
            .unwrap();

        let up = knowledge_repository::upsert_knowledge_units_batch_internal(
            &inst,
            vec![f.file_id],
            vec![
                KnowledgeUnitInput {
                    unit_id: "ku:sym:sym_jwt".to_string(),
                    unit_type: "symbol".to_string(),
                    entity_type: "symbol".to_string(),
                    entity_id: "sym_jwt".to_string(),
                    file_id: Some(f.file_id),
                    title: "verifyJwtToken".to_string(),
                    relative_path: Some("src/auth/verifyJwt.ts".to_string()),
                    searchable_text: "verifyJwtToken verify jwt token auth middleware".to_string(),
                    summary_text: "exported function verifyJwtToken in src/auth/verifyJwt.ts"
                        .to_string(),
                    metadata_json: "{}".to_string(),
                    source_ref_json: "{\"fileId\":1}".to_string(),
                    knowledge_version: 1,
                    input_fingerprint: "kfp_1".to_string(),
                },
                KnowledgeUnitInput {
                    unit_id: format!("ku:proj:{}", inst.project_id),
                    unit_type: "project_overview".to_string(),
                    entity_type: "project".to_string(),
                    entity_id: inst.project_id.clone(),
                    file_id: None,
                    title: "project_overview".to_string(),
                    relative_path: Some(String::new()),
                    searchable_text: "project overview authentication".to_string(),
                    summary_text: "1 files indexed".to_string(),
                    metadata_json: "{}".to_string(),
                    source_ref_json: "{}".to_string(),
                    knowledge_version: 1,
                    input_fingerprint: "kfp_proj".to_string(),
                },
            ],
        )
        .unwrap();
        assert_eq!((up.inserted, up.updated, up.unchanged), (2, 0, 0));

        // Idempotent re-upsert skips unchanged
        let stats = knowledge_repository::get_knowledge_index_stats_internal(&inst).unwrap();
        assert_eq!(stats.total_units, 2);
        assert!(stats.fts5_enabled);

        // Exact + FTS5 BM25 search
        let exact_hits = knowledge_repository::search_knowledge_units_internal(
            &inst,
            KnowledgeSearchOptions {
                exact_terms: Some(vec!["verifyJwtToken".to_string()]),
                fts_query: Some("jwt AND auth".to_string()),
                like_terms: None,
                unit_types: None,
                limit: Some(10),
                offset: None,
                lanes: None,
            },
        )
        .unwrap();
        assert_eq!(exact_hits.len(), 1);
        assert_eq!(exact_hits[0].match_source, "exact");

        // Exact type filtering is applied before LIMIT, and page metadata discloses caps.
        let mut page_units = vec![KnowledgeUnitInput {
            unit_id: "ku:aaa:disallowed".to_string(),
            unit_type: "project_overview".to_string(),
            entity_type: "project".to_string(),
            entity_id: "disallowed".to_string(),
            file_id: None,
            title: "verifyJwtToken".to_string(),
            relative_path: None,
            searchable_text: "disallowed exact".to_string(),
            summary_text: "disallowed exact".to_string(),
            metadata_json: "{}".to_string(),
            source_ref_json: "{}".to_string(),
            knowledge_version: 1,
            input_fingerprint: "disallowed".to_string(),
        }];
        for i in 0..225 {
            page_units.push(KnowledgeUnitInput {
                unit_id: format!("ku:doc:page:{i:03}"),
                unit_type: "documentation".to_string(),
                entity_type: "documentation".to_string(),
                entity_id: format!("page-{i}"),
                file_id: None,
                title: format!("pagination document {i}"),
                relative_path: None,
                searchable_text: "paginationtoken knowledge".to_string(),
                summary_text: "pagination token".to_string(),
                metadata_json: "{}".to_string(),
                source_ref_json: "{}".to_string(),
                knowledge_version: 1,
                input_fingerprint: format!("page-{i}"),
            });
        }
        knowledge_repository::upsert_knowledge_units_batch_internal(&inst, vec![], page_units)
            .unwrap();
        let typed_exact = knowledge_repository::search_knowledge_units_page_internal(
            &inst,
            KnowledgeSearchOptions {
                exact_terms: Some(vec!["verifyJwtToken".to_string()]),
                unit_types: Some(vec!["symbol".to_string()]),
                limit: Some(1),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(typed_exact.hits.len(), 1);
        assert_eq!(typed_exact.hits[0].unit.unit_id, "ku:sym:sym_jwt");
        let page = knowledge_repository::search_knowledge_units_page_internal(
            &inst,
            KnowledgeSearchOptions {
                fts_query: Some("paginationtoken".to_string()),
                unit_types: Some(vec!["documentation".to_string()]),
                limit: Some(200),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(page.hits.len(), 200);
        assert!(page.has_more && page.truncated);
        let second_page = knowledge_repository::search_knowledge_units_page_internal(
            &inst,
            KnowledgeSearchOptions {
                fts_query: Some("paginationtoken".to_string()),
                unit_types: Some(vec!["documentation".to_string()]),
                limit: Some(200),
                offset: Some(200),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(second_page.hits.len(), 25);
        assert!(!second_page.has_more);

        let fts_hits = knowledge_repository::search_knowledge_units_internal(
            &inst,
            KnowledgeSearchOptions {
                exact_terms: None,
                fts_query: Some("jwt AND middleware".to_string()),
                like_terms: None,
                unit_types: Some(vec!["symbol".to_string()]),
                limit: Some(10),
                offset: None,
                lanes: None,
            },
        )
        .unwrap();
        assert_eq!(fts_hits.len(), 1);
        assert_eq!(fts_hits[0].match_source, "fts5");

        // Multi-lane search merges and deduplicates before truncation and preserves lane provenance
        let multi_page = knowledge_repository::search_knowledge_units_page_internal(
            &inst,
            KnowledgeSearchOptions {
                exact_terms: None,
                fts_query: Some("\"paginationtoken\"".to_string()),
                like_terms: None,
                unit_types: None,
                limit: Some(10),
                offset: None,
                lanes: Some(vec![
                    crate::storage::types::KnowledgeSearchLane {
                        lane_id: "conjunctive:jwt+auth".to_string(),
                        fts_query: Some("\"jwt\"* \"auth\"*".to_string()),
                        path_terms: None,
                        limit: Some(10),
                    },
                    crate::storage::types::KnowledgeSearchLane {
                        lane_id: "path:verifyJwt".to_string(),
                        fts_query: None,
                        path_terms: Some(vec!["verifyJwt".to_string()]),
                        limit: Some(10),
                    },
                ]),
            },
        )
        .unwrap();
        let jwt_hit = multi_page
            .hits
            .iter()
            .find(|h| h.unit.unit_id == "ku:sym:sym_jwt")
            .expect("multi-lane search must retain corroborated jwt symbol ahead of broad pagination noise");
        assert!(jwt_hit.distinct_lane_count.unwrap_or(0) >= 2);
        let lanes = jwt_hit.matched_lanes.as_ref().unwrap();
        assert!(lanes.iter().any(|l| l == "conjunctive:jwt+auth"));
        assert!(lanes.iter().any(|l| l == "path:verifyJwt"));

        // Deleting file triggers CASCADE + FTS5 BEFORE DELETE cleanup cleanly
        delete_files_batch_internal(&inst, vec!["src/auth/verifyJwt.ts".to_string()]).unwrap();
        assert!(
            knowledge_repository::get_knowledge_unit_internal(&inst, "ku:sym:sym_jwt")
                .unwrap()
                .is_none()
        );
        let after_del_fts = knowledge_repository::search_knowledge_units_internal(
            &inst,
            KnowledgeSearchOptions {
                exact_terms: None,
                fts_query: Some("jwt AND middleware".to_string()),
                like_terms: None,
                unit_types: None,
                limit: Some(10),
                offset: None,
                lanes: None,
            },
        )
        .unwrap();
        assert!(after_del_fts.is_empty());
    }

    #[test]
    fn test_v8_to_v9_migration_and_tiered_symbol_search() {
        let sb = TempSandbox::new("v8_to_v9_symbol_search");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();
        let resolved =
            paths::resolve_project_storage_paths(&root_a, Some(&data_dir_str), true).unwrap();

        {
            let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            conn.execute_batch(
                "PRAGMA foreign_keys = ON;
                 CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, description TEXT NOT NULL, applied_at_ms INTEGER NOT NULL);
                 CREATE TABLE storage_metadata (id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL, storage_engine_version TEXT NOT NULL, project_id TEXT NOT NULL, canonical_root TEXT NOT NULL, created_at_ms INTEGER NOT NULL, last_migration_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE files (file_id INTEGER PRIMARY KEY AUTOINCREMENT, relative_path TEXT NOT NULL UNIQUE, file_name TEXT NOT NULL, parent_dir TEXT NOT NULL, extension TEXT NOT NULL, entry_type TEXT NOT NULL CHECK (entry_type IN ('file', 'folder')), size_bytes INTEGER NOT NULL, modified_ms INTEGER NOT NULL, content_hash TEXT, last_observed_revision INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE index_stage_state (stage_id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT '', stage_version INTEGER NOT NULL, input_revision INTEGER NOT NULL, input_fingerprint TEXT NOT NULL DEFAULT '', output_revision INTEGER NOT NULL, status TEXT NOT NULL, started_at_ms INTEGER, completed_at_ms INTEGER, error_info TEXT, retry_count INTEGER NOT NULL DEFAULT 0, invalidation_reason TEXT, checkpoint_meta TEXT, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE file_classifications (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, classifier_version INTEGER NOT NULL, file_role TEXT NOT NULL, language TEXT NOT NULL, artifact_kind TEXT NOT NULL, is_generated INTEGER NOT NULL, is_declaration INTEGER NOT NULL, is_test INTEGER NOT NULL, is_configuration INTEGER NOT NULL, confidence REAL NOT NULL, classification_reason TEXT NOT NULL, input_fingerprint TEXT NOT NULL, classified_at_ms INTEGER NOT NULL);
                 CREATE TABLE parse_results (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, parser_id TEXT NOT NULL, parser_version TEXT NOT NULL, parser_config_fingerprint TEXT NOT NULL, ast_normalization_version INTEGER NOT NULL, language TEXT NOT NULL, status TEXT NOT NULL, content_hash TEXT, file_size_bytes INTEGER NOT NULL, modified_ms INTEGER NOT NULL, parse_fingerprint TEXT NOT NULL, diagnostics_json TEXT, diagnostics_count INTEGER NOT NULL DEFAULT 0, node_count INTEGER NOT NULL DEFAULT 0, parse_duration_ms REAL NOT NULL DEFAULT 0.0, parsed_at_ms INTEGER NOT NULL);
                 CREATE TABLE ast_artifacts (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, ast_format TEXT NOT NULL, ast_normalization_version INTEGER NOT NULL, compression TEXT NOT NULL, uncompressed_bytes INTEGER NOT NULL, stored_bytes INTEGER NOT NULL, node_count INTEGER NOT NULL, payload BLOB NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE symbol_index_files (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, parse_fingerprint TEXT NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, symbol_count INTEGER NOT NULL, import_count INTEGER NOT NULL, export_count INTEGER NOT NULL, indexed_at_ms INTEGER NOT NULL);
                 CREATE TABLE symbols (project_id TEXT NOT NULL, symbol_id TEXT PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, parent_symbol_id TEXT, name TEXT NOT NULL, qualified_name TEXT NOT NULL, kind TEXT NOT NULL, semantic_role TEXT, semantic_confidence REAL, semantic_evidence TEXT, language TEXT NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, is_exported INTEGER NOT NULL, is_default_export INTEGER NOT NULL, is_async INTEGER NOT NULL, is_static INTEGER NOT NULL, is_abstract INTEGER NOT NULL, visibility TEXT, confidence REAL NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, extracted_at_ms INTEGER NOT NULL);
                 CREATE INDEX idx_symbols_name ON symbols(name);
                 CREATE TABLE module_imports (project_id TEXT NOT NULL, import_id TEXT PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, source_specifier TEXT NOT NULL, import_kind TEXT NOT NULL, imported_name TEXT, local_name TEXT, is_type_only INTEGER NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL);
                 CREATE TABLE module_exports (project_id TEXT NOT NULL, export_id TEXT PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, exported_name TEXT, local_name TEXT, local_symbol_id TEXT, source_specifier TEXT, export_kind TEXT NOT NULL, is_type_only INTEGER NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL);
                 CREATE TABLE dependency_config_state (project_id TEXT PRIMARY KEY, config_fingerprint TEXT NOT NULL, resolution_mode TEXT NOT NULL, config_json TEXT NOT NULL, diagnostics_json TEXT, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE dependency_index_files (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, symbol_input_fingerprint TEXT NOT NULL, config_fingerprint TEXT NOT NULL, resolver_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, dep_count INTEGER NOT NULL, unresolved_count INTEGER NOT NULL, indexed_at_ms INTEGER NOT NULL);
                 CREATE TABLE module_dependencies (project_id TEXT NOT NULL, dependency_id TEXT PRIMARY KEY, importer_file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, target_file_id INTEGER REFERENCES files(file_id) ON DELETE SET NULL, source_specifier TEXT NOT NULL, dependency_kind TEXT NOT NULL, resolution_status TEXT NOT NULL, resolution_mode TEXT NOT NULL, is_type_only INTEGER NOT NULL, imported_name TEXT, local_name TEXT, source_export_name TEXT, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, resolved_package_name TEXT, resolved_subpath TEXT, diagnostic TEXT, resolver_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, resolved_at_ms INTEGER NOT NULL);
                 CREATE TABLE dependency_candidate_paths (candidate_path TEXT NOT NULL, importer_file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, dependency_id TEXT NOT NULL REFERENCES module_dependencies(dependency_id) ON DELETE CASCADE, PRIMARY KEY (candidate_path, dependency_id));
                 CREATE TABLE project_graph_file_state (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, graph_version INTEGER NOT NULL, structural_fingerprint TEXT NOT NULL, semantic_fingerprint TEXT NOT NULL, symbol_count INTEGER NOT NULL DEFAULT 0, dependency_count INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE knowledge_units (ku_rowid INTEGER PRIMARY KEY AUTOINCREMENT, unit_id TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL, unit_type TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, file_id INTEGER NULL REFERENCES files(file_id) ON DELETE CASCADE, title TEXT NOT NULL, relative_path TEXT NULL, searchable_text TEXT NOT NULL, summary_text TEXT NOT NULL, metadata_json TEXT NOT NULL, source_ref_json TEXT NOT NULL, knowledge_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, updated_at_ms INTEGER NOT NULL);
                 PRAGMA user_version = 8;",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO storage_metadata VALUES (1, 8, 'v8', ?1, ?2, 100, 100, 100)",
                rusqlite::params![resolved.project_id, resolved.canonical_root_str],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO files (file_id, relative_path, file_name, parent_dir, extension, entry_type, size_bytes, modified_ms, content_hash, last_observed_revision, created_at_ms, updated_at_ms)
                 VALUES (1, 'src/auth.ts', 'auth.ts', 'src', 'ts', 'file', 100, 1, 'h1', 1, 100, 100)",
                [],
            )
            .unwrap();
            // Seed pre-existing v8 symbols that migration MUST backfill
            for (sid, sname, kind, exported, offset) in [
                ("sym_pre_post_login", "postLogin", "function", 1i64, 0i64),
                (
                    "sym_pre_login_screen",
                    "LoginScreen",
                    "arrow_function",
                    1i64,
                    50i64,
                ),
                ("sym_pre_relogin", "reloginHelper", "function", 0i64, 100i64),
            ] {
                conn.execute(
                    "INSERT INTO symbols (project_id, symbol_id, file_id, parent_symbol_id, name, qualified_name, kind, semantic_role, semantic_confidence, semantic_evidence, language, start_offset, end_offset, start_line, start_column, end_line, end_column, is_exported, is_default_export, is_async, is_static, is_abstract, visibility, confidence, extractor_version, input_fingerprint, extracted_at_ms)
                     VALUES (?1, ?2, 1, NULL, ?3, ?3, ?4, NULL, NULL, NULL, 'ts', ?5, ?5 + 20, 1, 0, 1, 20, ?6, 0, 0, 0, 0, NULL, 1.0, 1, 'fp1', 100)",
                    rusqlite::params![resolved.project_id, sid, sname, kind, offset, exported],
                )
                .unwrap();
            }
        }

        let info = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(info.schema_version, CURRENT_SCHEMA_VERSION);
        let inst = get_open_instance(&root_a).unwrap();

        // Backfilled v8 symbols are searchable immediately across prefix and token tiers
        let backfilled = find_symbols_by_name_internal(
            &inst,
            SymbolSearchOptions {
                name: "login".to_string(),
                exact: Some(false),
                kind: None,
                semantic_role: None,
                exported_only: None,
                limit: Some(20),
                offset: None,
            },
        )
        .unwrap();
        let backfilled_names: Vec<(&str, &str)> = backfilled
            .iter()
            .map(|s| (s.name.as_str(), s.match_tier.as_deref().unwrap_or("")))
            .collect();
        assert_eq!(
            backfilled_names,
            vec![("LoginScreen", "prefix"), ("postLogin", "token"),]
        );

        // Insert file 2 with exact_case, exact_nocase, prefix, token, substring + noise for filter-before-limit tests
        upsert_files_batch_internal(
            &inst,
            vec![make_file(
                "src/loginFlow.ts",
                "loginFlow.ts",
                "src",
                "ts",
                300,
                2,
            )],
        )
        .unwrap();
        let f2 = get_file_by_path_internal(&inst, "src/loginFlow.ts")
            .unwrap()
            .unwrap();

        let make_sym =
            |id: &str, name: &str, kind: &str, role: Option<&str>, exported: bool, off: i64| {
                SymbolRecordInput {
                    symbol_id: id.to_string(),
                    parent_symbol_id: None,
                    name: name.to_string(),
                    qualified_name: name.to_string(),
                    kind: kind.to_string(),
                    semantic_role: role.map(str::to_string),
                    semantic_confidence: role.map(|_| 0.9),
                    semantic_evidence: None,
                    language: "ts".to_string(),
                    start_offset: off,
                    end_offset: off + 10,
                    start_line: 1,
                    start_column: 0,
                    end_line: 1,
                    end_column: 10,
                    is_exported: exported,
                    is_default_export: false,
                    is_async: false,
                    is_static: false,
                    is_abstract: false,
                    visibility: None,
                    confidence: 1.0,
                }
            };

        let mut symbols = vec![
            make_sym("s_exact_case", "login", "variable", None, false, 0),
            make_sym("s_exact_nocase", "Login", "variable", None, true, 20),
            make_sym(
                "s_prefix_hook",
                "loginWithApple",
                "function",
                None,
                true,
                40,
            ),
            make_sym(
                "s_token_obtain",
                "postLoginObtain",
                "function",
                None,
                true,
                60,
            ),
            make_sym(
                "s_comp_screen",
                "AuthLoginView",
                "arrow_function",
                Some("component"),
                true,
                80,
            ),
            make_sym(
                "s_method_login",
                "handleLoginMethod",
                "method",
                None,
                true,
                100,
            ),
        ];
        // Add 30 non-exported variables named `loginTemp00..29` to test SQL filter before small LIMIT
        for idx in 0..30 {
            symbols.push(make_sym(
                &format!("s_noise_{idx}"),
                &format!("loginTemp{idx:02}"),
                "variable",
                None,
                false,
                200 + (idx as i64) * 20,
            ));
        }

        replace_file_symbols_batch_internal(
            &inst,
            vec![FileSymbolBundleInput {
                file_id: f2.file_id,
                parse_fingerprint: "pf2".to_string(),
                extractor_version: 1,
                input_fingerprint: "if2".to_string(),
                symbols,
                imports: vec![],
                exports: vec![],
            }],
        )
        .unwrap();

        // Full tier ordering check (all 5 tiers + is_exported DESC, name ASC)
        let tiered = find_symbols_by_name_internal(
            &inst,
            SymbolSearchOptions {
                name: "login".to_string(),
                exact: Some(false),
                kind: None,
                semantic_role: None,
                exported_only: None,
                limit: Some(15),
                offset: None,
            },
        )
        .unwrap();
        assert_eq!(tiered[0].name, "login");
        assert_eq!(tiered[0].match_tier.as_deref(), Some("exact_case"));
        assert_eq!(tiered[1].name, "Login");
        assert_eq!(tiered[1].match_tier.as_deref(), Some("exact_nocase"));
        assert_eq!(tiered[2].name, "LoginScreen");
        assert_eq!(tiered[2].match_tier.as_deref(), Some("prefix"));
        assert_eq!(tiered[3].name, "loginWithApple");
        assert_eq!(tiered[3].match_tier.as_deref(), Some("prefix"));

        // Filter applied in SQL BEFORE small limit: 30 unexported prefix variables must NOT crowd out exported functions/arrows/methods
        let only_exported_funcs = find_symbols_by_name_internal(
            &inst,
            SymbolSearchOptions {
                name: "login".to_string(),
                exact: Some(false),
                kind: Some("function".to_string()),
                semantic_role: None,
                exported_only: Some(true),
                limit: Some(6),
                offset: None,
            },
        )
        .unwrap();
        let exported_func_names: Vec<&str> = only_exported_funcs
            .iter()
            .map(|s| s.name.as_str())
            .collect();
        assert_eq!(
            exported_func_names,
            vec![
                "LoginScreen",
                "loginWithApple",
                "AuthLoginView",
                "handleLoginMethod",
                "postLogin",
                "postLoginObtain"
            ]
        );

        // Explicit arrow_function filter still narrows exclusively to arrow_function
        let only_arrows = find_symbols_by_name_internal(
            &inst,
            SymbolSearchOptions {
                name: "login".to_string(),
                exact: Some(false),
                kind: Some("arrow_function".to_string()),
                semantic_role: None,
                exported_only: Some(true),
                limit: Some(10),
                offset: None,
            },
        )
        .unwrap();
        assert_eq!(
            only_arrows
                .iter()
                .map(|s| s.name.as_str())
                .collect::<Vec<_>>(),
            vec!["LoginScreen", "AuthLoginView"]
        );

        // Semantic role filter with limit=1
        let components = find_symbols_by_name_internal(
            &inst,
            SymbolSearchOptions {
                name: "login".to_string(),
                exact: Some(false),
                kind: None,
                semantic_role: Some("component".to_string()),
                exported_only: Some(true),
                limit: Some(1),
                offset: None,
            },
        )
        .unwrap();
        assert_eq!(components.len(), 1);
        assert_eq!(components[0].name, "AuthLoginView");

        // Large limit check (e.g. limit=500 returns all 38 matching symbols across 4 tiers without truncation)
        let all_large = find_symbols_by_name_internal(
            &inst,
            SymbolSearchOptions {
                name: "login".to_string(),
                exact: Some(false),
                kind: None,
                semantic_role: None,
                exported_only: None,
                limit: Some(500),
                offset: None,
            },
        )
        .unwrap();
        assert_eq!(all_large.len(), 38);

        // Verify query plans do NOT perform full-table SCAN symbols
        let lease = inst.readers.acquire().unwrap();
        let conn = lease.conn();
        for plan_sql in [
            "EXPLAIN QUERY PLAN SELECT symbol_id FROM symbols WHERE name = 'login'",
            "EXPLAIN QUERY PLAN SELECT symbol_id FROM symbols WHERE name_lower = 'login'",
            "EXPLAIN QUERY PLAN SELECT symbol_id FROM symbols WHERE name_lower >= 'login' AND name_lower < 'logio'",
            "EXPLAIN QUERY PLAN SELECT s.symbol_id FROM symbols_fts f JOIN symbols s ON s.rowid = f.rowid WHERE symbols_fts MATCH 'name_tokens : \"login\"*'",
        ] {
            let mut stmt = conn.prepare(plan_sql).unwrap();
            let details: Vec<String> = stmt
                .query_map([], |r| r.get::<_, String>(3))
                .unwrap()
                .map(|r| r.unwrap())
                .collect();
            for line in &details {
                assert!(
                    !line.contains("SCAN symbols") && !line.contains("SCAN TABLE symbols"),
                    "Unexpected full-table scan in plan `{plan_sql}`: {line}"
                );
            }
        }

        // Batched symbol name file frequency query uses idx_symbols_name_lower cleanly
        let freqs = get_symbol_name_file_frequencies_internal(
            &inst,
            &[
                "postLogin".to_string(),
                "logintemp00".to_string(),
                "nonexistent".to_string(),
            ],
        )
        .unwrap();
        let freq_map: std::collections::HashMap<String, u32> = freqs
            .into_iter()
            .map(|r| (r.name_lower, r.distinct_file_count))
            .collect();
        assert_eq!(freq_map.get("postlogin").copied(), Some(1));
        assert_eq!(freq_map.get("logintemp00").copied(), Some(1));
        assert_eq!(freq_map.get("nonexistent").copied(), None);
    }

    #[test]
    fn test_v9_to_v10_migration_and_preservation() {
        let sb = TempSandbox::new("v9_to_v10");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();
        let resolved =
            paths::resolve_project_storage_paths(&root_a, Some(&data_dir_str), true).unwrap();

        // Construct a real v9 SQLite database (with files, completed parse_results, and symbols)
        {
            let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
            conn.execute_batch(schema::SCHEMA_V1_DDL).unwrap();
            conn.execute_batch("DROP TABLE IF EXISTS symbol_references; DROP TABLE IF EXISTS reference_index_files;").unwrap();
            let canon_str = resolved.canonical_root.to_string_lossy().into_owned();
            conn.execute(
                "INSERT INTO storage_metadata (
                    id, schema_version, storage_engine_version, project_id, canonical_root,
                    created_at_ms, last_migration_at_ms, updated_at_ms
                 ) VALUES (1, 9, 'codetraxis-storage/9 (sqlite-wal)', ?1, ?2, 1000, 1000, 1000)",
                rusqlite::params![resolved.project_id, canon_str],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO files (
                    file_id, relative_path, file_name, parent_dir, extension, entry_type,
                    size_bytes, modified_ms, content_hash, last_observed_revision, created_at_ms, updated_at_ms
                 ) VALUES (1, 'src/existing.ts', 'existing.ts', 'src', 'ts', 'file', 100, 1000, 'h1', 1, 1000, 1000)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO parse_results (
                    file_id, project_id, parser_id, parser_version, parser_config_fingerprint,
                    ast_normalization_version, language, status, content_hash, file_size_bytes,
                    modified_ms, parse_fingerprint, diagnostics_json, parse_duration_ms,
                    parsed_at_ms
                 ) VALUES (1, ?1, 'babel', '1', 'cfg', 1, 'typescript', 'completed', 'h1', 100, 1000, 'pf_v9', NULL, 1.0, 1000)",
                rusqlite::params![resolved.project_id],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO symbols (
                    project_id, symbol_id, file_id, parent_symbol_id, name, name_lower, name_tokens,
                    qualified_name, kind, semantic_role, semantic_confidence, semantic_evidence,
                    language, start_offset, end_offset, start_line, start_column, end_line, end_column,
                    is_exported, is_default_export, is_async, is_static, is_abstract, visibility,
                    confidence, extractor_version, input_fingerprint, extracted_at_ms
                 ) VALUES (?1, 'sym_v9_1', 1, NULL, 'keepExistingFn', 'keepexistingfn', 'keep existing fn',
                    'keepExistingFn', 'function', NULL, NULL, NULL, 'typescript', 0, 50, 1, 0, 3, 1,
                    1, 0, 0, 0, 0, NULL, 1.0, 1, 's_v9', 1000)",
                rusqlite::params![resolved.project_id],
            )
            .unwrap();
            conn.pragma_update(None, "user_version", 9u32).unwrap();
        }

        // Open v9 DB with current Rust Core -> applies all pending migrations transactionally.
        let info = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str.clone()),
                synchronous_mode: None,
                busy_timeout_ms: None,
                max_readers: None,
                cache_max_entries: None,
                cache_max_bytes: None,
            }),
        )
        .unwrap();
        let inst = get_open_instance(&info.canonical_root).unwrap();
        assert_eq!(info.schema_version, CURRENT_SCHEMA_VERSION);

        let graph_index_count: i64 = inst
            .writer
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master
                 WHERE type = 'index'
                   AND name IN ('idx_symref_graph_outgoing', 'idx_symref_graph_incoming')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(graph_index_count, 2);

        // Existing files & symbols remain unchanged
        let sym = get_symbol_by_id_internal(&inst, "sym_v9_1")
            .unwrap()
            .unwrap();
        assert_eq!(sym.name, "keepExistingFn");

        // Completed parse_results seeded into reference_index_files with 'needs_indexing' (no sync re-index on open)
        let ref_state = get_reference_index_file_internal(&inst, 1)
            .unwrap()
            .unwrap();
        assert_eq!(ref_state.index_status, "needs_indexing");
        assert_eq!(ref_state.parse_fingerprint, "pf_v9");
        assert_eq!(ref_state.reference_count, 0);

        // Reopen is idempotent
        close_project_storage_internal(&root_a).unwrap();
        let info2 = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                synchronous_mode: None,
                busy_timeout_ms: None,
                max_readers: None,
                cache_max_entries: None,
                cache_max_bytes: None,
            }),
        )
        .unwrap();
        assert_eq!(info2.schema_version, CURRENT_SCHEMA_VERSION);
        assert!(info2.reopened);
    }

    fn read_migration_versions_and_descriptions(
        conn: &rusqlite::Connection,
    ) -> Vec<(u32, String)> {
        let mut stmt = conn
            .prepare("SELECT version, description FROM schema_migrations ORDER BY version ASC")
            .unwrap();
        stmt.query_map([], |row| Ok((row.get::<_, u32>(0)?, row.get::<_, String>(1)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    }

    fn sqlite_table_exists(conn: &rusqlite::Connection, table_name: &str) -> bool {
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                rusqlite::params![table_name],
                |row| row.get(0),
            )
            .unwrap();
        count == 1
    }

    fn seed_v10_database(resolved: &paths::ResolvedProjectPaths) {
        let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        conn.execute_batch(schema::SCHEMA_V1_DDL).unwrap();
        // Rebuild symbol_references with the historical v10 provenance CHECK constraint
        // (without 'ident_read') and ensure v12 literal tables do not exist.
        conn.execute_batch(
            "DROP TABLE IF EXISTS source_literals;
             DROP TABLE IF EXISTS literal_index_files;
             DROP TABLE IF EXISTS symbol_references;
             CREATE TABLE symbol_references (
                 project_id TEXT NOT NULL,
                 reference_id TEXT PRIMARY KEY,
                 file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
                 from_symbol_id TEXT REFERENCES symbols(symbol_id) ON DELETE SET NULL,
                 from_symbol_name TEXT,
                 from_symbol_line INTEGER,
                 target_file_id INTEGER REFERENCES files(file_id) ON DELETE SET NULL,
                 target_symbol_id TEXT REFERENCES symbols(symbol_id) ON DELETE SET NULL,
                 target_symbol_name TEXT,
                 ref_kind TEXT NOT NULL CHECK (ref_kind IN (
                     'calls_symbol', 'references_symbol', 'binds_handler', 'renders_component', 'dispatches_thunk'
                 )),
                 resolution_status TEXT NOT NULL CHECK (resolution_status IN ('resolved', 'ambiguous', 'unresolved')),
                 target_resolution_kind TEXT CHECK (target_resolution_kind IS NULL OR target_resolution_kind IN (
                     'function_implementation', 'local_variable', 'type_signature', 'inline_callback',
                     'value_or_component', 'unresolved_or_ambiguous'
                 )),
                 provenance TEXT NOT NULL CHECK (provenance IN (
                     'call_expr', 'dispatch_call', 'jsx_element', 'jsx_callback', 'jsx_inline_callback',
                     'member_ref', 'ident_arg'
                 )),
                 confidence REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
                 resolution_reason TEXT NOT NULL,
                 source_name TEXT NOT NULL,
                 qualifier_name TEXT,
                 callback_prop_name TEXT,
                 is_shadowed_root INTEGER NOT NULL DEFAULT 0 CHECK (is_shadowed_root IN (0, 1)),
                 candidate_count INTEGER NOT NULL DEFAULT 0,
                 candidate_targets_json TEXT,
                 start_offset INTEGER NOT NULL,
                 end_offset INTEGER NOT NULL,
                 line INTEGER NOT NULL,
                 source_parse_fingerprint TEXT NOT NULL,
                 created_at_ms INTEGER NOT NULL
             );
             CREATE INDEX idx_symref_source_file ON symbol_references(file_id, line, start_offset);",
        )
        .unwrap();

        for ver in 1u32..=10u32 {
            conn.execute(
                "INSERT INTO schema_migrations (version, description, applied_at_ms)
                 VALUES (?1, ?2, 1000)",
                rusqlite::params![ver, format!("seeded v{ver}")],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO storage_metadata (
                id, schema_version, storage_engine_version, project_id, canonical_root,
                created_at_ms, last_migration_at_ms, updated_at_ms
             ) VALUES (1, 10, 'codetraxis-storage/10 (sqlite-wal)', ?1, ?2, 1000, 1000, 1000)",
            rusqlite::params![resolved.project_id, resolved.canonical_root_str],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO files (
                file_id, relative_path, file_name, parent_dir, extension, entry_type,
                size_bytes, modified_ms, content_hash, last_observed_revision, created_at_ms, updated_at_ms
             ) VALUES (1, 'src/v10.ts', 'v10.ts', 'src', 'ts', 'file', 120, 1000, 'h_v10', 1, 1000, 1000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO symbols (
                project_id, symbol_id, file_id, parent_symbol_id, name, name_lower, name_tokens,
                qualified_name, kind, semantic_role, semantic_confidence, semantic_evidence,
                language, start_offset, end_offset, start_line, start_column, end_line, end_column,
                is_exported, is_default_export, is_async, is_static, is_abstract, visibility,
                confidence, extractor_version, input_fingerprint, extracted_at_ms
             ) VALUES (?1, 'sym_v10_caller', 1, NULL, 'callerFn', 'callerfn', 'caller fn',
                'callerFn', 'function', NULL, NULL, NULL, 'typescript', 0, 40, 1, 0, 2, 1,
                1, 0, 0, 0, 0, NULL, 1.0, 1, 'sfp_v10', 1000),
               (?1, 'sym_v10_callee', 1, NULL, 'calleeFn', 'calleefn', 'callee fn',
                'calleeFn', 'function', NULL, NULL, NULL, 'typescript', 45, 90, 4, 0, 6, 1,
                1, 0, 0, 0, 0, NULL, 1.0, 1, 'sfp_v10', 1000)",
            rusqlite::params![resolved.project_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO symbol_references (
                project_id, reference_id, file_id, from_symbol_id, from_symbol_name, from_symbol_line,
                target_file_id, target_symbol_id, target_symbol_name, ref_kind, resolution_status,
                target_resolution_kind, provenance, confidence, resolution_reason, source_name,
                qualifier_name, callback_prop_name, is_shadowed_root, candidate_count,
                candidate_targets_json, start_offset, end_offset, line, source_parse_fingerprint, created_at_ms
             ) VALUES (?1, 'ref_v10_1', 1, 'sym_v10_caller', 'callerFn', 1,
                1, 'sym_v10_callee', 'calleeFn', 'calls_symbol', 'resolved',
                'function_implementation', 'call_expr', 0.95, 'direct_call', 'calleeFn',
                NULL, NULL, 0, 1, NULL, 15, 25, 2, 'pf_v10', 1000)",
            rusqlite::params![resolved.project_id],
        )
        .unwrap();
        // Confirm v10 schema genuinely rejects 'ident_read' before upgrade.
        let ident_read_insert = conn.execute(
            "INSERT INTO symbol_references (
                project_id, reference_id, file_id, from_symbol_id, from_symbol_name, from_symbol_line,
                target_file_id, target_symbol_id, target_symbol_name, ref_kind, resolution_status,
                target_resolution_kind, provenance, confidence, resolution_reason, source_name,
                qualifier_name, callback_prop_name, is_shadowed_root, candidate_count,
                candidate_targets_json, start_offset, end_offset, line, source_parse_fingerprint, created_at_ms
             ) VALUES (?1, 'ref_v10_bad', 1, 'sym_v10_caller', 'callerFn', 1,
                1, 'sym_v10_callee', 'calleeFn', 'references_symbol', 'resolved',
                'value_or_component', 'ident_read', 0.9, 'lexical_read', 'calleeFn',
                NULL, NULL, 0, 1, NULL, 26, 34, 2, 'pf_v10', 1000)",
            rusqlite::params![resolved.project_id],
        );
        assert!(ident_read_insert.is_err());
        conn.pragma_update(None, "user_version", 10u32).unwrap();
    }

    fn seed_v11_database(resolved: &paths::ResolvedProjectPaths) {
        let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        conn.execute_batch(schema::SCHEMA_V1_DDL).unwrap();
        conn.execute_batch(schema::REFERENCE_GRAPH_INDEX_DDL).unwrap();
        conn.execute_batch(
            "DROP TABLE IF EXISTS source_literals;
             DROP TABLE IF EXISTS literal_index_files;",
        )
        .unwrap();
        for ver in 1u32..=11u32 {
            conn.execute(
                "INSERT INTO schema_migrations (version, description, applied_at_ms)
                 VALUES (?1, ?2, 1000)",
                rusqlite::params![ver, format!("seeded v{ver}")],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO storage_metadata (
                id, schema_version, storage_engine_version, project_id, canonical_root,
                created_at_ms, last_migration_at_ms, updated_at_ms
             ) VALUES (1, 11, 'codetraxis-storage/11 (sqlite-wal)', ?1, ?2, 1000, 1000, 1000)",
            rusqlite::params![resolved.project_id, resolved.canonical_root_str],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO files (
                file_id, relative_path, file_name, parent_dir, extension, entry_type,
                size_bytes, modified_ms, content_hash, last_observed_revision, created_at_ms, updated_at_ms
             ) VALUES (1, 'src/v11.ts', 'v11.ts', 'src', 'ts', 'file', 120, 1000, 'h_v11', 1, 1000, 1000)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO symbols (
                project_id, symbol_id, file_id, parent_symbol_id, name, name_lower, name_tokens,
                qualified_name, kind, semantic_role, semantic_confidence, semantic_evidence,
                language, start_offset, end_offset, start_line, start_column, end_line, end_column,
                is_exported, is_default_export, is_async, is_static, is_abstract, visibility,
                confidence, extractor_version, input_fingerprint, extracted_at_ms
             ) VALUES (?1, 'sym_v11_1', 1, NULL, 'readTarget', 'readtarget', 'read target',
                'readTarget', 'constant', NULL, NULL, NULL, 'typescript', 0, 40, 1, 0, 1, 40,
                1, 0, 0, 0, 0, NULL, 1.0, 1, 'sfp_v11', 1000)",
            rusqlite::params![resolved.project_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO symbol_references (
                project_id, reference_id, file_id, from_symbol_id, from_symbol_name, from_symbol_line,
                target_file_id, target_symbol_id, target_symbol_name, ref_kind, resolution_status,
                target_resolution_kind, provenance, confidence, resolution_reason, source_name,
                qualifier_name, callback_prop_name, is_shadowed_root, candidate_count,
                candidate_targets_json, start_offset, end_offset, line, source_parse_fingerprint, created_at_ms
             ) VALUES (?1, 'ref_v11_ident', 1, NULL, NULL, NULL,
                1, 'sym_v11_1', 'readTarget', 'references_symbol', 'resolved',
                'value_or_component', 'ident_read', 0.9, 'lexical_read', 'readTarget',
                NULL, NULL, 0, 1, NULL, 45, 55, 2, 'pf_v11', 1000)",
            rusqlite::params![resolved.project_id],
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 11u32).unwrap();
    }

    #[test]
    fn test_fresh_v12_database_metadata_schema_reopen_and_idempotence() {
        let sb = TempSandbox::new("fresh_v12_integrity");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();

        let info1 = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str.clone()),
                ..Default::default()
            }),
        )
        .unwrap();
        assert!(!info1.reopened);
        assert_eq!(info1.schema_version, CURRENT_SCHEMA_VERSION);
        assert_eq!(info1.storage_engine_version, STORAGE_ENGINE_VERSION);

        {
            let inst = get_open_instance(&root_a).unwrap();
            let guard = inst.writer.lock().unwrap();
            let conn = guard.as_ref().unwrap();
            let user_ver: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .unwrap();
            assert_eq!(user_ver, 12);
            let meta_ver: u32 = conn
                .query_row(
                    "SELECT schema_version FROM storage_metadata WHERE id = 1",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(meta_ver, 12);
            let migrations = read_migration_versions_and_descriptions(conn);
            let versions: Vec<u32> = migrations.iter().map(|(v, _)| *v).collect();
            assert_eq!(versions, (1u32..=12u32).collect::<Vec<_>>());
            assert!(migrations[9].1.contains("symbol_references"));
            assert!(migrations[10].1.contains("identifier-read"));
            assert!(migrations[11].1.contains("literal index"));
            assert!(sqlite_table_exists(conn, "literal_index_files"));
            assert!(sqlite_table_exists(conn, "source_literals"));
            assert!(sqlite_table_exists(conn, "symbol_references"));
            assert!(sqlite_table_exists(conn, "reference_index_files"));
        }

        // Reopen twice to verify idempotence
        for _ in 0..2 {
            close_project_storage_internal(&root_a).unwrap();
            let reopened = open_project_storage_internal(
                &root_a,
                Some(StorageOpenOptions {
                    data_dir: Some(data_dir_str.clone()),
                    ..Default::default()
                }),
            )
            .unwrap();
            assert!(reopened.reopened);
            assert_eq!(reopened.schema_version, 12);
            assert_eq!(reopened.storage_engine_version, STORAGE_ENGINE_VERSION);
            let inst = get_open_instance(&root_a).unwrap();
            let guard = inst.writer.lock().unwrap();
            let conn = guard.as_ref().unwrap();
            let versions: Vec<u32> = read_migration_versions_and_descriptions(conn)
                .into_iter()
                .map(|(v, _)| v)
                .collect();
            assert_eq!(versions, (1u32..=12u32).collect::<Vec<_>>());
        }
    }

    #[test]
    fn test_v10_to_v12_upgrade_reopen_and_idempotence() {
        let sb = TempSandbox::new("v10_to_v12");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();
        let resolved =
            paths::resolve_project_storage_paths(&root_a, Some(&data_dir_str), true).unwrap();
        seed_v10_database(&resolved);

        let info = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str.clone()),
                ..Default::default()
            }),
        )
        .unwrap();
        assert!(info.reopened);
        assert_eq!(info.schema_version, 12);
        assert_eq!(info.storage_engine_version, STORAGE_ENGINE_VERSION);

        let inst = get_open_instance(&root_a).unwrap();
        {
            let guard = inst.writer.lock().unwrap();
            let conn = guard.as_ref().unwrap();
            let user_ver: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .unwrap();
            assert_eq!(user_ver, 12);
            let migrations = read_migration_versions_and_descriptions(conn);
            let versions: Vec<u32> = migrations.iter().map(|(v, _)| *v).collect();
            assert_eq!(versions, (1u32..=12u32).collect::<Vec<_>>());
            assert!(migrations[10].1.contains("identifier-read"));
            assert!(migrations[11].1.contains("literal index"));
            assert!(sqlite_table_exists(conn, "literal_index_files"));
            assert!(sqlite_table_exists(conn, "source_literals"));

            // Existing v10 reference preserved
            let existing_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM symbol_references WHERE reference_id = 'ref_v10_1'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(existing_count, 1);

            // v11 provenance ('ident_read') now accepted
            conn.execute(
                "INSERT INTO symbol_references (
                    project_id, reference_id, file_id, from_symbol_id, from_symbol_name, from_symbol_line,
                    target_file_id, target_symbol_id, target_symbol_name, ref_kind, resolution_status,
                    target_resolution_kind, provenance, confidence, resolution_reason, source_name,
                    qualifier_name, callback_prop_name, is_shadowed_root, candidate_count,
                    candidate_targets_json, start_offset, end_offset, line, source_parse_fingerprint, created_at_ms
                 ) VALUES (?1, 'ref_v11_new', 1, 'sym_v10_caller', 'callerFn', 1,
                    1, 'sym_v10_callee', 'calleeFn', 'references_symbol', 'resolved',
                    'value_or_component', 'ident_read', 0.9, 'lexical_read', 'calleeFn',
                    NULL, NULL, 0, 1, NULL, 26, 34, 2, 'pf_v10', 2000)",
                rusqlite::params![resolved.project_id],
            )
            .unwrap();

            // Graph indexes re-established
            let graph_idx: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master
                     WHERE type = 'index'
                       AND name IN ('idx_symref_graph_outgoing', 'idx_symref_graph_incoming')",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(graph_idx, 2);
        }

        // v12 literal storage works immediately
        let lit_res = replace_file_literals_batch_internal(
            &inst,
            vec![FileLiteralBundleInput {
                file_id: 1,
                parse_fingerprint: "pf_v10".to_string(),
                extractor_version: 1,
                generation_revision: 1,
                index_status: Some("indexed".to_string()),
                literals: vec![SourceLiteralInput {
                    literal_id: "lit_v10_upgrade_1".to_string(),
                    owner_symbol_id: Some("sym_v10_caller".to_string()),
                    literal_kind: "string".to_string(),
                    raw_value: "'/api/v10-upgrade'".to_string(),
                    decoded_value: "/api/v10-upgrade".to_string(),
                    canonical_alias: Some("api_v10_upgrade".to_string()),
                    regexp_flags: None,
                    is_dynamic_fragment: false,
                    start_offset: 10,
                    end_offset: 28,
                    start_line: 2,
                    start_column: 4,
                    end_line: 2,
                    end_column: 22,
                }],
            }],
        )
        .unwrap();
        assert_eq!(lit_res.literals_persisted, 1);
        let page = search_literals_page_internal(
            &inst,
            LiteralSearchOptions {
                query: "/api/v10-upgrade".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(page.matches.len(), 1);

        // Reopen is idempotent and preserves references + literals
        close_project_storage_internal(&root_a).unwrap();
        let info2 = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                ..Default::default()
            }),
        )
        .unwrap();
        assert!(info2.reopened);
        assert_eq!(info2.schema_version, 12);
        let inst2 = get_open_instance(&root_a).unwrap();
        let page2 = search_literals_page_internal(
            &inst2,
            LiteralSearchOptions {
                query: "/api/v10-upgrade".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(page2.matches.len(), 1);
    }

    #[test]
    fn test_v11_to_v12_upgrade_metadata_guard_reopen_and_idempotence() {
        let sb = TempSandbox::new("v11_to_v12");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();
        let resolved =
            paths::resolve_project_storage_paths(&root_a, Some(&data_dir_str), true).unwrap();
        seed_v11_database(&resolved);

        // Verify v11->v12 rejects mismatched project metadata WITHOUT mutating the DB
        {
            let mut conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
            let mismatch = migrations::initialize_and_migrate(
                &mut conn,
                "wrong_project_id",
                &resolved.canonical_root_str,
                2000,
            );
            assert!(matches!(
                mismatch,
                Err(StorageError::MetadataMismatch {
                    field: "project_id",
                    ..
                })
            ));
            let user_ver: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .unwrap();
            assert_eq!(user_ver, 11);
            assert!(!sqlite_table_exists(&conn, "literal_index_files"));
            assert!(!sqlite_table_exists(&conn, "source_literals"));
        }

        // Open with valid project metadata -> upgrades v11 -> v12
        let info = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str.clone()),
                ..Default::default()
            }),
        )
        .unwrap();
        assert!(info.reopened);
        assert_eq!(info.schema_version, 12);
        assert_eq!(info.storage_engine_version, STORAGE_ENGINE_VERSION);

        let inst = get_open_instance(&root_a).unwrap();
        {
            let guard = inst.writer.lock().unwrap();
            let conn = guard.as_ref().unwrap();
            let user_ver: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .unwrap();
            assert_eq!(user_ver, 12);
            let versions: Vec<u32> = read_migration_versions_and_descriptions(conn)
                .into_iter()
                .map(|(v, _)| v)
                .collect();
            assert_eq!(versions, (1u32..=12u32).collect::<Vec<_>>());
            let ident_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM symbol_references WHERE reference_id = 'ref_v11_ident' AND provenance = 'ident_read'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(ident_count, 1);
            assert!(sqlite_table_exists(conn, "literal_index_files"));
            assert!(sqlite_table_exists(conn, "source_literals"));
        }

        // Reopen is idempotent
        close_project_storage_internal(&root_a).unwrap();
        let info2 = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                ..Default::default()
            }),
        )
        .unwrap();
        assert!(info2.reopened);
        assert_eq!(info2.schema_version, 12);
    }

    #[test]
    fn test_injected_v10_to_v11_failure_rolls_back_and_recovers() {
        let sb = TempSandbox::new("inject_fail_v10_to_v11");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();
        let resolved =
            paths::resolve_project_storage_paths(&root_a, Some(&data_dir_str), true).unwrap();
        seed_v10_database(&resolved);

        // Inject a failure right before v10->v11 commits (after DDL & schema_migrations insert)
        {
            let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER fail_v11_stamp
                 BEFORE UPDATE ON storage_metadata
                 WHEN NEW.schema_version = 11
                 BEGIN
                     SELECT RAISE(ABORT, 'injected v10->v11 failure');
                 END;",
            )
            .unwrap();
        }

        let err = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str.clone()),
                ..Default::default()
            }),
        );
        assert!(err.is_err());

        // Verify full transaction rollback back to clean v10 state
        {
            let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            let user_ver: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .unwrap();
            assert_eq!(user_ver, 10);
            let meta_ver: u32 = conn
                .query_row(
                    "SELECT schema_version FROM storage_metadata WHERE id = 1",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(meta_ver, 10);
            let versions: Vec<u32> = read_migration_versions_and_descriptions(&conn)
                .into_iter()
                .map(|(v, _)| v)
                .collect();
            assert_eq!(versions, (1u32..=10u32).collect::<Vec<_>>());
            assert!(!sqlite_table_exists(&conn, "symbol_references_v11"));
            assert!(!sqlite_table_exists(&conn, "literal_index_files"));
            assert!(!sqlite_table_exists(&conn, "source_literals"));
            let row_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM symbol_references WHERE reference_id = 'ref_v10_1'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(row_count, 1);

            // Clear injected fault
            conn.execute_batch("DROP TRIGGER fail_v11_stamp;").unwrap();
        }

        // Recovery reopen completes v10 -> v11 -> v12 cleanly
        let info = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(info.schema_version, 12);
        let inst = get_open_instance(&root_a).unwrap();
        let guard = inst.writer.lock().unwrap();
        let conn = guard.as_ref().unwrap();
        let versions: Vec<u32> = read_migration_versions_and_descriptions(conn)
            .into_iter()
            .map(|(v, _)| v)
            .collect();
        assert_eq!(versions, (1u32..=12u32).collect::<Vec<_>>());
        assert!(sqlite_table_exists(conn, "literal_index_files"));
        assert!(sqlite_table_exists(conn, "source_literals"));
    }

    #[test]
    fn test_injected_v11_to_v12_failure_during_v10_upgrade_preserves_v11_and_recovers() {
        let sb = TempSandbox::new("inject_fail_v11_to_v12");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();
        let resolved =
            paths::resolve_project_storage_paths(&root_a, Some(&data_dir_str), true).unwrap();
        seed_v10_database(&resolved);

        // Inject a failure inside v11->v12 after LITERAL_INDEX_DDL + schema_migrations(12) insert
        {
            let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER fail_v12_stamp
                 BEFORE UPDATE ON storage_metadata
                 WHEN NEW.schema_version = 12
                 BEGIN
                     SELECT RAISE(ABORT, 'injected v11->v12 failure');
                 END;",
            )
            .unwrap();
        }

        let err = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str.clone()),
                ..Default::default()
            }),
        );
        assert!(err.is_err());

        // Critical invariant: v10->v11 committed at version 11 (NOT prematurely stamped 12),
        // and v11->v12 rolled back completely.
        {
            let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            let user_ver: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .unwrap();
            assert_eq!(user_ver, 11);
            let (meta_ver, engine_ver): (u32, String) = conn
                .query_row(
                    "SELECT schema_version, storage_engine_version FROM storage_metadata WHERE id = 1",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(meta_ver, 11);
            assert_eq!(engine_ver, "codetraxis-storage/11 (sqlite-wal)");
            let versions: Vec<u32> = read_migration_versions_and_descriptions(&conn)
                .into_iter()
                .map(|(v, _)| v)
                .collect();
            assert_eq!(versions, (1u32..=11u32).collect::<Vec<_>>());
            assert!(!sqlite_table_exists(&conn, "literal_index_files"));
            assert!(!sqlite_table_exists(&conn, "source_literals"));
            let row_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM symbol_references WHERE reference_id = 'ref_v10_1'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(row_count, 1);

            // Clear injected fault so recovery can run v11->v12
            conn.execute_batch("DROP TRIGGER fail_v12_stamp;").unwrap();
        }

        // Recovery reopen resumes at v11 and completes v11->v12
        let info = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str.clone()),
                ..Default::default()
            }),
        )
        .unwrap();
        assert!(info.reopened);
        assert_eq!(info.schema_version, 12);
        assert_eq!(info.storage_engine_version, STORAGE_ENGINE_VERSION);

        let inst = get_open_instance(&root_a).unwrap();
        {
            let guard = inst.writer.lock().unwrap();
            let conn = guard.as_ref().unwrap();
            let user_ver: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .unwrap();
            assert_eq!(user_ver, 12);
            let migrations = read_migration_versions_and_descriptions(conn);
            let versions: Vec<u32> = migrations.iter().map(|(v, _)| *v).collect();
            assert_eq!(versions, (1u32..=12u32).collect::<Vec<_>>());
            assert!(migrations[10].1.contains("identifier-read"));
            assert!(migrations[11].1.contains("literal index"));
            assert!(sqlite_table_exists(conn, "literal_index_files"));
            assert!(sqlite_table_exists(conn, "source_literals"));
        }

        // Subsequent reopen is idempotent
        close_project_storage_internal(&root_a).unwrap();
        let info2 = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                ..Default::default()
            }),
        )
        .unwrap();
        assert!(info2.reopened);
        assert_eq!(info2.schema_version, 12);
    }

    #[test]
    fn test_injected_v9_to_v10_failure_during_v8_upgrade_preserves_v9_and_recovers() {
        let sb = TempSandbox::new("inject_fail_v9_to_v10");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();
        let resolved =
            paths::resolve_project_storage_paths(&root_a, Some(&data_dir_str), true).unwrap();

        // Build a complete v8 database with a fault injected at v9->v10
        {
            let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            conn.execute_batch(
                "PRAGMA foreign_keys = ON;
                 CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, description TEXT NOT NULL, applied_at_ms INTEGER NOT NULL);
                 CREATE TABLE storage_metadata (id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL, storage_engine_version TEXT NOT NULL, project_id TEXT NOT NULL, canonical_root TEXT NOT NULL, created_at_ms INTEGER NOT NULL, last_migration_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE files (file_id INTEGER PRIMARY KEY AUTOINCREMENT, relative_path TEXT NOT NULL UNIQUE, file_name TEXT NOT NULL, parent_dir TEXT NOT NULL, extension TEXT NOT NULL, entry_type TEXT NOT NULL CHECK (entry_type IN ('file', 'folder')), size_bytes INTEGER NOT NULL, modified_ms INTEGER NOT NULL, content_hash TEXT, last_observed_revision INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE index_stage_state (stage_id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT '', stage_version INTEGER NOT NULL, input_revision INTEGER NOT NULL, input_fingerprint TEXT NOT NULL DEFAULT '', output_revision INTEGER NOT NULL, status TEXT NOT NULL, started_at_ms INTEGER, completed_at_ms INTEGER, error_info TEXT, retry_count INTEGER NOT NULL DEFAULT 0, invalidation_reason TEXT, checkpoint_meta TEXT, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE file_classifications (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, classifier_version INTEGER NOT NULL, file_role TEXT NOT NULL, language TEXT NOT NULL, artifact_kind TEXT NOT NULL, is_generated INTEGER NOT NULL, is_declaration INTEGER NOT NULL, is_test INTEGER NOT NULL, is_configuration INTEGER NOT NULL, confidence REAL NOT NULL, classification_reason TEXT NOT NULL, input_fingerprint TEXT NOT NULL, classified_at_ms INTEGER NOT NULL);
                 CREATE TABLE parse_results (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, parser_id TEXT NOT NULL, parser_version TEXT NOT NULL, parser_config_fingerprint TEXT NOT NULL, ast_normalization_version INTEGER NOT NULL, language TEXT NOT NULL, status TEXT NOT NULL, content_hash TEXT, file_size_bytes INTEGER NOT NULL, modified_ms INTEGER NOT NULL, parse_fingerprint TEXT NOT NULL, diagnostics_json TEXT, diagnostics_count INTEGER NOT NULL DEFAULT 0, node_count INTEGER NOT NULL DEFAULT 0, parse_duration_ms REAL NOT NULL DEFAULT 0.0, parsed_at_ms INTEGER NOT NULL);
                 CREATE TABLE ast_artifacts (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, ast_format TEXT NOT NULL, ast_normalization_version INTEGER NOT NULL, compression TEXT NOT NULL, uncompressed_bytes INTEGER NOT NULL, stored_bytes INTEGER NOT NULL, node_count INTEGER NOT NULL, payload BLOB NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE symbol_index_files (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, parse_fingerprint TEXT NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, symbol_count INTEGER NOT NULL, import_count INTEGER NOT NULL, export_count INTEGER NOT NULL, indexed_at_ms INTEGER NOT NULL);
                 CREATE TABLE symbols (project_id TEXT NOT NULL, symbol_id TEXT PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, parent_symbol_id TEXT, name TEXT NOT NULL, qualified_name TEXT NOT NULL, kind TEXT NOT NULL, semantic_role TEXT, semantic_confidence REAL, semantic_evidence TEXT, language TEXT NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, is_exported INTEGER NOT NULL, is_default_export INTEGER NOT NULL, is_async INTEGER NOT NULL, is_static INTEGER NOT NULL, is_abstract INTEGER NOT NULL, visibility TEXT, confidence REAL NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, extracted_at_ms INTEGER NOT NULL);
                 CREATE TABLE module_imports (project_id TEXT NOT NULL, import_id TEXT PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, source_specifier TEXT NOT NULL, import_kind TEXT NOT NULL, imported_name TEXT, local_name TEXT, is_type_only INTEGER NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL);
                 CREATE TABLE module_exports (project_id TEXT NOT NULL, export_id TEXT PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, exported_name TEXT, local_name TEXT, local_symbol_id TEXT, source_specifier TEXT, export_kind TEXT NOT NULL, is_type_only INTEGER NOT NULL, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, extractor_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL);
                 CREATE TABLE dependency_config_state (project_id TEXT PRIMARY KEY, config_fingerprint TEXT NOT NULL, resolution_mode TEXT NOT NULL, config_json TEXT NOT NULL, diagnostics_json TEXT, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE dependency_index_files (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, symbol_input_fingerprint TEXT NOT NULL, config_fingerprint TEXT NOT NULL, resolver_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, dep_count INTEGER NOT NULL, unresolved_count INTEGER NOT NULL, indexed_at_ms INTEGER NOT NULL);
                 CREATE TABLE module_dependencies (project_id TEXT NOT NULL, dependency_id TEXT PRIMARY KEY, importer_file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, target_file_id INTEGER REFERENCES files(file_id) ON DELETE SET NULL, source_specifier TEXT NOT NULL, dependency_kind TEXT NOT NULL, resolution_status TEXT NOT NULL, resolution_mode TEXT NOT NULL, is_type_only INTEGER NOT NULL, imported_name TEXT, local_name TEXT, source_export_name TEXT, start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, start_line INTEGER NOT NULL, start_column INTEGER NOT NULL, end_line INTEGER NOT NULL, end_column INTEGER NOT NULL, resolved_package_name TEXT, resolved_subpath TEXT, diagnostic TEXT, resolver_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, resolved_at_ms INTEGER NOT NULL);
                 CREATE TABLE dependency_candidate_paths (candidate_path TEXT NOT NULL, importer_file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE, dependency_id TEXT NOT NULL REFERENCES module_dependencies(dependency_id) ON DELETE CASCADE, PRIMARY KEY (candidate_path, dependency_id));
                 CREATE TABLE project_graph_file_state (file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE, project_id TEXT NOT NULL, graph_version INTEGER NOT NULL, structural_fingerprint TEXT NOT NULL, semantic_fingerprint TEXT NOT NULL, symbol_count INTEGER NOT NULL DEFAULT 0, dependency_count INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER NOT NULL);
                 CREATE TABLE knowledge_units (ku_rowid INTEGER PRIMARY KEY AUTOINCREMENT, unit_id TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL, unit_type TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, file_id INTEGER NULL REFERENCES files(file_id) ON DELETE CASCADE, title TEXT NOT NULL, relative_path TEXT NULL, searchable_text TEXT NOT NULL, summary_text TEXT NOT NULL, metadata_json TEXT NOT NULL, source_ref_json TEXT NOT NULL, knowledge_version INTEGER NOT NULL, input_fingerprint TEXT NOT NULL, updated_at_ms INTEGER NOT NULL);
                 CREATE TRIGGER fail_v10_stamp
                 BEFORE UPDATE ON storage_metadata
                 WHEN NEW.schema_version = 10
                 BEGIN
                     SELECT RAISE(ABORT, 'injected v9->v10 failure');
                 END;
                 PRAGMA user_version = 8;",
            )
            .unwrap();
            for ver in 1u32..=8u32 {
                conn.execute(
                    "INSERT INTO schema_migrations (version, description, applied_at_ms) VALUES (?1, 'seeded', 100)",
                    rusqlite::params![ver],
                )
                .unwrap();
            }
            conn.execute(
                "INSERT INTO storage_metadata VALUES (1, 8, 'codetraxis-storage/8 (sqlite-wal)', ?1, ?2, 100, 100, 100)",
                rusqlite::params![resolved.project_id, resolved.canonical_root_str],
            )
            .unwrap();
        }

        let err = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str.clone()),
                ..Default::default()
            }),
        );
        assert!(err.is_err());

        // v8->v9 must have stamped version 9 (NOT 11), and v9->v10 must have rolled back
        {
            let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            let user_ver: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .unwrap();
            assert_eq!(user_ver, 9);
            let (meta_ver, engine_ver): (u32, String) = conn
                .query_row(
                    "SELECT schema_version, storage_engine_version FROM storage_metadata WHERE id = 1",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(meta_ver, 9);
            assert_eq!(engine_ver, "codetraxis-storage/9 (sqlite-wal)");
            let versions: Vec<u32> = read_migration_versions_and_descriptions(&conn)
                .into_iter()
                .map(|(v, _)| v)
                .collect();
            assert_eq!(versions, (1u32..=9u32).collect::<Vec<_>>());
            assert!(!sqlite_table_exists(&conn, "symbol_references"));
            assert!(!sqlite_table_exists(&conn, "reference_index_files"));
            conn.execute_batch("DROP TRIGGER fail_v10_stamp;").unwrap();
        }

        // Recovery reopen completes v9 -> v10 -> v11 -> v12
        let info = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(info.schema_version, 12);
        let inst = get_open_instance(&root_a).unwrap();
        let guard = inst.writer.lock().unwrap();
        let conn = guard.as_ref().unwrap();
        let versions: Vec<u32> = read_migration_versions_and_descriptions(conn)
            .into_iter()
            .map(|(v, _)| v)
            .collect();
        assert_eq!(versions, (1u32..=12u32).collect::<Vec<_>>());
        assert!(sqlite_table_exists(conn, "symbol_references"));
        assert!(sqlite_table_exists(conn, "literal_index_files"));
        assert!(sqlite_table_exists(conn, "source_literals"));
    }

    #[test]
    fn test_prematurely_stamped_v12_missing_tables_or_indexes_rejected_without_mutation() {
        // Case A: Stamped v12 but missing literal_index_files / source_literals (old v10->v11 premature v12 stamp)
        {
            let sb = TempSandbox::new("corrupt_v12_missing_tables");
            let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
            let root_a = sb.project_a.to_string_lossy().into_owned();
            let resolved =
                paths::resolve_project_storage_paths(&root_a, Some(&data_dir_str), true).unwrap();
            seed_v11_database(&resolved);
            {
                let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
                conn.execute(
                    "UPDATE storage_metadata SET schema_version = 12, storage_engine_version = ?1 WHERE id = 1",
                    rusqlite::params![STORAGE_ENGINE_VERSION],
                )
                .unwrap();
                conn.pragma_update(None, "user_version", 12u32).unwrap();
            }

            let res = open_project_storage_internal(
                &root_a,
                Some(StorageOpenOptions {
                    data_dir: Some(data_dir_str),
                    ..Default::default()
                }),
            );
            assert!(matches!(res, Err(StorageError::SchemaInconsistency(_))));

            // Verify zero silent mutation occurred on disk
            let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            assert!(!sqlite_table_exists(&conn, "literal_index_files"));
            assert!(!sqlite_table_exists(&conn, "source_literals"));
            let user_ver: u32 = conn
                .query_row("PRAGMA user_version", [], |r| r.get(0))
                .unwrap();
            assert_eq!(user_ver, 12);
        }

        // Case B: Stamped v12 with tables present but missing expected indexes
        {
            let sb = TempSandbox::new("corrupt_v12_missing_indexes");
            let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
            let root_a = sb.project_a.to_string_lossy().into_owned();
            let info = open_project_storage_internal(
                &root_a,
                Some(StorageOpenOptions {
                    data_dir: Some(data_dir_str.clone()),
                    ..Default::default()
                }),
            )
            .unwrap();
            close_project_storage_internal(&root_a).unwrap();

            // Drop one graph index and one literal index to simulate an inconsistent v12 DB
            {
                let conn = rusqlite::Connection::open(&info.db_path).unwrap();
                conn.execute_batch(
                    "DROP INDEX idx_symref_graph_outgoing;
                     DROP INDEX idx_literals_raw;",
                )
                .unwrap();
            }

            let res = open_project_storage_internal(
                &root_a,
                Some(StorageOpenOptions {
                    data_dir: Some(data_dir_str),
                    ..Default::default()
                }),
            );
            assert!(matches!(res, Err(StorageError::SchemaInconsistency(_))));

            // Verify neither index was silently recreated
            let conn = rusqlite::Connection::open(&info.db_path).unwrap();
            let recreated: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name IN ('idx_symref_graph_outgoing', 'idx_literals_raw')",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(recreated, 0);
        }

        // Case C: Stamped v12 with literal tables present, but symbol_references still has old v10 CHECK (no 'ident_read')
        {
            let sb = TempSandbox::new("corrupt_v12_old_symref_check");
            let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
            let root_a = sb.project_a.to_string_lossy().into_owned();
            let resolved =
                paths::resolve_project_storage_paths(&root_a, Some(&data_dir_str), true).unwrap();
            seed_v10_database(&resolved);
            {
                let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
                conn.execute_batch(schema::LITERAL_INDEX_DDL).unwrap();
                conn.execute_batch(schema::REFERENCE_GRAPH_INDEX_DDL).unwrap();
                conn.execute(
                    "UPDATE storage_metadata SET schema_version = 12, storage_engine_version = ?1 WHERE id = 1",
                    rusqlite::params![STORAGE_ENGINE_VERSION],
                )
                .unwrap();
                conn.pragma_update(None, "user_version", 12u32).unwrap();
            }

            let res = open_project_storage_internal(
                &root_a,
                Some(StorageOpenOptions {
                    data_dir: Some(data_dir_str),
                    ..Default::default()
                }),
            );
            assert!(matches!(res, Err(StorageError::SchemaInconsistency(_))));
        }

        // Case D: Stamped v11 (old v8->v9 bug) missing v10 tables — rejected BEFORE v11->v12 mutates DB
        {
            let sb = TempSandbox::new("corrupt_v11_missing_v10_tables");
            let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
            let root_a = sb.project_a.to_string_lossy().into_owned();
            let resolved =
                paths::resolve_project_storage_paths(&root_a, Some(&data_dir_str), true).unwrap();
            {
                let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
                conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
                conn.execute_batch(schema::SCHEMA_V1_DDL).unwrap();
                conn.execute_batch(
                    "DROP TABLE IF EXISTS source_literals;
                     DROP TABLE IF EXISTS literal_index_files;
                     DROP TABLE IF EXISTS symbol_references;
                     DROP TABLE IF EXISTS reference_index_files;",
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO storage_metadata (
                        id, schema_version, storage_engine_version, project_id, canonical_root,
                        created_at_ms, last_migration_at_ms, updated_at_ms
                     ) VALUES (1, 11, 'codetraxis-storage/11 (sqlite-wal)', ?1, ?2, 1000, 1000, 1000)",
                    rusqlite::params![resolved.project_id, resolved.canonical_root_str],
                )
                .unwrap();
                conn.pragma_update(None, "user_version", 11u32).unwrap();
            }

            let res = open_project_storage_internal(
                &root_a,
                Some(StorageOpenOptions {
                    data_dir: Some(data_dir_str),
                    ..Default::default()
                }),
            );
            assert!(matches!(res, Err(StorageError::SchemaInconsistency(_))));

            // Verify v11->v12 did NOT mutate the DB
            let conn = rusqlite::Connection::open(&resolved.db_path).unwrap();
            let user_ver: u32 = conn
                .query_row("PRAGMA user_version", [], |r| r.get(0))
                .unwrap();
            assert_eq!(user_ver, 11);
            assert!(!sqlite_table_exists(&conn, "literal_index_files"));
            assert!(!sqlite_table_exists(&conn, "source_literals"));
        }
    }

    #[test]
    fn test_concurrent_literal_search_single_call_never_returns_torn_page_and_tracks_write_epoch() {
        let sb = TempSandbox::new("concurrent_literal_snapshot");
        let data_dir_str = sb.data_dir.to_string_lossy().into_owned();
        let root_a = sb.project_a.to_string_lossy().into_owned();

        let info = open_project_storage_internal(
            &root_a,
            Some(StorageOpenOptions {
                data_dir: Some(data_dir_str),
                ..Default::default()
            }),
        )
        .unwrap();
        let inst = get_open_instance(&info.canonical_root).unwrap();

        let epoch0 = get_storage_write_epoch_internal(&info.canonical_root).unwrap();
        assert_eq!(epoch0 % 2, 0);

        upsert_files_batch_internal(
            &inst,
            vec![FileUpsertInput {
                relative_path: "src/lit.ts".to_string(),
                file_name: "lit.ts".to_string(),
                parent_dir: "src".to_string(),
                extension: "ts".to_string(),
                entry_type: "file".to_string(),
                size_bytes: 100,
                modified_ms: 1000,
                content_hash: Some("h1".to_string()),
                last_observed_revision: 1,
            }],
        )
        .unwrap();
        let epoch1 = get_storage_write_epoch_internal(&info.canonical_root).unwrap();
        assert_eq!(epoch1, epoch0 + 2);

        let file = get_file_by_path_internal(&inst, "src/lit.ts")
            .unwrap()
            .unwrap();
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_writer = Arc::clone(&stop);
        let inst_writer = Arc::clone(&inst);
        let file_id = file.file_id;

        // Writer thread alternates between 1 and 25 matching literals continuously.
        let writer_handle = thread::spawn(move || {
            let mut toggle = false;
            let mut commits = 0u64;
            while !stop_writer.load(Ordering::Relaxed) {
                toggle = !toggle;
                let count = if toggle { 1 } else { 25 };
                let literals: Vec<SourceLiteralInput> = (0..count)
                    .map(|k| SourceLiteralInput {
                        literal_id: format!("lit_conc_{k}"),
                        owner_symbol_id: None,
                        literal_kind: "string".to_string(),
                        raw_value: "'/api/concurrent'".to_string(),
                        decoded_value: "/api/concurrent".to_string(),
                        canonical_alias: Some("api_concurrent".to_string()),
                        regexp_flags: None,
                        is_dynamic_fragment: false,
                        start_offset: (k * 20) as i64,
                        end_offset: (k * 20 + 17) as i64,
                        start_line: (k + 1) as i64,
                        start_column: 0,
                        end_line: (k + 1) as i64,
                        end_column: 17,
                    })
                    .collect();
                replace_file_literals_batch_internal(
                    &inst_writer,
                    vec![FileLiteralBundleInput {
                        file_id,
                        parse_fingerprint: "pf_conc".to_string(),
                        extractor_version: 1,
                        generation_revision: (commits + 1) as i64,
                        index_status: Some("indexed".to_string()),
                        literals,
                    }],
                )
                .unwrap();
                commits += 1;
            }
            commits
        });

        // Reader runs 300 iterations concurrently: COUNT(*) and SELECT must ALWAYS agree!
        let mut observed_epoch_changes = 0u64;
        for _ in 0..300 {
            let e_before = inst.current_write_epoch();
            let page = search_literals_page_internal(
                &inst,
                LiteralSearchOptions {
                    query: "/api/concurrent".to_string(),
                    limit: Some(50),
                    ..Default::default()
                },
            )
            .unwrap();
            let e_after = inst.current_write_epoch();
            assert!(!page.has_more);
            assert_eq!(
                page.total_matched,
                page.matches.len() as i64,
                "single-call search_literals_page must never return torn total_matched vs matches"
            );
            assert!(
                page.matches.is_empty() || page.matches.len() == 1 || page.matches.len() == 25
            );
            if e_before != e_after {
                observed_epoch_changes += 1;
            }
        }

        stop.store(true, Ordering::Relaxed);
        let commits = writer_handle.join().unwrap();
        assert!(commits > 0);
        let final_epoch = get_storage_write_epoch_internal(&info.canonical_root).unwrap();
        assert_eq!(final_epoch % 2, 0);
        assert_eq!(final_epoch, epoch1 + commits * 2);
        let _ = observed_epoch_changes;
    }
}
