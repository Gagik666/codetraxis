use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt::Write as _;
use std::sync::Arc;
use std::time::Instant;

use rusqlite::{
    params, params_from_iter, types::Value, Connection, OptionalExtension, TransactionBehavior,
};

use crate::storage::connection_manager::{now_unix_ms, ProjectStorageInstance};
use crate::storage::errors::StorageError;
use crate::storage::paths::sha256_hex;
use crate::storage::types::{
    GraphEdge, GraphEdgePageResult, GraphEdgeQueryOptions, GraphNeighborhoodOptions,
    GraphNeighborhoodResult, GraphNode, GraphNodeDegreeRecord, GraphPathOptions, GraphPathResult,
    GraphQueryFilterOptions, GraphRelatedFileRecord, GraphStatsResult, GraphSyncBatchResult,
    GraphUnresolvedDependencyRecord, GraphVerificationResult, DEFAULT_GRAPH_DEPTH,
    DEFAULT_GRAPH_MAX_EDGES, DEFAULT_GRAPH_MAX_NODES, DEFAULT_GRAPH_PAGE_LIMIT,
    HARD_GRAPH_PAGE_LIMIT, HARD_MAX_GRAPH_DEPTH, HARD_MAX_GRAPH_EDGES, HARD_MAX_GRAPH_NODES,
    MAX_CURSOR_LIMIT, MAX_GRAPH_SYNC_BATCH_FILES,
};

fn sha256_prefix24(input: &str) -> String {
    sha256_hex(input.as_bytes())[..24].to_string()
}

// ── Deterministic Identity Constructors ───────────────────────────────────────

pub fn make_project_node_id(project_id: &str) -> String {
    format!("proj:{project_id}")
}

pub fn make_directory_node_id(project_id: &str, rel_path: &str) -> String {
    format!(
        "dir:{}",
        sha256_prefix24(&format!("{project_id}\0directory\0{rel_path}"))
    )
}

pub fn make_file_node_id(file_id: i64) -> String {
    format!("file:{file_id}")
}

pub fn make_symbol_node_id(symbol_id: &str) -> String {
    format!("sym:{symbol_id}")
}

pub fn make_package_node_id(project_id: &str, package_name: &str) -> String {
    format!(
        "pkg:{}",
        sha256_prefix24(&format!("{project_id}\0external_package\0{package_name}"))
    )
}

// ── Lookup Cache for Directory & Package Opaque Node IDs ──────────────────────

#[derive(Clone, Debug)]
pub struct DirectoryEntry {
    pub node_id: String,
    pub relative_path: String,
    pub name: String,
    pub parent_dir: String,
    pub file_id: Option<i64>,
}

#[derive(Clone, Debug)]
pub struct GraphLookupCache {
    pub epoch: (u64, u64),
    pub dirs_by_node_id: HashMap<String, DirectoryEntry>,
    pub dirs_by_rel_path: HashMap<String, DirectoryEntry>,
    pub child_dirs_by_parent: HashMap<String, Vec<String>>,
    pub pkg_by_node_id: HashMap<String, String>,
    pub pkg_node_by_name: HashMap<String, String>,
    pub all_packages: Vec<String>,
}

fn split_parent_and_name(rel_path: &str) -> (String, String) {
    match rel_path.rsplit_once('/') {
        Some((p, n)) => (p.to_string(), n.to_string()),
        None => (String::new(), rel_path.to_string()),
    }
}

fn build_graph_lookup_cache(
    conn: &Connection,
    project_id: &str,
    epoch: (u64, u64),
) -> Result<Arc<GraphLookupCache>, StorageError> {
    let mut dirs_by_rel_path: HashMap<String, DirectoryEntry> = HashMap::new();

    {
        let mut stmt = conn.prepare_cached(
            "SELECT file_id, relative_path, file_name, parent_dir
             FROM files
             WHERE entry_type = 'folder'",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let file_id: i64 = row.get(0)?;
            let relative_path: String = row.get(1)?;
            let name: String = row.get(2)?;
            let parent_dir: String = row.get(3)?;
            if relative_path.is_empty() {
                continue;
            }
            let node_id = make_directory_node_id(project_id, &relative_path);
            dirs_by_rel_path.insert(
                relative_path.clone(),
                DirectoryEntry {
                    node_id,
                    relative_path,
                    name,
                    parent_dir,
                    file_id: Some(file_id),
                },
            );
        }
    }

    let mut parent_dirs_needed: Vec<String> = Vec::new();
    {
        let mut stmt =
            conn.prepare_cached("SELECT DISTINCT parent_dir FROM files WHERE parent_dir != ''")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            parent_dirs_needed.push(row.get(0)?);
        }
    }
    let existing_parents: Vec<String> = dirs_by_rel_path
        .values()
        .filter(|d| !d.parent_dir.is_empty())
        .map(|d| d.parent_dir.clone())
        .collect();
    parent_dirs_needed.extend(existing_parents);

    for pd in parent_dirs_needed {
        let mut cur = pd;
        while !cur.is_empty() && !dirs_by_rel_path.contains_key(&cur) {
            let (parent, name) = split_parent_and_name(&cur);
            let node_id = make_directory_node_id(project_id, &cur);
            dirs_by_rel_path.insert(
                cur.clone(),
                DirectoryEntry {
                    node_id,
                    relative_path: cur,
                    name,
                    parent_dir: parent.clone(),
                    file_id: None,
                },
            );
            cur = parent;
        }
    }

    let mut dirs_by_node_id = HashMap::with_capacity(dirs_by_rel_path.len());
    let mut child_dirs_by_parent: HashMap<String, Vec<String>> = HashMap::new();
    for entry in dirs_by_rel_path.values() {
        dirs_by_node_id.insert(entry.node_id.clone(), entry.clone());
        child_dirs_by_parent
            .entry(entry.parent_dir.clone())
            .or_default()
            .push(entry.relative_path.clone());
    }
    for children in child_dirs_by_parent.values_mut() {
        children.sort();
    }

    let mut pkg_by_node_id = HashMap::new();
    let mut pkg_node_by_name = HashMap::new();
    let mut all_packages = Vec::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT DISTINCT resolved_package_name
             FROM module_dependencies
             WHERE resolution_status = 'resolved_external'
               AND resolved_package_name IS NOT NULL
               AND resolved_package_name != ''
             ORDER BY resolved_package_name ASC",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let pkg_name: String = row.get(0)?;
            let pkg_node_id = make_package_node_id(project_id, &pkg_name);
            pkg_by_node_id.insert(pkg_node_id.clone(), pkg_name.clone());
            pkg_node_by_name.insert(pkg_name.clone(), pkg_node_id);
            all_packages.push(pkg_name);
        }
    }

    Ok(Arc::new(GraphLookupCache {
        epoch,
        dirs_by_node_id,
        dirs_by_rel_path,
        child_dirs_by_parent,
        pkg_by_node_id,
        pkg_node_by_name,
        all_packages,
    }))
}

fn get_or_refresh_lookup_cache(
    instance: &ProjectStorageInstance,
    conn: &Connection,
) -> Result<Arc<GraphLookupCache>, StorageError> {
    let epoch = instance.current_graph_epoch();
    {
        let guard = instance
            .graph_lookup_cache
            .lock()
            .map_err(|_| StorageError::LockPoisoned("graph_lookup_cache"))?;
        if let Some(cached) = guard.as_ref() {
            if cached.epoch == epoch {
                return Ok(Arc::clone(cached));
            }
        }
    }
    let rebuilt = build_graph_lookup_cache(conn, &instance.project_id, epoch)?;
    let mut guard = instance
        .graph_lookup_cache
        .lock()
        .map_err(|_| StorageError::LockPoisoned("graph_lookup_cache"))?;
    *guard = Some(Arc::clone(&rebuilt));
    Ok(rebuilt)
}

// ── Validation & Parsing Helpers ──────────────────────────────────────────────

enum ParsedNodeId<'a> {
    Project(&'a str),
    Directory(&'a str),
    File(i64),
    Symbol(&'a str),
    ExternalPackage(&'a str),
}

fn parse_node_id(raw: &str) -> Result<ParsedNodeId<'_>, StorageError> {
    if let Some(id) = raw.strip_prefix("proj:") {
        if id.is_empty() {
            return Err(StorageError::InvalidArgument(
                "Invalid project node id".to_string(),
            ));
        }
        return Ok(ParsedNodeId::Project(id));
    }
    if let Some(hash) = raw.strip_prefix("dir:") {
        if hash.is_empty() {
            return Err(StorageError::InvalidArgument(
                "Invalid directory node id".to_string(),
            ));
        }
        return Ok(ParsedNodeId::Directory(raw));
    }
    if let Some(num) = raw.strip_prefix("file:") {
        let fid: i64 = num
            .parse()
            .map_err(|_| StorageError::InvalidArgument(format!("Invalid file node id '{raw}'")))?;
        return Ok(ParsedNodeId::File(fid));
    }
    if let Some(sid) = raw.strip_prefix("sym:") {
        if sid.is_empty() {
            return Err(StorageError::InvalidArgument(
                "Invalid symbol node id".to_string(),
            ));
        }
        return Ok(ParsedNodeId::Symbol(sid));
    }
    if let Some(hash) = raw.strip_prefix("pkg:") {
        if hash.is_empty() {
            return Err(StorageError::InvalidArgument(
                "Invalid package node id".to_string(),
            ));
        }
        return Ok(ParsedNodeId::ExternalPackage(raw));
    }
    Err(StorageError::InvalidArgument(format!(
        "Unknown graph node_id format '{raw}'; expected proj:|dir:|file:|sym:|pkg:"
    )))
}

fn normalize_direction(dir: Option<&str>) -> Result<&'static str, StorageError> {
    match dir.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        None | Some("") | Some("outgoing") => Ok("outgoing"),
        Some("incoming") => Ok("incoming"),
        Some("both") => Ok("both"),
        Some(other) => Err(StorageError::InvalidArgument(format!(
            "Unsupported graph direction '{other}'; expected outgoing|incoming|both"
        ))),
    }
}

fn normalize_rel_dir_input(raw: &str) -> String {
    raw.trim().replace('\\', "/").trim_matches('/').to_string()
}

// ── Node Hydration Helpers ────────────────────────────────────────────────────

fn build_project_node(instance: &ProjectStorageInstance) -> GraphNode {
    let label = std::path::Path::new(&instance.canonical_root)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&instance.project_id)
        .to_string();
    GraphNode {
        node_id: make_project_node_id(&instance.project_id),
        node_type: "project".to_string(),
        entity_type: "project".to_string(),
        entity_id: instance.project_id.clone(),
        label,
        file_id: None,
        relative_path: Some(String::new()),
        parent_dir: None,
        language: None,
        file_role: None,
        symbol_kind: None,
        semantic_role: None,
        is_exported: None,
        is_test: None,
        package_name: None,
    }
}

fn build_directory_node(dir: &DirectoryEntry) -> GraphNode {
    GraphNode {
        node_id: dir.node_id.clone(),
        node_type: "directory".to_string(),
        entity_type: "directory".to_string(),
        entity_id: dir.relative_path.clone(),
        label: dir.name.clone(),
        file_id: dir.file_id,
        relative_path: Some(dir.relative_path.clone()),
        parent_dir: Some(dir.parent_dir.clone()),
        language: None,
        file_role: None,
        symbol_kind: None,
        semantic_role: None,
        is_exported: None,
        is_test: None,
        package_name: None,
    }
}

fn build_package_node(node_id: &str, pkg_name: &str) -> GraphNode {
    GraphNode {
        node_id: node_id.to_string(),
        node_type: "external_package".to_string(),
        entity_type: "external_package".to_string(),
        entity_id: pkg_name.to_string(),
        label: pkg_name.to_string(),
        file_id: None,
        relative_path: None,
        parent_dir: None,
        language: None,
        file_role: None,
        symbol_kind: None,
        semantic_role: None,
        is_exported: None,
        is_test: None,
        package_name: Some(pkg_name.to_string()),
    }
}

fn query_file_node_by_id(
    conn: &Connection,
    file_id: i64,
) -> Result<Option<GraphNode>, StorageError> {
    let mut stmt = conn.prepare_cached(
        "SELECT f.file_id, f.relative_path, f.file_name, f.parent_dir,
                c.language, c.file_role, c.is_test
         FROM files f
         LEFT JOIN file_classifications c ON c.file_id = f.file_id
         WHERE f.file_id = ?1 AND f.entry_type = 'file'",
    )?;
    let res = stmt
        .query_row(params![file_id], |r| {
            let fid: i64 = r.get(0)?;
            let rel_path: String = r.get(1)?;
            let file_name: String = r.get(2)?;
            let parent_dir: String = r.get(3)?;
            let language: Option<String> = r.get(4)?;
            let file_role: Option<String> = r.get(5)?;
            let is_test: Option<i64> = r.get(6)?;
            Ok(GraphNode {
                node_id: make_file_node_id(fid),
                node_type: "file".to_string(),
                entity_type: "file".to_string(),
                entity_id: fid.to_string(),
                label: file_name,
                file_id: Some(fid),
                relative_path: Some(rel_path),
                parent_dir: Some(parent_dir),
                language,
                file_role,
                symbol_kind: None,
                semantic_role: None,
                is_exported: None,
                is_test: is_test.map(|v| v != 0),
                package_name: None,
            })
        })
        .optional()?;
    Ok(res)
}

fn query_symbol_node_by_id(
    conn: &Connection,
    symbol_id: &str,
) -> Result<Option<GraphNode>, StorageError> {
    let mut stmt = conn.prepare_cached(
        "SELECT s.symbol_id, s.file_id, f.relative_path, s.name, s.language,
                s.kind, s.semantic_role, s.is_exported
         FROM symbols s
         JOIN files f ON f.file_id = s.file_id
         WHERE s.symbol_id = ?1",
    )?;
    let res = stmt
        .query_row(params![symbol_id], |r| {
            let sid: String = r.get(0)?;
            let fid: i64 = r.get(1)?;
            let rel_path: String = r.get(2)?;
            let name: String = r.get(3)?;
            let language: String = r.get(4)?;
            let kind: String = r.get(5)?;
            let semantic_role: Option<String> = r.get(6)?;
            let is_exported: i64 = r.get(7)?;
            Ok(GraphNode {
                node_id: make_symbol_node_id(&sid),
                node_type: "symbol".to_string(),
                entity_type: "symbol".to_string(),
                entity_id: sid,
                label: name,
                file_id: Some(fid),
                relative_path: Some(rel_path),
                parent_dir: None,
                language: Some(language),
                file_role: None,
                symbol_kind: Some(kind),
                semantic_role,
                is_exported: Some(is_exported != 0),
                is_test: None,
                package_name: None,
            })
        })
        .optional()?;
    Ok(res)
}

fn fetch_node_by_id_conn(
    instance: &ProjectStorageInstance,
    conn: &Connection,
    lookup: &GraphLookupCache,
    node_id: &str,
) -> Result<Option<GraphNode>, StorageError> {
    match parse_node_id(node_id)? {
        ParsedNodeId::Project(pid) => {
            if pid == instance.project_id {
                Ok(Some(build_project_node(instance)))
            } else {
                Ok(None)
            }
        }
        ParsedNodeId::Directory(nid) => {
            Ok(lookup.dirs_by_node_id.get(nid).map(build_directory_node))
        }
        ParsedNodeId::File(fid) => query_file_node_by_id(conn, fid),
        ParsedNodeId::Symbol(sid) => query_symbol_node_by_id(conn, sid),
        ParsedNodeId::ExternalPackage(nid) => Ok(lookup
            .pkg_by_node_id
            .get(nid)
            .map(|pkg| build_package_node(nid, pkg))),
    }
}

pub fn get_graph_node_internal(
    instance: &ProjectStorageInstance,
    node_id: &str,
) -> Result<Option<GraphNode>, StorageError> {
    let _op = instance.begin_op()?;
    let mut lease = instance.readers.acquire()?;
    let tx = lease.begin_read_tx()?;
    let conn: &Connection = &tx;
    let lookup = get_or_refresh_lookup_cache(instance, conn)?;
    fetch_node_by_id_conn(instance, conn, &lookup, node_id)
}

pub fn get_graph_node_by_entity_internal(
    instance: &ProjectStorageInstance,
    entity_type: &str,
    entity_id: &str,
) -> Result<Option<GraphNode>, StorageError> {
    let _op = instance.begin_op()?;
    let mut lease = instance.readers.acquire()?;
    let tx = lease.begin_read_tx()?;
    let conn: &Connection = &tx;
    let lookup = get_or_refresh_lookup_cache(instance, conn)?;

    match entity_type.trim() {
        "project" => {
            if entity_id == instance.project_id || entity_id.is_empty() {
                Ok(Some(build_project_node(instance)))
            } else {
                Ok(None)
            }
        }
        "directory" => {
            let norm = normalize_rel_dir_input(entity_id);
            if norm.is_empty() {
                return Ok(Some(build_project_node(instance)));
            }
            Ok(lookup.dirs_by_rel_path.get(&norm).map(build_directory_node))
        }
        "file" => {
            if let Ok(fid) = entity_id.parse::<i64>() {
                query_file_node_by_id(conn, fid)
            } else {
                let norm = normalize_rel_dir_input(entity_id);
                let mut stmt = conn.prepare_cached(
                    "SELECT file_id FROM files WHERE relative_path = ?1 AND entry_type = 'file'",
                )?;
                let fid_opt: Option<i64> = stmt.query_row(params![norm], |r| r.get(0)).optional()?;
                match fid_opt {
                    Some(fid) => query_file_node_by_id(conn, fid),
                    None => Ok(None),
                }
            }
        }
        "symbol" => query_symbol_node_by_id(conn, entity_id),
        "external_package" => {
            Ok(lookup
                .pkg_node_by_name
                .get(entity_id)
                .map(|nid| build_package_node(nid, entity_id)))
        }
        other => Err(StorageError::InvalidArgument(format!(
            "Unsupported entity_type '{other}'; expected project|directory|file|symbol|external_package"
        ))),
    }
}

// ── Edge Assembly Helpers ─────────────────────────────────────────────────────

#[derive(Clone)]
struct EdgeFilter {
    allowed_types: Option<HashSet<String>>,
    include_type_only: bool,
    include_unresolved: bool,
}

struct EdgeCollector {
    edges: Vec<GraphEdge>,
    offset: usize,
    capacity: usize,
    matched: usize,
}

impl EdgeCollector {
    fn new(offset: usize, capacity: usize) -> Self {
        Self {
            edges: Vec::with_capacity(capacity),
            offset,
            capacity,
            matched: 0,
        }
    }

    fn push(&mut self, edge: GraphEdge) {
        if self.matched >= self.offset && self.edges.len() < self.capacity {
            self.edges.push(edge);
        }
        self.matched = self.matched.saturating_add(1);
    }

    fn is_full(&self) -> bool {
        self.edges.len() >= self.capacity
    }
}

impl EdgeFilter {
    fn from_opts(opts: &GraphEdgeQueryOptions) -> Self {
        let mut explicit_unres = false;
        let allowed_types = opts.edge_types.as_ref().and_then(|v| {
            if v.is_empty() {
                None
            } else {
                let set: HashSet<String> = v.iter().map(|s| s.trim().to_string()).collect();
                if set.contains("unresolved_dependency") {
                    explicit_unres = true;
                }
                Some(set)
            }
        });
        Self {
            allowed_types,
            include_type_only: opts.include_type_only.unwrap_or(true),
            include_unresolved: opts.include_unresolved.unwrap_or(false) || explicit_unres,
        }
    }

    fn allows(&self, edge_type: &str, is_type_only: Option<bool>) -> bool {
        if edge_type == "unresolved_dependency" && !self.include_unresolved {
            return false;
        }
        if !self.include_type_only && is_type_only == Some(true) {
            return false;
        }
        match &self.allowed_types {
            Some(set) => set.contains(edge_type),
            None => true,
        }
    }
}

fn push_structural_edge(
    out: &mut EdgeCollector,
    filter: &EdgeFilter,
    edge_id: String,
    from_node_id: String,
    to_node_id: String,
    edge_type: &str,
    source_record_id: Option<String>,
) {
    if !filter.allows(edge_type, None) {
        return;
    }
    out.push(GraphEdge {
        edge_id,
        from_node_id,
        to_node_id: Some(to_node_id),
        edge_type: edge_type.to_string(),
        source_record_id,
        source_specifier: None,
        dependency_kind: None,
        resolution_status: None,
        is_type_only: None,
        imported_name: None,
        local_name: None,
        source_export_name: None,
        start_line: None,
        resolved_package_name: None,
        diagnostic: None,
        evidence_provenance: None,
    });
}

fn parent_container_node_id(
    project_id: &str,
    lookup: &GraphLookupCache,
    parent_dir: &str,
) -> Option<String> {
    if parent_dir.is_empty() {
        Some(make_project_node_id(project_id))
    } else {
        lookup
            .dirs_by_rel_path
            .get(parent_dir)
            .map(|d| d.node_id.clone())
    }
}

const SYMBOL_REFERENCE_EDGE_TYPES: [&str; 5] = [
    "calls_symbol",
    "references_symbol",
    "binds_handler",
    "renders_component",
    "dispatches_thunk",
];

fn wants_symbol_reference_edges(filter: &EdgeFilter) -> bool {
    SYMBOL_REFERENCE_EDGE_TYPES
        .iter()
        .any(|edge_type| filter.allows(edge_type, None))
}

fn symbol_reference_kind_predicate(filter: &EdgeFilter) -> Option<String> {
    let kinds: Vec<&str> = SYMBOL_REFERENCE_EDGE_TYPES
        .iter()
        .copied()
        .filter(|edge_type| filter.allows(edge_type, None))
        .collect();
    if kinds.is_empty() {
        return None;
    }
    Some(format!(
        "sr.ref_kind IN ({})",
        kinds
            .iter()
            .map(|kind| format!("'{kind}'"))
            .collect::<Vec<_>>()
            .join(",")
    ))
}

#[allow(clippy::too_many_arguments)]
fn push_symbol_reference_edge(
    out: &mut EdgeCollector,
    filter: &EdgeFilter,
    reference_id: String,
    from_symbol_id: String,
    from_symbol_name: Option<String>,
    target_symbol_id: String,
    target_symbol_name: Option<String>,
    ref_kind: String,
    line: u32,
) {
    if !filter.allows(&ref_kind, None) {
        return;
    }

    out.push(GraphEdge {
        edge_id: format!("edge:sref:{reference_id}"),
        from_node_id: make_symbol_node_id(&from_symbol_id),
        to_node_id: Some(make_symbol_node_id(&target_symbol_id)),
        edge_type: ref_kind.clone(),
        source_record_id: Some(reference_id),
        source_specifier: None,
        dependency_kind: Some(ref_kind),
        resolution_status: Some("resolved".to_string()),
        is_type_only: None,
        imported_name: target_symbol_name,
        local_name: from_symbol_name,
        source_export_name: None,
        start_line: Some(line),
        resolved_package_name: None,
        diagnostic: None,
        evidence_provenance: Some("static_reference_index".to_string()),
    });
}

fn collect_symbol_reference_edges(
    instance: &ProjectStorageInstance,
    conn: &Connection,
    symbol_id: &str,
    want_out: bool,
    want_in: bool,
    filter: &EdgeFilter,
    out: &mut EdgeCollector,
) -> Result<(), StorageError> {
    if !wants_symbol_reference_edges(filter) {
        return Ok(());
    }

    let query_limit = out
        .offset
        .saturating_add(out.capacity)
        .saturating_add(1)
        .min(i64::MAX as usize) as i64;
    let Some(kind_predicate) = symbol_reference_kind_predicate(filter) else {
        return Ok(());
    };
    if want_out {
        let sql = format!(
            "SELECT reference_id, from_symbol_id, from_symbol_name,
                    target_symbol_id, target_symbol_name, ref_kind, line
             FROM symbol_references sr
             INNER JOIN reference_index_files rif
                ON rif.file_id = sr.file_id AND rif.index_status = 'indexed'
             WHERE sr.project_id = ?1
               AND sr.from_symbol_id = ?2
               AND sr.resolution_status = 'resolved'
               AND sr.target_symbol_id IS NOT NULL
               AND {kind_predicate}
             ORDER BY sr.line ASC, sr.start_offset ASC, sr.reference_id ASC
             LIMIT ?3"
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(params![instance.project_id, symbol_id, query_limit])?;
        while let Some(row) = rows.next()? {
            if out.is_full() {
                break;
            }
            push_symbol_reference_edge(
                out,
                filter,
                row.get(0)?,
                row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                row.get(2)?,
                row.get::<_, Option<String>>(3)?.unwrap_or_default(),
                row.get(4)?,
                row.get(5)?,
                row.get::<_, i64>(6)?.max(0) as u32,
            );
        }
    }

    if want_in {
        let self_edge_exclusion = if want_out {
            "AND sr.from_symbol_id != ?2"
        } else {
            ""
        };
        let sql = format!(
            "SELECT reference_id, from_symbol_id, from_symbol_name,
                    target_symbol_id, target_symbol_name, ref_kind, line
             FROM symbol_references sr
             INNER JOIN reference_index_files rif
                ON rif.file_id = sr.file_id AND rif.index_status = 'indexed'
             WHERE sr.project_id = ?1
               AND sr.target_symbol_id = ?2
               AND sr.resolution_status = 'resolved'
               AND sr.from_symbol_id IS NOT NULL
               {self_edge_exclusion}
               AND {kind_predicate}
             ORDER BY sr.line ASC, sr.start_offset ASC, sr.reference_id ASC
             LIMIT ?3"
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(params![instance.project_id, symbol_id, query_limit])?;
        while let Some(row) = rows.next()? {
            if out.is_full() {
                break;
            }
            push_symbol_reference_edge(
                out,
                filter,
                row.get(0)?,
                row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                row.get(2)?,
                row.get::<_, Option<String>>(3)?.unwrap_or_default(),
                row.get(4)?,
                row.get(5)?,
                row.get::<_, i64>(6)?.max(0) as u32,
            );
        }
    }

    Ok(())
}

fn collect_reference_resolved_import_symbol_edges(
    conn: &Connection,
    importer_file_id: Option<i64>,
    target_symbol_id: Option<&str>,
    filter: &EdgeFilter,
    out: &mut EdgeCollector,
) -> Result<(), StorageError> {
    if !filter.allows("imports_symbol", None) {
        return Ok(());
    }
    let (predicate, value): (&str, Value) = match (importer_file_id, target_symbol_id) {
        (Some(file_id), None) => ("sr.file_id = ?1", Value::Integer(file_id)),
        (None, Some(symbol_id)) => (
            "sr.target_symbol_id = ?1",
            Value::Text(symbol_id.to_string()),
        ),
        _ => return Ok(()),
    };
    let sql = format!(
        "SELECT MIN(sr.reference_id), sr.file_id, sr.target_symbol_id,
                MIN(sr.target_symbol_name), MIN(sr.source_name), MIN(sr.line)
         FROM symbol_references sr
         INNER JOIN reference_index_files rif
            ON rif.file_id = sr.file_id AND rif.index_status = 'indexed'
         WHERE {predicate}
           AND sr.resolution_status = 'resolved'
           AND sr.target_symbol_id IS NOT NULL
           AND sr.resolution_reason IN ('resolved_import', 'resolved_import_overload')
           AND NOT EXISTS (
             SELECT 1
             FROM module_dependencies d
             JOIN module_exports e
               ON e.file_id = d.target_file_id
              AND e.exported_name = COALESCE(d.source_export_name, d.imported_name)
             WHERE d.importer_file_id = sr.file_id
               AND d.resolution_status = 'resolved_internal'
               AND e.local_symbol_id = sr.target_symbol_id
               AND COALESCE(d.source_export_name, d.imported_name) IS NOT NULL
               AND COALESCE(d.source_export_name, d.imported_name) != '*'
               AND (SELECT COUNT(*) FROM module_exports e2
                    WHERE e2.file_id = d.target_file_id
                      AND e2.exported_name = COALESCE(d.source_export_name, d.imported_name)) = 1
           )
         GROUP BY sr.file_id, sr.target_symbol_id
         ORDER BY sr.file_id ASC, sr.target_symbol_id ASC,
                  MIN(sr.line) ASC, MIN(sr.start_offset) ASC, MIN(sr.reference_id) ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query(params_from_iter([value].iter()))?;
    while let Some(row) = rows.next()? {
        if out.is_full() {
            break;
        }
        let reference_id: String = row.get(0)?;
        let file_id: i64 = row.get(1)?;
        let symbol_id: String = row.get::<_, Option<String>>(2)?.unwrap_or_default();
        if symbol_id.is_empty() {
            continue;
        }
        let from_node_id = make_file_node_id(file_id);
        let to_node_id = make_symbol_node_id(&symbol_id);
        out.push(GraphEdge {
            edge_id: format!("edge:isymref:{file_id}:{symbol_id}"),
            from_node_id,
            to_node_id: Some(to_node_id),
            edge_type: "imports_symbol".to_string(),
            source_record_id: Some(reference_id),
            source_specifier: None,
            dependency_kind: Some("resolved_import_reference".to_string()),
            resolution_status: Some("resolved".to_string()),
            is_type_only: None,
            imported_name: row.get(3)?,
            local_name: row.get(4)?,
            source_export_name: None,
            start_line: Some(row.get::<_, i64>(5)?.max(0) as u32),
            resolved_package_name: None,
            diagnostic: None,
            evidence_provenance: Some("static_reference_index".to_string()),
        });
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn collect_node_edges_conn(
    instance: &ProjectStorageInstance,
    conn: &Connection,
    lookup: &GraphLookupCache,
    node_id: &str,
    direction: &str,
    filter: &EdgeFilter,
    out: &mut EdgeCollector,
) -> Result<(), StorageError> {
    let want_out = direction == "outgoing" || direction == "both";
    let want_in = direction == "incoming" || direction == "both";

    match parse_node_id(node_id)? {
        ParsedNodeId::Project(pid) => {
            if pid != instance.project_id {
                return Ok(());
            }
            if want_out {
                let proj_nid = make_project_node_id(pid);
                if filter.allows("contains_directory", None) {
                    if let Some(children) = lookup.child_dirs_by_parent.get("") {
                        for rel in children {
                            if out.is_full() {
                                break;
                            }
                            if let Some(d) = lookup.dirs_by_rel_path.get(rel) {
                                push_structural_edge(
                                    out,
                                    filter,
                                    format!("edge:cdir:{}", d.node_id),
                                    proj_nid.clone(),
                                    d.node_id.clone(),
                                    "contains_directory",
                                    d.file_id.map(|id| id.to_string()),
                                );
                            }
                        }
                    }
                }
                if filter.allows("contains_file", None) {
                    let mut stmt = conn.prepare_cached(
                        "SELECT file_id FROM files WHERE parent_dir = '' AND entry_type = 'file' ORDER BY relative_path ASC",
                    )?;
                    let mut rows = stmt.query([])?;
                    while let Some(r) = rows.next()? {
                        if out.is_full() {
                            break;
                        }
                        let fid: i64 = r.get(0)?;
                        push_structural_edge(
                            out,
                            filter,
                            format!("edge:cfile:{fid}"),
                            proj_nid.clone(),
                            make_file_node_id(fid),
                            "contains_file",
                            Some(fid.to_string()),
                        );
                    }
                }
            }
        }
        ParsedNodeId::Directory(nid) => {
            let Some(dir) = lookup.dirs_by_node_id.get(nid) else {
                return Ok(());
            };
            if want_in && filter.allows("contains_directory", None) {
                if let Some(parent_nid) =
                    parent_container_node_id(&instance.project_id, lookup, &dir.parent_dir)
                {
                    push_structural_edge(
                        out,
                        filter,
                        format!("edge:cdir:{}", dir.node_id),
                        parent_nid,
                        dir.node_id.clone(),
                        "contains_directory",
                        dir.file_id.map(|id| id.to_string()),
                    );
                }
            }
            if want_out {
                if filter.allows("contains_directory", None) {
                    if let Some(children) = lookup.child_dirs_by_parent.get(&dir.relative_path) {
                        for rel in children {
                            if out.is_full() {
                                break;
                            }
                            if let Some(child_dir) = lookup.dirs_by_rel_path.get(rel) {
                                push_structural_edge(
                                    out,
                                    filter,
                                    format!("edge:cdir:{}", child_dir.node_id),
                                    dir.node_id.clone(),
                                    child_dir.node_id.clone(),
                                    "contains_directory",
                                    child_dir.file_id.map(|id| id.to_string()),
                                );
                            }
                        }
                    }
                }
                if filter.allows("contains_file", None) {
                    let mut stmt = conn.prepare_cached(
                        "SELECT file_id FROM files WHERE parent_dir = ?1 AND entry_type = 'file' ORDER BY relative_path ASC",
                    )?;
                    let mut rows = stmt.query(params![dir.relative_path])?;
                    while let Some(r) = rows.next()? {
                        if out.is_full() {
                            break;
                        }
                        let fid: i64 = r.get(0)?;
                        push_structural_edge(
                            out,
                            filter,
                            format!("edge:cfile:{fid}"),
                            dir.node_id.clone(),
                            make_file_node_id(fid),
                            "contains_file",
                            Some(fid.to_string()),
                        );
                    }
                }
            }
        }
        ParsedNodeId::File(fid) => {
            let file_meta: Option<(String, String)> = {
                let mut stmt = conn.prepare_cached(
                    "SELECT parent_dir, relative_path FROM files WHERE file_id = ?1 AND entry_type = 'file'",
                )?;
                stmt.query_row(params![fid], |r| Ok((r.get(0)?, r.get(1)?)))
                    .optional()?
            };
            let Some((parent_dir, _)) = file_meta else {
                return Ok(());
            };
            let file_nid = make_file_node_id(fid);

            if want_in {
                if filter.allows("contains_file", None) {
                    if let Some(parent_nid) =
                        parent_container_node_id(&instance.project_id, lookup, &parent_dir)
                    {
                        push_structural_edge(
                            out,
                            filter,
                            format!("edge:cfile:{fid}"),
                            parent_nid,
                            file_nid.clone(),
                            "contains_file",
                            Some(fid.to_string()),
                        );
                    }
                }
                if filter.allows("imports_module", None) || filter.allows("reexports_module", None)
                {
                    let mut stmt = conn.prepare_cached(
                        "SELECT dependency_id, importer_file_id, source_specifier, dependency_kind,
                                resolution_status, is_type_only, imported_name, local_name,
                                source_export_name, start_line
                         FROM module_dependencies
                         WHERE target_file_id = ?1
                           AND resolution_status = 'resolved_internal'
                         ORDER BY importer_file_id ASC, start_offset ASC",
                    )?;
                    let mut rows = stmt.query(params![fid])?;
                    while let Some(r) = rows.next()? {
                        if out.is_full() {
                            break;
                        }
                        let dep_id: String = r.get(0)?;
                        let importer_fid: i64 = r.get(1)?;
                        let specifier: String = r.get(2)?;
                        let dep_kind: String = r.get(3)?;
                        let res_status: String = r.get(4)?;
                        let is_type_only: bool = r.get::<_, i64>(5)? != 0;
                        let imported_name: Option<String> = r.get(6)?;
                        let local_name: Option<String> = r.get(7)?;
                        let source_export_name: Option<String> = r.get(8)?;
                        let start_line: u32 = r.get::<_, i64>(9)?.max(0) as u32;
                        let is_reexp = dep_kind == "re_export_named" || dep_kind == "re_export_all";
                        let edge_type = if is_reexp {
                            "reexports_module"
                        } else {
                            "imports_module"
                        };
                        if filter.allows(edge_type, Some(is_type_only)) {
                            let prefix = if is_reexp { "edge:reexp:" } else { "edge:imp:" };
                            out.push(GraphEdge {
                                edge_id: format!("{prefix}{dep_id}"),
                                from_node_id: make_file_node_id(importer_fid),
                                to_node_id: Some(file_nid.clone()),
                                edge_type: edge_type.to_string(),
                                source_record_id: Some(dep_id),
                                source_specifier: Some(specifier),
                                dependency_kind: Some(dep_kind),
                                resolution_status: Some(res_status),
                                is_type_only: Some(is_type_only),
                                imported_name,
                                local_name,
                                source_export_name,
                                start_line: Some(start_line),
                                resolved_package_name: None,
                                diagnostic: None,
                                evidence_provenance: None,
                            });
                        }
                    }
                }
            }

            if want_out {
                if filter.allows("declares_symbol", None) {
                    let mut stmt = conn.prepare_cached(
                        "SELECT symbol_id FROM symbols WHERE file_id = ?1 ORDER BY start_offset ASC",
                    )?;
                    let mut rows = stmt.query(params![fid])?;
                    while let Some(r) = rows.next()? {
                        if out.is_full() {
                            break;
                        }
                        let sid: String = r.get(0)?;
                        push_structural_edge(
                            out,
                            filter,
                            format!("edge:dsym:{sid}"),
                            file_nid.clone(),
                            make_symbol_node_id(&sid),
                            "declares_symbol",
                            Some(sid),
                        );
                    }
                }

                if filter.allows("imports_module", None)
                    || filter.allows("reexports_module", None)
                    || filter.allows("depends_on_package", None)
                    || filter.include_unresolved
                {
                    let mut stmt = conn.prepare_cached(
                        "SELECT dependency_id, target_file_id, source_specifier, dependency_kind,
                                resolution_status, is_type_only, imported_name, local_name,
                                source_export_name, start_line, resolved_package_name, diagnostic
                         FROM module_dependencies
                         WHERE importer_file_id = ?1
                         ORDER BY start_offset ASC, dependency_id ASC",
                    )?;
                    let mut rows = stmt.query(params![fid])?;
                    while let Some(r) = rows.next()? {
                        if out.is_full() {
                            break;
                        }
                        let dep_id: String = r.get(0)?;
                        let target_fid: Option<i64> = r.get(1)?;
                        let specifier: String = r.get(2)?;
                        let dep_kind: String = r.get(3)?;
                        let res_status: String = r.get(4)?;
                        let is_type_only: bool = r.get::<_, i64>(5)? != 0;
                        let imported_name: Option<String> = r.get(6)?;
                        let local_name: Option<String> = r.get(7)?;
                        let source_export_name: Option<String> = r.get(8)?;
                        let start_line: u32 = r.get::<_, i64>(9)?.max(0) as u32;
                        let pkg_name: Option<String> = r.get(10)?;
                        let diagnostic: Option<String> = r.get(11)?;

                        if res_status == "resolved_internal" {
                            if let Some(tfid) = target_fid {
                                let is_reexp =
                                    dep_kind == "re_export_named" || dep_kind == "re_export_all";
                                let edge_type = if is_reexp {
                                    "reexports_module"
                                } else {
                                    "imports_module"
                                };
                                if filter.allows(edge_type, Some(is_type_only)) {
                                    let prefix = if is_reexp { "edge:reexp:" } else { "edge:imp:" };
                                    out.push(GraphEdge {
                                        edge_id: format!("{prefix}{dep_id}"),
                                        from_node_id: file_nid.clone(),
                                        to_node_id: Some(make_file_node_id(tfid)),
                                        edge_type: edge_type.to_string(),
                                        source_record_id: Some(dep_id),
                                        source_specifier: Some(specifier),
                                        dependency_kind: Some(dep_kind),
                                        resolution_status: Some(res_status),
                                        is_type_only: Some(is_type_only),
                                        imported_name,
                                        local_name,
                                        source_export_name,
                                        start_line: Some(start_line),
                                        resolved_package_name: None,
                                        diagnostic,
                                        evidence_provenance: None,
                                    });
                                }
                            }
                        } else if res_status == "resolved_external" {
                            if let Some(pkg) = pkg_name {
                                if filter.allows("depends_on_package", Some(is_type_only)) {
                                    let pkg_nid = make_package_node_id(&instance.project_id, &pkg);
                                    out.push(GraphEdge {
                                        edge_id: format!("edge:pkg:{dep_id}"),
                                        from_node_id: file_nid.clone(),
                                        to_node_id: Some(pkg_nid),
                                        edge_type: "depends_on_package".to_string(),
                                        source_record_id: Some(dep_id),
                                        source_specifier: Some(specifier),
                                        dependency_kind: Some(dep_kind),
                                        resolution_status: Some(res_status),
                                        is_type_only: Some(is_type_only),
                                        imported_name,
                                        local_name,
                                        source_export_name,
                                        start_line: Some(start_line),
                                        resolved_package_name: Some(pkg),
                                        diagnostic,
                                        evidence_provenance: None,
                                    });
                                }
                            }
                        } else if filter.allows("unresolved_dependency", Some(is_type_only)) {
                            out.push(GraphEdge {
                                edge_id: format!("edge:unres:{dep_id}"),
                                from_node_id: file_nid.clone(),
                                to_node_id: None,
                                edge_type: "unresolved_dependency".to_string(),
                                source_record_id: Some(dep_id),
                                source_specifier: Some(specifier),
                                dependency_kind: Some(dep_kind),
                                resolution_status: Some(res_status),
                                is_type_only: Some(is_type_only),
                                imported_name,
                                local_name,
                                source_export_name,
                                start_line: Some(start_line),
                                resolved_package_name: pkg_name,
                                diagnostic,
                                evidence_provenance: None,
                            });
                        }
                    }
                }

                if filter.allows("imports_symbol", None) {
                    let mut stmt = conn.prepare_cached(
                        "SELECT d.dependency_id, d.source_specifier, d.dependency_kind,
                                d.resolution_status, d.is_type_only, d.imported_name,
                                d.local_name, d.source_export_name, d.start_line,
                                e.local_symbol_id
                         FROM module_dependencies d
                         JOIN module_exports e
                           ON e.file_id = d.target_file_id
                          AND e.exported_name = COALESCE(d.source_export_name, d.imported_name)
                         JOIN symbols s
                           ON s.symbol_id = e.local_symbol_id
                         WHERE d.importer_file_id = ?1
                           AND d.resolution_status = 'resolved_internal'
                           AND d.target_file_id IS NOT NULL
                           AND COALESCE(d.source_export_name, d.imported_name) IS NOT NULL
                           AND COALESCE(d.source_export_name, d.imported_name) != '*'
                           AND (SELECT COUNT(*) FROM module_exports e2
                                WHERE e2.file_id = d.target_file_id
                                  AND e2.exported_name = COALESCE(d.source_export_name, d.imported_name)) = 1
                         ORDER BY d.start_offset ASC, d.dependency_id ASC",
                    )?;
                    let mut rows = stmt.query(params![fid])?;
                    while let Some(r) = rows.next()? {
                        if out.is_full() {
                            break;
                        }
                        let dep_id: String = r.get(0)?;
                        let specifier: String = r.get(1)?;
                        let dep_kind: String = r.get(2)?;
                        let res_status: String = r.get(3)?;
                        let is_type_only: bool = r.get::<_, i64>(4)? != 0;
                        let imported_name: Option<String> = r.get(5)?;
                        let local_name: Option<String> = r.get(6)?;
                        let source_export_name: Option<String> = r.get(7)?;
                        let start_line: u32 = r.get::<_, i64>(8)?.max(0) as u32;
                        let local_sym_id: String = r.get(9)?;
                        if filter.allows("imports_symbol", Some(is_type_only)) {
                            out.push(GraphEdge {
                                edge_id: format!("edge:isym:{dep_id}"),
                                from_node_id: file_nid.clone(),
                                to_node_id: Some(make_symbol_node_id(&local_sym_id)),
                                edge_type: "imports_symbol".to_string(),
                                source_record_id: Some(dep_id),
                                source_specifier: Some(specifier),
                                dependency_kind: Some(dep_kind),
                                resolution_status: Some(res_status),
                                is_type_only: Some(is_type_only),
                                imported_name,
                                local_name,
                                source_export_name,
                                start_line: Some(start_line),
                                resolved_package_name: None,
                                diagnostic: None,
                                evidence_provenance: None,
                            });
                        }
                    }
                    collect_reference_resolved_import_symbol_edges(
                        conn,
                        Some(fid),
                        None,
                        filter,
                        out,
                    )?;
                }
            }
        }
        ParsedNodeId::Symbol(sid) => {
            let sym_meta: Option<(i64, Option<String>)> = {
                let mut stmt = conn.prepare_cached(
                    "SELECT file_id, parent_symbol_id FROM symbols WHERE symbol_id = ?1",
                )?;
                stmt.query_row(params![sid], |r| Ok((r.get(0)?, r.get(1)?)))
                    .optional()?
            };
            let Some((owner_fid, parent_sym_id)) = sym_meta else {
                return Ok(());
            };
            let sym_nid = make_symbol_node_id(sid);

            if want_in {
                if filter.allows("declares_symbol", None) {
                    push_structural_edge(
                        out,
                        filter,
                        format!("edge:dsym:{sid}"),
                        make_file_node_id(owner_fid),
                        sym_nid.clone(),
                        "declares_symbol",
                        Some(sid.to_string()),
                    );
                }
                if filter.allows("contains_symbol", None) {
                    if let Some(pid) = parent_sym_id {
                        push_structural_edge(
                            out,
                            filter,
                            format!("edge:csym:{sid}"),
                            make_symbol_node_id(&pid),
                            sym_nid.clone(),
                            "contains_symbol",
                            Some(sid.to_string()),
                        );
                    }
                }
                if filter.allows("imports_symbol", None) {
                    let mut stmt = conn.prepare_cached(
                        "SELECT d.dependency_id, d.importer_file_id, d.source_specifier,
                                d.dependency_kind, d.resolution_status, d.is_type_only,
                                d.imported_name, d.local_name, d.source_export_name, d.start_line
                         FROM module_exports e
                         JOIN module_dependencies d
                           ON d.target_file_id = e.file_id
                          AND d.resolution_status = 'resolved_internal'
                          AND COALESCE(d.source_export_name, d.imported_name) = e.exported_name
                         WHERE e.local_symbol_id = ?1
                           AND COALESCE(d.source_export_name, d.imported_name) IS NOT NULL
                           AND COALESCE(d.source_export_name, d.imported_name) != '*'
                           AND (SELECT COUNT(*) FROM module_exports e2
                                WHERE e2.file_id = e.file_id
                                  AND e2.exported_name = e.exported_name) = 1
                         ORDER BY d.importer_file_id ASC, d.start_offset ASC",
                    )?;
                    let mut rows = stmt.query(params![sid])?;
                    while let Some(r) = rows.next()? {
                        if out.is_full() {
                            break;
                        }
                        let dep_id: String = r.get(0)?;
                        let importer_fid: i64 = r.get(1)?;
                        let specifier: String = r.get(2)?;
                        let dep_kind: String = r.get(3)?;
                        let res_status: String = r.get(4)?;
                        let is_type_only: bool = r.get::<_, i64>(5)? != 0;
                        let imported_name: Option<String> = r.get(6)?;
                        let local_name: Option<String> = r.get(7)?;
                        let source_export_name: Option<String> = r.get(8)?;
                        let start_line: u32 = r.get::<_, i64>(9)?.max(0) as u32;
                        if filter.allows("imports_symbol", Some(is_type_only)) {
                            out.push(GraphEdge {
                                edge_id: format!("edge:isym:{dep_id}"),
                                from_node_id: make_file_node_id(importer_fid),
                                to_node_id: Some(sym_nid.clone()),
                                edge_type: "imports_symbol".to_string(),
                                source_record_id: Some(dep_id),
                                source_specifier: Some(specifier),
                                dependency_kind: Some(dep_kind),
                                resolution_status: Some(res_status),
                                is_type_only: Some(is_type_only),
                                imported_name,
                                local_name,
                                source_export_name,
                                start_line: Some(start_line),
                                resolved_package_name: None,
                                diagnostic: None,
                                evidence_provenance: None,
                            });
                        }
                    }
                    collect_reference_resolved_import_symbol_edges(
                        conn,
                        None,
                        Some(sid),
                        filter,
                        out,
                    )?;
                }
            }

            if want_out && filter.allows("contains_symbol", None) {
                let mut stmt = conn.prepare_cached(
                    "SELECT symbol_id FROM symbols WHERE parent_symbol_id = ?1 ORDER BY start_offset ASC",
                )?;
                let mut rows = stmt.query(params![sid])?;
                while let Some(r) = rows.next()? {
                    if out.is_full() {
                        break;
                    }
                    let child_sid: String = r.get(0)?;
                    push_structural_edge(
                        out,
                        filter,
                        format!("edge:csym:{child_sid}"),
                        sym_nid.clone(),
                        make_symbol_node_id(&child_sid),
                        "contains_symbol",
                        Some(child_sid),
                    );
                }
            }

            collect_symbol_reference_edges(instance, conn, sid, want_out, want_in, filter, out)?;
        }
        ParsedNodeId::ExternalPackage(nid) => {
            let Some(pkg_name) = lookup.pkg_by_node_id.get(nid) else {
                return Ok(());
            };
            if want_in && filter.allows("depends_on_package", None) {
                let mut stmt = conn.prepare_cached(
                    "SELECT dependency_id, importer_file_id, source_specifier, dependency_kind,
                            resolution_status, is_type_only, imported_name, local_name,
                            source_export_name, start_line
                     FROM module_dependencies
                     WHERE resolved_package_name = ?1
                       AND resolution_status = 'resolved_external'
                     ORDER BY importer_file_id ASC, start_offset ASC",
                )?;
                let mut rows = stmt.query(params![pkg_name])?;
                while let Some(r) = rows.next()? {
                    if out.is_full() {
                        break;
                    }
                    let dep_id: String = r.get(0)?;
                    let importer_fid: i64 = r.get(1)?;
                    let specifier: String = r.get(2)?;
                    let dep_kind: String = r.get(3)?;
                    let res_status: String = r.get(4)?;
                    let is_type_only: bool = r.get::<_, i64>(5)? != 0;
                    let imported_name: Option<String> = r.get(6)?;
                    let local_name: Option<String> = r.get(7)?;
                    let source_export_name: Option<String> = r.get(8)?;
                    let start_line: u32 = r.get::<_, i64>(9)?.max(0) as u32;
                    if filter.allows("depends_on_package", Some(is_type_only)) {
                        out.push(GraphEdge {
                            edge_id: format!("edge:pkg:{dep_id}"),
                            from_node_id: make_file_node_id(importer_fid),
                            to_node_id: Some(nid.to_string()),
                            edge_type: "depends_on_package".to_string(),
                            source_record_id: Some(dep_id),
                            source_specifier: Some(specifier),
                            dependency_kind: Some(dep_kind),
                            resolution_status: Some(res_status),
                            is_type_only: Some(is_type_only),
                            imported_name,
                            local_name,
                            source_export_name,
                            start_line: Some(start_line),
                            resolved_package_name: Some(pkg_name.clone()),
                            diagnostic: None,
                            evidence_provenance: None,
                        });
                    }
                }
            }
        }
    }

    Ok(())
}

// ── Public Query APIs ─────────────────────────────────────────────────────────

pub fn get_graph_edges_page_internal(
    instance: &ProjectStorageInstance,
    node_id: &str,
    options: Option<GraphEdgeQueryOptions>,
) -> Result<GraphEdgePageResult, StorageError> {
    let _op = instance.begin_op()?;
    let opts = options.unwrap_or_default();
    let direction = normalize_direction(opts.direction.as_deref())?;
    let limit = opts
        .limit
        .unwrap_or(DEFAULT_GRAPH_PAGE_LIMIT)
        .clamp(1, HARD_GRAPH_PAGE_LIMIT);
    let offset = opts.offset.unwrap_or(0);
    let filter = EdgeFilter::from_opts(&opts);

    let mut lease = instance.readers.acquire()?;
    let tx = lease.begin_read_tx()?;
    let conn: &Connection = &tx;

    let only_reference_edges = filter.allowed_types.as_ref().is_some_and(|types| {
        !types.is_empty()
            && types
                .iter()
                .all(|edge_type| SYMBOL_REFERENCE_EDGE_TYPES.contains(&edge_type.as_str()))
    });

    if only_reference_edges {
        if let ParsedNodeId::Symbol(symbol_id) = parse_node_id(node_id)? {
            let Some(kind_predicate) = symbol_reference_kind_predicate(&filter) else {
                return Ok(GraphEdgePageResult {
                    edges: Vec::new(),
                    offset,
                    limit,
                    has_more: false,
                });
            };
            let direction_predicate = match direction {
                "outgoing" => "sr.from_symbol_id = ?2",
                "incoming" => "sr.target_symbol_id = ?2 AND sr.from_symbol_id IS NOT NULL",
                _ => "(sr.from_symbol_id = ?2 OR (sr.target_symbol_id = ?2 AND sr.from_symbol_id IS NOT NULL))",
            };
            let sql = format!(
                "SELECT sr.reference_id, sr.from_symbol_id, sr.from_symbol_name,
                        sr.target_symbol_id, sr.target_symbol_name, sr.ref_kind, sr.line
                 FROM symbol_references sr
                 INNER JOIN reference_index_files rif
                    ON rif.file_id = sr.file_id AND rif.index_status = 'indexed'
                 WHERE sr.project_id = ?1
                   AND {direction_predicate}
                   AND sr.resolution_status = 'resolved'
                   AND sr.target_symbol_id IS NOT NULL
                   AND sr.from_symbol_id IS NOT NULL
                   AND {kind_predicate}
                 ORDER BY sr.line ASC, sr.start_offset ASC, sr.reference_id ASC
                 LIMIT ?3 OFFSET ?4"
            );
            let values = [
                Value::Text(instance.project_id.clone()),
                Value::Text(symbol_id.to_string()),
                Value::Integer(i64::from(limit) + 1),
                Value::Integer(i64::from(offset)),
            ];
            let mut stmt = conn.prepare(&sql)?;
            let mut rows = stmt.query(params_from_iter(values.iter()))?;
            let mut collector = EdgeCollector::new(0, limit as usize + 1);
            while let Some(row) = rows.next()? {
                push_symbol_reference_edge(
                    &mut collector,
                    &filter,
                    row.get(0)?,
                    row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    row.get(2)?,
                    row.get::<_, Option<String>>(3)?.unwrap_or_default(),
                    row.get(4)?,
                    row.get(5)?,
                    row.get::<_, i64>(6)?.max(0) as u32,
                );
            }
            let mut edges = collector.edges;
            let has_more = edges.len() > limit as usize;
            edges.truncate(limit as usize);
            return Ok(GraphEdgePageResult {
                edges,
                offset,
                limit,
                has_more,
            });
        }
    }

    let lookup = get_or_refresh_lookup_cache(instance, conn)?;
    let mut collector = EdgeCollector::new(offset as usize, limit as usize + 1);
    collect_node_edges_conn(
        instance,
        conn,
        &lookup,
        node_id,
        direction,
        &filter,
        &mut collector,
    )?;
    let mut edges = collector.edges;
    let has_more = edges.len() > limit as usize;
    edges.truncate(limit as usize);
    Ok(GraphEdgePageResult {
        has_more,
        edges,
        offset,
        limit,
    })
}

pub fn get_graph_edges_internal(
    instance: &ProjectStorageInstance,
    node_id: &str,
    options: Option<GraphEdgeQueryOptions>,
) -> Result<Vec<GraphEdge>, StorageError> {
    Ok(get_graph_edges_page_internal(instance, node_id, options)?.edges)
}

pub fn get_graph_neighborhood_internal(
    instance: &ProjectStorageInstance,
    options: GraphNeighborhoodOptions,
) -> Result<GraphNeighborhoodResult, StorageError> {
    let _op = instance.begin_op()?;
    let started = Instant::now();
    let depth = options
        .depth
        .unwrap_or(DEFAULT_GRAPH_DEPTH)
        .clamp(0, HARD_MAX_GRAPH_DEPTH);
    let max_nodes = options
        .max_nodes
        .unwrap_or(DEFAULT_GRAPH_MAX_NODES)
        .clamp(1, HARD_MAX_GRAPH_NODES) as usize;
    let max_edges = options
        .max_edges
        .unwrap_or(DEFAULT_GRAPH_MAX_EDGES)
        .clamp(1, HARD_MAX_GRAPH_EDGES) as usize;
    let direction = normalize_direction(options.direction.as_deref())?;

    let edge_filter = EdgeFilter::from_opts(&GraphEdgeQueryOptions {
        direction: Some(direction.to_string()),
        edge_types: options.edge_types.clone(),
        include_type_only: options.include_type_only,
        include_unresolved: Some(false),
        limit: None,
        offset: None,
    });
    let allowed_node_types: Option<HashSet<String>> = options.node_types.as_ref().and_then(|v| {
        if v.is_empty() {
            None
        } else {
            Some(v.iter().map(|s| s.trim().to_string()).collect())
        }
    });

    let mut lease = instance.readers.acquire()?;
    let tx = lease.begin_read_tx()?;
    let conn: &Connection = &tx;
    let lookup = get_or_refresh_lookup_cache(instance, conn)?;

    let Some(root_node) = fetch_node_by_id_conn(instance, conn, &lookup, &options.root_node_id)?
    else {
        return Ok(GraphNeighborhoodResult {
            root_node_id: options.root_node_id,
            depth,
            nodes: Vec::new(),
            edges: Vec::new(),
            truncated: false,
            truncation_reason: None,
            duration_ms: started.elapsed().as_secs_f64() * 1000.0,
        });
    };

    let mut nodes: Vec<GraphNode> = vec![root_node];
    let mut edges: Vec<GraphEdge> = Vec::new();
    let mut visited_nodes: HashSet<String> = HashSet::from([options.root_node_id.clone()]);
    let mut seen_edges: HashSet<String> = HashSet::new();
    let mut queue: VecDeque<(String, u32)> = VecDeque::from([(options.root_node_id.clone(), 0)]);
    let mut truncated = false;
    let mut truncation_reason: Option<String> = None;

    while let Some((current_nid, current_depth)) = queue.pop_front() {
        if current_depth >= depth {
            continue;
        }
        let mut incident = EdgeCollector::new(0, HARD_MAX_GRAPH_EDGES as usize + 1);
        collect_node_edges_conn(
            instance,
            conn,
            &lookup,
            &current_nid,
            direction,
            &edge_filter,
            &mut incident,
        )?;

        for edge in incident.edges {
            let Some(ref target_nid) = edge.to_node_id else {
                continue;
            };
            let neighbor_nid = if edge.from_node_id == current_nid {
                target_nid
            } else {
                &edge.from_node_id
            };

            let neighbor_is_new = !visited_nodes.contains(neighbor_nid);
            let mut allow_neighbor = true;
            let mut hydrated_neighbor: Option<GraphNode> = None;
            if neighbor_is_new {
                hydrated_neighbor = fetch_node_by_id_conn(instance, conn, &lookup, neighbor_nid)?;
                match &hydrated_neighbor {
                    None => allow_neighbor = false,
                    Some(n) => {
                        if let Some(ref nt_set) = allowed_node_types {
                            if !nt_set.contains(&n.node_type) {
                                allow_neighbor = false;
                            }
                        }
                    }
                }
            }

            if !allow_neighbor {
                continue;
            }

            if neighbor_is_new && visited_nodes.len() >= max_nodes {
                truncated = true;
                truncation_reason = Some(format!("max_nodes limit ({max_nodes}) reached"));
                break;
            }
            if !seen_edges.contains(&edge.edge_id) {
                if edges.len() >= max_edges {
                    truncated = true;
                    truncation_reason = Some(format!("max_edges limit ({max_edges}) reached"));
                    break;
                }
                seen_edges.insert(edge.edge_id.clone());
                edges.push(edge.clone());
            }

            if let Some(node) = hydrated_neighbor {
                visited_nodes.insert(neighbor_nid.to_string());
                nodes.push(node);
                if current_depth + 1 < depth {
                    queue.push_back((neighbor_nid.to_string(), current_depth + 1));
                }
            }
        }
        if truncated {
            break;
        }
    }

    Ok(GraphNeighborhoodResult {
        root_node_id: options.root_node_id,
        depth,
        nodes,
        edges,
        truncated,
        truncation_reason,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

pub fn find_graph_path_internal(
    instance: &ProjectStorageInstance,
    options: GraphPathOptions,
) -> Result<GraphPathResult, StorageError> {
    let _op = instance.begin_op()?;
    let started = Instant::now();
    let max_depth = options
        .max_depth
        .unwrap_or(HARD_MAX_GRAPH_DEPTH)
        .clamp(0, HARD_MAX_GRAPH_DEPTH);
    let max_visited = options
        .max_visited_nodes
        .unwrap_or(HARD_MAX_GRAPH_NODES)
        .clamp(1, HARD_MAX_GRAPH_NODES) as usize;
    let direction = match options.direction.as_deref() {
        None | Some("") | Some("outgoing") => "outgoing",
        Some("both") => "both",
        Some(other) => {
            return Err(StorageError::InvalidArgument(format!(
                "Unsupported path direction '{other}'; expected outgoing|both"
            )))
        }
    };

    let edge_filter = EdgeFilter::from_opts(&GraphEdgeQueryOptions {
        direction: Some(direction.to_string()),
        edge_types: options.edge_types,
        include_type_only: Some(true),
        include_unresolved: Some(false),
        limit: None,
        offset: None,
    });

    let mut lease = instance.readers.acquire()?;
    let tx = lease.begin_read_tx()?;
    let conn: &Connection = &tx;
    let lookup = get_or_refresh_lookup_cache(instance, conn)?;

    let Some(start_node) = fetch_node_by_id_conn(instance, conn, &lookup, &options.from_node_id)?
    else {
        return Ok(GraphPathResult {
            found: false,
            from_node_id: options.from_node_id,
            to_node_id: options.to_node_id,
            hop_count: 0,
            nodes: Vec::new(),
            edges: Vec::new(),
            visited_count: 0,
            truncated: false,
            duration_ms: started.elapsed().as_secs_f64() * 1000.0,
        });
    };

    if options.from_node_id == options.to_node_id {
        return Ok(GraphPathResult {
            found: true,
            from_node_id: options.from_node_id,
            to_node_id: options.to_node_id,
            hop_count: 0,
            nodes: vec![start_node],
            edges: Vec::new(),
            visited_count: 1,
            truncated: false,
            duration_ms: started.elapsed().as_secs_f64() * 1000.0,
        });
    }

    if fetch_node_by_id_conn(instance, conn, &lookup, &options.to_node_id)?.is_none() {
        return Ok(GraphPathResult {
            found: false,
            from_node_id: options.from_node_id,
            to_node_id: options.to_node_id,
            hop_count: 0,
            nodes: Vec::new(),
            edges: Vec::new(),
            visited_count: 1,
            truncated: false,
            duration_ms: started.elapsed().as_secs_f64() * 1000.0,
        });
    }

    let mut visited: HashSet<String> = HashSet::from([options.from_node_id.clone()]);
    let mut parent: HashMap<String, (String, GraphEdge)> = HashMap::new();
    let mut queue: VecDeque<(String, u32)> = VecDeque::from([(options.from_node_id.clone(), 0)]);
    let mut found = false;
    let mut truncated = false;

    'bfs: while let Some((curr_nid, depth)) = queue.pop_front() {
        if depth >= max_depth {
            continue;
        }
        let mut incident = EdgeCollector::new(0, HARD_MAX_GRAPH_EDGES as usize + 1);
        collect_node_edges_conn(
            instance,
            conn,
            &lookup,
            &curr_nid,
            direction,
            &edge_filter,
            &mut incident,
        )?;
        for edge in incident.edges {
            let Some(ref target_nid) = edge.to_node_id else {
                continue;
            };
            let next_nid = if edge.from_node_id == curr_nid {
                target_nid.clone()
            } else {
                edge.from_node_id.clone()
            };
            if visited.contains(&next_nid) {
                continue;
            }
            if visited.len() >= max_visited {
                truncated = true;
                break 'bfs;
            }
            visited.insert(next_nid.clone());
            parent.insert(next_nid.clone(), (curr_nid.clone(), edge));
            if next_nid == options.to_node_id {
                found = true;
                break 'bfs;
            }
            if depth + 1 < max_depth {
                queue.push_back((next_nid, depth + 1));
            }
        }
    }

    if !found {
        return Ok(GraphPathResult {
            found: false,
            from_node_id: options.from_node_id,
            to_node_id: options.to_node_id,
            hop_count: 0,
            nodes: Vec::new(),
            edges: Vec::new(),
            visited_count: visited.len() as u32,
            truncated,
            duration_ms: started.elapsed().as_secs_f64() * 1000.0,
        });
    }

    let mut rev_node_ids = vec![options.to_node_id.clone()];
    let mut rev_edges = Vec::new();
    let mut cursor = options.to_node_id.clone();
    while cursor != options.from_node_id {
        if let Some((prev, edge)) = parent.get(&cursor) {
            rev_edges.push(edge.clone());
            rev_node_ids.push(prev.clone());
            cursor = prev.clone();
        } else {
            break;
        }
    }
    rev_node_ids.reverse();
    rev_edges.reverse();

    let mut nodes = Vec::with_capacity(rev_node_ids.len());
    for nid in &rev_node_ids {
        if let Some(node) = fetch_node_by_id_conn(instance, conn, &lookup, nid)? {
            nodes.push(node);
        }
    }

    Ok(GraphPathResult {
        found: true,
        from_node_id: options.from_node_id,
        to_node_id: options.to_node_id,
        hop_count: rev_edges.len() as u32,
        nodes,
        edges: rev_edges,
        visited_count: visited.len() as u32,
        truncated: false,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

pub fn get_graph_stats_internal(
    instance: &ProjectStorageInstance,
) -> Result<GraphStatsResult, StorageError> {
    let _op = instance.begin_op()?;
    let started = Instant::now();
    let mut lease = instance.readers.acquire()?;
    let tx = lease.begin_read_tx()?;
    let conn: &Connection = &tx;
    let lookup = get_or_refresh_lookup_cache(instance, conn)?;

    let directory_node_count = lookup.dirs_by_rel_path.len() as i64;
    let external_package_node_count = lookup.all_packages.len() as i64;
    let project_node_count: i64 = 1;

    let file_node_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM files WHERE entry_type = 'file'",
        [],
        |r| r.get(0),
    )?;
    let symbol_node_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM symbols", [], |r| r.get(0))?;
    let contains_symbol_edge_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM symbols WHERE parent_symbol_id IS NOT NULL",
        [],
        |r| r.get(0),
    )?;
    let imports_module_edge_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM module_dependencies
         WHERE resolution_status = 'resolved_internal'
           AND target_file_id IS NOT NULL
           AND dependency_kind NOT IN ('re_export_named', 're_export_all')",
        [],
        |r| r.get(0),
    )?;
    let reexports_module_edge_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM module_dependencies
         WHERE resolution_status = 'resolved_internal'
           AND target_file_id IS NOT NULL
           AND dependency_kind IN ('re_export_named', 're_export_all')",
        [],
        |r| r.get(0),
    )?;
    let depends_on_package_edge_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM module_dependencies
         WHERE resolution_status = 'resolved_external'
           AND resolved_package_name IS NOT NULL
           AND resolved_package_name != ''",
        [],
        |r| r.get(0),
    )?;
    let unresolved_dependency_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM module_dependencies
         WHERE resolution_status NOT IN ('resolved_internal', 'resolved_external')",
        [],
        |r| r.get(0),
    )?;
    let (direct_imports_symbol_edge_count, reference_imports_symbol_edge_count): (i64, i64) = conn
        .query_row(
            "WITH unique_exports AS MATERIALIZED (
               SELECT file_id, exported_name, MIN(local_symbol_id) AS local_symbol_id
               FROM module_exports
               WHERE local_symbol_id IS NOT NULL
               GROUP BY file_id, exported_name
               HAVING COUNT(*) = 1
             ),
             direct_imports AS MATERIALIZED (
               SELECT d.importer_file_id, ue.local_symbol_id
               FROM module_dependencies d
               JOIN unique_exports ue
                 ON ue.file_id = d.target_file_id
                AND ue.exported_name = COALESCE(d.source_export_name, d.imported_name)
               JOIN symbols s ON s.symbol_id = ue.local_symbol_id
               WHERE d.resolution_status = 'resolved_internal'
                 AND d.target_file_id IS NOT NULL
                 AND COALESCE(d.source_export_name, d.imported_name) IS NOT NULL
                 AND COALESCE(d.source_export_name, d.imported_name) != '*'
             ),
             reference_imports AS (
               SELECT DISTINCT sr.file_id, sr.target_symbol_id
               FROM symbol_references sr
               INNER JOIN reference_index_files rif
                  ON rif.file_id = sr.file_id AND rif.index_status = 'indexed'
               WHERE sr.project_id = ?1
                 AND sr.resolution_status = 'resolved'
                 AND sr.target_symbol_id IS NOT NULL
                 AND sr.resolution_reason IN ('resolved_import', 'resolved_import_overload')
               EXCEPT
               SELECT DISTINCT importer_file_id, local_symbol_id FROM direct_imports
             )
             SELECT (SELECT COUNT(*) FROM direct_imports),
                    (SELECT COUNT(*) FROM reference_imports)",
            params![instance.project_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
    let imports_symbol_edge_count =
        direct_imports_symbol_edge_count + reference_imports_symbol_edge_count;
    let symbol_reference_edge_count: i64 = conn.query_row(
        "SELECT COUNT(*)
         FROM symbol_references sr
         INNER JOIN reference_index_files rif
            ON rif.file_id = sr.file_id AND rif.index_status = 'indexed'
         WHERE sr.project_id = ?1
           AND sr.resolution_status = 'resolved'
           AND sr.from_symbol_id IS NOT NULL
           AND sr.target_symbol_id IS NOT NULL",
        params![instance.project_id],
        |r| r.get(0),
    )?;
    let tracked_file_state_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM project_graph_file_state", [], |r| {
            r.get(0)
        })?;

    let contains_directory_edge_count = directory_node_count;
    let contains_file_edge_count = file_node_count;
    let declares_symbol_edge_count = symbol_node_count;

    let total_node_count = project_node_count
        + directory_node_count
        + file_node_count
        + symbol_node_count
        + external_package_node_count;
    let total_edge_count = contains_directory_edge_count
        + contains_file_edge_count
        + declares_symbol_edge_count
        + contains_symbol_edge_count
        + imports_module_edge_count
        + reexports_module_edge_count
        + depends_on_package_edge_count
        + imports_symbol_edge_count
        + symbol_reference_edge_count;

    Ok(GraphStatsResult {
        project_id: instance.project_id.clone(),
        project_node_count,
        directory_node_count,
        file_node_count,
        symbol_node_count,
        external_package_node_count,
        total_node_count,
        contains_directory_edge_count,
        contains_file_edge_count,
        declares_symbol_edge_count,
        contains_symbol_edge_count,
        imports_module_edge_count,
        reexports_module_edge_count,
        depends_on_package_edge_count,
        imports_symbol_edge_count,
        symbol_reference_edge_count,
        unresolved_dependency_count,
        total_edge_count,
        tracked_file_state_count,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

pub fn list_isolated_files_internal(
    instance: &ProjectStorageInstance,
    options: Option<GraphQueryFilterOptions>,
) -> Result<Vec<GraphNode>, StorageError> {
    let _op = instance.begin_op()?;
    let opts = options.unwrap_or_default();
    let limit = opts
        .limit
        .unwrap_or(DEFAULT_GRAPH_PAGE_LIMIT)
        .clamp(1, HARD_GRAPH_PAGE_LIMIT) as i64;
    let offset = opts.offset.unwrap_or(0) as i64;

    let mut lease = instance.readers.acquire()?;
    let tx = lease.begin_read_tx()?;
    let conn: &Connection = &tx;
    let mut stmt = conn.prepare_cached(
        "SELECT f.file_id, f.relative_path, f.file_name, f.parent_dir,
                c.language, c.file_role, c.is_test
         FROM files f
         LEFT JOIN file_classifications c ON c.file_id = f.file_id
         WHERE f.entry_type = 'file'
           AND NOT EXISTS (
               SELECT 1 FROM module_dependencies d WHERE d.importer_file_id = f.file_id
           )
           AND NOT EXISTS (
               SELECT 1 FROM module_dependencies d WHERE d.target_file_id = f.file_id
           )
         ORDER BY f.relative_path ASC
         LIMIT ?1 OFFSET ?2",
    )?;
    let mut rows = stmt.query(params![limit, offset])?;
    let mut out = Vec::new();
    while let Some(r) = rows.next()? {
        let fid: i64 = r.get(0)?;
        let is_test: Option<i64> = r.get(6)?;
        out.push(GraphNode {
            node_id: make_file_node_id(fid),
            node_type: "file".to_string(),
            entity_type: "file".to_string(),
            entity_id: fid.to_string(),
            label: r.get(2)?,
            file_id: Some(fid),
            relative_path: Some(r.get(1)?),
            parent_dir: Some(r.get(3)?),
            language: r.get(4)?,
            file_role: r.get(5)?,
            symbol_kind: None,
            semantic_role: None,
            is_exported: None,
            is_test: is_test.map(|v| v != 0),
            package_name: None,
        });
    }
    Ok(out)
}

pub fn list_high_degree_nodes_internal(
    instance: &ProjectStorageInstance,
    options: Option<GraphQueryFilterOptions>,
) -> Result<Vec<GraphNodeDegreeRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let opts = options.unwrap_or_default();
    let limit = opts.limit.unwrap_or(50).clamp(1, HARD_GRAPH_PAGE_LIMIT) as usize;
    let node_type_filter: Option<HashSet<String>> = opts.node_types.as_ref().and_then(|v| {
        if v.is_empty() {
            None
        } else {
            Some(v.iter().map(|s| s.trim().to_string()).collect())
        }
    });

    let mut lease = instance.readers.acquire()?;
    let tx = lease.begin_read_tx()?;
    let conn: &Connection = &tx;
    let lookup = get_or_refresh_lookup_cache(instance, conn)?;

    let mut degrees: HashMap<String, (i64, i64)> = HashMap::new(); // (in, out)

    let want = |nt: &str| node_type_filter.as_ref().is_none_or(|set| set.contains(nt));

    // File structural + dependency degrees
    if want("file") {
        // Incoming contains_file (1 per file) + outgoing declares_symbol + outgoing module/package deps + incoming module deps
        let mut stmt_in_dep = conn.prepare_cached(
            "SELECT target_file_id, COUNT(*) FROM module_dependencies
             WHERE resolution_status = 'resolved_internal' AND target_file_id IS NOT NULL
             GROUP BY target_file_id",
        )?;
        let mut rows = stmt_in_dep.query([])?;
        while let Some(r) = rows.next()? {
            let fid: i64 = r.get(0)?;
            let c: i64 = r.get(1)?;
            degrees.entry(make_file_node_id(fid)).or_insert((1, 0)).0 += c;
        }

        let mut stmt_out_dep = conn.prepare_cached(
            "SELECT importer_file_id, COUNT(*) FROM module_dependencies
             WHERE resolution_status IN ('resolved_internal', 'resolved_external')
             GROUP BY importer_file_id",
        )?;
        let mut rows = stmt_out_dep.query([])?;
        while let Some(r) = rows.next()? {
            let fid: i64 = r.get(0)?;
            let c: i64 = r.get(1)?;
            degrees.entry(make_file_node_id(fid)).or_insert((1, 0)).1 += c;
        }

        let mut stmt_syms =
            conn.prepare_cached("SELECT file_id, COUNT(*) FROM symbols GROUP BY file_id")?;
        let mut rows = stmt_syms.query([])?;
        while let Some(r) = rows.next()? {
            let fid: i64 = r.get(0)?;
            let c: i64 = r.get(1)?;
            degrees.entry(make_file_node_id(fid)).or_insert((1, 0)).1 += c;
        }
    }

    if want("external_package") {
        let mut stmt = conn.prepare_cached(
            "SELECT resolved_package_name, COUNT(*) FROM module_dependencies
             WHERE resolution_status = 'resolved_external' AND resolved_package_name IS NOT NULL
             GROUP BY resolved_package_name",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            let pkg: String = r.get(0)?;
            let c: i64 = r.get(1)?;
            if let Some(pkg_nid) = lookup.pkg_node_by_name.get(&pkg) {
                degrees.entry(pkg_nid.clone()).or_insert((0, 0)).0 += c;
            }
        }
    }

    if want("directory") {
        let mut stmt = conn.prepare_cached(
            "SELECT parent_dir, COUNT(*) FROM files WHERE entry_type = 'file' AND parent_dir != '' GROUP BY parent_dir",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            let pd: String = r.get(0)?;
            let c: i64 = r.get(1)?;
            if let Some(d) = lookup.dirs_by_rel_path.get(&pd) {
                degrees.entry(d.node_id.clone()).or_insert((1, 0)).1 += c;
            }
        }
        for d in lookup.dirs_by_rel_path.values() {
            let child_dir_count = lookup
                .child_dirs_by_parent
                .get(&d.relative_path)
                .map_or(0, Vec::len) as i64;
            if child_dir_count > 0 {
                degrees.entry(d.node_id.clone()).or_insert((1, 0)).1 += child_dir_count;
            }
        }
    }

    if want("symbol") {
        let mut stmt = conn.prepare_cached(
            "SELECT parent_symbol_id, COUNT(*) FROM symbols WHERE parent_symbol_id IS NOT NULL GROUP BY parent_symbol_id",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            let sid: String = r.get(0)?;
            let c: i64 = r.get(1)?;
            degrees.entry(make_symbol_node_id(&sid)).or_insert((1, 0)).1 += c;
        }
    }

    if want("project") {
        let top_dirs = lookup.child_dirs_by_parent.get("").map_or(0, Vec::len) as i64;
        let top_files: i64 = conn.query_row(
            "SELECT COUNT(*) FROM files WHERE parent_dir = '' AND entry_type = 'file'",
            [],
            |r| r.get(0),
        )?;
        if top_dirs + top_files > 0 {
            degrees
                .entry(make_project_node_id(&instance.project_id))
                .or_insert((0, 0))
                .1 += top_dirs + top_files;
        }
    }

    let mut ranked: Vec<(String, i64, i64, i64)> = degrees
        .into_iter()
        .map(|(nid, (in_d, out_d))| (nid, in_d, out_d, in_d + out_d))
        .collect();
    ranked.sort_by(|a, b| b.3.cmp(&a.3).then_with(|| a.0.cmp(&b.0)));
    ranked.truncate(limit);

    let mut out = Vec::with_capacity(ranked.len());
    for (nid, in_deg, out_deg, total_deg) in ranked {
        if let Some(node) = fetch_node_by_id_conn(instance, conn, &lookup, &nid)? {
            out.push(GraphNodeDegreeRecord {
                node,
                in_degree: in_deg,
                out_degree: out_deg,
                total_degree: total_deg,
            });
        }
    }
    Ok(out)
}

pub fn get_symbols_in_file_internal(
    instance: &ProjectStorageInstance,
    file_id: i64,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Vec<GraphNode>, StorageError> {
    let _op = instance.begin_op()?;
    let limit = limit
        .unwrap_or(DEFAULT_GRAPH_PAGE_LIMIT)
        .clamp(1, HARD_GRAPH_PAGE_LIMIT) as i64;
    let offset = offset.unwrap_or(0) as i64;

    let mut lease = instance.readers.acquire()?;
    let tx = lease.begin_read_tx()?;
    let conn: &Connection = &tx;
    let mut stmt = conn.prepare_cached(
        "SELECT s.symbol_id, s.file_id, f.relative_path, s.name, s.language,
                s.kind, s.semantic_role, s.is_exported
         FROM symbols s
         JOIN files f ON f.file_id = s.file_id
         WHERE s.file_id = ?1
         ORDER BY s.start_offset ASC
         LIMIT ?2 OFFSET ?3",
    )?;
    let mut rows = stmt.query(params![file_id, limit, offset])?;
    let mut out = Vec::new();
    while let Some(r) = rows.next()? {
        let sid: String = r.get(0)?;
        let fid: i64 = r.get(1)?;
        let is_exported: i64 = r.get(7)?;
        out.push(GraphNode {
            node_id: make_symbol_node_id(&sid),
            node_type: "symbol".to_string(),
            entity_type: "symbol".to_string(),
            entity_id: sid,
            label: r.get(3)?,
            file_id: Some(fid),
            relative_path: Some(r.get(2)?),
            parent_dir: None,
            language: Some(r.get(4)?),
            file_role: None,
            symbol_kind: Some(r.get(5)?),
            semantic_role: r.get(6)?,
            is_exported: Some(is_exported != 0),
            is_test: None,
            package_name: None,
        });
    }
    Ok(out)
}

pub fn get_files_related_to_symbol_internal(
    instance: &ProjectStorageInstance,
    symbol_id: &str,
    limit: Option<u32>,
) -> Result<Vec<GraphRelatedFileRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let limit = limit
        .unwrap_or(DEFAULT_GRAPH_PAGE_LIMIT)
        .clamp(1, HARD_GRAPH_PAGE_LIMIT) as usize;
    let mut lease = instance.readers.acquire()?;
    let tx = lease.begin_read_tx()?;
    let conn: &Connection = &tx;

    let Some(owner_fid): Option<i64> = conn
        .prepare_cached("SELECT file_id FROM symbols WHERE symbol_id = ?1")?
        .query_row(params![symbol_id], |r| r.get(0))
        .optional()?
    else {
        return Ok(Vec::new());
    };

    let mut out = Vec::new();
    let sym_nid = make_symbol_node_id(symbol_id);
    if let Some(decl_node) = query_file_node_by_id(conn, owner_fid)? {
        out.push(GraphRelatedFileRecord {
            file_node: decl_node,
            relation_kind: "declaring_file".to_string(),
            edge: Some(GraphEdge {
                edge_id: format!("edge:dsym:{symbol_id}"),
                from_node_id: make_file_node_id(owner_fid),
                to_node_id: Some(sym_nid.clone()),
                edge_type: "declares_symbol".to_string(),
                source_record_id: Some(symbol_id.to_string()),
                source_specifier: None,
                dependency_kind: None,
                resolution_status: None,
                is_type_only: None,
                imported_name: None,
                local_name: None,
                source_export_name: None,
                start_line: None,
                resolved_package_name: None,
                diagnostic: None,
                evidence_provenance: None,
            }),
        });
    }

    let mut stmt = conn.prepare_cached(
        "SELECT d.dependency_id, d.importer_file_id, d.source_specifier, d.dependency_kind,
                d.resolution_status, d.is_type_only, d.imported_name, d.local_name,
                d.source_export_name, d.start_line
         FROM module_exports e
         JOIN module_dependencies d
           ON d.target_file_id = e.file_id
          AND d.resolution_status = 'resolved_internal'
          AND COALESCE(d.source_export_name, d.imported_name) = e.exported_name
         WHERE e.local_symbol_id = ?1
           AND COALESCE(d.source_export_name, d.imported_name) IS NOT NULL
           AND COALESCE(d.source_export_name, d.imported_name) != '*'
           AND (SELECT COUNT(*) FROM module_exports e2
                WHERE e2.file_id = e.file_id AND e2.exported_name = e.exported_name) = 1
         ORDER BY d.importer_file_id ASC, d.start_offset ASC",
    )?;
    let mut rows = stmt.query(params![symbol_id])?;
    while let Some(r) = rows.next()? {
        if out.len() >= limit {
            break;
        }
        let dep_id: String = r.get(0)?;
        let importer_fid: i64 = r.get(1)?;
        let specifier: String = r.get(2)?;
        let dep_kind: String = r.get(3)?;
        let res_status: String = r.get(4)?;
        let is_type_only: bool = r.get::<_, i64>(5)? != 0;
        let imported_name: Option<String> = r.get(6)?;
        let local_name: Option<String> = r.get(7)?;
        let source_export_name: Option<String> = r.get(8)?;
        let start_line: u32 = r.get::<_, i64>(9)?.max(0) as u32;
        if let Some(imp_node) = query_file_node_by_id(conn, importer_fid)? {
            let relation_kind = if dep_kind == "re_export_named" || dep_kind == "re_export_all" {
                "direct_reexporter"
            } else {
                "direct_importer"
            };
            out.push(GraphRelatedFileRecord {
                file_node: imp_node,
                relation_kind: relation_kind.to_string(),
                edge: Some(GraphEdge {
                    edge_id: format!("edge:isym:{dep_id}"),
                    from_node_id: make_file_node_id(importer_fid),
                    to_node_id: Some(sym_nid.clone()),
                    edge_type: "imports_symbol".to_string(),
                    source_record_id: Some(dep_id),
                    source_specifier: Some(specifier),
                    dependency_kind: Some(dep_kind),
                    resolution_status: Some(res_status),
                    is_type_only: Some(is_type_only),
                    imported_name,
                    local_name,
                    source_export_name,
                    start_line: Some(start_line),
                    resolved_package_name: None,
                    diagnostic: None,
                    evidence_provenance: None,
                }),
            });
        }
    }

    Ok(out)
}

pub fn list_unresolved_dependencies_graph_internal(
    instance: &ProjectStorageInstance,
    options: Option<GraphQueryFilterOptions>,
) -> Result<Vec<GraphUnresolvedDependencyRecord>, StorageError> {
    let _op = instance.begin_op()?;
    let opts = options.unwrap_or_default();
    let limit = opts
        .limit
        .unwrap_or(DEFAULT_GRAPH_PAGE_LIMIT)
        .clamp(1, HARD_GRAPH_PAGE_LIMIT) as i64;
    let offset = opts.offset.unwrap_or(0) as i64;

    let mut lease = instance.readers.acquire()?;
    let tx = lease.begin_read_tx()?;
    let conn: &Connection = &tx;

    let mut sql = String::from(
        "SELECT d.dependency_id, d.importer_file_id, f.relative_path, d.source_specifier,
                d.dependency_kind, d.resolution_status, d.is_type_only,
                d.imported_name, d.local_name, d.start_line, d.diagnostic
         FROM module_dependencies d
         JOIN files f ON f.file_id = d.importer_file_id
         WHERE d.resolution_status NOT IN ('resolved_internal', 'resolved_external')",
    );
    let mut param_values: Vec<rusqlite::types::Value> = Vec::new();
    if let Some(fid) = opts.file_id {
        param_values.push(fid.into());
        let _ = write!(
            &mut sql,
            " AND d.importer_file_id = ?{}",
            param_values.len()
        );
    }
    if let Some(status) = opts.resolution_status {
        param_values.push(status.into());
        let _ = write!(
            &mut sql,
            " AND d.resolution_status = ?{}",
            param_values.len()
        );
    }
    param_values.push(limit.into());
    let limit_idx = param_values.len();
    param_values.push(offset.into());
    let offset_idx = param_values.len();
    let _ = write!(
        &mut sql,
        " ORDER BY f.relative_path ASC, d.start_offset ASC LIMIT ?{limit_idx} OFFSET ?{offset_idx}"
    );

    let mut stmt = conn.prepare(&sql)?;
    let params_ref: Vec<&dyn rusqlite::ToSql> = param_values
        .iter()
        .map(|v| v as &dyn rusqlite::ToSql)
        .collect();
    let mut rows = stmt.query(params_ref.as_slice())?;
    let mut out = Vec::new();
    let mut stmt_cand = conn.prepare_cached(
        "SELECT candidate_path FROM dependency_candidate_paths WHERE dependency_id = ?1 ORDER BY candidate_path ASC",
    )?;
    while let Some(r) = rows.next()? {
        let dep_id: String = r.get(0)?;
        let importer_fid: i64 = r.get(1)?;
        let mut candidates = Vec::new();
        let mut crows = stmt_cand.query(params![&dep_id])?;
        while let Some(cr) = crows.next()? {
            candidates.push(cr.get(0)?);
        }
        out.push(GraphUnresolvedDependencyRecord {
            dependency_id: dep_id,
            importer_file_id: importer_fid,
            importer_node_id: make_file_node_id(importer_fid),
            importer_relative_path: r.get(2)?,
            source_specifier: r.get(3)?,
            dependency_kind: r.get(4)?,
            resolution_status: r.get(5)?,
            is_type_only: r.get::<_, i64>(6)? != 0,
            imported_name: r.get(7)?,
            local_name: r.get(8)?,
            start_line: r.get::<_, i64>(9)?.max(0) as u32,
            diagnostic: r.get(10)?,
            candidate_paths: candidates,
        });
    }
    Ok(out)
}

// ── Incremental Graph State Sync & Consistency Verification ──────────────────

pub fn list_graph_state_candidates_cursor_internal(
    instance: &ProjectStorageInstance,
    after_file_id: Option<i64>,
    limit: Option<u32>,
) -> Result<Vec<i64>, StorageError> {
    let _op = instance.begin_op()?;
    let after = after_file_id.unwrap_or(0);
    let lim = limit.unwrap_or(1_000).clamp(1, MAX_CURSOR_LIMIT) as i64;
    let mut lease = instance.readers.acquire()?;
    let tx = lease.begin_read_tx()?;
    let conn: &Connection = &tx;
    let mut stmt = conn.prepare_cached(
        "SELECT file_id FROM files WHERE file_id > ?1 ORDER BY file_id ASC LIMIT ?2",
    )?;
    let mut rows = stmt.query(params![after, lim])?;
    let mut ids = Vec::new();
    while let Some(r) = rows.next()? {
        ids.push(r.get(0)?);
    }
    Ok(ids)
}

fn compute_file_graph_fingerprints(
    conn: &Connection,
    file_id: i64,
) -> Result<Option<(String, String, i64, i64)>, StorageError> {
    let file_row: Option<(String, String, String, String)> = conn
        .prepare_cached(
            "SELECT relative_path, file_name, parent_dir, entry_type
             FROM files WHERE file_id = ?1",
        )?
        .query_row(params![file_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })
        .optional()?;
    let Some((rel_path, file_name, parent_dir, entry_type)) = file_row else {
        return Ok(None);
    };

    let cls_part: String = conn
        .prepare_cached(
            "SELECT classifier_version || ':' || file_role || ':' || language || ':' || artifact_kind
                    || ':' || is_generated || ':' || is_declaration || ':' || is_test || ':' || is_configuration
             FROM file_classifications WHERE file_id = ?1",
        )?
        .query_row(params![file_id], |r| r.get(0))
        .optional()?
        .unwrap_or_default();

    // Structural fingerprint intentionally EXCLUDES content_hash, size_bytes, modified_ms, last_observed_revision
    // so non-structural content edits to unrelated files (e.g. README.md or images) do NOT trigger graph rewrites.
    let structural_fp = sha256_prefix24(&format!(
        "{file_id}\0{rel_path}\0{file_name}\0{parent_dir}\0{entry_type}\0{cls_part}"
    ));

    let mut sym_count: i64 = 0;
    let mut sem_buf = String::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT symbol_id, COALESCE(parent_symbol_id, ''), kind, is_exported
             FROM symbols WHERE file_id = ?1 ORDER BY start_offset ASC, symbol_id ASC",
        )?;
        let mut rows = stmt.query(params![file_id])?;
        while let Some(r) = rows.next()? {
            sym_count += 1;
            let sid: String = r.get(0)?;
            let psid: String = r.get(1)?;
            let kind: String = r.get(2)?;
            let exp: i64 = r.get(3)?;
            let _ = writeln!(&mut sem_buf, "S:{sid}:{psid}:{kind}:{exp}");
        }
    }
    {
        let mut stmt = conn.prepare_cached(
            "SELECT export_id, exported_name, COALESCE(local_symbol_id, '')
             FROM module_exports WHERE file_id = ?1 ORDER BY start_offset ASC, export_id ASC",
        )?;
        let mut rows = stmt.query(params![file_id])?;
        while let Some(r) = rows.next()? {
            let eid: String = r.get(0)?;
            let ename: String = r.get(1)?;
            let lsid: String = r.get(2)?;
            let _ = writeln!(&mut sem_buf, "E:{eid}:{ename}:{lsid}");
        }
    }
    let mut dep_count: i64 = 0;
    {
        let mut stmt = conn.prepare_cached(
            "SELECT dependency_id, resolution_status, COALESCE(target_file_id, -1),
                    dependency_kind, COALESCE(source_export_name, ''), COALESCE(resolved_package_name, '')
             FROM module_dependencies WHERE importer_file_id = ?1 ORDER BY start_offset ASC, dependency_id ASC",
        )?;
        let mut rows = stmt.query(params![file_id])?;
        while let Some(r) = rows.next()? {
            dep_count += 1;
            let did: String = r.get(0)?;
            let st: String = r.get(1)?;
            let tfid: i64 = r.get(2)?;
            let dk: String = r.get(3)?;
            let sen: String = r.get(4)?;
            let pkg: String = r.get(5)?;
            let _ = writeln!(&mut sem_buf, "D:{did}:{st}:{tfid}:{dk}:{sen}:{pkg}");
        }
    }
    let semantic_fp = sha256_prefix24(&sem_buf);

    Ok(Some((structural_fp, semantic_fp, sym_count, dep_count)))
}

pub fn sync_graph_file_states_batch_internal(
    instance: &ProjectStorageInstance,
    file_ids: Vec<i64>,
    graph_version: u32,
) -> Result<GraphSyncBatchResult, StorageError> {
    let _op = instance.begin_op()?;
    if file_ids.len() > MAX_GRAPH_SYNC_BATCH_FILES {
        return Err(StorageError::InputLimitExceeded {
            operation: "sync_graph_file_states_batch",
            limit: MAX_GRAPH_SYNC_BATCH_FILES,
            actual: file_ids.len(),
        });
    }
    let started = Instant::now();
    if file_ids.is_empty() {
        return Ok(GraphSyncBatchResult {
            inserted: 0,
            updated: 0,
            unchanged: 0,
            deleted_stale: 0,
            processed: 0,
            duration_ms: 0.0,
        });
    }

    let now_ms = now_unix_ms();
    let mut inserted: u32 = 0;
    let mut updated: u32 = 0;
    let mut unchanged: u32 = 0;
    let mut deleted_stale: u32 = 0;

    {
        let mut writer_guard = instance
            .writer
            .lock()
            .map_err(|_| StorageError::LockPoisoned("writer"))?;
        let conn = writer_guard
            .as_mut()
            .ok_or_else(|| StorageError::StorageClosed(instance.canonical_root.clone()))?;

        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let mut stmt_check = tx.prepare_cached(
                "SELECT graph_version, structural_fingerprint, semantic_fingerprint
                 FROM project_graph_file_state WHERE file_id = ?1",
            )?;
            let mut stmt_upsert = tx.prepare_cached(
                "INSERT INTO project_graph_file_state (
                    file_id, project_id, graph_version, structural_fingerprint,
                    semantic_fingerprint, symbol_count, dependency_count, updated_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(file_id) DO UPDATE SET
                    project_id = excluded.project_id,
                    graph_version = excluded.graph_version,
                    structural_fingerprint = excluded.structural_fingerprint,
                    semantic_fingerprint = excluded.semantic_fingerprint,
                    symbol_count = excluded.symbol_count,
                    dependency_count = excluded.dependency_count,
                    updated_at_ms = excluded.updated_at_ms",
            )?;
            let mut stmt_delete =
                tx.prepare_cached("DELETE FROM project_graph_file_state WHERE file_id = ?1")?;

            for fid in &file_ids {
                let Some((structural_fp, semantic_fp, sym_count, dep_count)) =
                    compute_file_graph_fingerprints(&tx, *fid)?
                else {
                    let removed = stmt_delete.execute(params![fid])?;
                    if removed > 0 {
                        deleted_stale += 1;
                    }
                    continue;
                };

                let prev: Option<(u32, String, String)> = stmt_check
                    .query_row(params![fid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                    .optional()?;
                match prev {
                    None => {
                        stmt_upsert.execute(params![
                            fid,
                            instance.project_id,
                            graph_version,
                            structural_fp,
                            semantic_fp,
                            sym_count,
                            dep_count,
                            now_ms,
                        ])?;
                        inserted += 1;
                    }
                    Some((prev_ver, prev_sfp, prev_semfp))
                        if prev_ver == graph_version
                            && prev_sfp == structural_fp
                            && prev_semfp == semantic_fp =>
                    {
                        unchanged += 1;
                    }
                    Some(_) => {
                        stmt_upsert.execute(params![
                            fid,
                            instance.project_id,
                            graph_version,
                            structural_fp,
                            semantic_fp,
                            sym_count,
                            dep_count,
                            now_ms,
                        ])?;
                        updated += 1;
                    }
                }
            }
        }
        instance.commit_write_tx(tx)?;
    }

    if inserted > 0 || updated > 0 || deleted_stale > 0 {
        instance.bump_graph_epoch();
    }

    Ok(GraphSyncBatchResult {
        inserted,
        updated,
        unchanged,
        deleted_stale,
        processed: file_ids.len() as u32,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

pub fn verify_project_graph_internal(
    instance: &ProjectStorageInstance,
    expected_graph_version: u32,
) -> Result<GraphVerificationResult, StorageError> {
    let _op = instance.begin_op()?;
    let started = Instant::now();
    let mut lease = instance.readers.acquire()?;
    let tx = lease.begin_read_tx()?;
    let conn: &Connection = &tx;
    let lookup = get_or_refresh_lookup_cache(instance, conn)?;

    let total_files: i64 = conn.query_row("SELECT COUNT(*) FROM files", [], |r| r.get(0))?;
    let tracked_file_states: i64 =
        conn.query_row("SELECT COUNT(*) FROM project_graph_file_state", [], |r| {
            r.get(0)
        })?;
    let missing_file_states: i64 = conn.query_row(
        "SELECT COUNT(*) FROM files f
         WHERE NOT EXISTS (
             SELECT 1 FROM project_graph_file_state g WHERE g.file_id = f.file_id
         )",
        [],
        |r| r.get(0),
    )?;
    let stale_file_states: i64 = conn.query_row(
        "SELECT COUNT(*) FROM project_graph_file_state WHERE graph_version != ?1",
        params![expected_graph_version],
        |r| r.get(0),
    )?;
    let broken_target_refs: i64 = conn.query_row(
        "SELECT COUNT(*) FROM module_dependencies d
         WHERE d.target_file_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM files f WHERE f.file_id = d.target_file_id)",
        [],
        |r| r.get(0),
    )?;
    let broken_parent_symbol_refs: i64 = conn.query_row(
        "SELECT COUNT(*) FROM symbols s
         WHERE s.parent_symbol_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM symbols p WHERE p.symbol_id = s.parent_symbol_id)",
        [],
        |r| r.get(0),
    )?;
    let unresolved_internal_targets: i64 = conn.query_row(
        "SELECT COUNT(*) FROM module_dependencies
         WHERE resolution_status = 'resolved_internal' AND target_file_id IS NULL",
        [],
        |r| r.get(0),
    )?;

    let mut directory_cycle_count: i64 = 0;
    for dir in lookup.dirs_by_rel_path.values() {
        let mut cur = dir.parent_dir.as_str();
        let mut hops = 0usize;
        while !cur.is_empty() {
            if cur == dir.relative_path || hops > 256 {
                directory_cycle_count += 1;
                break;
            }
            hops += 1;
            cur = lookup
                .dirs_by_rel_path
                .get(cur)
                .map_or("", |p| p.parent_dir.as_str());
        }
    }

    let mut warnings = Vec::new();
    if missing_file_states > 0 {
        warnings.push(format!(
            "{missing_file_states} files do not yet have project_graph_file_state rows"
        ));
    }
    if stale_file_states > 0 {
        warnings.push(format!(
            "{stale_file_states} project_graph_file_state rows have graph_version != {expected_graph_version}"
        ));
    }
    if broken_target_refs > 0 {
        warnings.push(format!(
            "{broken_target_refs} module_dependencies rows reference missing target_file_id"
        ));
    }
    if broken_parent_symbol_refs > 0 {
        warnings.push(format!(
            "{broken_parent_symbol_refs} symbols reference missing parent_symbol_id"
        ));
    }
    if unresolved_internal_targets > 0 {
        warnings.push(format!(
            "{unresolved_internal_targets} resolved_internal dependencies have null target_file_id"
        ));
    }
    if directory_cycle_count > 0 {
        warnings.push(format!(
            "{directory_cycle_count} directory parent loops detected"
        ));
    }

    let valid = missing_file_states == 0
        && stale_file_states == 0
        && broken_target_refs == 0
        && broken_parent_symbol_refs == 0
        && unresolved_internal_targets == 0
        && directory_cycle_count == 0;

    Ok(GraphVerificationResult {
        valid,
        total_files,
        tracked_file_states,
        missing_file_states,
        stale_file_states,
        broken_target_refs,
        broken_parent_symbol_refs,
        unresolved_internal_targets,
        directory_cycle_count,
        warnings,
        duration_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}
