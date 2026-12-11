import { useEffect, useState } from "react";
import type { GraphNodeType, GraphSearchItem } from "../../../../../axios/graph/graphApi";
import {
  ALL_DEPENDENCY_STATUSES,
  ALL_EDGE_CATEGORIES,
  type DependencyStatusFilter,
  type EdgeCategoryFilter,
  type GraphFiltersState,
  type GraphLayoutMode,
  type SymbolKindFilter,
} from "../../../../../redux/graphSlice/GraphSlice";
import styles from "./ProjectGraph.module.css";

interface GraphToolbarProps {
  searchQuery: string;
  searchResults: GraphSearchItem[];
  searchLoading: boolean;
  onSearchQueryChange: (q: string) => void;
  onSelectSearchResult: (item: GraphSearchItem) => void;
  layoutMode: GraphLayoutMode;
  onLayoutModeChange: (mode: GraphLayoutMode) => void;
  filters: GraphFiltersState;
  onFiltersChange: (next: Partial<GraphFiltersState>) => void;
  onResetFilters: () => void;
  pathModeActive: boolean;
  onTogglePathMode: () => void;
  leftNavOpen: boolean;
  onToggleLeftNav: () => void;
  detailsOpen: boolean;
  onToggleDetails: () => void;
  hasSelectedNode: boolean;
  onFocusSelected: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitView: () => void;
  onResetLayout: () => void;
  onRefresh: () => void;
}

const LAYOUT_OPTIONS: Array<{ key: GraphLayoutMode; label: string; title: string }> = [
  { key: "dependency_flow", label: "Flow", title: "Dependency Flow (Left-to-Right)" },
  { key: "directory_tree", label: "Tree", title: "Directory Hierarchy Tree" },
  { key: "force", label: "Force", title: "Bounded Force-Directed" },
  { key: "radial", label: "Radial", title: "Radial Focus Rings" },
];

const NODE_TYPE_OPTIONS: Array<{ key: GraphNodeType; label: string }> = [
  { key: "directory", label: "Dirs" },
  { key: "file", label: "Files" },
  { key: "symbol", label: "Symbols" },
  { key: "external_package", label: "Packages" },
];

const SYMBOL_KIND_OPTIONS: Array<{ key: SymbolKindFilter; label: string }> = [
  { key: "component", label: "Components" },
  { key: "hook", label: "Hooks" },
  { key: "function", label: "Functions" },
  { key: "class", label: "Classes" },
  { key: "interface", label: "Interfaces" },
  { key: "type", label: "Types" },
  { key: "variable", label: "Variables" },
];

const EDGE_CATEGORY_OPTIONS: Array<{ key: EdgeCategoryFilter; label: string }> = [
  { key: "structural", label: "Structural" },
  { key: "imports", label: "Imports" },
  { key: "reexports", label: "Re-exports" },
  { key: "symbol_imports", label: "Symbol Imports" },
  { key: "symbol_references", label: "Symbol References" },
  { key: "package_deps", label: "Packages" },
];

const DEP_STATUS_OPTIONS: Array<{ key: DependencyStatusFilter; label: string }> = [
  { key: "resolved", label: "Resolved" },
  { key: "unresolved", label: "Unresolved" },
  { key: "ambiguous", label: "Ambiguous" },
  { key: "blocked", label: "Blocked" },
  { key: "unsupported", label: "Unsupported" },
];

function toggleArrayItem<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((x) => x !== value) : [...list, value];
}

function countActiveFilters(filters: GraphFiltersState): number {
  let count = 0;
  if (filters.nodeTypes.length < 5) count += 1;
  if (filters.symbolKinds.length > 0) count += 1;
  if (filters.edgeCategories.length < ALL_EDGE_CATEGORIES.length) count += 1;
  if (filters.dependencyStatuses.length < ALL_DEPENDENCY_STATUSES.length) count += 1;
  return count;
}

export const GraphToolbar = ({
  searchQuery,
  searchResults,
  searchLoading,
  onSearchQueryChange,
  onSelectSearchResult,
  layoutMode,
  onLayoutModeChange,
  filters,
  onFiltersChange,
  onResetFilters,
  pathModeActive,
  onTogglePathMode,
  leftNavOpen,
  onToggleLeftNav,
  detailsOpen,
  onToggleDetails,
  hasSelectedNode,
  onFocusSelected,
  onZoomIn,
  onZoomOut,
  onFitView,
  onResetLayout,
  onRefresh,
}: GraphToolbarProps) => {
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [searchFocused, setSearchFocused] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSearchFocused(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const showDropdown = searchFocused && searchQuery.trim().length > 0;
  const activeFilterCount = countActiveFilters(filters);

  return (
    <>
      <div className={styles.toolbar} data-testid="graph-toolbar">
        <div className={styles.toolbarGroup}>
          <button
            type="button"
            className={`${styles.btn} ${styles.iconOnlyBtn} ${leftNavOpen ? styles.btnActive : ""}`}
            onClick={onToggleLeftNav}
            title="Toggle Graph Navigator"
            aria-label="Toggle Graph Navigator"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <line x1="9" y1="4" x2="9" y2="20" />
            </svg>
          </button>

          <div className={styles.searchWrap}>
            <span className={styles.searchIcon} aria-hidden="true">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="11" cy="11" r="7" />
                <line x1="20" y1="20" x2="16.2" y2="16.2" />
              </svg>
            </span>
            <input
              type="text"
              className={styles.searchInput}
              placeholder="Search files, symbols, packages…"
              data-testid="graph-search-input"
              value={searchQuery}
              onFocus={() => setSearchFocused(true)}
              onBlur={() => setTimeout(() => setSearchFocused(false), 180)}
              onChange={(e) => {
                onSearchQueryChange(e.target.value);
                setSearchFocused(true);
              }}
            />
            {searchQuery && (
              <button
                type="button"
                className={styles.searchClear}
                onClick={() => onSearchQueryChange("")}
                aria-label="Clear graph search"
              >
                ×
              </button>
            )}
            {showDropdown && (
              <div className={styles.searchDropdown} data-testid="graph-search-results">
                {searchLoading ? (
                  <div style={{ padding: 10, color: "#888", fontSize: 11 }}>Searching…</div>
                ) : searchResults.length === 0 ? (
                  <div style={{ padding: 10, color: "#888", fontSize: 11 }}>No graph nodes matched.</div>
                ) : (
                  searchResults.map((item) => (
                    <button
                      key={item.node.nodeId}
                      type="button"
                      className={styles.searchItem}
                      data-testid={`graph-search-item-${item.node.label}`}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        onSelectSearchResult(item);
                        setSearchFocused(false);
                      }}
                    >
                      <div className={styles.searchItemMain}>
                        <span className={styles.searchItemTitle}>{item.node.label}</span>
                        <span className={styles.searchItemPath}>
                          {item.node.relativePath ?? item.node.packageName ?? item.node.nodeId}
                        </span>
                      </div>
                      <span className={styles.typeBadge}>
                        {item.node.semanticRole === "react_component"
                          ? "component"
                          : item.node.symbolKind ?? item.node.nodeType}
                      </span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            className={`${styles.btn} ${filtersOpen || activeFilterCount > 0 ? styles.btnActive : ""}`}
            data-testid="graph-filters-toggle"
            title="Filter visible nodes and edges"
            onClick={() => setFiltersOpen((v) => !v)}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9">
              <polygon points="3 5 21 5 14 13 14 19 10 21 10 13 3 5" />
            </svg>
            <span>Filters</span>
            {activeFilterCount > 0 && <span className={styles.countPill}>{activeFilterCount}</span>}
          </button>
        </div>

        <div className={styles.divider} aria-hidden="true" />

        <div className={styles.toolbarGroup}>
          <div
            className={styles.segmentedGroup}
            role="group"
            aria-label="Graph layout mode"
            data-testid="graph-layout-switcher"
          >
            {LAYOUT_OPTIONS.map((opt) => (
              <button
                key={opt.key}
                type="button"
                title={opt.title}
                data-testid={`graph-layout-${opt.key}`}
                className={`${styles.segmentedBtn} ${
                  layoutMode === opt.key ? styles.segmentedBtnActive : ""
                }`}
                onClick={() => onLayoutModeChange(opt.key)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            className={`${styles.btn} ${pathModeActive ? styles.btnPrimary : ""}`}
            data-testid="graph-path-mode-btn"
            title="Trace dependency path between two nodes"
            onClick={onTogglePathMode}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9">
              <circle cx="5" cy="18" r="2.5" />
              <circle cx="19" cy="6" r="2.5" />
              <path d="M7.5 18H12a2 2 0 0 0 2-2V8a2 2 0 0 1 2-2h.5" />
            </svg>
            <span>Trace Path</span>
          </button>

          {hasSelectedNode && (
            <button
              type="button"
              className={styles.btn}
              onClick={onFocusSelected}
              title="Center canvas on selected node"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9">
                <circle cx="12" cy="12" r="5" />
                <line x1="12" y1="2" x2="12" y2="6" />
                <line x1="12" y1="18" x2="12" y2="22" />
                <line x1="2" y1="12" x2="6" y2="12" />
                <line x1="18" y1="12" x2="22" y2="12" />
              </svg>
              <span>Focus</span>
            </button>
          )}
        </div>

        <div className={styles.divider} aria-hidden="true" />

        <div className={styles.toolbarGroup}>
          <div className={styles.segmentedGroup} role="group" aria-label="Canvas zoom controls">
            <button
              type="button"
              className={styles.segmentedBtn}
              onClick={onZoomOut}
              title="Zoom Out"
              aria-label="Zoom Out"
            >
              −
            </button>
            <button
              type="button"
              className={styles.segmentedBtn}
              onClick={onFitView}
              data-testid="graph-fit-btn"
              title="Fit subgraph to view"
            >
              Fit
            </button>
            <button
              type="button"
              className={styles.segmentedBtn}
              onClick={onZoomIn}
              title="Zoom In"
              aria-label="Zoom In"
            >
              +
            </button>
          </div>

          <button
            type="button"
            className={`${styles.btn} ${styles.iconOnlyBtn}`}
            onClick={onResetLayout}
            title="Reset Node Positions"
            aria-label="Reset Node Positions"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9">
              <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
              <polyline points="3 3 3 8 8 8" />
            </svg>
          </button>

          <button
            type="button"
            className={`${styles.btn} ${styles.iconOnlyBtn}`}
            onClick={onRefresh}
            data-testid="graph-refresh-btn"
            title="Refresh Project Graph"
            aria-label="Refresh Project Graph"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9">
              <polyline points="23 4 23 10 17 10" />
              <polyline points="1 20 1 14 7 14" />
              <path d="M3.5 9a9 9 0 0 1 14.8-3.4L23 10M1 14l4.7 4.4A9 9 0 0 0 20.5 15" />
            </svg>
          </button>

          <button
            type="button"
            className={`${styles.btn} ${styles.iconOnlyBtn} ${detailsOpen ? styles.btnActive : ""}`}
            onClick={onToggleDetails}
            data-testid="graph-details-toggle"
            title="Toggle Node Details Panel"
            aria-label="Toggle Node Details Panel"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <line x1="15" y1="4" x2="15" y2="20" />
            </svg>
          </button>
        </div>
      </div>

      {filtersOpen && (
        <div className={styles.filterDrawer} data-testid="graph-filters-drawer">
          <div className={styles.filterGroupsWrap}>
            <div className={styles.filterGroup}>
              <span className={styles.filterGroupLabel}>Nodes</span>
              {NODE_TYPE_OPTIONS.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  className={`${styles.chip} ${
                    filters.nodeTypes.includes(opt.key) ? styles.chipActive : ""
                  }`}
                  onClick={() =>
                    onFiltersChange({ nodeTypes: toggleArrayItem(filters.nodeTypes, opt.key) })
                  }
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className={styles.filterGroup}>
              <span className={styles.filterGroupLabel}>Symbols</span>
              {SYMBOL_KIND_OPTIONS.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  className={`${styles.chip} ${
                    filters.symbolKinds.includes(opt.key) ? styles.chipActive : ""
                  }`}
                  onClick={() =>
                    onFiltersChange({ symbolKinds: toggleArrayItem(filters.symbolKinds, opt.key) })
                  }
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className={styles.filterGroup}>
              <span className={styles.filterGroupLabel}>Edges</span>
              {EDGE_CATEGORY_OPTIONS.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  className={`${styles.chip} ${
                    filters.edgeCategories.includes(opt.key) ? styles.chipActive : ""
                  }`}
                  onClick={() =>
                    onFiltersChange({
                      edgeCategories: toggleArrayItem(filters.edgeCategories, opt.key),
                    })
                  }
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className={styles.filterGroup}>
              <span className={styles.filterGroupLabel}>Status</span>
              {DEP_STATUS_OPTIONS.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  className={`${styles.chip} ${
                    filters.dependencyStatuses.includes(opt.key) ? styles.chipActive : ""
                  }`}
                  onClick={() =>
                    onFiltersChange({
                      dependencyStatuses: toggleArrayItem(filters.dependencyStatuses, opt.key),
                    })
                  }
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <button type="button" className={`${styles.btn} ${styles.filterResetBtn}`} onClick={onResetFilters}>
            Reset Filters
          </button>
        </div>
      )}
    </>
  );
};
