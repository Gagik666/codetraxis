use napi_derive::napi;

pub const CURRENT_SCHEMA_VERSION: u32 = 12;
pub const STORAGE_ENGINE_VERSION: &str = "codetraxis-storage/12 (sqlite-wal)";
pub const MAX_REFERENCE_BATCH_FILES: usize = 1_000;
pub const MAX_REFERENCES_PER_BATCH: usize = 100_000;
pub const MAX_LITERALS_PER_FILE: usize = 100_000;
pub const MAX_CANDIDATE_TARGETS_JSON_BYTES: usize = 4_096;
pub const MAX_KNOWLEDGE_BATCH_UNITS: usize = 20_000;
pub const DEFAULT_KNOWLEDGE_SEARCH_LIMIT: u32 = 30;
pub const MAX_KNOWLEDGE_SEARCH_LIMIT: u32 = 200;
pub const MAX_GRAPH_SYNC_BATCH_FILES: usize = 1_000;
pub const DEFAULT_GRAPH_DEPTH: u32 = 2;
pub const HARD_MAX_GRAPH_DEPTH: u32 = 5;
pub const DEFAULT_GRAPH_MAX_NODES: u32 = 250;
pub const HARD_MAX_GRAPH_NODES: u32 = 1_000;
pub const DEFAULT_GRAPH_MAX_EDGES: u32 = 500;
pub const HARD_MAX_GRAPH_EDGES: u32 = 5_000;
pub const DEFAULT_GRAPH_PAGE_LIMIT: u32 = 200;
pub const HARD_GRAPH_PAGE_LIMIT: u32 = 1_000;
pub const MAX_CHECKPOINT_META_BYTES: usize = 8_192;
pub const MAX_ERROR_INFO_BYTES: usize = 4_096;
pub const MAX_STAGE_BATCH_RECORDS: usize = 1_000;
pub const MAX_CLASSIFICATION_BATCH_RECORDS: usize = 20_000;
pub const MAX_PARSE_BATCH_RECORDS: usize = 5_000;
pub const MAX_PARSE_DIAGNOSTICS_BYTES: usize = 32_768;
pub const MAX_AST_PAYLOAD_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_SYMBOL_BATCH_FILES: usize = 1_000;
pub const MAX_SYMBOLS_PER_BATCH: usize = 100_000;
pub const MAX_DEPENDENCY_BATCH_FILES: usize = 1_000;
pub const MAX_DEPENDENCIES_PER_BATCH: usize = 100_000;
pub const MAX_CANDIDATE_PATHS_PER_DEP: usize = 64;
pub const MAX_CURSOR_LIMIT: u32 = 2_000;
pub const DEFAULT_BUSY_TIMEOUT_MS: u32 = 5_000;
pub const DEFAULT_MAX_READERS: u32 = 4;
pub const MAX_ALLOWED_READERS: u32 = 16;
pub const DEFAULT_CACHE_MAX_ENTRIES: u32 = 2_000;
pub const DEFAULT_CACHE_MAX_BYTES: i64 = 1_048_576; // 1 MiB
pub const MAX_BATCH_WRITE_RECORDS: usize = 20_000;
pub const MAX_BATCH_LOOKUP_PATHS: usize = 5_000;
pub const DEFAULT_LIST_LIMIT: u32 = 200;
pub const MAX_LIST_LIMIT: u32 = 1_000;
pub const MAX_RELATIVE_PATH_BYTES: usize = 4_096;

#[napi(object)]
#[derive(Clone, Debug)]
pub struct SourceLiteralInput {
    pub literal_id: String,
    pub owner_symbol_id: Option<String>,
    pub literal_kind: String,
    pub raw_value: String,
    pub decoded_value: String,
    pub canonical_alias: Option<String>,
    pub regexp_flags: Option<String>,
    pub is_dynamic_fragment: bool,
    pub start_offset: i64,
    pub end_offset: i64,
    pub start_line: i64,
    pub start_column: i64,
    pub end_line: i64,
    pub end_column: i64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct FileLiteralBundleInput {
    pub file_id: i64,
    pub parse_fingerprint: String,
    pub extractor_version: u32,
    pub generation_revision: i64,
    pub index_status: Option<String>,
    pub literals: Vec<SourceLiteralInput>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct StoredSourceLiteralRecord {
    pub literal_id: String,
    pub project_id: String,
    pub file_id: i64,
    pub relative_path: String,
    pub owner_symbol_id: Option<String>,
    pub literal_kind: String,
    pub raw_value: String,
    pub decoded_value: String,
    pub canonical_alias: Option<String>,
    pub regexp_flags: Option<String>,
    pub is_dynamic_fragment: bool,
    pub start_offset: i64,
    pub end_offset: i64,
    pub start_line: i64,
    pub start_column: i64,
    pub end_line: i64,
    pub end_column: i64,
    pub source_parse_fingerprint: String,
    pub extractor_version: u32,
    pub generation_revision: i64,
    pub match_type: String,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct LiteralSearchOptions {
    pub query: String,
    pub compound_prefix: Option<bool>,
    pub kinds: Option<Vec<String>>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct LiteralSearchPage {
    pub matches: Vec<StoredSourceLiteralRecord>,
    pub has_more: bool,
    pub truncated: bool,
    pub total_matched: i64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct LiteralReplaceResult {
    pub files_processed: u32,
    pub literals_persisted: u32,
    pub duration_ms: f64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct LiteralIndexFileRecord {
    pub file_id: i64,
    pub project_id: String,
    pub parse_fingerprint: String,
    pub extractor_version: u32,
    pub generation_revision: i64,
    pub index_status: String,
    pub literal_count: i64,
    pub indexed_at_ms: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SynchronousMode {
    Normal,
    Full,
}

impl SynchronousMode {
    pub fn from_option(value: Option<&str>) -> Result<Self, crate::storage::errors::StorageError> {
        match value.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            None | Some("") | Some("normal") => Ok(SynchronousMode::Normal),
            Some("full") => Ok(SynchronousMode::Full),
            Some(other) => Err(crate::storage::errors::StorageError::InvalidArgument(
                format!(
                    "Unsupported synchronous_mode '{}'; expected 'normal' or 'full'",
                    other
                ),
            )),
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            SynchronousMode::Normal => "normal",
            SynchronousMode::Full => "full",
        }
    }

    pub fn pragma_sql(&self) -> &'static str {
        match self {
            SynchronousMode::Normal => "PRAGMA synchronous = NORMAL;",
            SynchronousMode::Full => "PRAGMA synchronous = FULL;",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CheckpointMode {
    Passive,
    Full,
    Restart,
    Truncate,
}

impl CheckpointMode {
    pub fn from_option(value: Option<&str>) -> Result<Self, crate::storage::errors::StorageError> {
        match value.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            None | Some("") | Some("passive") => Ok(CheckpointMode::Passive),
            Some("full") => Ok(CheckpointMode::Full),
            Some("restart") => Ok(CheckpointMode::Restart),
            Some("truncate") => Ok(CheckpointMode::Truncate),
            Some(other) => Err(crate::storage::errors::StorageError::InvalidArgument(
                format!(
                    "Unsupported checkpoint mode '{}'; expected passive|full|restart|truncate",
                    other
                ),
            )),
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            CheckpointMode::Passive => "passive",
            CheckpointMode::Full => "full",
            CheckpointMode::Restart => "restart",
            CheckpointMode::Truncate => "truncate",
        }
    }

    pub fn pragma_sql(&self) -> &'static str {
        match self {
            CheckpointMode::Passive => "PRAGMA wal_checkpoint(PASSIVE);",
            CheckpointMode::Full => "PRAGMA wal_checkpoint(FULL);",
            CheckpointMode::Restart => "PRAGMA wal_checkpoint(RESTART);",
            CheckpointMode::Truncate => "PRAGMA wal_checkpoint(TRUNCATE);",
        }
    }
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct StorageOpenOptions {
    pub data_dir: Option<String>,
    pub synchronous_mode: Option<String>,
    pub busy_timeout_ms: Option<u32>,
    pub max_readers: Option<u32>,
    pub cache_max_entries: Option<u32>,
    pub cache_max_bytes: Option<i64>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ProjectStorageInfo {
    pub project_id: String,
    pub canonical_root: String,
    pub db_path: String,
    pub schema_version: u32,
    pub storage_engine_version: String,
    pub sqlite_version: String,
    pub synchronous_mode: String,
    pub fts5_available: bool,
    pub created_at_ms: i64,
    pub last_migration_at_ms: i64,
    pub reopened: bool,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct FileUpsertInput {
    pub relative_path: String,
    pub file_name: String,
    pub parent_dir: String,
    pub extension: String,
    pub entry_type: String,
    pub size_bytes: i64,
    pub modified_ms: i64,
    pub content_hash: Option<String>,
    pub last_observed_revision: i64,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredFileRecord {
    pub file_id: i64,
    pub relative_path: String,
    pub file_name: String,
    pub parent_dir: String,
    pub extension: String,
    pub entry_type: String,
    pub size_bytes: i64,
    pub modified_ms: i64,
    pub content_hash: Option<String>,
    pub last_observed_revision: i64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct BatchUpsertResult {
    pub inserted: u32,
    pub updated: u32,
    pub unchanged: u32,
    pub processed: u32,
    pub duration_ms: f64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct BatchDeleteResult {
    pub deleted: u32,
    pub not_found: u32,
    pub duration_ms: f64,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct FileQueryOptions {
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct FileCursorOptions {
    pub after_file_id: Option<i64>,
    pub limit: Option<u32>,
    pub entry_type: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct FilePrefixCursorOptions {
    pub prefix: String,
    pub after_file_id: Option<i64>,
    pub limit: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct FileClassificationInput {
    pub file_id: i64,
    pub classifier_version: u32,
    pub file_role: String,
    pub language: String,
    pub artifact_kind: String,
    pub is_generated: bool,
    pub is_declaration: bool,
    pub is_test: bool,
    pub is_configuration: bool,
    pub confidence: f64,
    pub classification_reason: String,
    pub input_fingerprint: String,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq)]
pub struct StoredClassificationRecord {
    pub file_id: i64,
    pub project_id: String,
    pub classifier_version: u32,
    pub file_role: String,
    pub language: String,
    pub artifact_kind: String,
    pub is_generated: bool,
    pub is_declaration: bool,
    pub is_test: bool,
    pub is_configuration: bool,
    pub confidence: f64,
    pub classification_reason: String,
    pub input_fingerprint: String,
    pub classified_at_ms: i64,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct ClassificationQueryOptions {
    pub file_role: Option<String>,
    pub language: Option<String>,
    pub artifact_kind: Option<String>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct FilesBatchLookupResult {
    pub records: Vec<StoredFileRecord>,
    pub missing_paths: Vec<String>,
    pub cache_hits: u32,
    pub db_hits: u32,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct StageStateInput {
    pub stage_id: String,
    pub stage_version: u32,
    pub input_revision: i64,
    pub input_fingerprint: Option<String>,
    pub output_revision: i64,
    pub status: String,
    pub started_at_ms: Option<i64>,
    pub completed_at_ms: Option<i64>,
    pub error_info: Option<String>,
    pub retry_count: Option<u32>,
    pub invalidation_reason: Option<String>,
    pub checkpoint_meta: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StageStateRecord {
    pub stage_id: String,
    pub project_id: String,
    pub stage_version: u32,
    pub input_revision: i64,
    pub input_fingerprint: String,
    pub output_revision: i64,
    pub status: String,
    pub started_at_ms: Option<i64>,
    pub completed_at_ms: Option<i64>,
    pub error_info: Option<String>,
    pub retry_count: u32,
    pub invalidation_reason: Option<String>,
    pub checkpoint_meta: Option<String>,
    pub updated_at_ms: i64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct CheckpointResult {
    pub mode: String,
    pub busy: u32,
    pub wal_frames: u32,
    pub checkpointed_frames: u32,
    pub wal_bytes_before: i64,
    pub wal_bytes_after: i64,
    pub duration_ms: f64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct StorageVerificationResult {
    pub ok: bool,
    pub integrity_check: String,
    pub fts5_available: bool,
    pub schema_version: u32,
    pub project_id: String,
    pub canonical_root: String,
    pub journal_mode: String,
    pub duration_ms: f64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct StorageStats {
    pub project_id: String,
    pub canonical_root: String,
    pub db_path: String,
    pub schema_version: u32,
    pub file_count: i64,
    pub classification_count: i64,
    pub parse_result_count: i64,
    pub ast_artifact_count: i64,
    pub ast_total_bytes: i64,
    pub symbol_count: i64,
    pub import_count: i64,
    pub export_count: i64,
    pub symbol_indexed_file_count: i64,
    pub dependency_count: i64,
    pub external_dependency_count: i64,
    pub unresolved_dependency_count: i64,
    pub dependency_indexed_file_count: i64,
    pub graph_tracked_file_count: i64,
    pub knowledge_unit_count: i64,
    pub stage_count: i64,
    pub db_bytes: i64,
    pub wal_bytes: i64,
    pub shm_bytes: i64,
    pub cache_entries: u32,
    pub cache_bytes: i64,
    pub cache_max_entries: u32,
    pub cache_max_bytes: i64,
    pub cache_hits: i64,
    pub cache_misses: i64,
    pub cache_evictions: i64,
    pub active_operations: u32,
    pub active_readers: u32,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct RemoveStorageResult {
    pub project_id: String,
    pub removed: bool,
    pub db_dir: String,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct ParseCandidateCursorOptions {
    pub after_file_id: Option<i64>,
    pub limit: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParseCandidateRecord {
    pub file_id: i64,
    pub relative_path: String,
    pub file_name: String,
    pub extension: String,
    pub size_bytes: i64,
    pub modified_ms: i64,
    pub file_content_hash: Option<String>,
    pub last_observed_revision: i64,
    pub classifier_version: Option<u32>,
    pub file_role: Option<String>,
    pub language: Option<String>,
    pub artifact_kind: Option<String>,
    pub is_generated: Option<bool>,
    pub is_declaration: Option<bool>,
    pub is_test: Option<bool>,
    pub is_configuration: Option<bool>,
}

#[napi(object)]
pub struct AstArtifactInput {
    pub ast_format: String,
    pub ast_normalization_version: u32,
    pub compression: String,
    pub uncompressed_bytes: u32,
    pub node_count: u32,
    pub payload: napi::bindgen_prelude::Buffer,
}

#[napi(object)]
pub struct ParseResultInput {
    pub file_id: i64,
    pub parser_id: String,
    pub parser_version: String,
    pub parser_config_fingerprint: String,
    pub ast_normalization_version: u32,
    pub language: String,
    pub status: String,
    pub content_hash: Option<String>,
    pub file_size_bytes: i64,
    pub modified_ms: i64,
    pub parse_fingerprint: String,
    pub diagnostics_json: Option<String>,
    pub diagnostics_count: u32,
    pub node_count: u32,
    pub parse_duration_ms: f64,
    pub ast_artifact: Option<AstArtifactInput>,
}

#[derive(Clone, Debug)]
pub struct OwnedAstArtifactInput {
    pub ast_format: String,
    pub ast_normalization_version: u32,
    pub compression: String,
    pub uncompressed_bytes: u32,
    pub node_count: u32,
    pub payload: Vec<u8>,
}

#[derive(Clone, Debug)]
pub struct OwnedParseResultInput {
    pub file_id: i64,
    pub parser_id: String,
    pub parser_version: String,
    pub parser_config_fingerprint: String,
    pub ast_normalization_version: u32,
    pub language: String,
    pub status: String,
    pub content_hash: Option<String>,
    pub file_size_bytes: i64,
    pub modified_ms: i64,
    pub parse_fingerprint: String,
    pub diagnostics_json: Option<String>,
    pub diagnostics_count: u32,
    pub node_count: u32,
    pub parse_duration_ms: f64,
    pub ast_artifact: Option<OwnedAstArtifactInput>,
}

impl From<ParseResultInput> for OwnedParseResultInput {
    fn from(input: ParseResultInput) -> Self {
        Self {
            file_id: input.file_id,
            parser_id: input.parser_id,
            parser_version: input.parser_version,
            parser_config_fingerprint: input.parser_config_fingerprint,
            ast_normalization_version: input.ast_normalization_version,
            language: input.language,
            status: input.status,
            content_hash: input.content_hash,
            file_size_bytes: input.file_size_bytes,
            modified_ms: input.modified_ms,
            parse_fingerprint: input.parse_fingerprint,
            diagnostics_json: input.diagnostics_json,
            diagnostics_count: input.diagnostics_count,
            node_count: input.node_count,
            parse_duration_ms: input.parse_duration_ms,
            ast_artifact: input.ast_artifact.map(|art| OwnedAstArtifactInput {
                ast_format: art.ast_format,
                ast_normalization_version: art.ast_normalization_version,
                compression: art.compression,
                uncompressed_bytes: art.uncompressed_bytes,
                node_count: art.node_count,
                payload: art.payload.to_vec(),
            }),
        }
    }
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq)]
pub struct StoredParseResultRecord {
    pub file_id: i64,
    pub project_id: String,
    pub parser_id: String,
    pub parser_version: String,
    pub parser_config_fingerprint: String,
    pub ast_normalization_version: u32,
    pub language: String,
    pub status: String,
    pub content_hash: Option<String>,
    pub file_size_bytes: i64,
    pub modified_ms: i64,
    pub parse_fingerprint: String,
    pub diagnostics_json: Option<String>,
    pub diagnostics_count: u32,
    pub node_count: u32,
    pub parse_duration_ms: f64,
    pub parsed_at_ms: i64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct OwnedStoredAstArtifactRecord {
    pub file_id: i64,
    pub project_id: String,
    pub ast_format: String,
    pub ast_normalization_version: u32,
    pub compression: String,
    pub uncompressed_bytes: u32,
    pub stored_bytes: u32,
    pub node_count: u32,
    pub payload: Vec<u8>,
    pub updated_at_ms: i64,
}

#[napi(object)]
pub struct StoredAstArtifactRecord {
    pub file_id: i64,
    pub project_id: String,
    pub ast_format: String,
    pub ast_normalization_version: u32,
    pub compression: String,
    pub uncompressed_bytes: u32,
    pub stored_bytes: u32,
    pub node_count: u32,
    pub payload: napi::bindgen_prelude::Buffer,
    pub updated_at_ms: i64,
}

impl From<OwnedStoredAstArtifactRecord> for StoredAstArtifactRecord {
    fn from(rec: OwnedStoredAstArtifactRecord) -> Self {
        Self {
            file_id: rec.file_id,
            project_id: rec.project_id,
            ast_format: rec.ast_format,
            ast_normalization_version: rec.ast_normalization_version,
            compression: rec.compression,
            uncompressed_bytes: rec.uncompressed_bytes,
            stored_bytes: rec.stored_bytes,
            node_count: rec.node_count,
            payload: napi::bindgen_prelude::Buffer::from(rec.payload),
            updated_at_ms: rec.updated_at_ms,
        }
    }
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct ParseResultQueryOptions {
    pub status: Option<String>,
    pub language: Option<String>,
    pub parser_id: Option<String>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct SymbolCandidateCursorOptions {
    pub after_file_id: Option<i64>,
    pub limit: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SymbolCandidateRecord {
    pub file_id: i64,
    pub relative_path: String,
    pub parse_status: String,
    pub parser_id: String,
    pub parser_version: String,
    pub ast_normalization_version: u32,
    pub parse_language: String,
    pub parse_fingerprint: String,
    pub parsed_at_ms: i64,
    pub indexed_parse_fingerprint: Option<String>,
    pub indexed_extractor_version: Option<u32>,
    pub indexed_input_fingerprint: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct SymbolRecordInput {
    pub symbol_id: String,
    pub parent_symbol_id: Option<String>,
    pub name: String,
    pub qualified_name: String,
    pub kind: String,
    pub semantic_role: Option<String>,
    pub semantic_confidence: Option<f64>,
    pub semantic_evidence: Option<String>,
    pub language: String,
    pub start_offset: i64,
    pub end_offset: i64,
    pub start_line: u32,
    pub start_column: u32,
    pub end_line: u32,
    pub end_column: u32,
    pub is_exported: bool,
    pub is_default_export: bool,
    pub is_async: bool,
    pub is_static: bool,
    pub is_abstract: bool,
    pub visibility: Option<String>,
    pub confidence: f64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ModuleImportInput {
    pub import_id: String,
    pub source_specifier: String,
    pub import_kind: String,
    pub imported_name: Option<String>,
    pub local_name: Option<String>,
    pub is_type_only: bool,
    pub start_offset: i64,
    pub end_offset: i64,
    pub start_line: u32,
    pub start_column: u32,
    pub end_line: u32,
    pub end_column: u32,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ModuleExportInput {
    pub export_id: String,
    pub exported_name: Option<String>,
    pub local_name: Option<String>,
    pub local_symbol_id: Option<String>,
    pub source_specifier: Option<String>,
    pub export_kind: String,
    pub is_type_only: bool,
    pub start_offset: i64,
    pub end_offset: i64,
    pub start_line: u32,
    pub start_column: u32,
    pub end_line: u32,
    pub end_column: u32,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct FileSymbolBundleInput {
    pub file_id: i64,
    pub parse_fingerprint: String,
    pub extractor_version: u32,
    pub input_fingerprint: String,
    pub symbols: Vec<SymbolRecordInput>,
    pub imports: Vec<ModuleImportInput>,
    pub exports: Vec<ModuleExportInput>,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq)]
pub struct StoredSymbolRecord {
    pub project_id: String,
    pub symbol_id: String,
    pub file_id: i64,
    pub parent_symbol_id: Option<String>,
    pub name: String,
    pub qualified_name: String,
    pub kind: String,
    pub semantic_role: Option<String>,
    pub semantic_confidence: Option<f64>,
    pub semantic_evidence: Option<String>,
    pub language: String,
    pub start_offset: i64,
    pub end_offset: i64,
    pub start_line: u32,
    pub start_column: u32,
    pub end_line: u32,
    pub end_column: u32,
    pub is_exported: bool,
    pub is_default_export: bool,
    pub is_async: bool,
    pub is_static: bool,
    pub is_abstract: bool,
    pub visibility: Option<String>,
    pub confidence: f64,
    pub extractor_version: u32,
    pub input_fingerprint: String,
    pub extracted_at_ms: i64,
    pub match_tier: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredModuleImportRecord {
    pub project_id: String,
    pub import_id: String,
    pub file_id: i64,
    pub source_specifier: String,
    pub import_kind: String,
    pub imported_name: Option<String>,
    pub local_name: Option<String>,
    pub is_type_only: bool,
    pub start_offset: i64,
    pub end_offset: i64,
    pub start_line: u32,
    pub start_column: u32,
    pub end_line: u32,
    pub end_column: u32,
    pub extractor_version: u32,
    pub input_fingerprint: String,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredModuleExportRecord {
    pub project_id: String,
    pub export_id: String,
    pub file_id: i64,
    pub exported_name: Option<String>,
    pub local_name: Option<String>,
    pub local_symbol_id: Option<String>,
    pub source_specifier: Option<String>,
    pub export_kind: String,
    pub is_type_only: bool,
    pub start_offset: i64,
    pub end_offset: i64,
    pub start_line: u32,
    pub start_column: u32,
    pub end_line: u32,
    pub end_column: u32,
    pub extractor_version: u32,
    pub input_fingerprint: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct SymbolSearchOptions {
    pub name: String,
    pub exact: Option<bool>,
    pub kind: Option<String>,
    pub semantic_role: Option<String>,
    pub exported_only: Option<bool>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct SymbolKindQueryOptions {
    pub kind: String,
    pub semantic_role: Option<String>,
    pub exported_only: Option<bool>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct ExportedSymbolQueryOptions {
    pub file_id: Option<i64>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct SymbolPageOptions {
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq)]
pub struct SymbolNameFrequencyRecord {
    pub name_lower: String,
    pub distinct_file_count: u32,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct DependencyCandidateCursorOptions {
    pub after_file_id: Option<i64>,
    pub limit: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DependencyCandidateRecord {
    pub file_id: i64,
    pub relative_path: String,
    pub parse_status: String,
    pub symbol_input_fingerprint: Option<String>,
    pub symbol_extractor_version: Option<u32>,
    pub indexed_symbol_fingerprint: Option<String>,
    pub indexed_config_fingerprint: Option<String>,
    pub indexed_resolver_version: Option<u32>,
    pub indexed_input_fingerprint: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct DependencyRecordInput {
    pub dependency_id: String,
    pub target_file_id: Option<i64>,
    pub source_specifier: String,
    pub dependency_kind: String,
    pub resolution_status: String,
    pub resolution_mode: String,
    pub is_type_only: bool,
    pub imported_name: Option<String>,
    pub local_name: Option<String>,
    pub source_export_name: Option<String>,
    pub start_offset: i64,
    pub end_offset: i64,
    pub start_line: u32,
    pub start_column: u32,
    pub end_line: u32,
    pub end_column: u32,
    pub resolved_package_name: Option<String>,
    pub resolved_subpath: Option<String>,
    pub diagnostic: Option<String>,
    pub candidate_paths: Vec<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct FileDependencyBundleInput {
    pub file_id: i64,
    pub symbol_input_fingerprint: String,
    pub config_fingerprint: String,
    pub resolver_version: u32,
    pub input_fingerprint: String,
    pub dependencies: Vec<DependencyRecordInput>,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredDependencyRecord {
    pub project_id: String,
    pub dependency_id: String,
    pub importer_file_id: i64,
    pub target_file_id: Option<i64>,
    pub source_specifier: String,
    pub dependency_kind: String,
    pub resolution_status: String,
    pub resolution_mode: String,
    pub is_type_only: bool,
    pub imported_name: Option<String>,
    pub local_name: Option<String>,
    pub source_export_name: Option<String>,
    pub start_offset: i64,
    pub end_offset: i64,
    pub start_line: u32,
    pub start_column: u32,
    pub end_line: u32,
    pub end_column: u32,
    pub resolved_package_name: Option<String>,
    pub resolved_subpath: Option<String>,
    pub diagnostic: Option<String>,
    pub resolver_version: u32,
    pub input_fingerprint: String,
    pub resolved_at_ms: i64,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct DependencyQueryOptions {
    pub status: Option<String>,
    pub kind: Option<String>,
    pub package_name: Option<String>,
    pub specifier: Option<String>,
    pub include_type_only: Option<bool>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DependencyCounts {
    pub total: i64,
    pub resolved_internal: i64,
    pub resolved_external: i64,
    pub unresolved: i64,
    pub ambiguous: i64,
    pub unsupported: i64,
    pub blocked: i64,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DependencyConfigStateRecord {
    pub project_id: String,
    pub config_fingerprint: String,
    pub resolution_mode: String,
    pub config_json: String,
    pub diagnostics_json: Option<String>,
    pub updated_at_ms: i64,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GraphNode {
    pub node_id: String,
    pub node_type: String,
    pub entity_type: String,
    pub entity_id: String,
    pub label: String,
    pub file_id: Option<i64>,
    pub relative_path: Option<String>,
    pub parent_dir: Option<String>,
    pub language: Option<String>,
    pub file_role: Option<String>,
    pub symbol_kind: Option<String>,
    pub semantic_role: Option<String>,
    pub is_exported: Option<bool>,
    pub is_test: Option<bool>,
    pub package_name: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GraphEdge {
    pub edge_id: String,
    pub from_node_id: String,
    pub to_node_id: Option<String>,
    pub edge_type: String,
    pub source_record_id: Option<String>,
    pub source_specifier: Option<String>,
    pub dependency_kind: Option<String>,
    pub resolution_status: Option<String>,
    pub is_type_only: Option<bool>,
    pub imported_name: Option<String>,
    pub local_name: Option<String>,
    pub source_export_name: Option<String>,
    pub start_line: Option<u32>,
    pub resolved_package_name: Option<String>,
    pub diagnostic: Option<String>,
    pub evidence_provenance: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct GraphEdgeQueryOptions {
    pub direction: Option<String>,
    pub edge_types: Option<Vec<String>>,
    pub include_type_only: Option<bool>,
    pub include_unresolved: Option<bool>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct GraphEdgePageResult {
    pub edges: Vec<GraphEdge>,
    pub offset: u32,
    pub limit: u32,
    pub has_more: bool,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct GraphNeighborhoodOptions {
    pub root_node_id: String,
    pub depth: Option<u32>,
    pub direction: Option<String>,
    pub edge_types: Option<Vec<String>>,
    pub node_types: Option<Vec<String>>,
    pub include_type_only: Option<bool>,
    pub max_nodes: Option<u32>,
    pub max_edges: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct GraphNeighborhoodResult {
    pub root_node_id: String,
    pub depth: u32,
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
    pub truncated: bool,
    pub truncation_reason: Option<String>,
    pub duration_ms: f64,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct GraphPathOptions {
    pub from_node_id: String,
    pub to_node_id: String,
    pub max_depth: Option<u32>,
    pub direction: Option<String>,
    pub edge_types: Option<Vec<String>>,
    pub max_visited_nodes: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct GraphPathResult {
    pub found: bool,
    pub from_node_id: String,
    pub to_node_id: String,
    pub hop_count: u32,
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
    pub visited_count: u32,
    pub truncated: bool,
    pub duration_ms: f64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct GraphStatsResult {
    pub project_id: String,
    pub project_node_count: i64,
    pub directory_node_count: i64,
    pub file_node_count: i64,
    pub symbol_node_count: i64,
    pub external_package_node_count: i64,
    pub total_node_count: i64,
    pub contains_directory_edge_count: i64,
    pub contains_file_edge_count: i64,
    pub declares_symbol_edge_count: i64,
    pub contains_symbol_edge_count: i64,
    pub imports_module_edge_count: i64,
    pub reexports_module_edge_count: i64,
    pub depends_on_package_edge_count: i64,
    pub imports_symbol_edge_count: i64,
    pub symbol_reference_edge_count: i64,
    pub unresolved_dependency_count: i64,
    pub total_edge_count: i64,
    pub tracked_file_state_count: i64,
    pub duration_ms: f64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct GraphNodeDegreeRecord {
    pub node: GraphNode,
    pub in_degree: i64,
    pub out_degree: i64,
    pub total_degree: i64,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GraphUnresolvedDependencyRecord {
    pub dependency_id: String,
    pub importer_file_id: i64,
    pub importer_node_id: String,
    pub importer_relative_path: String,
    pub source_specifier: String,
    pub dependency_kind: String,
    pub resolution_status: String,
    pub is_type_only: bool,
    pub imported_name: Option<String>,
    pub local_name: Option<String>,
    pub start_line: u32,
    pub diagnostic: Option<String>,
    pub candidate_paths: Vec<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct GraphRelatedFileRecord {
    pub file_node: GraphNode,
    pub relation_kind: String,
    pub edge: Option<GraphEdge>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct GraphQueryFilterOptions {
    pub file_id: Option<i64>,
    pub resolution_status: Option<String>,
    pub edge_types: Option<Vec<String>>,
    pub node_types: Option<Vec<String>>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct GraphSyncBatchResult {
    pub inserted: u32,
    pub updated: u32,
    pub unchanged: u32,
    pub deleted_stale: u32,
    pub processed: u32,
    pub duration_ms: f64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct GraphVerificationResult {
    pub valid: bool,
    pub total_files: i64,
    pub tracked_file_states: i64,
    pub missing_file_states: i64,
    pub stale_file_states: i64,
    pub broken_target_refs: i64,
    pub broken_parent_symbol_refs: i64,
    pub unresolved_internal_targets: i64,
    pub directory_cycle_count: i64,
    pub warnings: Vec<String>,
    pub duration_ms: f64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct KnowledgeUnitInput {
    pub unit_id: String,
    pub unit_type: String,
    pub entity_type: String,
    pub entity_id: String,
    pub file_id: Option<i64>,
    pub title: String,
    pub relative_path: Option<String>,
    pub searchable_text: String,
    pub summary_text: String,
    pub metadata_json: String,
    pub source_ref_json: String,
    pub knowledge_version: u32,
    pub input_fingerprint: String,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredKnowledgeUnitRecord {
    pub unit_id: String,
    pub project_id: String,
    pub unit_type: String,
    pub entity_type: String,
    pub entity_id: String,
    pub file_id: Option<i64>,
    pub title: String,
    pub relative_path: Option<String>,
    pub searchable_text: String,
    pub summary_text: String,
    pub metadata_json: String,
    pub source_ref_json: String,
    pub knowledge_version: u32,
    pub input_fingerprint: String,
    pub updated_at_ms: i64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct KnowledgeSearchLane {
    pub lane_id: String,
    pub fts_query: Option<String>,
    pub path_terms: Option<Vec<String>>,
    pub limit: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct KnowledgeSearchHit {
    pub unit: StoredKnowledgeUnitRecord,
    pub bm25_rank: f64,
    pub match_source: String,
    pub matched_lanes: Option<Vec<String>>,
    pub distinct_lane_count: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct KnowledgeSearchOptions {
    pub exact_terms: Option<Vec<String>>,
    pub fts_query: Option<String>,
    pub like_terms: Option<Vec<String>>,
    pub unit_types: Option<Vec<String>>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
    pub lanes: Option<Vec<KnowledgeSearchLane>>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct KnowledgeSearchPage {
    pub hits: Vec<KnowledgeSearchHit>,
    pub has_more: bool,
    pub truncated: bool,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct DirectoryEntryStats {
    pub direct_file_count: i64,
    pub direct_directory_count: i64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct LanguageCount {
    pub language: String,
    pub count: i64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct KnowledgeUnitTypeCount {
    pub unit_type: String,
    pub count: i64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct KnowledgeIndexStats {
    pub project_id: String,
    pub total_units: i64,
    pub tracked_files: i64,
    pub fts5_enabled: bool,
    pub by_type: Vec<KnowledgeUnitTypeCount>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct SymbolReferenceInput {
    pub reference_id: String,
    pub from_symbol_id: Option<String>,
    pub from_symbol_name: Option<String>,
    pub from_symbol_line: Option<i64>,
    pub target_file_id: Option<i64>,
    pub target_symbol_id: Option<String>,
    pub target_symbol_name: Option<String>,
    pub ref_kind: String,
    pub resolution_status: String,
    pub target_resolution_kind: Option<String>,
    pub provenance: String,
    pub confidence: f64,
    pub resolution_reason: String,
    pub source_name: String,
    pub qualifier_name: Option<String>,
    pub callback_prop_name: Option<String>,
    pub is_shadowed_root: bool,
    pub candidate_count: u32,
    pub candidate_targets_json: Option<String>,
    pub start_offset: i64,
    pub end_offset: i64,
    pub line: i64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct FileReferenceBundleInput {
    pub file_id: i64,
    pub parse_fingerprint: String,
    pub export_surface_fingerprint: String,
    pub extractor_version: u32,
    pub resolver_version: u32,
    pub index_status: Option<String>,
    pub references: Vec<SymbolReferenceInput>,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq)]
pub struct StoredSymbolReferenceRecord {
    pub project_id: String,
    pub reference_id: String,
    pub file_id: i64,
    pub from_symbol_id: Option<String>,
    pub from_symbol_name: Option<String>,
    pub from_symbol_line: Option<i64>,
    pub target_file_id: Option<i64>,
    pub target_symbol_id: Option<String>,
    pub target_symbol_name: Option<String>,
    pub ref_kind: String,
    pub resolution_status: String,
    pub target_resolution_kind: Option<String>,
    pub provenance: String,
    pub confidence: f64,
    pub resolution_reason: String,
    pub source_name: String,
    pub qualifier_name: Option<String>,
    pub callback_prop_name: Option<String>,
    pub is_shadowed_root: bool,
    pub candidate_count: u32,
    pub candidate_targets_json: Option<String>,
    pub start_offset: i64,
    pub end_offset: i64,
    pub line: i64,
    pub source_parse_fingerprint: String,
    pub created_at_ms: i64,
    pub confidence_tier: String,
}

#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReferenceIndexFileRecord {
    pub file_id: i64,
    pub project_id: String,
    pub parse_fingerprint: String,
    pub export_surface_fingerprint: String,
    pub extractor_version: u32,
    pub resolver_version: u32,
    pub index_status: String,
    pub reference_count: i64,
    pub resolved_count: i64,
    pub ambiguous_count: i64,
    pub unresolved_count: i64,
    pub indexed_at_ms: i64,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct ReferenceQueryOptions {
    pub ref_kinds: Option<Vec<String>>,
    pub resolved_only: Option<bool>,
    pub min_confidence_tier: Option<String>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ReferenceBatchReplaceResult {
    pub files_processed: u32,
    pub references_persisted: u32,
    pub noise_skipped: u32,
    pub duration_ms: f64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ReferenceDeleteResult {
    pub files_cleared: u32,
    pub references_deleted: u32,
    pub duration_ms: f64,
}
