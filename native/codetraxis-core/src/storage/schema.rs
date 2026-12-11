use rusqlite::Connection;

use crate::storage::errors::StorageError;
use crate::storage::types::SynchronousMode;

pub const SCHEMA_V1_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    description TEXT NOT NULL,
    applied_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS storage_metadata (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    schema_version INTEGER NOT NULL,
    storage_engine_version TEXT NOT NULL,
    project_id TEXT NOT NULL,
    canonical_root TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    last_migration_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
    file_id INTEGER PRIMARY KEY AUTOINCREMENT,
    relative_path TEXT NOT NULL UNIQUE,
    file_name TEXT NOT NULL,
    parent_dir TEXT NOT NULL,
    extension TEXT NOT NULL,
    entry_type TEXT NOT NULL CHECK (entry_type IN ('file', 'folder')),
    size_bytes INTEGER NOT NULL,
    modified_ms INTEGER NOT NULL,
    content_hash TEXT,
    last_observed_revision INTEGER NOT NULL,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_files_parent_dir_path
    ON files(parent_dir, entry_type, relative_path);

CREATE INDEX IF NOT EXISTS idx_files_extension_path
    ON files(extension, relative_path);

CREATE INDEX IF NOT EXISTS idx_files_type_ext
    ON files(entry_type, extension);

CREATE INDEX IF NOT EXISTS idx_files_revision
    ON files(last_observed_revision);

CREATE TABLE IF NOT EXISTS index_stage_state (
    stage_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL DEFAULT '',
    stage_version INTEGER NOT NULL,
    input_revision INTEGER NOT NULL,
    input_fingerprint TEXT NOT NULL DEFAULT '',
    output_revision INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
        'pending', 'queued', 'running', 'completed',
        'failed', 'cancelled', 'stale', 'blocked'
    )),
    started_at_ms INTEGER,
    completed_at_ms INTEGER,
    error_info TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    invalidation_reason TEXT,
    checkpoint_meta TEXT,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS file_classifications (
    file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    classifier_version INTEGER NOT NULL,
    file_role TEXT NOT NULL,
    language TEXT NOT NULL,
    artifact_kind TEXT NOT NULL,
    is_generated INTEGER NOT NULL CHECK (is_generated IN (0, 1)),
    is_declaration INTEGER NOT NULL CHECK (is_declaration IN (0, 1)),
    is_test INTEGER NOT NULL CHECK (is_test IN (0, 1)),
    is_configuration INTEGER NOT NULL CHECK (is_configuration IN (0, 1)),
    confidence REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
    classification_reason TEXT NOT NULL,
    input_fingerprint TEXT NOT NULL,
    classified_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_classifications_role
    ON file_classifications(file_role, language);

CREATE INDEX IF NOT EXISTS idx_classifications_lang_kind
    ON file_classifications(language, artifact_kind);

CREATE INDEX IF NOT EXISTS idx_classifications_version
    ON file_classifications(classifier_version);

CREATE TABLE IF NOT EXISTS parse_results (
    file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    parser_id TEXT NOT NULL,
    parser_version TEXT NOT NULL,
    parser_config_fingerprint TEXT NOT NULL,
    ast_normalization_version INTEGER NOT NULL,
    language TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
        'pending', 'queued', 'running', 'completed', 'syntax_error',
        'unsupported', 'skipped_oversized', 'unreadable', 'failed',
        'cancelled', 'stale'
    )),
    content_hash TEXT,
    file_size_bytes INTEGER NOT NULL,
    modified_ms INTEGER NOT NULL,
    parse_fingerprint TEXT NOT NULL,
    diagnostics_json TEXT,
    diagnostics_count INTEGER NOT NULL DEFAULT 0,
    node_count INTEGER NOT NULL DEFAULT 0,
    parse_duration_ms REAL NOT NULL DEFAULT 0.0,
    parsed_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_parse_results_status
    ON parse_results(status, language);

CREATE INDEX IF NOT EXISTS idx_parse_results_parser
    ON parse_results(parser_id, ast_normalization_version);

CREATE TABLE IF NOT EXISTS ast_artifacts (
    file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    ast_format TEXT NOT NULL,
    ast_normalization_version INTEGER NOT NULL,
    compression TEXT NOT NULL CHECK (compression IN ('none', 'deflate')),
    uncompressed_bytes INTEGER NOT NULL,
    stored_bytes INTEGER NOT NULL,
    node_count INTEGER NOT NULL,
    payload BLOB NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS symbol_index_files (
    file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    parse_fingerprint TEXT NOT NULL,
    extractor_version INTEGER NOT NULL,
    input_fingerprint TEXT NOT NULL,
    symbol_count INTEGER NOT NULL,
    import_count INTEGER NOT NULL,
    export_count INTEGER NOT NULL,
    indexed_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS symbols (
    project_id TEXT NOT NULL,
    symbol_id TEXT PRIMARY KEY,
    file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
    parent_symbol_id TEXT,
    name TEXT NOT NULL,
    name_lower TEXT NOT NULL DEFAULT '',
    name_tokens TEXT NOT NULL DEFAULT '',
    qualified_name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (
        'function', 'arrow_function', 'class', 'method', 'constructor',
        'variable', 'constant', 'interface', 'type_alias', 'enum',
        'enum_member', 'namespace', 'parameter', 'property', 'getter', 'setter'
    )),
    semantic_role TEXT CHECK (semantic_role IS NULL OR semantic_role IN ('component', 'custom_hook')),
    semantic_confidence REAL,
    semantic_evidence TEXT,
    language TEXT NOT NULL,
    start_offset INTEGER NOT NULL,
    end_offset INTEGER NOT NULL,
    start_line INTEGER NOT NULL,
    start_column INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    end_column INTEGER NOT NULL,
    is_exported INTEGER NOT NULL CHECK (is_exported IN (0, 1)),
    is_default_export INTEGER NOT NULL CHECK (is_default_export IN (0, 1)),
    is_async INTEGER NOT NULL CHECK (is_async IN (0, 1)),
    is_static INTEGER NOT NULL CHECK (is_static IN (0, 1)),
    is_abstract INTEGER NOT NULL CHECK (is_abstract IN (0, 1)),
    visibility TEXT CHECK (visibility IS NULL OR visibility IN ('public', 'protected', 'private')),
    confidence REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
    extractor_version INTEGER NOT NULL,
    input_fingerprint TEXT NOT NULL,
    extracted_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_symbols_file
    ON symbols(file_id, start_offset);

CREATE INDEX IF NOT EXISTS idx_symbols_name
    ON symbols(name);

CREATE INDEX IF NOT EXISTS idx_symbols_name_lower
    ON symbols(name_lower);

CREATE INDEX IF NOT EXISTS idx_symbols_kind
    ON symbols(kind, semantic_role);

CREATE INDEX IF NOT EXISTS idx_symbols_parent
    ON symbols(parent_symbol_id);

CREATE INDEX IF NOT EXISTS idx_symbols_exported
    ON symbols(is_exported, file_id);

CREATE TABLE IF NOT EXISTS module_imports (
    project_id TEXT NOT NULL,
    import_id TEXT PRIMARY KEY,
    file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
    source_specifier TEXT NOT NULL,
    import_kind TEXT NOT NULL CHECK (import_kind IN (
        'default', 'named', 'namespace', 'side_effect', 'equals',
        'dynamic_import', 'dynamic_import_nonliteral', 'require', 'require_nonliteral'
    )),
    imported_name TEXT,
    local_name TEXT,
    is_type_only INTEGER NOT NULL CHECK (is_type_only IN (0, 1)),
    start_offset INTEGER NOT NULL,
    end_offset INTEGER NOT NULL,
    start_line INTEGER NOT NULL,
    start_column INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    end_column INTEGER NOT NULL,
    extractor_version INTEGER NOT NULL,
    input_fingerprint TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_imports_file
    ON module_imports(file_id, start_offset);

CREATE INDEX IF NOT EXISTS idx_imports_source
    ON module_imports(source_specifier);

CREATE TABLE IF NOT EXISTS module_exports (
    project_id TEXT NOT NULL,
    export_id TEXT PRIMARY KEY,
    file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
    exported_name TEXT,
    local_name TEXT,
    local_symbol_id TEXT,
    source_specifier TEXT,
    export_kind TEXT NOT NULL CHECK (export_kind IN ('named', 'default', 're_export', 'export_all', 'export_all_as', 'type_assignment')),
    is_type_only INTEGER NOT NULL CHECK (is_type_only IN (0, 1)),
    start_offset INTEGER NOT NULL,
    end_offset INTEGER NOT NULL,
    start_line INTEGER NOT NULL,
    start_column INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    end_column INTEGER NOT NULL,
    extractor_version INTEGER NOT NULL,
    input_fingerprint TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_exports_file
    ON module_exports(file_id, start_offset);

CREATE INDEX IF NOT EXISTS idx_exports_local_symbol
    ON module_exports(local_symbol_id);

CREATE TABLE IF NOT EXISTS dependency_config_state (
    project_id TEXT PRIMARY KEY,
    config_fingerprint TEXT NOT NULL,
    resolution_mode TEXT NOT NULL,
    config_json TEXT NOT NULL,
    diagnostics_json TEXT,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dependency_index_files (
    file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    symbol_input_fingerprint TEXT NOT NULL,
    config_fingerprint TEXT NOT NULL,
    resolver_version INTEGER NOT NULL,
    input_fingerprint TEXT NOT NULL,
    dep_count INTEGER NOT NULL,
    unresolved_count INTEGER NOT NULL,
    indexed_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS module_dependencies (
    project_id TEXT NOT NULL,
    dependency_id TEXT PRIMARY KEY,
    importer_file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
    target_file_id INTEGER REFERENCES files(file_id) ON DELETE SET NULL,
    source_specifier TEXT NOT NULL,
    dependency_kind TEXT NOT NULL CHECK (dependency_kind IN (
        'static_import', 'side_effect_import', 'type_import', 'dynamic_import',
        'require', 're_export_named', 're_export_all', 'package_import'
    )),
    resolution_status TEXT NOT NULL CHECK (resolution_status IN (
        'resolved_internal', 'resolved_external', 'unresolved',
        'ambiguous', 'unsupported', 'blocked'
    )),
    resolution_mode TEXT NOT NULL,
    is_type_only INTEGER NOT NULL CHECK (is_type_only IN (0, 1)),
    imported_name TEXT,
    local_name TEXT,
    source_export_name TEXT,
    start_offset INTEGER NOT NULL,
    end_offset INTEGER NOT NULL,
    start_line INTEGER NOT NULL,
    start_column INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    end_column INTEGER NOT NULL,
    resolved_package_name TEXT,
    resolved_subpath TEXT,
    diagnostic TEXT,
    resolver_version INTEGER NOT NULL,
    input_fingerprint TEXT NOT NULL,
    resolved_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deps_importer
    ON module_dependencies(importer_file_id, start_offset);

CREATE INDEX IF NOT EXISTS idx_deps_target
    ON module_dependencies(target_file_id);

CREATE INDEX IF NOT EXISTS idx_deps_status
    ON module_dependencies(resolution_status, dependency_kind);

CREATE INDEX IF NOT EXISTS idx_deps_specifier
    ON module_dependencies(source_specifier);

CREATE INDEX IF NOT EXISTS idx_deps_package
    ON module_dependencies(resolved_package_name);

CREATE TABLE IF NOT EXISTS dependency_candidate_paths (
    candidate_path TEXT NOT NULL,
    importer_file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
    dependency_id TEXT NOT NULL REFERENCES module_dependencies(dependency_id) ON DELETE CASCADE,
    PRIMARY KEY (candidate_path, dependency_id)
);

CREATE INDEX IF NOT EXISTS idx_dep_cand_importer
    ON dependency_candidate_paths(importer_file_id);

CREATE INDEX IF NOT EXISTS idx_dep_cand_dep_id
    ON dependency_candidate_paths(dependency_id);

CREATE TABLE IF NOT EXISTS project_graph_file_state (
    file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    graph_version INTEGER NOT NULL,
    structural_fingerprint TEXT NOT NULL,
    semantic_fingerprint TEXT NOT NULL,
    symbol_count INTEGER NOT NULL DEFAULT 0,
    dependency_count INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pg_file_state_version
    ON project_graph_file_state(graph_version, file_id);

CREATE TABLE IF NOT EXISTS knowledge_units (
    ku_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    unit_id TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL,
    unit_type TEXT NOT NULL CHECK (unit_type IN (
        'project_overview', 'directory', 'file', 'symbol',
        'module', 'external_package', 'documentation'
    )),
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    file_id INTEGER NULL REFERENCES files(file_id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    relative_path TEXT NULL,
    searchable_text TEXT NOT NULL,
    summary_text TEXT NOT NULL,
    metadata_json TEXT NOT NULL,
    source_ref_json TEXT NOT NULL,
    knowledge_version INTEGER NOT NULL,
    input_fingerprint TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ku_file
    ON knowledge_units(file_id);

CREATE INDEX IF NOT EXISTS idx_ku_type_title
    ON knowledge_units(unit_type, title);

CREATE INDEX IF NOT EXISTS idx_ku_title
    ON knowledge_units(title COLLATE NOCASE);

CREATE INDEX IF NOT EXISTS idx_ku_entity
    ON knowledge_units(entity_type, entity_id);

CREATE INDEX IF NOT EXISTS idx_ku_path
    ON knowledge_units(relative_path COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS reference_index_files (
    file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    parse_fingerprint TEXT NOT NULL,
    export_surface_fingerprint TEXT NOT NULL DEFAULT '',
    extractor_version INTEGER NOT NULL,
    resolver_version INTEGER NOT NULL,
    index_status TEXT NOT NULL CHECK (index_status IN ('needs_indexing', 'indexed', 'stale', 'failed')),
    reference_count INTEGER NOT NULL DEFAULT 0,
    resolved_count INTEGER NOT NULL DEFAULT 0,
    ambiguous_count INTEGER NOT NULL DEFAULT 0,
    unresolved_count INTEGER NOT NULL DEFAULT 0,
    indexed_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ref_idx_status
    ON reference_index_files(index_status, file_id);

CREATE TABLE IF NOT EXISTS symbol_references (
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
        'member_ref', 'ident_arg', 'ident_read'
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

CREATE INDEX IF NOT EXISTS idx_symref_source_file
    ON symbol_references(file_id, line, start_offset);

CREATE INDEX IF NOT EXISTS idx_symref_from_symbol
    ON symbol_references(from_symbol_id)
    WHERE from_symbol_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_symref_target_file
    ON symbol_references(target_file_id, ref_kind)
    WHERE target_file_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_symref_target_symbol
    ON symbol_references(target_symbol_id, ref_kind)
    WHERE target_symbol_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_symref_resolved_target_symbol
    ON symbol_references(target_symbol_id, ref_kind, file_id)
    WHERE resolution_status = 'resolved' AND target_symbol_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_symref_resolved_target_file
    ON symbol_references(target_file_id, ref_kind, file_id)
    WHERE resolution_status = 'resolved' AND target_file_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_symref_status_kind
    ON symbol_references(resolution_status, ref_kind);
"#;

pub const MIGRATE_V2_TO_V3_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS file_classifications (
    file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    classifier_version INTEGER NOT NULL,
    file_role TEXT NOT NULL,
    language TEXT NOT NULL,
    artifact_kind TEXT NOT NULL,
    is_generated INTEGER NOT NULL CHECK (is_generated IN (0, 1)),
    is_declaration INTEGER NOT NULL CHECK (is_declaration IN (0, 1)),
    is_test INTEGER NOT NULL CHECK (is_test IN (0, 1)),
    is_configuration INTEGER NOT NULL CHECK (is_configuration IN (0, 1)),
    confidence REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
    classification_reason TEXT NOT NULL,
    input_fingerprint TEXT NOT NULL,
    classified_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_classifications_role
    ON file_classifications(file_role, language);

CREATE INDEX IF NOT EXISTS idx_classifications_lang_kind
    ON file_classifications(language, artifact_kind);

CREATE INDEX IF NOT EXISTS idx_classifications_version
    ON file_classifications(classifier_version);
"#;

pub const MIGRATE_V3_TO_V4_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS parse_results (
    file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    parser_id TEXT NOT NULL,
    parser_version TEXT NOT NULL,
    parser_config_fingerprint TEXT NOT NULL,
    ast_normalization_version INTEGER NOT NULL,
    language TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
        'pending', 'queued', 'running', 'completed', 'syntax_error',
        'unsupported', 'skipped_oversized', 'unreadable', 'failed',
        'cancelled', 'stale'
    )),
    content_hash TEXT,
    file_size_bytes INTEGER NOT NULL,
    modified_ms INTEGER NOT NULL,
    parse_fingerprint TEXT NOT NULL,
    diagnostics_json TEXT,
    diagnostics_count INTEGER NOT NULL DEFAULT 0,
    node_count INTEGER NOT NULL DEFAULT 0,
    parse_duration_ms REAL NOT NULL DEFAULT 0.0,
    parsed_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_parse_results_status
    ON parse_results(status, language);

CREATE INDEX IF NOT EXISTS idx_parse_results_parser
    ON parse_results(parser_id, ast_normalization_version);

CREATE TABLE IF NOT EXISTS ast_artifacts (
    file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    ast_format TEXT NOT NULL,
    ast_normalization_version INTEGER NOT NULL,
    compression TEXT NOT NULL CHECK (compression IN ('none', 'deflate')),
    uncompressed_bytes INTEGER NOT NULL,
    stored_bytes INTEGER NOT NULL,
    node_count INTEGER NOT NULL,
    payload BLOB NOT NULL,
    updated_at_ms INTEGER NOT NULL
);
"#;

pub const MIGRATE_V4_TO_V5_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS symbol_index_files (
    file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    parse_fingerprint TEXT NOT NULL,
    extractor_version INTEGER NOT NULL,
    input_fingerprint TEXT NOT NULL,
    symbol_count INTEGER NOT NULL,
    import_count INTEGER NOT NULL,
    export_count INTEGER NOT NULL,
    indexed_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS symbols (
    project_id TEXT NOT NULL,
    symbol_id TEXT PRIMARY KEY,
    file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
    parent_symbol_id TEXT,
    name TEXT NOT NULL,
    qualified_name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (
        'function', 'arrow_function', 'class', 'method', 'constructor',
        'variable', 'constant', 'interface', 'type_alias', 'enum',
        'enum_member', 'namespace', 'parameter', 'property', 'getter', 'setter'
    )),
    semantic_role TEXT CHECK (semantic_role IS NULL OR semantic_role IN ('component', 'custom_hook')),
    semantic_confidence REAL,
    semantic_evidence TEXT,
    language TEXT NOT NULL,
    start_offset INTEGER NOT NULL,
    end_offset INTEGER NOT NULL,
    start_line INTEGER NOT NULL,
    start_column INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    end_column INTEGER NOT NULL,
    is_exported INTEGER NOT NULL CHECK (is_exported IN (0, 1)),
    is_default_export INTEGER NOT NULL CHECK (is_default_export IN (0, 1)),
    is_async INTEGER NOT NULL CHECK (is_async IN (0, 1)),
    is_static INTEGER NOT NULL CHECK (is_static IN (0, 1)),
    is_abstract INTEGER NOT NULL CHECK (is_abstract IN (0, 1)),
    visibility TEXT CHECK (visibility IS NULL OR visibility IN ('public', 'protected', 'private')),
    confidence REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
    extractor_version INTEGER NOT NULL,
    input_fingerprint TEXT NOT NULL,
    extracted_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_symbols_file
    ON symbols(file_id, start_offset);

CREATE INDEX IF NOT EXISTS idx_symbols_name
    ON symbols(name);

CREATE INDEX IF NOT EXISTS idx_symbols_kind
    ON symbols(kind, semantic_role);

CREATE INDEX IF NOT EXISTS idx_symbols_parent
    ON symbols(parent_symbol_id);

CREATE INDEX IF NOT EXISTS idx_symbols_exported
    ON symbols(is_exported, file_id);

CREATE TABLE IF NOT EXISTS module_imports (
    project_id TEXT NOT NULL,
    import_id TEXT PRIMARY KEY,
    file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
    source_specifier TEXT NOT NULL,
    import_kind TEXT NOT NULL CHECK (import_kind IN (
        'default', 'named', 'namespace', 'side_effect', 'equals',
        'dynamic_import', 'dynamic_import_nonliteral', 'require', 'require_nonliteral'
    )),
    imported_name TEXT,
    local_name TEXT,
    is_type_only INTEGER NOT NULL CHECK (is_type_only IN (0, 1)),
    start_offset INTEGER NOT NULL,
    end_offset INTEGER NOT NULL,
    start_line INTEGER NOT NULL,
    start_column INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    end_column INTEGER NOT NULL,
    extractor_version INTEGER NOT NULL,
    input_fingerprint TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_imports_file
    ON module_imports(file_id, start_offset);

CREATE INDEX IF NOT EXISTS idx_imports_source
    ON module_imports(source_specifier);

CREATE TABLE IF NOT EXISTS module_exports (
    project_id TEXT NOT NULL,
    export_id TEXT PRIMARY KEY,
    file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
    exported_name TEXT,
    local_name TEXT,
    local_symbol_id TEXT,
    source_specifier TEXT,
    export_kind TEXT NOT NULL CHECK (export_kind IN ('named', 'default', 're_export', 'export_all', 'export_all_as', 'type_assignment')),
    is_type_only INTEGER NOT NULL CHECK (is_type_only IN (0, 1)),
    start_offset INTEGER NOT NULL,
    end_offset INTEGER NOT NULL,
    start_line INTEGER NOT NULL,
    start_column INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    end_column INTEGER NOT NULL,
    extractor_version INTEGER NOT NULL,
    input_fingerprint TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_exports_file
    ON module_exports(file_id, start_offset);

CREATE INDEX IF NOT EXISTS idx_exports_local_symbol
    ON module_exports(local_symbol_id);
"#;

pub const MIGRATE_V5_TO_V6_SQL: &str = r#"
CREATE TABLE module_imports_v6 (
    project_id TEXT NOT NULL,
    import_id TEXT PRIMARY KEY,
    file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
    source_specifier TEXT NOT NULL,
    import_kind TEXT NOT NULL CHECK (import_kind IN (
        'default', 'named', 'namespace', 'side_effect', 'equals',
        'dynamic_import', 'dynamic_import_nonliteral', 'require', 'require_nonliteral'
    )),
    imported_name TEXT,
    local_name TEXT,
    is_type_only INTEGER NOT NULL CHECK (is_type_only IN (0, 1)),
    start_offset INTEGER NOT NULL,
    end_offset INTEGER NOT NULL,
    start_line INTEGER NOT NULL,
    start_column INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    end_column INTEGER NOT NULL,
    extractor_version INTEGER NOT NULL,
    input_fingerprint TEXT NOT NULL
);

INSERT INTO module_imports_v6 (
    project_id, import_id, file_id, source_specifier, import_kind, imported_name, local_name,
    is_type_only, start_offset, end_offset, start_line, start_column, end_line, end_column,
    extractor_version, input_fingerprint
)
SELECT
    project_id, import_id, file_id, source_specifier, import_kind, imported_name, local_name,
    is_type_only, start_offset, end_offset, start_line, start_column, end_line, end_column,
    extractor_version, input_fingerprint
FROM module_imports;

DROP TABLE module_imports;
ALTER TABLE module_imports_v6 RENAME TO module_imports;

CREATE INDEX IF NOT EXISTS idx_imports_file
    ON module_imports(file_id, start_offset);

CREATE INDEX IF NOT EXISTS idx_imports_source
    ON module_imports(source_specifier);

CREATE TABLE IF NOT EXISTS dependency_config_state (
    project_id TEXT PRIMARY KEY,
    config_fingerprint TEXT NOT NULL,
    resolution_mode TEXT NOT NULL,
    config_json TEXT NOT NULL,
    diagnostics_json TEXT,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dependency_index_files (
    file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    symbol_input_fingerprint TEXT NOT NULL,
    config_fingerprint TEXT NOT NULL,
    resolver_version INTEGER NOT NULL,
    input_fingerprint TEXT NOT NULL,
    dep_count INTEGER NOT NULL,
    unresolved_count INTEGER NOT NULL,
    indexed_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS module_dependencies (
    project_id TEXT NOT NULL,
    dependency_id TEXT PRIMARY KEY,
    importer_file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
    target_file_id INTEGER REFERENCES files(file_id) ON DELETE SET NULL,
    source_specifier TEXT NOT NULL,
    dependency_kind TEXT NOT NULL CHECK (dependency_kind IN (
        'static_import', 'side_effect_import', 'type_import', 'dynamic_import',
        'require', 're_export_named', 're_export_all', 'package_import'
    )),
    resolution_status TEXT NOT NULL CHECK (resolution_status IN (
        'resolved_internal', 'resolved_external', 'unresolved',
        'ambiguous', 'unsupported', 'blocked'
    )),
    resolution_mode TEXT NOT NULL,
    is_type_only INTEGER NOT NULL CHECK (is_type_only IN (0, 1)),
    imported_name TEXT,
    local_name TEXT,
    source_export_name TEXT,
    start_offset INTEGER NOT NULL,
    end_offset INTEGER NOT NULL,
    start_line INTEGER NOT NULL,
    start_column INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    end_column INTEGER NOT NULL,
    resolved_package_name TEXT,
    resolved_subpath TEXT,
    diagnostic TEXT,
    resolver_version INTEGER NOT NULL,
    input_fingerprint TEXT NOT NULL,
    resolved_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deps_importer
    ON module_dependencies(importer_file_id, start_offset);

CREATE INDEX IF NOT EXISTS idx_deps_target
    ON module_dependencies(target_file_id);

CREATE INDEX IF NOT EXISTS idx_deps_status
    ON module_dependencies(resolution_status, dependency_kind);

CREATE INDEX IF NOT EXISTS idx_deps_specifier
    ON module_dependencies(source_specifier);

CREATE INDEX IF NOT EXISTS idx_deps_package
    ON module_dependencies(resolved_package_name);

CREATE TABLE IF NOT EXISTS dependency_candidate_paths (
    candidate_path TEXT NOT NULL,
    importer_file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
    dependency_id TEXT NOT NULL REFERENCES module_dependencies(dependency_id) ON DELETE CASCADE,
    PRIMARY KEY (candidate_path, dependency_id)
);

CREATE INDEX IF NOT EXISTS idx_dep_cand_importer
    ON dependency_candidate_paths(importer_file_id);

CREATE INDEX IF NOT EXISTS idx_dep_cand_dep_id
    ON dependency_candidate_paths(dependency_id);
"#;

pub const MIGRATE_V6_TO_V7_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS project_graph_file_state (
    file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    graph_version INTEGER NOT NULL,
    structural_fingerprint TEXT NOT NULL,
    semantic_fingerprint TEXT NOT NULL,
    symbol_count INTEGER NOT NULL DEFAULT 0,
    dependency_count INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pg_file_state_version
    ON project_graph_file_state(graph_version, file_id);
"#;

pub const MIGRATE_V7_TO_V8_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS knowledge_units (
    ku_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    unit_id TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL,
    unit_type TEXT NOT NULL CHECK (unit_type IN (
        'project_overview', 'directory', 'file', 'symbol',
        'module', 'external_package', 'documentation'
    )),
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    file_id INTEGER NULL REFERENCES files(file_id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    relative_path TEXT NULL,
    searchable_text TEXT NOT NULL,
    summary_text TEXT NOT NULL,
    metadata_json TEXT NOT NULL,
    source_ref_json TEXT NOT NULL,
    knowledge_version INTEGER NOT NULL,
    input_fingerprint TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ku_file
    ON knowledge_units(file_id);

CREATE INDEX IF NOT EXISTS idx_ku_type_title
    ON knowledge_units(unit_type, title);

CREATE INDEX IF NOT EXISTS idx_ku_title
    ON knowledge_units(title COLLATE NOCASE);

CREATE INDEX IF NOT EXISTS idx_ku_entity
    ON knowledge_units(entity_type, entity_id);

CREATE INDEX IF NOT EXISTS idx_ku_path
    ON knowledge_units(relative_path COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS reference_index_files (
    file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    parse_fingerprint TEXT NOT NULL,
    export_surface_fingerprint TEXT NOT NULL DEFAULT '',
    extractor_version INTEGER NOT NULL,
    resolver_version INTEGER NOT NULL,
    index_status TEXT NOT NULL CHECK (index_status IN ('needs_indexing', 'indexed', 'stale', 'failed')),
    reference_count INTEGER NOT NULL DEFAULT 0,
    resolved_count INTEGER NOT NULL DEFAULT 0,
    ambiguous_count INTEGER NOT NULL DEFAULT 0,
    unresolved_count INTEGER NOT NULL DEFAULT 0,
    indexed_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ref_idx_status
    ON reference_index_files(index_status, file_id);

CREATE TABLE IF NOT EXISTS symbol_references (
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
        'member_ref', 'ident_arg', 'ident_read'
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

CREATE INDEX IF NOT EXISTS idx_symref_source_file
    ON symbol_references(file_id, line, start_offset);

CREATE INDEX IF NOT EXISTS idx_symref_from_symbol
    ON symbol_references(from_symbol_id)
    WHERE from_symbol_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_symref_target_file
    ON symbol_references(target_file_id, ref_kind)
    WHERE target_file_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_symref_target_symbol
    ON symbol_references(target_symbol_id, ref_kind)
    WHERE target_symbol_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_symref_resolved_target_symbol
    ON symbol_references(target_symbol_id, ref_kind, file_id)
    WHERE resolution_status = 'resolved' AND target_symbol_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_symref_resolved_target_file
    ON symbol_references(target_file_id, ref_kind, file_id)
    WHERE resolution_status = 'resolved' AND target_file_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_symref_status_kind
    ON symbol_references(resolution_status, ref_kind);
"#;

pub const KNOWLEDGE_FTS5_DDL: &str = r#"
CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_units_fts USING fts5(
    title,
    relative_path,
    searchable_text,
    content='knowledge_units',
    content_rowid='ku_rowid',
    tokenize='unicode61 tokenchars ''_$'''
);

CREATE TRIGGER IF NOT EXISTS trg_ku_before_delete BEFORE DELETE ON knowledge_units BEGIN
    INSERT INTO knowledge_units_fts(knowledge_units_fts, rowid, title, relative_path, searchable_text)
    VALUES('delete', old.ku_rowid, old.title, old.relative_path, old.searchable_text);
END;

CREATE TRIGGER IF NOT EXISTS trg_ku_after_insert AFTER INSERT ON knowledge_units BEGIN
    INSERT INTO knowledge_units_fts(rowid, title, relative_path, searchable_text)
    VALUES(new.ku_rowid, new.title, new.relative_path, new.searchable_text);
END;

CREATE TRIGGER IF NOT EXISTS trg_ku_after_update AFTER UPDATE ON knowledge_units BEGIN
    INSERT INTO knowledge_units_fts(knowledge_units_fts, rowid, title, relative_path, searchable_text)
    VALUES('delete', old.ku_rowid, old.title, old.relative_path, old.searchable_text);
    INSERT INTO knowledge_units_fts(rowid, title, relative_path, searchable_text)
    VALUES(new.ku_rowid, new.title, new.relative_path, new.searchable_text);
END;
"#;

pub const MIGRATE_V8_TO_V9_SQL: &str = r#"
ALTER TABLE symbols ADD COLUMN name_lower TEXT NOT NULL DEFAULT '';
ALTER TABLE symbols ADD COLUMN name_tokens TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_symbols_name_lower
    ON symbols(name_lower);
"#;

pub const MIGRATE_V9_TO_V10_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS reference_index_files (
    file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    parse_fingerprint TEXT NOT NULL,
    export_surface_fingerprint TEXT NOT NULL DEFAULT '',
    extractor_version INTEGER NOT NULL,
    resolver_version INTEGER NOT NULL,
    index_status TEXT NOT NULL CHECK (index_status IN ('needs_indexing', 'indexed', 'stale', 'failed')),
    reference_count INTEGER NOT NULL DEFAULT 0,
    resolved_count INTEGER NOT NULL DEFAULT 0,
    ambiguous_count INTEGER NOT NULL DEFAULT 0,
    unresolved_count INTEGER NOT NULL DEFAULT 0,
    indexed_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ref_idx_status
    ON reference_index_files(index_status, file_id);

CREATE TABLE IF NOT EXISTS symbol_references (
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
        'member_ref', 'ident_arg', 'ident_read'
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

CREATE INDEX IF NOT EXISTS idx_symref_source_file
    ON symbol_references(file_id, line, start_offset);

CREATE INDEX IF NOT EXISTS idx_symref_from_symbol
    ON symbol_references(from_symbol_id)
    WHERE from_symbol_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_symref_target_file
    ON symbol_references(target_file_id, ref_kind)
    WHERE target_file_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_symref_target_symbol
    ON symbol_references(target_symbol_id, ref_kind)
    WHERE target_symbol_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_symref_resolved_target_symbol
    ON symbol_references(target_symbol_id, ref_kind, file_id)
    WHERE resolution_status = 'resolved' AND target_symbol_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_symref_resolved_target_file
    ON symbol_references(target_file_id, ref_kind, file_id)
    WHERE resolution_status = 'resolved' AND target_file_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_symref_status_kind
    ON symbol_references(resolution_status, ref_kind);

INSERT OR IGNORE INTO reference_index_files (
    file_id, project_id, parse_fingerprint, export_surface_fingerprint,
    extractor_version, resolver_version, index_status,
    reference_count, resolved_count, ambiguous_count, unresolved_count, indexed_at_ms
)
SELECT
    pr.file_id,
    pr.project_id,
    pr.parse_fingerprint,
    '',
    0,
    0,
    'needs_indexing',
    0,
    0,
    0,
    0,
    0
FROM parse_results pr
WHERE pr.status = 'completed';
"#;

pub const MIGRATE_V10_TO_V11_SQL: &str = r#"
CREATE TABLE symbol_references_v11 (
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
        'member_ref', 'ident_arg', 'ident_read'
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

INSERT INTO symbol_references_v11 (
    project_id, reference_id, file_id, from_symbol_id, from_symbol_name, from_symbol_line,
    target_file_id, target_symbol_id, target_symbol_name, ref_kind, resolution_status,
    target_resolution_kind, provenance, confidence, resolution_reason, source_name,
    qualifier_name, callback_prop_name, is_shadowed_root, candidate_count,
    candidate_targets_json, start_offset, end_offset, line, source_parse_fingerprint, created_at_ms
)
SELECT
    project_id, reference_id, file_id, from_symbol_id, from_symbol_name, from_symbol_line,
    target_file_id, target_symbol_id, target_symbol_name, ref_kind, resolution_status,
    target_resolution_kind, provenance, confidence, resolution_reason, source_name,
    qualifier_name, callback_prop_name, is_shadowed_root, candidate_count,
    candidate_targets_json, start_offset, end_offset, line, source_parse_fingerprint, created_at_ms
FROM symbol_references;

DROP TABLE symbol_references;
ALTER TABLE symbol_references_v11 RENAME TO symbol_references;

CREATE INDEX idx_symref_source_file ON symbol_references(file_id, line, start_offset);
CREATE INDEX idx_symref_from_symbol ON symbol_references(from_symbol_id) WHERE from_symbol_id IS NOT NULL;
CREATE INDEX idx_symref_target_file ON symbol_references(target_file_id, ref_kind) WHERE target_file_id IS NOT NULL;
CREATE INDEX idx_symref_target_symbol ON symbol_references(target_symbol_id, ref_kind) WHERE target_symbol_id IS NOT NULL;
CREATE INDEX idx_symref_resolved_target_symbol ON symbol_references(target_symbol_id, ref_kind, file_id)
    WHERE resolution_status = 'resolved' AND target_symbol_id IS NOT NULL;
CREATE INDEX idx_symref_resolved_target_file ON symbol_references(target_file_id, ref_kind, file_id)
    WHERE resolution_status = 'resolved' AND target_file_id IS NOT NULL;
CREATE INDEX idx_symref_status_kind ON symbol_references(resolution_status, ref_kind);
"#;

pub const LITERAL_INDEX_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS literal_index_files (
    file_id INTEGER PRIMARY KEY REFERENCES files(file_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    parse_fingerprint TEXT NOT NULL,
    extractor_version INTEGER NOT NULL,
    generation_revision INTEGER NOT NULL,
    index_status TEXT NOT NULL CHECK (index_status IN ('needs_indexing', 'indexed', 'stale', 'failed')),
    literal_count INTEGER NOT NULL DEFAULT 0,
    indexed_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_literal_files_status ON literal_index_files(index_status, file_id);

CREATE TABLE IF NOT EXISTS source_literals (
    literal_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
    owner_symbol_id TEXT REFERENCES symbols(symbol_id) ON DELETE SET NULL,
    literal_kind TEXT NOT NULL CHECK (literal_kind IN ('string', 'template_static', 'template_fragment_dynamic', 'module_specifier', 'regexp')),
    raw_value TEXT NOT NULL,
    decoded_value TEXT NOT NULL,
    canonical_alias TEXT,
    regexp_flags TEXT,
    is_dynamic_fragment INTEGER NOT NULL CHECK (is_dynamic_fragment IN (0, 1)),
    start_offset INTEGER NOT NULL,
    end_offset INTEGER NOT NULL,
    start_line INTEGER NOT NULL,
    start_column INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    end_column INTEGER NOT NULL,
    source_parse_fingerprint TEXT NOT NULL,
    extractor_version INTEGER NOT NULL,
    generation_revision INTEGER NOT NULL,
    created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_literals_file_order ON source_literals(file_id, start_offset, literal_id);
CREATE INDEX IF NOT EXISTS idx_literals_raw ON source_literals(raw_value, literal_id);
CREATE INDEX IF NOT EXISTS idx_literals_decoded ON source_literals(decoded_value, literal_id);
CREATE INDEX IF NOT EXISTS idx_literals_alias ON source_literals(canonical_alias, literal_id) WHERE canonical_alias IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_literals_owner ON source_literals(owner_symbol_id) WHERE owner_symbol_id IS NOT NULL;
"#;

pub const SYMBOLS_FTS5_DDL: &str = r#"
CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts USING fts5(
    name_tokens,
    content='symbols',
    content_rowid='rowid',
    tokenize='unicode61 tokenchars ''_$'''
);

CREATE TRIGGER IF NOT EXISTS trg_symbols_before_delete BEFORE DELETE ON symbols BEGIN
    INSERT INTO symbols_fts(symbols_fts, rowid, name_tokens)
    VALUES('delete', old.rowid, old.name_tokens);
END;

CREATE TRIGGER IF NOT EXISTS trg_symbols_after_insert AFTER INSERT ON symbols BEGIN
    INSERT INTO symbols_fts(rowid, name_tokens)
    VALUES(new.rowid, new.name_tokens);
END;

CREATE TRIGGER IF NOT EXISTS trg_symbols_after_update AFTER UPDATE ON symbols BEGIN
    INSERT INTO symbols_fts(symbols_fts, rowid, name_tokens)
    VALUES('delete', old.rowid, old.name_tokens);
    INSERT INTO symbols_fts(rowid, name_tokens)
    VALUES(new.rowid, new.name_tokens);
END;
"#;

pub const MIGRATE_V1_TO_V2_SQL: &str = r#"
CREATE TABLE index_stage_state_v2 (
    stage_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    stage_version INTEGER NOT NULL,
    input_revision INTEGER NOT NULL,
    input_fingerprint TEXT NOT NULL DEFAULT '',
    output_revision INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
        'pending', 'queued', 'running', 'completed',
        'failed', 'cancelled', 'stale', 'blocked'
    )),
    started_at_ms INTEGER,
    completed_at_ms INTEGER,
    error_info TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    invalidation_reason TEXT,
    checkpoint_meta TEXT,
    updated_at_ms INTEGER NOT NULL
);

INSERT INTO index_stage_state_v2 (
    stage_id, project_id, stage_version, input_revision, input_fingerprint,
    output_revision, status, started_at_ms, completed_at_ms, error_info,
    retry_count, invalidation_reason, checkpoint_meta, updated_at_ms
)
SELECT
    stage_id,
    (SELECT project_id FROM storage_metadata WHERE id = 1),
    stage_version,
    input_revision,
    '',
    output_revision,
    CASE WHEN status = 'invalidated' THEN 'stale' ELSE status END,
    started_at_ms,
    completed_at_ms,
    error_info,
    0,
    invalidation_reason,
    NULL,
    updated_at_ms
FROM index_stage_state;

DROP TABLE index_stage_state;
ALTER TABLE index_stage_state_v2 RENAME TO index_stage_state;
"#;

pub fn configure_writer_connection(
    conn: &Connection,
    sync_mode: SynchronousMode,
    busy_timeout_ms: u32,
) -> Result<(), StorageError> {
    conn.busy_timeout(std::time::Duration::from_millis(busy_timeout_ms as u64))?;
    conn.execute_batch(&format!(
        "PRAGMA journal_mode = WAL;
         PRAGMA foreign_keys = ON;
         {sync_sql}
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -16384;
         PRAGMA wal_autocheckpoint = 1000;",
        sync_sql = sync_mode.pragma_sql()
    ))?;
    Ok(())
}

/// Query-specific partial indexes for projecting resolved symbol references into
/// graph edges. Kept separate from the versioned table migration so existing v10
/// databases receive the additive indexes safely when opened.
pub const REFERENCE_GRAPH_INDEX_DDL: &str = r#"
CREATE INDEX IF NOT EXISTS idx_symref_graph_outgoing
    ON symbol_references(project_id, from_symbol_id, line, start_offset, reference_id)
    WHERE resolution_status = 'resolved'
      AND from_symbol_id IS NOT NULL
      AND target_symbol_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_symref_graph_incoming
    ON symbol_references(project_id, target_symbol_id, line, start_offset, reference_id)
    WHERE resolution_status = 'resolved'
      AND target_symbol_id IS NOT NULL
      AND from_symbol_id IS NOT NULL;
"#;

pub fn configure_reader_connection(
    conn: &Connection,
    busy_timeout_ms: u32,
) -> Result<(), StorageError> {
    conn.busy_timeout(std::time::Duration::from_millis(busy_timeout_ms as u64))?;
    conn.execute_batch(
        "PRAGMA query_only = ON;
         PRAGMA foreign_keys = ON;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -4096;",
    )?;
    Ok(())
}

pub fn check_fts5_available(conn: &Connection) -> Result<bool, StorageError> {
    let available: i64 = conn.query_row(
        "SELECT sqlite_compileoption_used('ENABLE_FTS5')",
        [],
        |row| row.get(0),
    )?;
    Ok(available == 1)
}

pub fn ensure_knowledge_fts5(conn: &Connection) -> Result<bool, StorageError> {
    if !check_fts5_available(conn)? {
        return Ok(false);
    }
    conn.execute_batch(KNOWLEDGE_FTS5_DDL)?;
    Ok(true)
}

pub fn ensure_symbols_fts5(
    conn: &Connection,
    rebuild_if_populated: bool,
) -> Result<bool, StorageError> {
    if !check_fts5_available(conn)? {
        return Ok(false);
    }
    conn.execute_batch(SYMBOLS_FTS5_DDL)?;
    if rebuild_if_populated {
        let has_rows: i64 =
            conn.query_row("SELECT EXISTS(SELECT 1 FROM symbols LIMIT 1)", [], |row| {
                row.get(0)
            })?;
        if has_rows == 1 {
            conn.execute_batch("INSERT INTO symbols_fts(symbols_fts) VALUES('rebuild');")?;
        }
    }
    Ok(true)
}
