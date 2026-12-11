import { ArrowDownRight, ArrowUpRight, Box, Circle, FileText, Folder, GitFork, Network, Search, Tag, Waypoints, X } from "lucide-react";
import { Component, lazy, type ReactNode, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { labelOf, noteHref, useResource, withQuery, type List, type Note, type Workspace } from "./api";
import { gsap, MOTION_EASE, useCountUp, useGSAP } from "./motion";
import { Badge, Empty, ErrorBox, Loading, Notice, Row, Segmented, Tags } from "./ui";
import "./graph-workbench.css";

type Node = { id: string; type: string; title: string; label?: string; workspace_id: string; note_id?: string; summary?: string; degree: number; verification_status?: string; tags?: string[]; folder_id?: string; source_type?: string; evidence?: Array<{ note_id: string; version_id?: string; chunk_id?: string; title?: string }>; x?: number; y?: number; z?: number };
type Edge = { id: string; source: string | Node; target: string | Node; type: string; semantic: boolean; score?: number | null; evidence?: unknown[] };
type GraphResponse = { nodes: Node[]; edges: Edge[]; next_cursor?: string; focus_id?: string; mode: string; degraded: boolean; total: number; has_more?: boolean; unavailable_focus?: boolean };
type GraphMode = "3d" | "list";
type GraphPrefs = { mode: GraphMode; range: string; q: string; nodeType: string; relationType: string; depth: string; focus: string; selectedId: string; limit: number };
type GraphState = { nodes: Node[]; links: Edge[] };
const Graph3D = lazy(() => import("./Graph3D"));
const kinds = [["note", "笔记"], ["tag", "标签"], ["folder", "目录"], ["entity", "实体"]];
const relationKinds = [["explicit", "显式"], ["semantic", "语义"]];
const defaults: GraphPrefs = { mode: "3d", range: "neighborhood", q: "", nodeType: "", relationType: "", depth: "1", focus: "", selectedId: "", limit: 120 };
const graphModes = [["3d", "3D"], ["list", "列表"]] satisfies Array<[GraphMode, string]>;
const saved = (key: string, initial: GraphPrefs): GraphPrefs => {
  try {
    const raw = sessionStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : null;
    const candidate = parsed && typeof parsed === "object" ? (parsed as Partial<GraphPrefs>) : {};
    return { ...initial, ...candidate, mode: candidate.mode === "list" ? "list" : "3d" };
  } catch {
    return initial;
  }
};
const edgeId = (endpoint: string | Node) => typeof endpoint === "string" ? endpoint : endpoint.id;
const nodeIcon = (kind: string, size = 17) => kind === "folder" ? <Folder size={size} /> : kind === "tag" ? <Tag size={size} /> : kind === "entity" ? <Circle size={size} /> : <FileText size={size} />;

class CanvasBoundary extends Component<{ children: ReactNode; onError: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onError(); }
  render() { return this.state.failed ? null : this.props.children; }
}

export function GraphPage({ workspace, reducedMotion }: { workspace: Workspace; reducedMotion?: boolean }) {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const isHome = location.pathname === "/";
  const notesOnly = Boolean(workspace.library_root_id);
  const preferenceKey = `graph:${notesOnly ? "notes:" : ""}${workspace.id}`;
  const [prefs, setPrefs] = useState<GraphPrefs>(() => {
    const stored = saved(preferenceKey, notesOnly ? { ...defaults, limit: 48, relationType: "explicit" } : defaults);
    const linkedFocus = params.get("focus_id");
    return { ...stored, focus: linkedFocus || stored.focus,
      selectedId: linkedFocus || stored.selectedId };
  });
  const view = prefs.mode;
  const [debounced, setDebounced] = useState(prefs.q);
  const [revision, setRevision] = useState(0);
  const [dimensions, setDimensions] = useState({ width: 0, height: 0 });
  const [visible, setVisible] = useState(!document.hidden);
  const [systemMotion, setSystemMotion] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  const [selectedEdge, setSelectedEdge] = useState<string>();
  const [highlightedId, setHighlightedId] = useState<string>();
  const [canvasError, setCanvasError] = useState("");
  const section = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const chartFocus = useRef<HTMLButtonElement>(null);
  const detailPanel = useRef<HTMLElement>(null);
  const detailBody = useRef<HTMLDivElement>(null);
  const nodeCountRef = useRef<HTMLElement>(null);
  const linkCountRef = useRef<HTMLElement>(null);
  const semanticCountRef = useRef<HTMLElement>(null);
  const lastTrigger = useRef<HTMLElement | null>(null);
  const lastNodeClick = useRef<{ id: string; at: number; x: number; y: number }>();
  const detailsTitle = useRef<HTMLHeadingElement>(null);
  const patch = (change: Partial<GraphPrefs>) => setPrefs(previous => ({ ...previous, ...change }));
  const mobile = dimensions.width > 0 && dimensions.width < 600;
  const limit = Math.min(200, mobile && !notesOnly ? Math.max(60, prefs.limit - 60) : prefs.limit);
  const relationType = notesOnly && prefs.relationType !== "semantic" ? "explicit" : prefs.relationType;
  const minimalMotion = Boolean(reducedMotion || systemMotion);
  const path = withQuery("/graph", { workspace_id: workspace.id, notes_only: notesOnly || undefined, mode: prefs.range, q: debounced, node_type: notesOnly ? undefined : prefs.nodeType, relation_type: relationType, depth: prefs.depth, focus_id: prefs.range === "neighborhood" ? prefs.focus : undefined, limit });
  const record = useResource<GraphResponse>(path, revision);
  const fallback = useResource<List<Note>>(record.error ? withQuery("/notes", { workspace_id: workspace.id, limit }) : null);
  const graphData = useMemo<GraphState>(() => {
    const nodes = record.data?.nodes || fallback.data?.items?.map(note => ({ id: note.id, note_id: note.id, type: "note", title: note.title, workspace_id: note.workspace_id, summary: note.summary, verification_status: note.verification_status, tags: note.tags, degree: 0 })) || [];
    return { nodes: nodes.map(node => ({ ...node })), links: (record.data?.edges || []).map(edge => ({ ...edge })) };
  }, [record.data, fallback.data]);
  const selected = graphData.nodes.find(node => node.id === prefs.selectedId);
  const edge = graphData.links.find(item => item.id === selectedEdge);
  const activeHighlight = graphData.nodes.some(node => node.id === highlightedId) ? highlightedId : undefined;
  const focusId = activeHighlight || selected?.id || record.data?.focus_id;
  const neighbours = useMemo(() => {
    const ids = new Set<string>();
    for (const link of graphData.links) {
      const source = edgeId(link.source);
      const target = edgeId(link.target);
      if (source === focusId) ids.add(target);
      if (target === focusId) ids.add(source);
    }
    return ids;
  }, [graphData.links, focusId]);
  const focusedNode = graphData.nodes.find(node => node.id === focusId);
  const semanticCount = graphData.links.filter(link => link.semantic).length;
  const chartReady = !record.loading && !fallback.loading;
  const filtersActive = Boolean(prefs.q || (notesOnly ? relationType === "semantic" : prefs.nodeType || relationType));
  const inList = view === "list" || !!record.error;

  useCountUp(nodeCountRef, chartReady ? graphData.nodes.length : null, minimalMotion);
  useCountUp(linkCountRef, chartReady ? graphData.links.length : null, minimalMotion);
  useCountUp(semanticCountRef, chartReady ? semanticCount : null, minimalMotion);

  useGSAP(() => {
    if (minimalMotion || !visible) return;
    const tl = gsap.timeline({ defaults: { ease: MOTION_EASE.out, clearProps: "transform,opacity" } });
    tl.from(".graph-heading", { y: 8, opacity: 0.65, duration: 0.3 }, 0)
      .from(".graph-metric", { y: 10, opacity: 0, duration: 0.34, stagger: 0.05 }, 0.04)
      .from(".graph-frame", { y: 12, opacity: 0.72, duration: 0.38 }, 0.08);
  }, { scope: section, dependencies: [minimalMotion], revertOnUpdate: true });

  useGSAP(() => {
    if (minimalMotion || !visible) return;
    if (detailPanel.current && (selected || edge)) {
      const mobileDrawer = window.innerWidth <= 767;
      gsap.from(detailPanel.current, {
        x: mobileDrawer ? 0 : 18,
        y: mobileDrawer ? 18 : 0,
        opacity: 0,
        duration: 0.28,
        ease: MOTION_EASE.out,
        clearProps: "transform,opacity",
      });
    }
    if (detailBody.current && (selected || edge)) {
      const items = detailBody.current.querySelectorAll(":scope > *");
      gsap.from(items, {
        y: 8,
        opacity: 0,
        duration: 0.28,
        stagger: 0.028,
        ease: MOTION_EASE.out,
        clearProps: "transform,opacity",
      });
    }
    if (chartFocus.current && focusedNode) {
      gsap.from(chartFocus.current, { x: -6, opacity: 0.52, duration: 0.24, ease: MOTION_EASE.out, clearProps: "transform,opacity" });
    }
  }, { scope: section, dependencies: [selected?.id, edge?.id, focusedNode?.id, inList, minimalMotion, visible], revertOnUpdate: true });

  useEffect(() => { sessionStorage.setItem(preferenceKey, JSON.stringify(prefs)); }, [prefs, preferenceKey]);
  useEffect(() => { const timer = window.setTimeout(() => setDebounced(prefs.q), 200); return () => clearTimeout(timer); }, [prefs.q]);
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setDimensions({ width: Math.floor(entry.contentRect.width), height: Math.floor(entry.contentRect.height) }));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const change = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", change);
    return () => document.removeEventListener("visibilitychange", change);
  }, []);
  useEffect(() => {
    const preference = matchMedia("(prefers-reduced-motion: reduce)");
    const change = (event: MediaQueryListEvent) => setSystemMotion(event.matches);
    preference.addEventListener("change", change);
    return () => preference.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    const urlFocus = params.get("focus_id");
    if (urlFocus) setPrefs(previous => previous.focus === urlFocus ? previous : { ...previous, range: "neighborhood", focus: urlFocus, selectedId: urlFocus });
    if (params.get("mode")?.toLowerCase() === "2d") {
      setParams(previous => { const next = new URLSearchParams(previous); next.delete("mode"); return next; }, { replace: true });
    }
  }, [params, setParams]);
  useEffect(() => {
    if (record.data?.unavailable_focus && prefs.range === "neighborhood" && prefs.focus) {
      setCanvasError("无法打开此条目，已载入当前空间。");
      setPrefs(previous => ({ ...previous, focus: "", selectedId: "", range: "overview" }));
      setParams(previous => { const next = new URLSearchParams(previous); next.delete("focus_id"); return next; }, { replace: true });
    }
  }, [record.data, prefs.focus, prefs.range, setParams]);

  function choose(node: Node, trigger?: HTMLElement) {
    lastTrigger.current = trigger || null;
    setHighlightedId(node.id);
    patch({ selectedId: node.id });
    setSelectedEdge(undefined);
    if (trigger) requestAnimationFrame(() => detailsTitle.current?.focus());
  }

  function closeDetails() {
    lastNodeClick.current = undefined;
    setHighlightedId(undefined);
    patch({ selectedId: "" });
    setSelectedEdge(undefined);
    lastTrigger.current?.focus();
  }

  function nodeDestination(node: Node) {
    if (node.type === "note") return noteHref(node.note_id || node.id);
    if (node.type === "tag" || node.type === "folder") return withQuery("/library", {
      workspace_id: workspace.id,
      tag: node.type === "tag" ? node.title : undefined,
      folder: node.type === "folder" ? node.folder_id || node.id : undefined,
    });
  }

  function clickNode(node: Node, event: MouseEvent) {
    const previous = lastNodeClick.current;
    const current = { id: node.id, at: event.timeStamp, x: event.clientX, y: event.clientY };
    if (previous?.id === node.id && (event.detail === 2 ||
        (current.at - previous.at <= 450 && Math.hypot(current.x - previous.x, current.y - previous.y) <= 16))) {
      lastNodeClick.current = undefined;
      const destination = nodeDestination(node);
      if (destination) navigate(destination);
      else choose(node);
      return;
    }
    lastNodeClick.current = current;
    setHighlightedId(node.id);
    if (selected || edge) choose(node);
  }

  function clickEdge(link: Edge) {
    lastNodeClick.current = undefined;
    setHighlightedId(undefined);
    setSelectedEdge(link.id);
    patch({ selectedId: "" });
  }

  function focus(node: Node) {
    setHighlightedId(node.id);
    patch({ range: "neighborhood", focus: node.id, selectedId: node.id, depth: "2" });
    setParams(previous => { const next = new URLSearchParams(previous); next.set("focus_id", node.id); return next; }, { replace: true });
  }

  function switchMode(mode: GraphMode) { lastNodeClick.current = undefined; setCanvasError(""); patch({ mode }); }

  const related = selected ? graphData.links.filter(link => edgeId(link.source) === selected.id || edgeId(link.target) === selected.id).map(link => graphData.nodes.find(node => node.id === (edgeId(link.source) === selected.id ? edgeId(link.target) : edgeId(link.source)))).filter((node): node is Node => !!node) : [];

  return <section className="graph-page graph-workspace" ref={section}>
    <header className="graph-heading">
      <div><h1>{location.pathname === "/graph" ? "专注图谱" : "知识图谱"}</h1><p><span className="graph-space-name">{workspace.name}</span><span className="graph-header-divider" />{prefs.range === "neighborhood" ? "邻域视图" : "全库视图"}</p></div>
      <div className="heading-actions"><Segmented label="图谱范围" values={[["neighborhood", "邻域"], ["overview", "全库概览"]]} value={prefs.range} onChange={range => patch({ range })} />{isHome && workspace.library_root_id && <Link className="button focus-link" to={withQuery("/library", { folder: workspace.library_root_id, workspace_id: workspace.id })}>浏览 IT 知识库 <Folder size={15} /></Link>}{isHome && <Link className="button focus-link" to={withQuery("/graph", { focus_id: selected?.id || prefs.focus || focusedNode?.id, workspace_id: workspace.id })}>专注图谱 <ArrowUpRight size={15} /></Link>}</div>
    </header>
    <dl className="graph-metrics" aria-label="当前图谱计数" aria-busy={!chartReady}>
      <div className="graph-metric"><dt><span className="graph-metric-icon" aria-hidden="true"><Network size={17} /></span>可见节点</dt><dd ref={nodeCountRef}>{chartReady ? graphData.nodes.length : "—"}</dd></div>
      <div className="graph-metric"><dt><span className="graph-metric-icon" aria-hidden="true"><GitFork size={17} /></span>可见关联</dt><dd ref={linkCountRef}>{chartReady ? graphData.links.length : "—"}</dd></div>
      <div className="graph-metric graph-metric-semantic"><dt><span className="graph-metric-icon" aria-hidden="true"><Waypoints size={17} /></span>语义关联</dt><dd ref={semanticCountRef}>{chartReady ? semanticCount : "—"}</dd></div>
    </dl>
    <div className="graph-frame">
      <div className="graph-workbench">
        <div className="graph-toolbar">
          <label className="input-icon"><Search size={16} /><input placeholder="筛选节点" aria-label="筛选节点" value={prefs.q} onChange={event => patch({ q: event.target.value })} /></label>
          {!notesOnly && <select aria-label="节点类型" value={prefs.nodeType} onChange={event => patch({ nodeType: event.target.value })}><option value="">所有类型</option>{kinds.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select>}
          <select aria-label="关系类型" value={relationType} onChange={event => patch({ relationType: event.target.value })}>{!notesOnly && <option value="">所有关系</option>}<option value="explicit">{notesOnly ? "笔记链接" : "显式关联"}</option><option value="semantic">语义关联</option></select>
          {prefs.range === "neighborhood" && <select aria-label="邻域深度" value={prefs.depth} onChange={event => patch({ depth: event.target.value })}><option value="1">一跳</option><option value="2">两跳</option></select>}
          <div className="graph-toolbar-modes"><Segmented label="图谱视图" values={graphModes} value={inList ? "list" : view} onChange={mode => switchMode(mode as GraphMode)} /></div>
        </div>
        {canvasError && <Notice>{canvasError}</Notice>}
        {record.error && <ErrorBox message="图谱暂不可用，正在显示知识库条目。" retry={() => setRevision(value => value + 1)} />}
        <div className="graph-canvas" ref={canvas}>
          {(record.loading || fallback.loading) && <Loading label="正在载入图谱" />}
          {!record.loading && !fallback.loading && !graphData.nodes.length && <Empty
            title={filtersActive ? "没有匹配的节点" : "还没有知识条目"}
            body={prefs.q ? `当前筛选「${prefs.q}」未匹配任何节点。` : undefined}
            action={filtersActive ? <button className="button" onClick={() => patch({ q: "", nodeType: "", relationType: "" })}>清除筛选</button> : <Link className="button primary" to="/imports">导入第一份资料</Link>}
          />}
          {graphData.nodes.length > 0 && inList && <div className="graph-list rows">{graphData.nodes.map(node => <Row key={node.id} icon={nodeIcon(node.type)} title={node.title} subtitle={node.summary} meta={<>{labelOf(node.type)} · {node.degree || 0} 项关联</>} onClick={() => choose(node, document.activeElement as HTMLElement)} />)}</div>}
          {graphData.nodes.length > 0 && !inList && dimensions.width > 0 && view === "3d" && (
            <CanvasBoundary key="3d" onError={() => { patch({ mode: "list" }); setCanvasError("3D 画布不可用，已切换到列表。"); }}>
              <Suspense fallback={<Loading label="正在加载 3D 视图" />}><Graph3D nodes={graphData.nodes} edges={graphData.links} width={dimensions.width} height={dimensions.height} focusId={focusId} highlightId={activeHighlight} neighbourIds={neighbours} onNode={clickNode} onEdge={clickEdge} onBackground={closeDetails} visible={visible} reducedMotion={minimalMotion} /></Suspense>
            </CanvasBoundary>
          )}
        </div>
        <footer className="graph-footer">
          <div className="graph-legend" role="group" aria-label="图谱图例">
            {notesOnly ? <span><i className="legend-note" />笔记</span> : kinds.map(([id, name]) => <button key={id} type="button" aria-label={`按${name}筛选`} aria-pressed={prefs.nodeType === id} onClick={() => patch({ nodeType: prefs.nodeType === id ? "" : id })}><i className={"legend-" + id} />{name}</button>)}
            {relationKinds.map(([id, name]) => <button key={id} type="button" aria-label={`按${name}关联筛选`} aria-pressed={relationType === id} onClick={() => patch({ relationType: relationType === id ? "" : id })}><i className={"legend-" + id} />{notesOnly && id === "explicit" ? "笔记链接" : name}</button>)}
          </div>
          <div className="graph-footer-context">
            {record.data?.degraded && <span className="graph-data-fallback" title="由本机业务数据库提供图谱">业务库视图</span>}
            {filtersActive && <button className="link-button graph-clear-filters" onClick={() => patch({ q: "", nodeType: "", relationType: "" })}>重置筛选</button>}
            {record.data?.has_more && limit < 200 && <button className="link-button" onClick={() => patch({ limit: prefs.limit + (mobile ? 30 : 60) })}>加载更多</button>}
            {focusedNode && !inList && <button ref={chartFocus} className="link-button graph-footer-focus" title={focusedNode.title} onClick={() => choose(focusedNode, document.activeElement as HTMLElement)}><ArrowDownRight size={14} /><span>{focusedNode.title}</span>{activeHighlight && <small>{neighbours.size} 个相邻节点</small>}</button>}
          </div>
        </footer>
      </div>
      {(selected || edge) && <aside className="graph-detail" ref={detailPanel} aria-label="图谱详情">
        <div className="detail-top"><span className="detail-kind"><span className="graph-detail-icon">{selected ? nodeIcon(selected.type, 17) : <GitFork size={17} />}</span>{labelOf(selected?.type || (edge?.semantic ? "semantic" : "explicit"))}</span><button className="icon-button" onClick={closeDetails} aria-label="关闭详情"><X size={18} /></button></div>
        <div className="graph-detail-body" ref={detailBody}>
        {selected ? <>
          <h2 tabIndex={-1} ref={detailsTitle}>{selected.title}</h2><p className="muted">{workspace.name}</p>
          <div className="note-meta">{selected.verification_status && <Badge value={selected.verification_status} />}{selected.source_type && <span className="muted">{labelOf(selected.source_type)}</span>}</div>
          {selected.summary && <p className="detail-summary">{selected.summary}</p>}
          <Tags tags={selected.tags} links />
          <div className="detail-actions">{selected.type === "note" ? <Link className="button primary" to={noteHref(selected.note_id || selected.id)}>打开笔记 <ArrowUpRight size={15} /></Link> : selected.type === "tag" || selected.type === "folder" ? <Link className="button primary" to={withQuery("/library", selected.type === "tag" ? { tag: selected.title } : { folder: selected.folder_id || selected.title })}>打开知识库</Link> : null}<button className="button" onClick={() => focus(selected)}>展开邻域</button></div>
          <h3>关联条目 <span className="muted">{related.length}</span></h3>
          <div className="rows">{related.slice(0, 12).map(node => <Row key={node.id} title={node.title} icon={nodeIcon(node.type, 15)} onClick={() => choose(node, document.activeElement as HTMLElement)} />)}</div>
          {!!selected.evidence?.length && <><h3>引用片段</h3><div className="rows">{selected.evidence.slice(0, 5).map((citation, index) => <Row key={index} title={citation.title || "来源片段"} to={noteHref(citation.note_id, citation.version_id, citation.chunk_id)} />)}</div></>}
        </> : edge && <>
          <h2 tabIndex={-1} ref={detailsTitle}>{edge.semantic ? "语义关联" : "显式关联"}</h2>
          {typeof edge.score === "number" && <p>相似度 {Math.round(edge.score * 100)}%</p>}
          <div className="rows">{[edge.source, edge.target].map(endpoint => graphData.nodes.find(node => node.id === edgeId(endpoint))).filter((node): node is Node => !!node).map(node => <Row key={node.id} title={node.title} icon={<Box size={16} />} onClick={() => choose(node)} />)}</div>
          {edge.evidence?.map((evidence, index) => {
            const item = typeof evidence === "object" && evidence ? evidence as Record<string, unknown> : null;
            return <div key={index} className="evidence">{item ? <><p>{String(item.text || item.snippet || item.reason || item.title || "来源片段")}</p>{typeof item.note_id === "string" && <Link to={noteHref(item.note_id, typeof item.version_id === "string" ? item.version_id : undefined, typeof item.chunk_id === "string" ? item.chunk_id : undefined)}>定位原文</Link>}</> : String(evidence)}</div>;
          })}
        </>}
        </div>
      </aside>}
    </div>
  </section>;
}
