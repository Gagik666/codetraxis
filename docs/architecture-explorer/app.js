/* Source-verified architectural snapshot. Keep data separate from rendering logic. */
const components = {
  app: { name: "Developer Application", layer: "ui", tech: "JavaScript / React / React Native", path: "Target project + injected codetraxisAgent/", purpose: "The locally running application whose files and runtime behavior are inspected.", input: ["Developer interactions", "Application source"], output: ["HTTP requests", "Console and runtime errors"], features: ["Local project under inspection"], limits: "Runtime evidence exists only while the injected Agent is active." },
  agent: { name: "Runtime Agent", layer: "runtime", tech: "Zero-dependency TypeScript bundle", path: "codetraxisAgent/index.ts; codetraxisAgent/shared.ts", purpose: "Instruments the target application and emits bounded, redacted runtime events.", input: ["XHR, fetch, Axios", "Console output", "Runtime errors"], output: ["Network events", "Request-time stacks", "Console/error events"], features: ["Stable event IDs", "Bounded serialization", "Sensitive-data redaction"], limits: "Requires installation and an active local Agent connection." },
  interceptors: { name: "Network Interceptors", layer: "runtime", tech: "TypeScript", path: "codetraxisAgent/interceptors/{xhrInterceptor,fetchInterceptor,axiosCallSite}.ts", purpose: "Captures supported requests at initiation without blocking the application request.", input: ["XHR.send", "fetch", "Axios._request"], output: ["Pending/final network events", "Bounded call-site stack"], features: ["XHR", "fetch", "Axios caller handoff", "Success and failure capture"], limits: "Unsupported/custom transports may require explicit integration." },
  debughub: { name: "DebugHub", layer: "node", tech: "Node.js / WebSocket", path: "server/src/utils/agent/debugHub.ts", purpose: "Relays, sanitizes, upserts and retains bounded runtime events per project.", input: ["Agent WebSocket events"], output: ["Viewer updates", "Retained runtime queries"], features: ["Same-ID enrichment", "Backpressure", "Bounded retention", "Project isolation"], limits: "Retention is in-memory and bounded." },
  correlation: { name: "Source Correlation", layer: "node", tech: "TypeScript orchestration", path: "server/src/skills/runtimeSourceCorrelator.ts", purpose: "Resolves runtime frames through source maps, Metro/Hermes symbolication and verified project paths.", input: ["Sanitized call-site stack", "Known indexed paths", "Runtime metadata"], output: ["Verified sourceLocation", "Explicit unresolved/stale status"], features: ["Source maps", "Metro /symbolicate", "Hermes/HBC", "Frame filtering"], limits: "Can remain unresolved; endpoint text is never promoted to runtime proof.", status: "conditional" },
  server: { name: "API & Orchestration", layer: "node", tech: "Express 5 / TypeScript", path: "server/src/index.ts; server/src/routes/", purpose: "Coordinates project lifecycle, APIs, Rust bindings, Dashboard delivery and secured local integrations.", input: ["Dashboard/API requests", "Watcher events", "AI queries"], output: ["Bounded API responses", "Pipeline commands", "UI assets"], features: ["Local-only binding", "Project lifecycle", "Security policies"], limits: "Heavy filesystem and persistent graph work is delegated to Rust Core." },
  pipeline: { name: "Index Pipeline", layer: "node", tech: "TypeScript staged DAG", path: "server/src/utils/indexer/indexPipelineManager.ts; stages/", purpose: "Schedules discovery, classification, parsing, symbol, reference, dependency, graph and knowledge stages.", input: ["Project lifecycle", "Invalidation batches"], output: ["Versioned indexed records", "Stage status"], features: ["Incremental invalidation", "Resource limits", "Stage dependencies"], limits: "Extraction uses Babel adapters; persistence and bulk queries remain Rust-backed." },
  extractor: { name: "Symbol & Reference Extraction", layer: "node", tech: "TypeScript + Babel AST", path: "server/src/utils/indexer/symbols/{symbolExtractor,referenceExtractor}.ts", purpose: "Derives symbols, ownership, imports, calls and reference provenance from normalized AST artifacts.", input: ["Normalized AST", "Existing symbol identity"], output: ["Stable symbol records", "Resolved/unresolved references"], features: ["Nested ownership", "Imported members", "Reference sites"], limits: "Coverage depends on supported syntax and conservative resolution." },
  native: { name: "Rust Core N-API", layer: "rust", tech: "Rust + napi-rs", path: "native/codetraxis-core/src/lib.rs; server/src/native/codetraxisCore.ts", purpose: "Owns resource-sensitive scanning, native watching, SQLite storage and indexed query operations.", input: ["Bounded commands from TypeScript"], output: ["Cursor pages", "Persistent query results", "Watcher events"], features: ["Async N-API boundary", "Bounded cursor APIs"], limits: "Context assembly stays in TypeScript; Rust is not a second API server." },
  scanner: { name: "Scanner & Native Watcher", layer: "rust", tech: "Rust", path: "native/codetraxis-core/src/{scanner,watcher}/", purpose: "Scans projects with ignore rules and emits incremental filesystem changes.", input: ["Canonical project root", "Scan/watch options"], output: ["File entries", "Change events"], features: ["Subtree scanning", "Incremental changes", "Low-memory traversal"], limits: "Watcher changes still pass through TypeScript invalidation orchestration." },
  symbolindex: { name: "Symbol / Reference Index", layer: "rust", tech: "Rust repositories over SQLite", path: "native/codetraxis-core/src/storage/{symbol_repository,reference_repository}.rs", purpose: "Persists stable symbols, ownership and reference sites for bounded retrieval.", input: ["Extracted symbol/reference batches"], output: ["Symbol lookup", "Incoming/outgoing references"], features: ["Stable IDs", "Reference provenance", "Cursor queries"], limits: "Results reflect the current indexed revision and extraction coverage." },
  graph: { name: "Project Graph", layer: "rust", tech: "Rust + SQLite", path: "native/codetraxis-core/src/storage/graph_repository.rs", purpose: "Stores and traverses file, symbol and package nodes with typed relationships.", input: ["Indexed files, dependencies, symbols, references"], output: ["Neighborhoods", "Paths", "Dependencies/dependents"], features: ["Symbol-ID queries", "Typed edges", "Bounded traversal"], limits: "Ambiguous symbol names must be disambiguated; static edges do not prove runtime execution." },
  knowledge: { name: "Knowledge Index", layer: "rust", tech: "SQLite FTS5-backed repository", path: "native/codetraxis-core/src/storage/knowledge_repository.rs", purpose: "Persists searchable project knowledge units for files, symbols, modules and documentation.", input: ["Knowledge units from pipeline"], output: ["Ranked bounded search hits"], features: ["FTS5 search", "Entity lookup", "Index statistics"], limits: "Search relevance is lexical plus indexed signals, not semantic execution proof." },
  sqlite: { name: "Project SQLite Store", layer: "storage", tech: "SQLite", path: "native/codetraxis-core/src/storage/{database,schema,migrations}.rs", purpose: "Single persistent source of truth for project files, stages, symbols, references, graph and knowledge.", input: ["Transactional batches"], output: ["Revisioned indexed state"], features: ["Per-project storage", "Schema migrations", "Verification/checkpoint"], limits: "Runtime event retention is separate and in-memory." },
  context: { name: "ContextBuilder", layer: "node", tech: "TypeScript", path: "server/src/utils/indexer/knowledge/contextBuilder.ts", purpose: "Plans and assembles bounded, source-backed static evidence from Rust-backed indexes.", input: ["Task text", "Focus paths/symbols", "Indexed queries"], output: ["ContextPack excerpts", "Relationships", "Coverage and omissions"], features: ["Endpoint-aware retrieval", "Token budgets", "Redacted excerpts", "Deterministic ordering"], limits: "Experimental expansions are flag-gated; missing evidence remains explicit." },
  runtimeSelector: { name: "Runtime Evidence Selector", layer: "node", tech: "TypeScript", path: "server/src/skills/runtimeContextSelector.ts", purpose: "Selects task-relevant retained runtime evidence within a bounded ContextPack share.", input: ["Task", "Retained events", "Static pack"], output: ["Sanitized runtime evidence"], features: ["Task-aware ranking", "Runtime provenance", "15% residual budget cap"], limits: "Runtime inclusion is opt-in and evidence-dependent.", status: "conditional" },
  skills: { name: "AI Local REST API", layer: "ai", tech: "TypeScript / JavaScript", path: "server/src/skills/", purpose: "Exposes status, symbols, graph, files, runtime and ContextPack through authenticated local tools.", input: ["AI investigation commands"], output: ["Bounded JSON evidence"], features: ["Agent Skills", "Direct REST", "Project isolation", "Explicit provenance"], limits: "Requires registered project identity and local credentials." },
  aiagent: { name: "AI Agent", layer: "ai", tech: "External consumer", path: ".agents/skills/codetraxis/ or .claude/skills/codetraxis/", purpose: "Uses bounded CodeTraxis evidence to answer project questions with fewer broad searches.", input: ["ContextPack", "Symbol/graph/runtime responses"], output: ["Evidence-based analysis"], features: ["One-pack investigations", "Follow-up exact queries"], limits: "Answer quality remains dependent on index/runtime coverage." },
  answer: { name: "Evidence-Based Answer", layer: "ai", tech: "AI consumer output", path: "Produced by the calling AI agent; not persisted by CodeTraxis", purpose: "Explains the endpoint declaration, callers and dependencies while preserving evidence provenance and uncertainty.", input: ["Bounded ContextPack", "Coverage and omission metadata"], output: ["Project-specific answer", "Explicit limitations"], features: ["Static/runtime distinction", "Cited source evidence"], limits: "CodeTraxis supplies evidence; the external AI remains responsible for the final reasoning." },
  dashboard: { name: "Dashboard", layer: "ui", tech: "React 19 / Redux Toolkit / Vite", path: "client/src/pages/home/; client/src/components/home/", purpose: "Provides file exploration, timeline inspection, graph navigation and project/Agent management.", input: ["REST APIs", "Debug and watcher WebSockets"], output: ["Interactive local DevTools UI"], features: ["File explorer", "Network/console timeline", "Project Graph", "Index status"], limits: "Read-only source viewer; editing is delegated to an external editor." },
  timeline: { name: "Network Timeline", layer: "ui", tech: "React / Redux", path: "client/src/components/home/debugPanel/", purpose: "Displays bounded network, console and error events and same-ID source enrichment.", input: ["DebugHub viewer stream"], output: ["Inspectable events", "Clickable verified source label"], features: ["Virtualized timeline", "Filters", "Payload types", "Stream-gap notices"], limits: "A source label appears only after verified correlation.", status: "conditional" },
  editor: { name: "Open in Editor", layer: "ui", tech: "Secured local API", path: "server/src/routes/editor.route.ts; server/src/utils/editor/externalEditorService.ts", purpose: "Opens a verified project-relative file and line in an allowlisted local editor.", input: ["Project ID", "Relative path", "Line/column"], output: ["Editor launch"], features: ["Allowlisted editors", "Origin and bearer checks", "Traversal/symlink protection"], limits: "Depends on a verified editor CLI and host capability.", status: "conditional" }
};

const views = {
  architecture: {
    label: "Architecture", title: "Complete Architecture", kicker: "SYSTEM MAP",
    description: "The real execution boundaries: Rust owns scanning and persistence; TypeScript orchestrates indexing, runtime evidence and ContextPack assembly.",
    note: "Solid connections represent implemented data paths. Conditional nodes require runtime evidence, source maps, index coverage, or host capability.",
    nodes: [["app",8,6],["agent",27,6],["debughub",46,6],["dashboard",72,3],["skills",72,18],["correlation",46,25],["server",27,38],["pipeline",8,53],["context",47,49],["native",27,66],["scanner",6,82],["symbolindex",27,82],["graph",47,82],["knowledge",67,82],["sqlite",84,66],["aiagent",77,45],["editor",83,3]],
    edges: [["app","agent","runtime behavior"],["agent","debughub","events + stacks"],["debughub","correlation","async enrichment"],["debughub","dashboard","same-ID updates"],["correlation","dashboard","sourceLocation"],["correlation","skills","runtime evidence"],["dashboard","editor","verified file:line"],["skills","server","authenticated queries"],["server","pipeline","lifecycle + invalidation"],["pipeline","native","bounded batches"],["native","scanner","scan / watch"],["native","symbolindex","indexed queries"],["native","graph","graph queries"],["native","knowledge","FTS queries"],["symbolindex","sqlite","persist"],["graph","sqlite","persist"],["knowledge","sqlite","persist"],["server","context","build request"],["context","symbolindex","symbols + refs"],["context","graph","relationships"],["context","knowledge","ranked candidates"],["context","skills","ContextPack"],["skills","aiagent","bounded JSON"]]
  },
  features: {
    label: "Feature Map", title: "Implemented Capability Map", kicker: "FEATURE OWNERSHIP",
    description: "Capabilities grouped by the component that owns the work, with conditional behavior marked in amber.",
    note: "Green status = implemented. Amber = implemented but conditional on evidence, environment, or project coverage.",
    nodes: [["scanner",5,10],["symbolindex",5,30],["graph",5,50],["knowledge",5,70],["interceptors",31,10],["debughub",31,30],["correlation",31,50],["timeline",31,70],["context",57,10],["runtimeSelector",57,30],["skills",57,50],["aiagent",57,70],["dashboard",80,10],["editor",80,30],["pipeline",80,50],["sqlite",80,70]],
    edges: [["scanner","symbolindex","files"],["symbolindex","graph","symbols + refs"],["graph","knowledge","indexed entities"],["interceptors","debughub","events"],["debughub","correlation","stacks"],["correlation","timeline","verified source"],["context","runtimeSelector","optional merge"],["runtimeSelector","skills","ContextPack"],["skills","aiagent","tools"],["dashboard","editor","open source"],["pipeline","sqlite","revisioned batches"]]
  },
  runtime: {
    label: "Runtime Flow", title: "Runtime Request → Verified Source", kicker: "EVIDENCE LIFECYCLE",
    description: "Request initiation is captured separately from source symbolication; unresolved evidence stays unresolved.",
    note: "Enrichment updates the original event ID. Static endpoint matches are never presented as observed runtime origins.",
    nodes: [["app",4,8],["interceptors",23,8],["agent",42,8],["debughub",61,8],["correlation",42,38],["timeline",70,36],["runtimeSelector",23,62],["skills",50,65],["editor",82,62]],
    edges: [["app","interceptors","XHR / fetch / Axios"],["interceptors","agent","event + bounded stack"],["agent","debughub","WebSocket"],["debughub","correlation","async stack resolution"],["correlation","debughub","same ID + sourceLocation"],["debughub","timeline","viewer update"],["debughub","runtimeSelector","retained event"],["runtimeSelector","skills","runtime evidence"],["timeline","editor","verified file:line"]]
  },
  indexing: {
    label: "Indexing Flow", title: "Source Repository → Persistent Intelligence", kicker: "RUST-FIRST INDEXING",
    description: "Native scanning and SQLite storage surround a staged TypeScript extraction pipeline with bounded, incremental handoffs.",
    note: "Stable symbol IDs and reference provenance are persisted in Rust-backed repositories; TypeScript coordinates extraction and invalidation.",
    nodes: [["app",4,8],["scanner",23,8],["pipeline",42,8],["extractor",61,8],["symbolindex",18,42],["graph",42,42],["knowledge",66,42],["sqlite",42,72],["context",75,72]],
    edges: [["app","scanner","project files"],["scanner","pipeline","cursor pages + changes"],["pipeline","extractor","normalized AST"],["extractor","symbolindex","symbols + refs"],["pipeline","graph","typed relationships"],["pipeline","knowledge","knowledge units"],["symbolindex","sqlite","transactional batches"],["graph","sqlite","nodes + edges"],["knowledge","sqlite","FTS units"],["sqlite","context","bounded retrieval"]]
  },
  ai: {
    label: "AI Investigation", title: "Question → Bounded Evidence → Answer", kicker: "STATIC + RUNTIME PROVENANCE",
    description: "A real endpoint question is resolved through indexed declarations and callers, optionally augmented by observed runtime evidence.",
    note: "Example chain is source-backed when present in the indexed project; the explorer does not claim that a static calls edge proves execution.",
    nodes: [["aiagent",4,8],["skills",23,8],["context",42,8],["knowledge",66,4],["symbolindex",66,24],["graph",66,44],["runtimeSelector",42,45],["debughub",18,66],["answer",75,72]],
    edges: [["aiagent","skills","GET /api/auth/version/ task"],["skills","context","task + budget"],["context","knowledge","candidate retrieval"],["context","symbolindex","getVersion + refs"],["context","graph","callers + dependencies"],["debughub","runtimeSelector","observed event"],["runtimeSelector","context","optional runtime evidence"],["context","answer","ContextPack + coverage"]]
  },
  dependencies: {
    label: "Dependencies", title: "Component Dependency Explorer", kicker: "PUBLIC BOUNDARIES",
    description: "Select any module to inspect its inbound and outbound dependencies, storage interactions and consumers.",
    note: "Connections show major implementation dependencies, not every import in the repository.",
    nodes: [["dashboard",4,8],["server",27,8],["skills",50,8],["aiagent",75,8],["debughub",4,40],["context",27,40],["pipeline",50,40],["native",75,40],["agent",4,72],["correlation",27,72],["graph",50,72],["sqlite",75,72]],
    edges: [["dashboard","server","REST + WebSocket"],["server","debughub","runtime gateway"],["server","pipeline","project lifecycle"],["server","skills","local API"],["skills","context","ContextPack"],["skills","aiagent","REST / Skills"],["agent","debughub","event stream"],["debughub","correlation","enrichment"],["context","native","indexed queries"],["pipeline","native","storage facade"],["native","graph","graph repository"],["native","sqlite","persistence"]]
  }
};

const flows = {
  dashboard: { label: "Request → Dashboard", nodes: ["app","interceptors","agent","debughub","timeline" ] },
  source: { label: "Request → Source", nodes: ["app","interceptors","agent","debughub","correlation","timeline","editor"] },
  runtimeAI: { label: "Runtime → AI", nodes: ["agent","debughub","runtimeSelector","skills","aiagent"] },
  index: { label: "Files → Index", nodes: ["app","scanner","pipeline","extractor","symbolindex","graph","knowledge","sqlite"] },
  context: { label: "Question → ContextPack", nodes: ["aiagent","skills","context","knowledge","symbolindex","graph"] }
};

const state = { view: "architecture", selected: null, hovered: null, flow: null, search: "" };
const els = Object.fromEntries(["view-tabs","view-title","view-description","flow-buttons","diagram-kicker","result-count","canvas","connectors","nodes","view-note","details","search","reset"].map(id => [id, document.getElementById(id)]));

function uniqueViewNodes(view) { return [...new Set(view.nodes.map(([id]) => id))]; }
function related(id, view) { const ids = new Set([id]); view.edges.forEach(([a,b]) => { if (a === id) ids.add(b); if (b === id) ids.add(a); }); return ids; }
function matches(id, query) { const c = components[id]; return JSON.stringify(c).toLowerCase().includes(query.toLowerCase()); }

function renderTabs() {
  els["view-tabs"].innerHTML = Object.entries(views).map(([id,v]) => `<button type="button" data-view="${id}" class="${state.view===id?'active':''}" aria-current="${state.view===id?'page':'false'}">${v.label}</button>`).join("");
  els["view-tabs"].querySelectorAll("button").forEach(b => b.addEventListener("click", () => { state.view=b.dataset.view; state.selected=null; state.hovered=null; state.flow=null; render(); }));
}

function renderFlows() {
  const available = uniqueViewNodes(views[state.view]);
  els["flow-buttons"].innerHTML = Object.entries(flows).filter(([,f]) => f.nodes.some(n => available.includes(n))).map(([id,f]) => `<button type="button" data-flow="${id}" class="${state.flow===id?'active':''}">${f.label}</button>`).join("");
  els["flow-buttons"].querySelectorAll("button").forEach(b => b.addEventListener("click", () => { state.flow=state.flow===b.dataset.flow?null:b.dataset.flow; state.selected=null; updateHighlight(); }));
}

function renderNodes() {
  const view = views[state.view];
  const seen = new Set();
  els.nodes.innerHTML = view.nodes.map(([id,x,y], index) => {
    const key = seen.has(id) ? `${id}-${index}` : id; seen.add(id);
    const c=components[id];
    return `<button type="button" class="arch-node" id="node-${key}" data-id="${id}" data-layer="${c.layer}" style="left:${x}%;top:${y}%" aria-label="Inspect ${c.name}"><span class="node-top"><span class="node-layer">${c.layer}</span><i class="status ${c.status||''}" title="${c.status||'implemented'}"></i></span><strong>${c.name}</strong><small>${c.tech}</small></button>`;
  }).join("");
  els.nodes.querySelectorAll(".arch-node").forEach(node => {
    node.addEventListener("mouseenter",()=>{state.hovered=node.dataset.id;updateHighlight();});
    node.addEventListener("mouseleave",()=>{state.hovered=null;updateHighlight();});
    node.addEventListener("focus",()=>{state.hovered=node.dataset.id;updateHighlight();});
    node.addEventListener("blur",()=>{state.hovered=null;updateHighlight();});
    node.addEventListener("click",()=>{state.selected=node.dataset.id;state.flow=null;renderDetails(node.dataset.id);updateHighlight();});
  });
  requestAnimationFrame(drawEdges);
}

function nodeElement(id) { return els.nodes.querySelector(`[data-id="${CSS.escape(id)}"]`); }
function drawEdges() {
  const view=views[state.view], canvasRect=els.canvas.getBoundingClientRect();
  const defs=els.connectors.querySelector("defs").outerHTML;
  els.connectors.setAttribute("viewBox",`0 0 ${els.canvas.scrollWidth} ${els.canvas.scrollHeight}`);
  els.connectors.innerHTML=defs+view.edges.map(([a,b,label],i)=>{
    const A=nodeElement(a), B=nodeElement(b); if(!A||!B)return "";
    const ar=A.getBoundingClientRect(), br=B.getBoundingClientRect();
    const x1=ar.left-canvasRect.left+els.canvas.scrollLeft+ar.width/2, y1=ar.top-canvasRect.top+els.canvas.scrollTop+ar.height/2;
    const x2=br.left-canvasRect.left+els.canvas.scrollLeft+br.width/2, y2=br.top-canvasRect.top+els.canvas.scrollTop+br.height/2;
    const dx=x2-x1, dy=y2-y1, horizontal=Math.abs(dx)>Math.abs(dy);
    const sx=x1+(horizontal?Math.sign(dx)*ar.width/2:0), sy=y1+(!horizontal?Math.sign(dy)*ar.height/2:0);
    const ex=x2-(horizontal?Math.sign(dx)*br.width/2:0), ey=y2-(!horizontal?Math.sign(dy)*br.height/2:0);
    const mx=horizontal?(sx+ex)/2:sx, my=horizontal?sy:(sy+ey)/2;
    const d=horizontal?`M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${ey}, ${ex} ${ey}`:`M ${sx} ${sy} C ${sx} ${my}, ${ex} ${my}, ${ex} ${ey}`;
    return `<path class="connector" data-edge="${i}" data-a="${a}" data-b="${b}" d="${d}"></path><text class="connector-label" data-edge="${i}" x="${(sx+ex)/2}" y="${(sy+ey)/2-5}" text-anchor="middle">${label}</text>`;
  }).join("");
  updateHighlight();
}

function updateHighlight() {
  const view=views[state.view], focus=state.hovered||state.selected;
  let active=null;
  if(state.flow) active=new Set(flows[state.flow].nodes);
  else if(focus) active=related(focus,view);
  els.nodes.querySelectorAll(".arch-node").forEach(n=>{
    const id=n.dataset.id, isMatch=state.search&&matches(id,state.search);
    n.classList.toggle("selected",state.selected===id); n.classList.toggle("active",Boolean(active?.has(id))); n.classList.toggle("dim",Boolean(active&&!active.has(id))); n.classList.toggle("match",Boolean(isMatch));
  });
  els.connectors.querySelectorAll(".connector").forEach(p=>{
    const on=active&&(active.has(p.dataset.a)&&active.has(p.dataset.b)); p.classList.toggle("active",Boolean(on)); p.classList.toggle("dim",Boolean(active&&!on));
  });
  els.connectors.querySelectorAll(".connector-label").forEach(t=>{ const p=els.connectors.querySelector(`.connector[data-edge="${t.dataset.edge}"]`); t.classList.toggle("active",p?.classList.contains("active")); t.classList.toggle("dim",p?.classList.contains("dim")); });
  const count=state.search?uniqueViewNodes(view).filter(id=>matches(id,state.search)).length:uniqueViewNodes(view).length;
  els["result-count"].textContent=state.search?`${count} match${count===1?'':'es'}`:`${uniqueViewNodes(view).length} components · ${view.edges.length} flows`;
}

function renderDetails(id) {
  const c=components[id], view=views[state.view];
  const inbound=view.edges.filter(([,b])=>b===id).map(([a])=>a), outbound=view.edges.filter(([a])=>a===id).map(([,b])=>b);
  const buttons=ids=>ids.length?ids.map(x=>`<button type="button" data-target="${x}">${components[x].name}</button>`).join(""):"<span>None in this view</span>";
  els.details.style.setProperty("--accent",`var(--${c.layer})`);
  els.details.innerHTML=`<span class="detail-badge">${c.status||'implemented'} · ${c.layer}</span><h2>${c.name}</h2><p>${c.purpose}</p><h3>Implementation</h3><p>${c.tech}</p><div class="detail-path">${c.path}</div><h3>Inputs</h3><ul class="detail-list">${c.input.map(x=>`<li>${x}</li>`).join('')}</ul><h3>Outputs</h3><ul class="detail-list">${c.output.map(x=>`<li>${x}</li>`).join('')}</ul><h3>Capabilities</h3><ul class="detail-list">${c.features.map(x=>`<li>${x}</li>`).join('')}</ul><h3>Inbound</h3><div class="detail-links">${buttons(inbound)}</div><h3>Outbound</h3><div class="detail-links">${buttons(outbound)}</div><h3>Limitations</h3><p>${c.limits}</p>`;
  els.details.querySelectorAll("[data-target]").forEach(b=>b.addEventListener("click",()=>{state.selected=b.dataset.target;renderDetails(state.selected);updateHighlight();nodeElement(state.selected)?.focus();}));
}

function render() {
  const view=views[state.view];
  renderTabs(); renderFlows();
  els["view-title"].textContent=view.title; els["view-description"].textContent=view.description; els["diagram-kicker"].textContent=view.kicker; els["view-note"].textContent=view.note;
  renderNodes();
  if(state.selected)renderDetails(state.selected);else els.details.innerHTML=`<div class="details-empty"><span class="details-icon">⌁</span><h2>Select a component</h2><p>Click any block to inspect its responsibility, implementation, evidence, and limitations.</p></div>`;
}

els.search.addEventListener("input",e=>{state.search=e.target.value.trim();updateHighlight();});
els.reset.addEventListener("click",()=>{state.selected=null;state.hovered=null;state.flow=null;state.search="";els.search.value="";render();});
window.addEventListener("resize",()=>requestAnimationFrame(drawEdges));
document.addEventListener("keydown",e=>{if(e.key==="Escape"){state.selected=null;state.flow=null;state.search="";els.search.value="";render();}});
render();
