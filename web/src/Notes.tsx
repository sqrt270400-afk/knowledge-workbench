import { ArrowDownRight, Archive, BookOpen, ChevronDown, ChevronRight, Clock3, FileText, Folder as FolderIcon, GitFork, Link2, ListTodo, Pencil, Plus, Search, Upload } from "lucide-react";
import { diffLines } from "diff";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { Link, useBlocker, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { ApiError, api, type Chunk, errorMessage, type Folder, formatDate, labelOf, type List, type Note, noteHref, type Project, type Session, splitTags, type Task, useResource, type Version, withQuery, type Workspace } from "./api";
import { Badge, CopyButton, Empty, ErrorBox, Field, Loading, Modal, Notice, Page, Row, Segmented, submit, Tags, useAction } from "./ui";
import { Markdown } from "./markdown";
import { gsap, ScrollTrigger, useGSAP, useStaggerReveal } from "./motion";
import "./content-workbench.css";

type Props = { workspace: Workspace; session: Session };
const parts = () => window.location.pathname.split("/").filter(Boolean);
const sourceTypes = ["personal", "manual", "markdown", "rich_text", "pdf", "word", "image", "code", "log", "web", "conversation", "task", "incident"];
const slim = (content?: string) => content?.replace(/^[\s#*-]+/gm, "").replace(/\s+/g, " ").slice(0, 155);
type CatalogFolder = Folder & { note_count?: number };
type FolderIndex = List<CatalogFolder> & { note_count?: number; archived_count?: number; tags?: string[] };
type NoteSummary = Omit<Note, "body_md"> & { body_md?: string };
type NoteIndex = List<NoteSummary> & { total?: number };
type AdditionalNotes = { scope: string; items: NoteSummary[]; cursor?: string; loading?: boolean; error?: string };

function folderTrail(map: Map<string, CatalogFolder>, id?: string) {
  const path: CatalogFolder[] = [];
  const visited = new Set<string>();
  let node = id ? map.get(id) : undefined;
  while (node && !visited.has(node.id)) {
    path.unshift(node);
    visited.add(node.id);
    node = node.parent_id ? map.get(node.parent_id) : undefined;
  }
  return path;
}

function catalogName(item: CatalogFolder) {
  return item.name === "IT" && !item.parent_id ? "IT 知识库" : item.name;
}

export function Library({ workspace }: Props) {
  const [params, setParams] = useSearchParams();
  const [revision, setRevision] = useState(0);
  const [queryInput, setQueryInput] = useState("");
  const [query, setQuery] = useState("");
  const [folderQuery, setFolderQuery] = useState("");
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [additionalNotes, setAdditionalNotes] = useState<AdditionalNotes>();
  const [folderDialog, setFolderDialog] = useState(false);
  const [folderName, setFolderName] = useState("");
  const [marked, setMarked] = useState<string[]>([]);
  const [bulk, setBulk] = useState("");
  const [bulkValue, setBulkValue] = useState("");
  const action = useAction();
  const rowsRef = useRef<HTMLDivElement>(null);
  const folder = params.get("folder") || "";
  const tag = params.get("tag") || "";
  const archived = params.get("archived") === "true";
  const folders = useResource<FolderIndex>(withQuery("/folders", { workspace_id: workspace.id, include_counts: true }), revision);
  const noteQuery = {
    workspace_id: workspace.id, folder_id: folder, tag, source_type: params.get("type"),
    verification_status: params.get("verification"), q: query, archived,
    recursive: true, include_body: false, limit: 48,
  };
  const notesPath = withQuery("/notes", noteQuery);
  const notes = useResource<NoteIndex>(notesPath, revision);
  const pageScope = `${notesPath}:${revision}`;
  const appended = additionalNotes?.scope === pageScope ? additionalNotes : undefined;
  const list = [...(notes.data?.items || []), ...(appended?.items || [])];
  const cursor = appended ? appended.cursor : notes.data?.next_cursor;
  const count = notes.data?.total ?? list.length;
  const folderItems = folders.data?.items || [];
  const folderById = useMemo(() => new Map(folders.data?.items.map(item => [item.id, item]) ?? []), [folders.data]);
  const directory = useMemo(() => {
    const groups = new Map<string, CatalogFolder[]>();
    for (const item of folderById.values()) {
      const parent = item.parent_id && folderById.has(item.parent_id) ? item.parent_id : "";
      const group = groups.get(parent) ?? [];
      group.push(item);
      groups.set(parent, group);
    }
    return groups;
  }, [folderById]);
  const folderMatches = useMemo(() => {
    const needle = folderQuery.trim().toLocaleLowerCase();
    if (!needle) return null;
    const matches = new Set<string>();
    for (const item of folderById.values()) {
      if (catalogName(item).toLocaleLowerCase().includes(needle)) {
        folderTrail(folderById, item.id).forEach(parent => matches.add(parent.id));
      }
    }
    return matches;
  }, [folderById, folderQuery]);
  const trail = folderTrail(folderById, folder);
  const folderTitle = trail.length ? catalogName(trail[trail.length - 1]) : "全部笔记";
  const tags = folders.data?.tags || [];
  const actionLink = withQuery("/notes/new", { folder });
  useStaggerReveal(rowsRef, ".selectable-row", [pageScope, list.length], { y: 7, stagger: 0.022, duration: 0.28 });
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(queryInput.trim()), 180);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  const setFilter = (key: string, value: string) => { setParams(previous => { const next = new URLSearchParams(previous); if (value) next.set(key, value); else next.delete(key); return next; }); setMarked([]); };
  const selectFolder = (id: string) => { setFilter("folder", id); setDirectoryOpen(false); };
  const createFolder = () => action.run(() => api<Folder>("/folders", "POST", { workspace_id: workspace.id, name: folderName, parent_id: folder || undefined }), newFolder => { setFolderDialog(false); setFolderName(""); setRevision(value => value + 1); setFilter("folder", newFolder.id); });
  const bulkApply = () => action.run(async () => {
    for (const note of list.filter(item => marked.includes(item.id))) {
      const payload = bulk === "archive" ? { archived: true } : bulk === "tag" ? { tags: [...new Set([...(note.tags || []), ...splitTags(bulkValue)])] } : { folder_id: bulkValue || null };
      await api("/notes/" + note.id, "PATCH", { ...payload, base_version_id: note.current_version_id });
    }
  }, () => { setBulk(""); setMarked([]); setRevision(value => value + 1); });
  async function loadMore() {
    if (!cursor || appended?.loading) return;
    const currentItems = appended?.items ?? [];
    setAdditionalNotes({ scope: pageScope, items: currentItems, cursor, loading: true });
    try {
      const next = await api<NoteIndex>(withQuery("/notes", { ...noteQuery, cursor }));
      const received = new Set(list.map(item => item.id));
      setAdditionalNotes(previous => previous?.scope === pageScope ? { scope: pageScope, items: [...currentItems, ...next.items.filter(item => !received.has(item.id))], cursor: next.next_cursor } : previous);
    } catch (reason) {
      setAdditionalNotes(previous => previous?.scope === pageScope ? { scope: pageScope, items: currentItems, cursor, error: errorMessage(reason) } : previous);
    }
  }

  function drawFolders(parent = "", depth = 0): React.ReactNode {
    const items = (directory.get(parent) || []).filter(item => !folderMatches || folderMatches.has(item.id));
    if (!items.length || depth > 30) return null;
    return <ul className="library-directory-list">{items.map(item => {
      const kids = directory.get(item.id) || [];
      const hasChildren = kids.some(child => !folderMatches || folderMatches.has(child.id));
      const open = hasChildren && (Boolean(folderMatches) || (expanded[item.id] ?? (depth === 0 || trail.some(ancestor => ancestor.id === item.id))));
      const name = catalogName(item);
      return <li key={item.id}>
        <div className="library-directory-row">
          {hasChildren && !folderMatches ? <button className="library-directory-arrow" type="button" aria-label={`${open ? "收起" : "展开"}${name}`} aria-expanded={open} onClick={() => setExpanded(previous => ({ ...previous, [item.id]: !open }))}>{open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</button> : <span className="library-directory-spacer" />}
          <button type="button" className={`tree-item${folder === item.id ? " selected" : ""}`} aria-current={folder === item.id ? "true" : undefined} onClick={() => selectFolder(item.id)}>
            <FolderIcon size={16} aria-hidden="true" /><span className="library-directory-name">{name}</span>
            {item.note_count !== undefined && <span className="library-directory-count" aria-label={`${item.note_count} 条笔记`}>{item.note_count}</span>}
          </button>
        </div>
        {open && drawFolders(item.id, depth + 1)}
      </li>;
    })}</ul>;
  }

  return <Page title="知识库" description={workspace.name} actions={<><Link className="button" to="/imports"><Upload size={16} />导入资料</Link><Link className="button primary" to={actionLink}><Plus size={16} />新建笔记</Link></>}>
    <div className="library-grid library-workbench">
      <aside className={`library-tree${directoryOpen ? " library-directory-open" : ""}`} aria-label="知识库目录">
        <div className="section-label"><h2>目录</h2><button className="icon-button" type="button" aria-label="新建目录" onClick={() => setFolderDialog(true)}><Plus size={17} /></button></div>
        <button className="button library-directory-toggle" type="button" aria-expanded={directoryOpen} aria-controls="library-directory-panel" onClick={() => setDirectoryOpen(previous => !previous)}><FolderIcon size={16} aria-hidden="true" /><span>目录 · {folderTitle}</span><ChevronDown size={16} aria-hidden="true" /></button>
        <div className="library-directory-panel" id="library-directory-panel">
          <label className="input-icon library-directory-search"><Search size={16} aria-hidden="true" /><input placeholder="搜索目录" aria-label="搜索目录" value={folderQuery} onChange={event => setFolderQuery(event.target.value)} /></label>
          <div className="library-directory-scroll">
            <button type="button" className={!folder ? "tree-item selected" : "tree-item"} aria-current={!folder ? "true" : undefined} onClick={() => selectFolder("")}><BookOpen size={16} aria-hidden="true" /><span className="library-directory-name">全部笔记</span>{folders.data?.note_count !== undefined && <span className="library-directory-count">{folders.data.note_count}</span>}</button>
            {folders.loading && <Loading label="正在加载目录" />}
            <ErrorBox message={folders.error} retry={() => setRevision(value => value + 1)} />
            {folderMatches && !folderMatches.size ? <p className="muted library-directory-empty">没有匹配的目录</p> : drawFolders()}
          </div>
        </div>
      </aside>
      <section className="content-paper library-index" aria-label="笔记列表">
        <div className="content-strip library-strip">
          <div className="content-strip-title"><FileText size={17} aria-hidden="true" /><h2>{folderTitle}</h2><span className="library-list-count" role="status">{notes.loading ? "正在加载" : `${count} 条笔记`}</span></div>
          {!!tag && <button className="tag tag-active" aria-label={`清除标签筛选 ${tag}`} onClick={() => setFilter("tag", "")}>{tag}</button>}
        </div>
        {!!trail.length && <nav className="library-trail" aria-label="当前目录"><button className="link-button" type="button" onClick={() => selectFolder("")}>全部笔记</button>{trail.map((item, index) => <span key={item.id}><ChevronRight size={14} aria-hidden="true" />{index + 1 === trail.length ? <span aria-current="location">{catalogName(item)}</span> : <button className="link-button" type="button" onClick={() => selectFolder(item.id)}>{catalogName(item)}</button>}</span>)}</nav>}
        <div className="filter-toolbar library-filters"><label className="input-icon"><Search size={16} aria-hidden="true" /><input placeholder="搜索笔记标题或正文" aria-label="搜索笔记" maxLength={180} value={queryInput} onChange={event => { setQueryInput(event.target.value); setMarked([]); }} /></label><select aria-label="来源类型" value={params.get("type") || ""} onChange={event => setFilter("type", event.target.value)}><option value="">全部来源</option>{sourceTypes.map(type => <option value={type} key={type}>{labelOf(type)}</option>)}</select><select aria-label="验证状态" value={params.get("verification") || ""} onChange={event => setFilter("verification", event.target.value)}><option value="">验证状态</option><option value="verified">已验证</option><option value="unverified">待验证</option></select>{!!tags.length && <select aria-label="标签" value={tag} onChange={event => setFilter("tag", event.target.value)}><option value="">全部标签</option>{tags.map(item => <option value={item} key={item}>{item}</option>)}</select>}<label className="checkbox"><input type="checkbox" checked={archived} onChange={event => setFilter("archived", event.target.checked ? "true" : "")} />已归档</label></div>
        {!!marked.length && <div className="filter-toolbar bulk-bar"><strong>选中 {marked.length} 条</strong><button className="button small" onClick={() => { setBulkValue(""); setBulk("move"); }}>移动</button><button className="button small" onClick={() => { setBulkValue(""); setBulk("tag"); }}>加标签</button><button className="button small" onClick={() => setBulk("archive")}>归档</button><button className="link-button" onClick={() => setMarked([])}>取消选择</button></div>}
        {notes.loading && <Loading />}{notes.error && <ErrorBox message={notes.error} retry={() => setRevision(value => value + 1)} />}
        {!notes.loading && !notes.error && !list.length && <Empty title={tag || query || params.get("type") || params.get("verification") ? "没有匹配的笔记" : archived ? "还没有归档笔记" : "这个目录还没有笔记"} action={tag || query || params.get("type") || params.get("verification") ? <button className="button" onClick={() => { setParams(previous => { const next = new URLSearchParams(previous); ["tag", "type", "verification"].forEach(key => next.delete(key)); return next; }); setQueryInput(""); setQuery(""); }}>清除筛选</button> : <Link className="button primary" to={actionLink}>新建笔记</Link>} />}
        <div className="rows content-rows" ref={rowsRef}>{list.map(note => {
          const notePath = folderTrail(folderById, note.folder_id).map(catalogName).join(" / ");
          return <div className="selectable-row" key={note.id}><input type="checkbox" className="row-check" aria-label={"选择 " + note.title} checked={marked.includes(note.id)} onChange={event => setMarked(previous => event.target.checked ? [...previous, note.id] : previous.filter(id => id !== note.id))} /><Row to={noteHref(note.id)} title={note.title} icon={<FileText size={17} />} subtitle={<>{notePath && note.folder_id !== folder && <span className="library-note-path">{notePath}</span>}<span className="library-summary">{note.summary || slim(note.body_md)}</span><Tags tags={note.tags} /></>} meta={<><Badge value={note.verification_status} /><span>{formatDate(note.updated_at)}</span></>} /></div>;
        })}</div>
        {appended?.error && <ErrorBox message={appended.error} />}
        {cursor && <div className="library-list-more"><span className="muted">已显示 {list.length} 条</span><button className="button" type="button" disabled={appended?.loading} onClick={() => void loadMore()}>{appended?.loading ? "加载中…" : "加载更多笔记"}</button></div>}
      </section>
    </div>
    {folderDialog && <Modal title="新建目录" onClose={() => setFolderDialog(false)}><form className="form-stack" onSubmit={submit(() => void createFolder())}><Field label="目录名称"><input autoFocus value={folderName} required onChange={event => setFolderName(event.target.value)} /></Field><ErrorBox message={action.error} /><button className="button primary" disabled={action.busy}>创建目录</button></form></Modal>}
    {bulk && <Modal title={bulk === "archive" ? "归档笔记" : bulk === "move" ? "移动笔记" : "添加标签"} onClose={() => setBulk("")}><form className="form-stack" onSubmit={submit(() => void bulkApply())}><p>此操作会更新 {marked.length} 条笔记。</p>{bulk === "move" && <Field label="目标目录"><select value={bulkValue} onChange={event => setBulkValue(event.target.value)}><option value="">无目录</option>{folderItems.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>}{bulk === "tag" && <Field label="标签"><input value={bulkValue} onChange={event => setBulkValue(event.target.value)} required /></Field>}<ErrorBox message={action.error} /><button className="button primary" disabled={action.busy}>确认</button></form></Modal>}
  </Page>;
}

function NoteBody({ body, title, chunks, target }: { body: string; title: string; chunks?: Chunk[]; target?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const progress = useRef<HTMLDivElement>(null);
  const meter = useRef<HTMLSpanElement>(null);
  useGSAP(() => {
    const root = ref.current;
    const reading = content.current;
    const track = progress.current;
    const fill = meter.current;
    const scroller = root?.closest<HTMLElement>("main");
    if (!reading || !track || !fill || !scroller) return;
    const scale = gsap.quickSetter(fill, "scaleX");
    const clampProgress = gsap.utils.clamp(0, 1);
    let lastPercent = -1;
    const update = (trigger: ScrollTrigger) => {
      const ratio = clampProgress(trigger.progress);
      scale(ratio);
      const percent = Math.round(ratio * 100);
      if (percent !== lastPercent) {
        lastPercent = percent;
        track.setAttribute("aria-valuenow", String(percent));
      }
    };
    const trigger = ScrollTrigger.create({
      trigger: reading,
      scroller,
      start: "clamp(top top)",
      end: "clamp(bottom bottom)",
      onUpdate: update,
      onRefresh: instance => {
        track.hidden = reading.offsetHeight <= scroller.clientHeight;
        update(instance);
      },
    });
    const resize = new ResizeObserver(() => trigger.refresh());
    resize.observe(reading);
    resize.observe(scroller);
    return () => {
      resize.disconnect();
      trigger.kill();
      track.hidden = true;
      fill.style.removeProperty("transform");
    };
  }, { scope: ref, dependencies: [body], revertOnUpdate: true });
  useEffect(() => {
    if (!target) return;
    const timer = setTimeout(() => ref.current?.querySelector(".citation-target")?.scrollIntoView({ block: "center", behavior: "auto" }), 80);
    return () => clearTimeout(timer);
  }, [target, chunks]);
  const cited = target && chunks?.find(item => (item.id || item.chunk_id) === target || item.anchor === target);
  const anchor = cited && typeof cited.anchor === "object" ? cited.anchor : undefined;
  const highlight = anchor?.line_start ? { start: anchor.line_start, end: anchor.line_end || anchor.line_start } : undefined;
  const excerpt = cited && !highlight ? cited.text || cited.body_md || cited.content : undefined;
  return <div ref={ref}>
    {excerpt && <div className="citation-target"><span className="caption">所引用的原文片段</span><Markdown attachmentPreviews>{excerpt}</Markdown></div>}
    <div className="reading-progress" ref={progress} role="progressbar" aria-label="笔记阅读进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={0} hidden><span ref={meter} /></div>
    <div ref={content}><Markdown highlight={highlight} pageTitle={title} attachmentPreviews>{body}</Markdown></div>
  </div>;
}

export function NoteReader({ workspace, session }: Props) {
  const id = parts()[1];
  const [params] = useSearchParams();
  const versionId = params.get("version_id") || params.get("version") || undefined;
  const anchor = params.get("chunk_id") || params.get("chunk") || undefined;
  const [task, setTask] = useState<{ title: string; item: string }>();
  const [project, setProject] = useState(workspace.project_id || "");
  const [detailTab, setDetailTab] = useState("body");
  const [revision, setRevision] = useState(0);
  const record = useResource<Note>("/notes/" + id, revision);
  const version = useResource<Version>(versionId && versionId !== record.data?.current_version_id ? `/notes/${id}/versions/${versionId}` : null, revision);
  const projects = useResource<List<Project>>(task ? "/projects" : null);
  const action = useAction();
  const navigate = useNavigate();
  const note = record.data;
  const source = note?.source ?? {};
  const versionSelected = version.data;
  const body = versionSelected?.body_md || note?.body_md || "";
  const fallbackTodos = body.split("\n").map((line, index) => ({ match: /^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/.exec(line), index })).filter(row => row.match).map(row => ({ title: row.match![2], id: String(row.index + 1), line: row.index + 1, checked: row.match![1] !== " " }));
  const todo = versionSelected?.todo_items || note?.todo_items || fallbackTodos;
  const create = () => task && project && action.run(() => api<Task>(`/projects/${project}/tasks`, "POST", { title: task.title, description: "来自笔记待办", source_note_id: id, source_version_id: versionSelected?.id || note?.current_version_id, source_item_id: task.item }), created => navigate(`/projects/${project}/tasks/${created.id}`));
  if (record.loading || version.loading) return <Page title="笔记"><Loading /></Page>;
  if (!note || version.error) return <Page title="无法打开此条目" back={{ to: "/library", label: "知识库" }}><ErrorBox message={record.error || version.error} retry={() => setRevision(value => value + 1)} /></Page>;
  const attachmentId = typeof source.attachment_id === "string" ? source.attachment_id : undefined;
  const url = typeof source.url === "string" && /^https?:\/\//i.test(source.url) ? source.url : typeof source.source_url === "string" && /^https?:\/\//i.test(source.source_url) ? source.source_url : undefined;
  const relationships = [...(note.inbound || []), ...(note.outbound || [])];
  return <Page title={versionSelected?.title || note.title} description={(session.workspaces.find(item => item.id === note.workspace_id)?.name || workspace.name) + " · " + labelOf(note.source_type)} back={{ to: withQuery("/library", { workspace_id: note.workspace_id, folder: note.folder_id }), label: "知识库" }} actions={<><Link className="button" to={`/notes/${id}/history`}><Clock3 size={16} />版本历史</Link><Link className="button primary" to={`/notes/${id}/edit`}><Pencil size={16} />编辑</Link></>}>
    {versionSelected && <Notice>正在查看历史版本。 <Link to={noteHref(id)}>查看当前版本</Link></Notice>}
    <div className="mobile-detail-tabs"><Segmented label="笔记详情" values={[["body", "内容"], ["sources", "来源与关联"]]} value={detailTab} onChange={setDetailTab} /></div>
    <div className={`reading-grid document-workbench detail-tab-${detailTab}`}>
      <article className="reader document-paper content-paper">
        <div className="note-meta"><Badge value={note.verification_status} /><Tags tags={note.tags} links />{note.index_status && <span className="muted note-index-state">索引 · {labelOf(note.index_status)}</span>}</div>
        <NoteBody body={body} title={versionSelected?.title || note.title} chunks={versionSelected?.chunks || note.chunks} target={anchor} />
        {!!todo.length && <section className="content-section"><h2>笔记待办</h2><div className="rows">{todo.map(item => {
          const existing = note.tasks?.find(entry => entry.source_item_id === item.id || entry.source_item_id === String(item.line));
          return <div className="task-inline" key={item.id}><Row title={item.title} icon={<ListTodo size={17} />} meta={item.checked ? "已勾选" : undefined} />{existing ? <Link className="button small" to={`/projects/${existing.project_id}/tasks/${existing.id}`}>打开任务</Link> : <button className="button small" onClick={() => setTask({ item: item.id, title: item.title })}>创建任务</button>}</div>;
        })}</div></section>}
      </article>
      <aside className="reader-aside evidence-rail">
        <section>
          <div className="content-strip-title"><FileText size={17} aria-hidden="true" /><h2>来源与验证</h2></div>
          <dl className="facts"><dt>资料类型</dt><dd>{labelOf(note.source_type)}</dd><dt>最近更新</dt><dd>{formatDate(note.updated_at)}</dd><dt>复核日期</dt><dd>{formatDate(note.review_due_at)}</dd><dt>验证状态</dt><dd>{labelOf(note.verification_status)}</dd>{(note.verification_evidence || note.evidence) && <><dt>验证证据</dt><dd>{note.verification_evidence || note.evidence}</dd></>}</dl>
          {(url || attachmentId) && <div className="evidence-actions">
            {url && <a className="button" href={url} target="_blank" rel="noreferrer">打开来源 <ArrowDownRight size={14} /></a>}
            {attachmentId && <a className="button" href={"/api/v1/attachments/" + encodeURIComponent(attachmentId)}>下载原件</a>}
          </div>}
        </section>
        <section>
          <div className="content-strip-title"><GitFork size={17} aria-hidden="true" /><h2>关联条目</h2></div>
          {!!relationships.length && <div className="rows">{relationships.map((link, index) => <Row key={index} icon={<Link2 size={15} />} title={link.title || "关联笔记"} to={noteHref(link.note_id || link.id || (link.target_note_id === id ? link.source_note_id : link.target_note_id) || id)} />)}</div>}
          <div className="evidence-actions"><Link className="button" to={withQuery("/graph", { focus_id: id, workspace_id: note.workspace_id })}>查看关联</Link></div>
        </section>
      </aside>
    </div>
    {task && <Modal title="从待办创建任务" onClose={() => setTask(undefined)}><form className="form-stack" onSubmit={submit(() => void create())}><p>{task.title}</p><Field label="目标项目"><select required value={project} onChange={event => setProject(event.target.value)}><option value="">请选择项目</option>{projects.data?.items?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>{!projects.loading && !projects.data?.items?.length && <Link to="/projects?new=1">创建项目</Link>}<ErrorBox message={action.error} /><button className="button primary" disabled={!project || action.busy}>创建任务</button></form></Modal>}
  </Page>;
}

const blank = { title: "", body_md: "", folder_id: "", tags: "", source_type: "manual", verification_status: "unverified", review_due_at: "", verification_evidence: "", environment: "", links: "", source_url: "" };
type Editor = typeof blank;
export function NoteEditor({ workspace }: Props) {
  const location = useLocation();
  const [params] = useSearchParams();
  const id = parts()[1] === "new" ? "" : parts()[1];
  const [values, setValues] = useState<Editor>({ ...blank, folder_id: params.get("folder") || "" });
  const [original, setOriginal] = useState<Editor>(values);
  const [preview, setPreview] = useState("edit");
  const [version, setVersion] = useState<string>();
  const [conflict, setConflict] = useState<Note>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const saveKey = useRef(crypto.randomUUID());
  const ignoreBlocker = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const record = useResource<Note>(id ? "/notes/" + id : null);
  const editorWorkspace = record.data?.workspace_id || workspace.id;
  const folders = useResource<List<Folder>>(withQuery("/folders", { workspace_id: editorWorkspace }));
  const notes = useResource<List<Note>>(withQuery("/notes", { workspace_id: editorWorkspace, limit: 80 }));
  const navigate = useNavigate();
  const changed = JSON.stringify(values) !== JSON.stringify(original);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => changed && !ignoreBlocker.current && currentLocation.pathname !== nextLocation.pathname);
  const change = <K extends keyof Editor>(key: K, value: Editor[K]) => { saveKey.current = crypto.randomUUID(); setValues(previous => ({ ...previous, [key]: value })); };
  useEffect(() => {
    const data = record.data;
    if (!data) return;
    const populated: Editor = { ...blank, title: data.title, body_md: data.body_md, folder_id: data.folder_id || "", tags: (data.tags || []).join(", "), source_type: data.source_type || "manual", verification_status: data.verification_status || "unverified", review_due_at: data.review_due_at?.slice(0, 10) || "", verification_evidence: data.verification_evidence || data.evidence || "", environment: data.environment || "", links: (data.links || []).map(link => typeof link === "string" ? link : link.target_note_id || link.note_id || "").filter(Boolean).join(", "), source_url: String(data.source?.url || data.source?.source_url || "") };
    setValues(populated); setOriginal(populated); setVersion(data.current_version_id);
  }, [record.data]);
  useEffect(() => {
    if (!changed) return;
    const confirm = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", confirm);
    return () => window.removeEventListener("beforeunload", confirm);
  }, [changed]);
  function insert(text: string) {
    const area = inputRef.current;
    const start = area?.selectionStart ?? values.body_md.length;
    const end = area?.selectionEnd ?? start;
    change("body_md", values.body_md.slice(0, start) + text + values.body_md.slice(end));
    requestAnimationFrame(() => { area?.focus(); area?.setSelectionRange(start + text.length, start + text.length); });
  }

  async function save(next?: () => void) {
    if (saving) return;
    if (!values.title.trim() || !values.body_md.trim()) { setError("请填写标题和正文。"); return; }
    setSaving(true); setError("");
    try {
      const payload = { ...values, workspace_id: editorWorkspace, tags: splitTags(values.tags), links: splitTags(values.links), folder_id: values.folder_id || null, review_due_at: values.review_due_at || null, base_version_id: version, source: { ...(record.data?.source || {}), ...(values.source_url ? { url: values.source_url } : {}) } };
      const result = await api<Note>(id ? "/notes/" + id : "/notes", id ? "PATCH" : "POST", payload, undefined, { "Idempotency-Key": saveKey.current });
      ignoreBlocker.current = true;
      setOriginal(values);
      if (next) next(); else navigate(noteHref(result.id));
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409 && id) {
        try { setConflict(await api<Note>("/notes/" + id)); } catch (readError) { setError(errorMessage(readError)); }
      } else setError(errorMessage(reason));
    } finally { setSaving(false); }
  }
  if (record.error) return <Page title="无法打开此条目" back={{ to: "/library", label: "知识库" }}><ErrorBox message={record.error} /></Page>;
  return <Page title={id ? "编辑笔记" : "新建笔记"} description={changed ? "有未保存更改" : workspace.name} back={{ to: id ? noteHref(id) : "/library", label: id ? "返回笔记" : "知识库" }} actions={<button form="note-editor" className="button primary" disabled={saving}>{saving ? "正在保存…" : "保存笔记"}</button>}>
    {record.loading ? <Loading /> : <form id="note-editor" className="form-stack note-compose content-paper" onSubmit={(event: FormEvent) => { event.preventDefault(); void save(); }}>
      <ErrorBox message={error} />
      <div className="form-grid"><Field label="标题"><input required value={values.title} onChange={event => change("title", event.target.value)} autoFocus={!id} /></Field><Field label="目录"><select value={values.folder_id} onChange={event => change("folder_id", event.target.value)}><option value="">无目录</option>{folders.data?.items?.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></Field><Field label="标签" hint="多个标签用逗号分隔。"><input value={values.tags} onChange={event => change("tags", event.target.value)} /></Field></div>
      <div className="editor-header"><Segmented values={[["edit", "编辑"], ["preview", "预览"], ["split", "并排"]]} value={preview} onChange={setPreview} label="编辑方式" /><div className="editor-tools"><button className="button small" type="button" onClick={() => insert("\n- [ ] 待办事项\n")}>插入待办</button><button className="button small" type="button" onClick={() => insert("\n```text\n\n```\n")}>插入代码</button></div></div>
      <div className={"editor-panes editor-" + preview}>{preview !== "preview" && <textarea ref={inputRef} className="markdown-editor" rows={17} aria-label="Markdown 正文" value={values.body_md} onChange={event => change("body_md", event.target.value)} placeholder="用 Markdown 记录经验、命令和出处。" />}{preview !== "edit" && <div className="editor-preview"><Markdown>{values.body_md}</Markdown></div>}</div>
      <details className="attributes"><summary>来源、验证与关联</summary><div className="form-grid"><Field label="来源类型"><select value={values.source_type} onChange={event => change("source_type", event.target.value)}>{[...new Set([...sourceTypes, values.source_type])].map(type => <option key={type} value={type}>{labelOf(type)}</option>)}</select></Field><Field label="来源链接"><input type="url" value={values.source_url} onChange={event => change("source_url", event.target.value)} /></Field><Field label="验证状态"><select value={values.verification_status} onChange={event => change("verification_status", event.target.value)}>{[...new Set(["unverified", "verified", values.verification_status])].map(value => <option key={value} value={value}>{labelOf(value)}</option>)}</select></Field><Field label="复核日期"><input type="date" value={values.review_due_at} onChange={event => change("review_due_at", event.target.value)} /></Field><Field label="验证证据"><input value={values.verification_evidence} onChange={event => change("verification_evidence", event.target.value)} /></Field><Field label="适用环境"><input value={values.environment} onChange={event => change("environment", event.target.value)} /></Field><Field label="添加关联笔记"><select value="" onChange={event => { if (event.target.value) change("links", [...new Set([...splitTags(values.links), event.target.value])].join(", ")); }}><option value="">选择笔记</option>{notes.data?.items?.filter(note => note.id !== id).map(note => <option value={note.id} key={note.id}>{note.title}</option>)}</select></Field><Field label="关联笔记标识"><input value={values.links} onChange={event => change("links", event.target.value)} /></Field></div></details>
    </form>}
    {blocker.state === "blocked" && <Modal title="有未保存的更改" onClose={() => blocker.reset()} footer={<><button className="button" onClick={() => blocker.reset()}>继续编辑</button><button className="button" onClick={() => { ignoreBlocker.current = true; blocker.proceed(); }}>放弃更改</button><button className="button primary" disabled={saving} onClick={() => void save(() => blocker.proceed())}>保存后离开</button></>}><p>离开 <strong>{location.pathname}</strong> 前可以保存这次修改。</p><ErrorBox message={error} /></Modal>}
    {conflict && <Modal title="笔记已有更新" onClose={() => setConflict(undefined)} footer={<><CopyButton text={values.body_md} /><button className="button primary" onClick={() => { setVersion(conflict.current_version_id); setConflict(undefined); setError("已选用最新版本作为编辑基准。请检查合并内容后再次保存。"); }}>继续合并</button></>}><div className="comparison"><div><h3>当前保存的版本</h3><Markdown>{conflict.body_md}</Markdown></div><div><h3>本地编辑</h3><Markdown>{values.body_md}</Markdown></div></div></Modal>}
  </Page>;
}

export function NoteHistory({ workspace }: Props) {
  const id = parts()[1];
  const [selected, setSelected] = useState("");
  const [base, setBase] = useState("");
  const [confirm, setConfirm] = useState(false);
  const versions = useResource<List<Version>>(`/notes/${id}/versions`);
  const entries = Array.isArray(versions.data) ? versions.data as unknown as Version[] : versions.data?.items || [];
  const note = useResource<Note>("/notes/" + id);
  const selectedId = selected || entries[0]?.id || entries[0]?.version_id;
  const baseId = base || entries[1]?.id || entries[1]?.version_id;
  const current = useResource<Version>(selectedId ? `/notes/${id}/versions/${selectedId}` : null);
  const previous = useResource<Version>(baseId ? `/notes/${id}/versions/${baseId}` : null);
  const differences = useMemo(() => diffLines(previous.data?.body_md || "", current.data?.body_md || ""), [previous.data, current.data]);
  const action = useAction();
  const navigate = useNavigate();
  return <Page title="版本历史" description={note.data?.title || workspace.name} back={{ to: noteHref(id), label: "返回笔记" }} actions={selectedId && <><Link className="button" to={noteHref(id, selectedId)}>打开该版本</Link><button className="button primary" disabled={!current.data || !note.data || selectedId === note.data.current_version_id} onClick={() => setConfirm(true)}>应用历史内容</button></>}>
    <ErrorBox message={versions.error || current.error || previous.error || action.error} />
    {versions.loading ? <Loading /> : <div className="history-grid"><div className="rows history-choices">{entries.map((item, index) => {
      const entryId = item.id || item.version_id || "";
      return <button key={entryId} className={entryId === selectedId ? "tree-item selected" : "tree-item"} onClick={() => setSelected(entryId)}><Clock3 size={16} />版本 {item.number || entries.length - index}<small>{formatDate(item.created_at)}</small></button>;
    })}</div><div><div className="filter-toolbar"><Field label="对照版本"><select value={baseId || ""} onChange={event => setBase(event.target.value)}><option value="">空白</option>{entries.map((item, index) => <option value={item.id || item.version_id} key={item.id || item.version_id}>版本 {item.number || entries.length - index} · {formatDate(item.created_at)}</option>)}</select></Field></div>{current.loading || previous.loading ? <Loading /> : <div className="diff-view">{differences.map((part, index) => <pre key={index} className={part.added ? "diff-added" : part.removed ? "diff-removed" : ""}>{part.added ? "+ " : part.removed ? "− " : "  "}{part.value}</pre>)}</div>}</div></div>}
    {confirm && <Modal title="应用历史内容" onClose={() => setConfirm(false)} footer={<button className="button primary" disabled={action.busy} onClick={() => action.run(() => api<Note>("/notes/" + id, "PATCH", { base_version_id: note.data?.current_version_id, body_md: current.data?.body_md, title: current.data?.title || note.data?.title }), result => navigate(noteHref(result.id)))}>创建新版本</button>}><p>将所选版本的标题和正文作为本笔记的新版本。已有版本及引用仍可查看。</p><ErrorBox message={action.error} /></Modal>}
  </Page>;
}
