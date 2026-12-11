import { ArrowDownToLine, FileText, FolderOpen, Globe2, Inbox, Link2, Plus, RefreshCw, Send, Square, Terminal, UploadCloud } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api, apiBase, errorMessage, type Folder, formatDate, labelOf, type List, noteHref, splitTags, useResource, withQuery, type Workspace } from "./api";
import { Badge, Empty, ErrorBox, Field, Loading, Modal, Notice, Page, Row, Segmented, submit, Tags, useAction } from "./ui";
import { Markdown } from "./markdown";
import { gsap, MOTION_EASE, MotionPreference, useGSAP } from "./motion";
import "./content-workbench.css";

type Props = { workspace: Workspace };
type Import = { id: string; title: string; status: string; kind: string; source?: Record<string, unknown>; filename?: string; created_at?: string; draft_id?: string; note_id?: string; error?: string; job_id?: string };
type Draft = { id: string; workspace_id: string; title: string; summary: string; body_md: string; tags: string[]; folder_id?: string; status: string; source: Record<string, unknown>; source_type?: string; import_id?: string; duplicates?: Array<Record<string, unknown>>; duplicate_candidates?: Array<Record<string, unknown>>; missing_fields?: string[]; warnings?: string[]; note_id?: string; created_at?: string };
type Message = { id: string; turn_id: string; role: "user" | "assistant"; text: string; status: string; draft_id?: string; import_id?: string };
type Conversation = { id: string; title: string; provider: string; messages: Message[]; created_at?: string; updated_at?: string };
type ChatEvent = { kind: string; text?: string; detail?: string; conversation?: Conversation; draft_id?: string; import_id?: string };
type MergePreview = { note_id: string; version_id: string; title: string; added_tags: string[]; attachment_id?: string; previous_body_md: string };
const pathPart = () => window.location.pathname.split("/").filter(Boolean)[1];

export function ImportCenter({ workspace }: Props) {
  const [params, setParams] = useSearchParams();
  const [mode, setMode] = useState("file");
  const [kind, setKind] = useState("markdown");
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [url, setUrl] = useState("");
  const [folder, setFolder] = useState("");
  const [language, setLanguage] = useState("");
  const [environment, setEnvironment] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [drag, setDrag] = useState(false);
  const [feedback, setFeedback] = useState<Array<{ title: string; error?: string }>>([]);
  const [revision, setRevision] = useState(0);
  const action = useAction();
  const detailId = params.get("record");
  const record = useResource<List<Import>>(withQuery("/imports", { workspace_id: workspace.id }), revision);
  const detail = useResource<Import>(detailId ? "/imports/" + detailId : null, revision);
  const folders = useResource<List<Folder>>(withQuery("/folders", { workspace_id: workspace.id }));
  const active = record.data?.items?.some(item => ["queued", "pending", "processing", "running", "received", "retrying"].includes(item.status)) || false;
  const fileInput = useRef<HTMLInputElement>(null);
  const modeBodyRef = useRef<HTMLDivElement>(null);
  const reduced = useContext(MotionPreference);
  useGSAP(() => {
    if (reduced || !modeBodyRef.current) return;
    gsap.from(modeBodyRef.current, { y: 7, opacity: 0.55, duration: 0.24, ease: MOTION_EASE.out, clearProps: "transform,opacity" });
  }, { scope: modeBodyRef, dependencies: [mode, reduced], revertOnUpdate: true });
  useEffect(() => {
    if (!active && !feedback.length) return;
    const timer = setInterval(() => setRevision(value => value + 1), active ? 1600 : 5000);
    return () => clearInterval(timer);
  }, [active, feedback.length]);
  function queue() {
    void action.run(async () => {
      if (mode === "file") {
        const results: Array<{ title: string; error?: string }> = [];
        for (const file of files) {
          const form = new FormData();
          form.append("file", file);
          form.append("workspace_id", workspace.id);
          if (folder) form.append("folder_id", folder);
          if (language) form.append("language", language);
          if (environment) form.append("environment", environment);
          try { await api("/imports", "POST", form); results.push({ title: file.name }); } catch (reason) { results.push({ title: file.name, error: errorMessage(reason) }); }
        }
        setFiles(files.filter(file => results.some(result => result.error && result.title === file.name)));
        if (fileInput.current) fileInput.current.value = "";
        return results;
      }
      await api("/imports", "POST", { workspace_id: workspace.id, folder_id: folder || undefined, title: title || undefined, text, kind: mode === "conversation" ? "conversation" : kind, source_url: url || undefined, language: language || undefined, environment: environment || undefined });
      setText(""); setTitle(""); setUrl("");
      return [{ title: title || "粘贴资料" }];
    }, results => { setFeedback(results); setRevision(value => value + 1); });
  }
  const results = record.data?.items || [];
  return <Page title="采集中心" description={workspace.name + " · 导入资料并审阅入库"} actions={<Link className="button" to="/inbox"><Inbox size={16} />查看待沉淀</Link>}>
    <div className="capture-layout intake-workbench">
      <form className="form-stack capture-form content-paper" onSubmit={submit(queue)}>
        <Segmented values={[["file", "上传文件"], ["paste", "粘贴文本"], ["conversation", "导入对话"]]} value={mode} onChange={setMode} label="采集方式" />
        <div className="form-stack" ref={modeBodyRef}>
        {mode === "file" ? <div className={drag ? "dropzone dragging" : "dropzone"} onDragOver={event => { event.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)} onDrop={event => { event.preventDefault(); setDrag(false); setFiles(Array.from(event.dataTransfer.files)); }}>
          <span className="capture-drop-icon"><UploadCloud size={26} strokeWidth={1.65} /></span><strong>拖放资料到这里</strong><p>Markdown、Word、PDF、图片、代码和日志 · 单个文件上限 20 MiB</p><input ref={fileInput} className="sr-only" type="file" id="import-files" multiple onChange={event => setFiles(Array.from(event.target.files || []))} /><label className="button" htmlFor="import-files" onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); fileInput.current?.click(); } }} tabIndex={0}>选择文件</label>
          {!!files.length && <ul>{files.map((file, index) => <li key={file.name + index}>{file.name}</li>)}</ul>}
        </div> : <>
          <div className="form-grid"><Field label="资料标题"><input value={title} onChange={event => setTitle(event.target.value)} placeholder="留空时从内容提取" /></Field>{mode === "paste" && <Field label="资料类型"><select value={kind} onChange={event => setKind(event.target.value)}>{["markdown", "rich_text", "code", "log", "web"].map(item => <option key={item} value={item}>{labelOf(item)}</option>)}</select></Field>}<Field label="来源网址"><input type="url" value={url} onChange={event => setUrl(event.target.value)} placeholder="可选" /></Field></div>
          <Field label={mode === "conversation" ? "对话正文" : "资料正文"}><textarea rows={9} value={text} onChange={event => setText(event.target.value)} placeholder={mode === "conversation" ? "粘贴问答记录，保留原始轮次内容。" : "粘贴文本、代码或日志。"} required /></Field>
        </>}
        </div>
        <div className="form-grid"><Field label="目标目录"><select value={folder} onChange={event => setFolder(event.target.value)}><option value="">无目录</option>{folders.data?.items?.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></Field><Field label="语言"><input value={language} onChange={event => setLanguage(event.target.value)} placeholder="可选" /></Field><Field label="运行环境"><input value={environment} onChange={event => setEnvironment(event.target.value)} placeholder="可选" /></Field></div>
        <ErrorBox message={action.error} />
        {feedback.map((item, index) => item.error ? <ErrorBox key={index} message={item.title + " · " + item.error} /> : <Notice success key={index}>{item.title} 已加入解析队列。</Notice>)}
        <div className="list-actions"><button className="button primary" disabled={action.busy || (mode === "file" ? !files.length : !text.trim())}><ArrowDownToLine size={16} />{action.busy ? "正在提交…" : "提交采集"}</button></div>
      </form>
      <aside className="reader-aside evidence-rail capture-connect">
        <section>
          <div className="content-strip-title"><Link2 size={18} aria-hidden="true" /><h2>其他采集入口</h2></div>
          <ul className="capture-connect-list">
            <li><Globe2 size={17} aria-hidden="true" /><div><strong>浏览器剪藏</strong><span>保存网页正文或选区</span></div></li>
            <li><Terminal size={17} aria-hidden="true" /><div><strong>CLI</strong><span>导入文件或标准输入</span></div></li>
            <li><FolderOpen size={17} aria-hidden="true" /><div><strong>目录监听</strong><span>采集指定目录的新增文件</span></div></li>
          </ul>
          <div className="evidence-actions"><Link className="button" to="/settings?group=capture">管理采集连接</Link></div>
        </section>
      </aside>
    </div>
    <section className="content-section content-paper capture-queue"><div className="content-strip"><div className="content-strip-title"><Inbox size={17} aria-hidden="true" /><h2>处理记录</h2></div><button className="button small" onClick={() => setRevision(value => value + 1)}><RefreshCw size={14} />刷新</button></div>
      {record.loading && !results.length && <Loading />}{record.error && <ErrorBox message={record.error} retry={() => setRevision(value => value + 1)} />}
      {!record.loading && !results.length && !record.error && <Empty title="暂无采集记录" />}
      <div className="rows content-rows">{results.map(item => <Row key={item.id} title={item.title || item.filename || "导入资料"} icon={<FileText size={17} />} subtitle={labelOf(item.kind) + " · " + formatDate(item.created_at)} meta={<Badge value={item.status} />} onClick={() => setParams({ record: item.id })} />)}</div>
    </section>
    {detailId && <Modal title={detail.data?.title || "采集详情"} onClose={() => setParams({})}><div className="form-stack">
      {detail.loading && <Loading />}<ErrorBox message={detail.error || detail.data?.error} />{detail.data && <><Badge value={detail.data.status} /><p>{detail.data.filename || labelOf(detail.data.kind)} · {formatDate(detail.data.created_at)}</p><div className="list-actions">
        {detail.data.draft_id && <Link className={detail.data.note_id ? "button" : "button primary"} to={"/inbox/" + detail.data.draft_id}>审阅草稿</Link>}{detail.data.note_id && <Link className="button primary" to={noteHref(detail.data.note_id)}>打开笔记</Link>}
        {typeof detail.data.source?.attachment_id === "string" && <a className="button" href={apiBase + "/attachments/" + detail.data.source.attachment_id}>下载原件</a>}
        {detail.data.status === "failed" && <button className="button primary" onClick={() => action.run(() => api("/imports/" + detailId + "/retry", "POST"), () => setRevision(value => value + 1))}>重试解析</button>}
      </div></>}
    </div></Modal>}
  </Page>;
}

export function InboxPage({ workspace }: Props) {
  const id = pathPart();
  const [filter, setFilter] = useState("");
  const [status, setStatus] = useState("pending");
  const [revision, setRevision] = useState(0);
  const [screen, setScreen] = useState("draft");
  const [remember, setRemember] = useState<{ title: string; summary: string; body_md: string; tags: string; folder_id: string }>();
  const [confirm, setConfirm] = useState("");
  const [merge, setMerge] = useState<MergePreview>();
  const action = useAction();
  const persisted = useRef("");
  const navigate = useNavigate();
  const list = useResource<List<Draft>>(!id ? withQuery("/drafts", { workspace_id: workspace.id, status }) : null, revision);
  const detail = useResource<Draft>(id ? "/drafts/" + id : null, revision);
  const draft = detail.data;
  const folders = useResource<List<Folder>>(draft ? withQuery("/folders", { workspace_id: draft.workspace_id }) : null);
  useEffect(() => {
    if (draft) {
      const values = { title: draft.title, summary: draft.summary || "", body_md: draft.body_md, tags: (draft.tags || []).join(", "), folder_id: draft.folder_id || "" };
      setRemember(values);
      persisted.current = JSON.stringify(values);
    }
  }, [draft]);
  function update(key: string, value: string) { setRemember(previous => previous ? { ...previous, [key]: value } : previous); }
  function apply(operation: string, preview?: MergePreview) {
    if (!remember) return;
    void action.run(async () => {
      const changes = { ...remember, folder_id: remember.folder_id || null, tags: splitTags(remember.tags) };
      if (operation !== "confirmed") return api<Draft>("/drafts/" + id, "PATCH", { ...changes, status: operation });
      if (persisted.current !== JSON.stringify(remember)) {
        await api<Draft>("/drafts/" + id, "PATCH", changes);
        persisted.current = JSON.stringify(remember);
      }
      const payload = preview ? { merge_note_id: preview.note_id, base_version_id: preview.version_id } : undefined;
      return api<{ note_id: string; version_id?: string }>("/drafts/" + id + "/confirm", "POST", payload, undefined, { "Idempotency-Key": ["confirm", id, preview?.note_id, preview?.version_id].filter(Boolean).join("-") });
    }, item => navigate(item.note_id ? noteHref(item.note_id) : "/inbox"));
  }
  function compare(noteId: string) {
    void action.run(() => api<MergePreview>(withQuery(`/drafts/${id}/merge-preview`, { note_id: noteId })), setMerge);
  }
  if (!id) {
    const items = (list.data?.items || []).filter(item => !filter || [item.source_type, item.source?.type, item.source?.kind].includes(filter));
    return <Page title="待沉淀" description={workspace.name + " · 审阅整理后的草稿"} actions={<Link className="button primary" to="/imports"><Plus size={16} />导入资料</Link>}>
      <section className="content-paper inbox-index" aria-label="草稿列表">
      <div className="filter-toolbar"><select aria-label="草稿状态" value={status} onChange={event => setStatus(event.target.value)}><option value="pending">待审阅</option><option value="confirmed">已入库</option><option value="rejected">已拒绝</option><option value="duplicate">重复</option></select><select aria-label="草稿来源" value={filter} onChange={event => setFilter(event.target.value)}><option value="">全部来源</option>{["conversation", "task", "incident", "markdown", "pdf", "web"].map(item => <option value={item} key={item}>{labelOf(item)}</option>)}</select><button className="button" onClick={() => setRevision(value => value + 1)}>刷新</button></div>
      {list.loading && <Loading />}<ErrorBox message={list.error} retry={() => setRevision(value => value + 1)} />
      {!list.loading && !items.length && !list.error && <Empty title="没有待处理的草稿" body="导入资料或从项目记录生成草稿。" action={<Link className="button" to="/imports">采集资料</Link>} />}
      <div className="rows content-rows">{items.map(item => <Row key={item.id} to={"/inbox/" + item.id} title={item.title} subtitle={<>{labelOf(item.source_type)} · {item.summary || formatDate(item.created_at)}{item.missing_fields?.length ? " · 待补充 " + item.missing_fields.length + " 项" : ""}</>} icon={<Inbox size={17} />} meta={<><Badge value={item.status} />{!!item.duplicates?.length && <span className="badge">相似 {item.duplicates.length}</span>}</>} />)}</div>
      </section>
    </Page>;
  }
  const source = draft?.source || {};
  const duplicates = draft?.duplicates || draft?.duplicate_candidates || [];
  const sourceUrl = [source.url, source.source_url].find((item): item is string => typeof item === "string" && /^https?:\/\//i.test(item));
  return <Page title={draft?.title || "审阅草稿"} description={workspace.name + " · " + labelOf(draft?.source_type)} back={{ to: "/inbox", label: "待沉淀" }}>
    {detail.loading && <Loading />}<ErrorBox message={detail.error || action.error} />
    {draft && remember && <>
      {draft.note_id && <Notice success>草稿已入库。 <Link to={noteHref(draft.note_id)}>打开笔记</Link></Notice>}
      <div className="mobile-detail-tabs"><Segmented label="草稿审阅" values={[["draft", "草稿"], ["source", "来源"]]} value={screen} onChange={setScreen} /></div>
      <div className={`reading-grid draft-grid document-workbench screen-${screen}`}>
        <form className="form-stack draft-main content-paper" onSubmit={submit(() => apply("confirmed"))}>
          <Field label="标题"><input value={remember.title} onChange={event => update("title", event.target.value)} required /></Field>
          <Field label="摘要"><textarea value={remember.summary} onChange={event => update("summary", event.target.value)} rows={2} /></Field>
          <Field label="Markdown 正文"><textarea className="markdown-editor" rows={14} value={remember.body_md} onChange={event => update("body_md", event.target.value)} required /></Field>
          <div className="form-grid"><Field label="标签"><input value={remember.tags} onChange={event => update("tags", event.target.value)} /></Field><Field label="目录"><select value={remember.folder_id} onChange={event => update("folder_id", event.target.value)}><option value="">无目录</option>{folders.data?.items?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field></div>
          {draft.status === "pending" ? <div className="sticky-actions"><button className="button" type="button" onClick={() => setConfirm("rejected")}>拒绝</button><button className="button" type="button" onClick={() => setConfirm("duplicate")}>标记重复</button><button className="button primary" disabled={action.busy || !remember.title.trim() || !remember.body_md.trim()}>{action.busy ? "正在保存…" : "确认入库"}</button></div> : ["rejected", "duplicate"].includes(draft.status) && <button className="button" type="button" disabled={action.busy} onClick={() => apply("pending")}>恢复为待审阅</button>}
        </form>
        <aside className="reader-aside evidence-rail draft-source"><div className="content-strip-title"><FileText size={17} aria-hidden="true" /><h2>原始资料</h2></div><p>{String(source.filename || source.title || labelOf(draft.source_type))}</p><div className="evidence-actions">{typeof source.attachment_id === "string" && <a className="button" href={apiBase + "/attachments/" + source.attachment_id}>下载原件</a>}{sourceUrl && <a className="button" href={sourceUrl} target="_blank" rel="noreferrer">打开来源</a>}{draft.import_id && <Link className="button" to={withQuery("/imports", { record: draft.import_id, workspace_id: draft.workspace_id })}>采集记录</Link>}</div>{typeof (source.original_text || source.text) === "string" && <Markdown>{String(source.original_text || source.text)}</Markdown>}
          {!!draft.missing_fields?.length && <><h2>待补充字段</h2><Tags tags={draft.missing_fields} /></>}
          {draft.warnings?.map(warning => <Notice key={warning}>{warning}</Notice>)}
          {!!duplicates.length && <><h2>相似笔记</h2><div className="rows">{duplicates.map((item, index) => <div className="task-inline" key={index}><Row title={String(item.title || "相似资料")} subtitle={typeof item.snippet === "string" ? item.snippet : undefined} to={typeof item.note_id === "string" ? noteHref(item.note_id) : undefined} />{typeof item.note_id === "string" && draft.status === "pending" && <button className="button small" onClick={() => compare(String(item.note_id))} disabled={action.busy}>对比</button>}</div>)}</div></>}
        </aside>
      </div>
    </>}
    {confirm && <Modal title={confirm === "rejected" ? "拒绝草稿" : "标记重复"} onClose={() => setConfirm("")} footer={<button className="button primary" disabled={action.busy} onClick={() => apply(confirm)}>确认处理</button>}><p>此草稿会移出待审阅队列，原始采集记录仍可查看。</p><ErrorBox message={action.error} /></Modal>}
    {merge && <Modal title="对比相似笔记" onClose={() => setMerge(undefined)} footer={<button className="button primary" disabled={action.busy || !remember?.body_md.trim() || !remember.title.trim()} onClick={() => apply("confirmed", merge)}>合并并入库</button>}><div className="comparison"><div><h3>{merge.title}</h3><Markdown>{merge.previous_body_md}</Markdown></div><div><h3>当前草稿</h3><Markdown>{remember?.body_md}</Markdown></div></div><p>合并将把草稿追加到目标笔记并创建新版本。草稿来源与标签会一起保存。</p><ErrorBox message={action.error} /></Modal>}
  </Page>;
}

export function Conversations({ workspace }: Props) {
  const id = pathPart();
  const list = useResource<List<Conversation>>(withQuery("/conversations", { workspace_id: workspace.id }));
  const record = useResource<Conversation>(id ? "/conversations/" + id : null);
  const [current, setCurrent] = useState<Conversation>();
  const [provider, setProvider] = useState("ollama");
  const [capture, setCapture] = useState(true);
  const [text, setText] = useState("");
  const [partial, setPartial] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<{ text: string; context?: Array<{ role: string; content?: string; text?: string }>; configured?: boolean; enabled?: boolean }>();
  const [drafted, setDrafted] = useState<Record<string, { draft_id?: string; import_id?: string }>>({});
  const connection = useRef<AbortController>();
  const action = useAction();
  const navigate = useNavigate();
  useEffect(() => { if (record.data) { setCurrent(record.data); setProvider(record.data.provider); } }, [record.data]);
  useEffect(() => () => connection.current?.abort(), []);

  function newChat() {
    void action.run(() => api<Conversation>("/conversations", "POST", { workspace_id: workspace.id, provider }), created => navigate("/conversations/" + created.id));
  }

  async function send(allowCloud = false) {
    if (!id || !text.trim() || busy) return;
    if (provider === "deepseek" && !allowCloud) {
      void action.run(() => api<typeof preview>("/conversations/preview", "POST", { text, conversation_id: id }), result => setPreview(result));
      return;
    }
    const controller = new AbortController();
    connection.current = controller;
    setBusy(true); setError(""); setPartial(""); setSubmitted(text);
    const onEvent = (event: ChatEvent) => {
      if (event.kind === "delta") setPartial(previous => previous + (event.text || ""));
      if (event.conversation) setCurrent(event.conversation);
      if (event.kind === "done") { setText(""); setPartial(""); setSubmitted(""); }
      if (event.kind === "error") { setError(event.detail || "模型调用失败。"); if (event.conversation) { setSubmitted(""); setPartial(""); } }
    };
    try {
      const response = await fetch(apiBase + "/conversations/" + id + "/chat", { method: "POST", signal: controller.signal, credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, provider, capture, allow_cloud: allowCloud }) });
      if (!response.ok || !response.body) {
        const result = await response.json().catch(() => ({}));
        throw new Error(typeof result.detail === "string" ? result.detail : "模型服务暂时无法连接。");
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const result = await reader.read();
        if (result.done) { buffer += decoder.decode(); break; }
        buffer += decoder.decode(result.value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) if (line.trim()) onEvent(JSON.parse(line));
      }
      if (buffer.trim()) onEvent(JSON.parse(buffer));
    } catch (reason) {
      if (controller.signal.aborted) {
        setError("生成已停止，这次答复可能尚未完成。");
        try { const latest = await api<Conversation>("/conversations/" + id); if (latest.messages.length > (current?.messages.length || 0)) { setCurrent(latest); setSubmitted(""); setPartial(""); } } catch { /* Keep the received part visible. */ }
      } else setError(errorMessage(reason));
    } finally { setBusy(false); }
  }
  function draftTurn(message: Message) {
    void action.run(() => api<{ draft_id?: string; import_id?: string }>(`/conversations/${id}/turns/${message.turn_id}/draft`, "POST"), result => setDrafted(previous => ({ ...previous, [message.turn_id]: result })));
  }
  const items = list.data?.items || [];
  return <Page title="AI 对话" description={workspace.name} actions={<button className="button primary" onClick={newChat} disabled={action.busy}><Plus size={16} />新建对话</button>}>
    <ErrorBox message={error || action.error || record.error} />
    <div className="conversation-layout conversation-workbench"><aside className="conversation-list content-paper"><div className="content-strip"><h2>会话</h2></div><div className="rows content-rows">{items.map(item => <Row key={item.id} to={"/conversations/" + item.id} title={item.title} subtitle={formatDate(item.updated_at)} />)}</div></aside>
      {!id ? <div className="content-paper"><Empty title="开启一段对话" body="选择本机模型，将值得保留的答复沉淀为草稿。" action={<button className="button" onClick={newChat}>新建对话</button>} /></div> : <div className="content-paper conversation-main">
        {record.loading && !current && <Loading />}
        <div className="conversation-toolbar"><h2>{current?.title || "会话"}</h2><select aria-label="对话模型" disabled={busy} value={provider} onChange={event => setProvider(event.target.value)}><option value="ollama">Ollama 本机</option><option value="deepseek">DeepSeek 云端</option></select><label className="checkbox"><input type="checkbox" checked={capture} onChange={event => setCapture(event.target.checked)} />提炼草稿</label></div>
        <div className="message-list" aria-live="polite">
          {current?.messages?.map(message => {
            const info = drafted[message.turn_id] || message;
            return <article className={"message message-" + message.role} key={message.id}><div className="message-label">{message.role === "user" ? "你" : provider === "deepseek" ? "DeepSeek" : "本机模型"}{message.status === "incomplete" && " · 未完成"}</div><Markdown>{message.text}</Markdown>{message.role === "assistant" && message.status !== "incomplete" && (info.draft_id ? <Link className="button small" to={"/inbox/" + info.draft_id}>查看草稿</Link> : info.import_id ? <Link className="button small" to={withQuery("/imports", { record: info.import_id })}>查看草稿进度</Link> : <button className="button small" onClick={() => draftTurn(message)} disabled={action.busy}>提炼为草稿</button>)}</article>;
          })}
          {submitted && <article className="message message-user"><div className="message-label">你</div><Markdown>{submitted}</Markdown></article>}{(busy || partial) && <article className="message message-assistant"><div className="message-label">{busy ? "正在生成" : "未完成"}</div><Markdown>{partial}</Markdown></article>}
        </div>
        <form className="chat-input" onSubmit={submit(() => void send())}><textarea rows={3} value={text} onChange={event => setText(event.target.value)} aria-label="对话输入" placeholder="输入问题或粘贴代码" required />{busy ? <button className="button" type="button" onClick={() => connection.current?.abort()}><Square size={15} />停止</button> : <button className="button primary" disabled={!text.trim() || action.busy}><Send size={15} />发送</button>}</form>
      </div>}
    </div>
    {preview && <Modal title="确认发送到 DeepSeek" onClose={() => setPreview(undefined)} footer={<button className="button primary" disabled={preview.configured === false || preview.enabled === false} onClick={() => { setPreview(undefined); void send(true); }}>确认发送</button>}><p>云端请求将发送下列脱敏后的对话内容。</p>{(preview.configured === false || preview.enabled === false) && <Notice>请先在设置中启用并配置云模型。</Notice>}<Markdown>{preview.text}</Markdown>{preview.context?.map((message, index) => <div key={index}><strong>{message.role === "assistant" ? "模型" : "用户"}</strong><Markdown>{message.content || message.text}</Markdown></div>)}</Modal>}
  </Page>;
}
