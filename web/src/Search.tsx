import { ArrowUpRight, FileText, Search, Sparkles, X } from "lucide-react";
import { Fragment, useContext, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { api, errorMessage, formatDate, labelOf, noteHref, type Session, type Workspace, useResource, withQuery } from "./api";
import { Badge, Empty, ErrorBox, Field, Loading, Notice, Page, Row, Segmented, submit, useAction } from "./ui";
import { Markdown } from "./markdown";
import { gsap, MOTION_EASE, MotionPreference, useGSAP, useStaggerReveal } from "./motion";
import "./content-workbench.css";

type Props = { workspace: Workspace; session: Session };
type Result = { note_id?: string; version_id?: string; chunk_id?: string; title: string; text: string; snippet?: string; anchor?: string; workspace_id: string; workspace_name?: string; source_type?: string; verification_status?: string; locator?: string; href?: string };
type Results = { items: Result[]; mode?: string; degraded?: boolean; warnings?: string[]; total?: number };
type Answer = { status: string; query?: string; answer_id?: string; thread_id?: string; paragraphs: { text: string; citations: Result[] }[]; warnings?: string[]; sources?: Result[] };
type Thread = { id: string; title: string; workspace_id: string; updated_at?: string; mode?: string; answers?: Answer[] };
type Filters = { exact: boolean; tag: string; verification_status: string; source_type: string };
const initial: Filters = { exact: false, tag: "", verification_status: "", source_type: "" };
const cite = (result: Result) => result.href?.startsWith("/") && !result.href.startsWith("//") ? result.href : result.note_id ? noteHref(result.note_id, result.version_id, result.chunk_id) : "/library";

function Scopes({ current, spaces, selected, onChange }: { current: Workspace; spaces: Workspace[]; selected: string[]; onChange: (value: string[]) => void }) {
  return <details className="scope-control"><summary>范围 · {selected.length === 1 ? current.name : selected.length + " 个空间"}</summary><div className="scope-list">{spaces.map(space => <label className="checkbox" key={space.id}><input type="checkbox" checked={selected.includes(space.id)} disabled={space.id === current.id} onChange={event => onChange(event.target.checked ? [...selected, space.id] : selected.filter(id => id !== space.id))} />{space.name}</label>)}</div></details>;
}

function Highlight({ text, term }: { text: string; term: string }) {
  if (!term || term.length > 200) return <>{text}</>;
  const lowered = text.toLowerCase();
  const needle = term.toLowerCase();
  const parts: Array<{ text: string; mark: boolean }> = [];
  let start = 0;
  for (let index = lowered.indexOf(needle); index >= 0; index = lowered.indexOf(needle, start)) {
    parts.push({ text: text.slice(start, index), mark: false }, { text: text.slice(index, index + term.length), mark: true });
    start = index + term.length;
  }
  parts.push({ text: text.slice(start), mark: false });
  return <>{parts.map((part, index) => part.mark ? <mark key={index}>{part.text}</mark> : part.text)}</>;
}

function SearchEvidence({ result, query, placement, onDismiss }: {
  result: Result; query: string; placement: "rail" | "inline"; onDismiss: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const reduced = useContext(MotionPreference);
  useGSAP(() => {
    if (!reduced && panel.current?.offsetParent) gsap.from(panel.current, { autoAlpha: 0, x: placement === "rail" ? 12 : 0, y: placement === "inline" ? 8 : 0, duration: .24, ease: MOTION_EASE.out, clearProps: "opacity,visibility,transform" });
  }, { scope: panel, dependencies: [result, reduced, placement], revertOnUpdate: true });

  return <aside ref={panel} className={`reader-aside evidence-rail search-evidence search-evidence-${placement}`} aria-label="来源片段">
    <div className="content-strip">
      <div className="content-strip-title"><FileText size={17} aria-hidden="true" /><h2>来源片段</h2></div>
      <button className="icon-button" aria-label="关闭来源片段" onClick={onDismiss}><X size={17} /></button>
    </div>
    <div className="search-evidence-body">
      <h3>{result.title}</h3>
      <Markdown>{result.text || result.snippet}</Markdown>
      <div className="evidence-actions"><Link className="button primary" to={cite(result)}>打开原文</Link><Link className="button" to="/assistant" state={{ query, note: result.title }}>用此资料问助手</Link></div>
    </div>
  </aside>;
}

export function SearchPage({ workspace, session }: Props) {
  const location = useLocation();
  const initialQuery = (location.state?.query as string | undefined) || "";
  const [query, setQuery] = useState(initialQuery);
  const [submitted, setSubmitted] = useState("");
  const [selected, setSelected] = useState([workspace.id]);
  const [filters, setFilters] = useState<Filters>(initial);
  const [results, setResults] = useState<Results>();
  const [active, setActive] = useState<Result>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController>();
  const input = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const sourceTrigger = useRef<HTMLButtonElement | null>(null);
  useStaggerReveal(resultsRef, ".search-result", [results, submitted], { y: 8, stagger: 0.03 });
  const dismissSource = () => { setActive(undefined); sourceTrigger.current?.focus(); };
  const run = (text = query) => {
    if (!text.trim()) return;
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setActive(undefined); setResults(undefined); setError(""); setBusy(true); setSubmitted(text);
    api<Results>("/search", "POST", { query: text.trim(), workspace_id: workspace.id, workspace_ids: selected, filters, limit: 25 }, request.signal)
      .then(data => { if (!request.signal.aborted) setResults(data); })
      .catch(reason => { if (!request.signal.aborted) setError(errorMessage(reason)); })
      .finally(() => { if (!request.signal.aborted) setBusy(false); });
  };
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    if (location.state?.query) { setQuery(location.state.query); run(location.state.query); }
    return () => controller.current?.abort();
  }, [location.state?.nonce]);
  const change = <K extends keyof Filters>(key: K, value: Filters[K]) => setFilters(previous => ({ ...previous, [key]: value }));
  return <Page title="全局搜索" description="在笔记、代码和来源片段中查找。">
    <form className="form-stack content-paper search-query" onSubmit={submit(() => run())}>
      <div className="search-form"><Scopes current={workspace} spaces={session.workspaces} selected={selected} onChange={setSelected} /><label className="input-icon search-large"><Search size={19} /><input value={query} ref={input} onChange={event => setQuery(event.target.value)} aria-label="搜索关键词或问题" placeholder="输入关键词、错误代码或完整问题" required /></label><button className="button primary">搜索</button>{busy && <button className="button" type="button" onClick={() => { controller.current?.abort(); setBusy(false); }}>取消</button>}</div>
      <div className="filter-toolbar"><input aria-label="筛选标签" value={filters.tag} onChange={event => change("tag", event.target.value)} placeholder="筛选标签" /><select aria-label="资料来源" value={filters.source_type} onChange={event => change("source_type", event.target.value)}><option value="">全部来源</option>{["manual", "markdown", "pdf", "code", "log", "conversation"].map(value => <option value={value} key={value}>{labelOf(value)}</option>)}</select><select aria-label="验证状态" value={filters.verification_status} onChange={event => change("verification_status", event.target.value)}><option value="">验证状态</option><option value="verified">已验证</option><option value="unverified">待验证</option></select><label className="checkbox"><input type="checkbox" checked={filters.exact} onChange={event => change("exact", event.target.checked)} />精确匹配</label></div>
    </form>
    <ErrorBox message={error} retry={() => run()} />
    {busy && <Loading label="正在搜索" />}
    {!busy && results && <div className="search-results" ref={resultsRef}>
      {results.warnings?.map(warning => <Notice key={warning}>{warning}</Notice>)}
      <div className={active ? "search-results-layout with-evidence" : "search-results-layout"}>
        <section className="content-paper search-index" aria-label="搜索结果">
          <div className="content-strip results-heading"><h2>{results.total ?? results.items.length} 条结果</h2>{results.degraded && <span className="badge">本机检索</span>}</div>
          {!results.items.length && <Empty title="没有匹配的资料" body="更换关键词或调整筛选后重试。" action={<button className="button" onClick={() => { setFilters(initial); input.current?.focus(); }}>清除筛选</button>} />}
          <div className="rows">
            {results.items.map((item, index) => <Fragment key={item.chunk_id + ":" + index}>
              <article className={active === item ? "search-result is-selected" : "search-result"}>
                <span className="content-file-icon"><FileText size={18} aria-hidden="true" /></span>
                <div className="search-result-copy">
                  <div className="search-result-heading"><Link to={item.note_id ? noteHref(item.note_id) : cite(item)}>{item.title}</Link><Badge value={item.verification_status} /></div>
                  <button className="search-snippet" aria-pressed={active === item} onClick={event => { sourceTrigger.current = event.currentTarget; setActive(item); }}><Highlight text={item.snippet || item.text || ""} term={submitted} /></button>
                  <div className="search-meta"><span>{item.workspace_name || session.workspaces.find(space => space.id === item.workspace_id)?.name}</span><span>{labelOf(item.source_type)}</span><Link to={cite(item)}>定位原文 <ArrowUpRight size={13} /></Link></div>
                </div>
              </article>
              {active === item && <SearchEvidence result={item} query={submitted} placement="inline" onDismiss={dismissSource} />}
            </Fragment>)}
          </div>
        </section>
        {active && <SearchEvidence result={active} query={submitted} placement="rail" onDismiss={dismissSource} />}
      </div>
    </div>}
    {!busy && !results && !error && <Empty title="查找知识库内容" body="可输入关键词、命令、错误码或自然语言问题。" />}
  </Page>;
}

export function Assistant({ workspace, session }: Props) {
  const location = useLocation();
  const navigate = useNavigate();
  const threadId = location.pathname.split("/").filter(Boolean)[1];
  const [query, setQuery] = useState((location.state?.query as string | undefined) || "");
  const [selected, setSelected] = useState([workspace.id]);
  const [mode, setMode] = useState("knowledge");
  const [environment, setEnvironment] = useState("");
  const [errorText, setErrorText] = useState("");
  const [version, setVersion] = useState("");
  const [answer, setAnswer] = useState<Answer>();
  const [source, setSource] = useState<Result>();
  const action = useAction();
  const saving = useAction();
  const thread = useResource<Thread>(threadId ? "/assistant/threads/" + threadId : null);
  const threads = useResource<{ items: Thread[] }>(withQuery("/assistant/threads", { workspace_id: workspace.id }));
  const displayed = answer || thread.data?.answers?.at(-1);
  const run = () => action.run(() => api<Answer>("/answers", "POST", { query, workspace_id: workspace.id, workspace_ids: selected, thread_id: threadId, mode, environment: [environment, version].filter(Boolean).join(" · "), error_text: errorText, filters: {}, limit: 8 }), result => {
    setSource(undefined);
    if (result.thread_id && !threadId) navigate("/assistant/" + result.thread_id, { replace: true });
    else setAnswer(result);
  });
  const createDraft = () => displayed?.answer_id && saving.run(() => api<{ id: string }>(`/answers/${displayed.answer_id}/draft`, "POST", { workspace_id: workspace.id }), output => navigate("/inbox/" + output.id));
  return <Page title="知识库助手" description={workspace.name + " · 基于选定知识空间回答"} actions={<Scopes current={workspace} spaces={session.workspaces} selected={selected} onChange={setSelected} />}>
    <form className="form-stack assistant-form content-paper assistant-query" onSubmit={submit(() => void run())}>
      <Segmented label="助手模式" values={[["knowledge", "知识问答"], ["troubleshooting", "排障"]]} value={mode} onChange={setMode} />
      {mode === "troubleshooting" && <div className="form-grid"><Field label="错误原文"><input value={errorText} onChange={event => setErrorText(event.target.value)} /></Field><Field label="运行环境"><input value={environment} onChange={event => setEnvironment(event.target.value)} /></Field><Field label="适用版本"><input value={version} onChange={event => setVersion(event.target.value)} /></Field></div>}
      <Field label="你的问题"><textarea rows={3} value={query} onChange={event => setQuery(event.target.value)} placeholder="例如，中文预览出现方框时应该检查什么？" required /></Field>
      <div className="list-actions"><button className="button primary" disabled={action.busy}><Sparkles size={16} />{action.busy ? "正在查找证据…" : "向知识库提问"}</button></div>
    </form>
    <ErrorBox message={action.error || saving.error || thread.error} />
    {(action.busy || thread.loading) && <Loading label={action.busy ? "正在查找证据" : "正在加载问答"} />}
    {displayed && <div className={source ? "reading-grid document-workbench answer-area" : "answer-area"}>
      <article className="reader document-paper content-paper">
        <h2>{displayed.status === "insufficient_evidence" ? "现有资料不足以回答" : "回答"}</h2>
        {displayed.query && <p className="muted">{displayed.query}</p>}
        {displayed.warnings?.map(warning => <Notice key={warning}>{warning}</Notice>)}
        {displayed.paragraphs?.map((paragraph, index) => <section key={index} className="answer-paragraph"><Markdown>{paragraph.text}</Markdown><div className="citations">{paragraph.citations?.map((item, number) => <button key={(item.chunk_id || item.title) + number} className="tag citation" onClick={() => setSource(item)} aria-label={"查看引用 " + item.title}>[{number + 1}] {item.title}</button>)}</div></section>)}
        {displayed.status === "insufficient_evidence" && displayed.sources?.map((item, index) => <button key={index} className="tag citation" onClick={() => setSource(item)}>{item.title}</button>)}
        {displayed.answer_id && displayed.paragraphs?.some(item => item.citations.length) && <button className="button" onClick={createDraft} disabled={saving.busy}>改写为草稿</button>}
      </article>
      {source && <aside className="reader-aside evidence-rail assistant-evidence"><div className="content-strip-title"><FileText size={17} aria-hidden="true" /><h2>引用证据</h2></div><p>{source.title}</p><Badge value={source.verification_status} /><Markdown>{source.text || source.snippet}</Markdown><Link className="button primary" to={cite(source)}>定位原文 <ArrowUpRight size={15} /></Link></aside>}
    </div>}
    {Boolean(thread.data?.answers && thread.data.answers.length > 1) && <section className="content-section"><h2>本轮问答历史</h2><div className="rows">{thread.data?.answers?.map((item, index) => <Row key={item.answer_id || index} title={item.query || "知识问答"} onClick={() => { setAnswer(item); setSource(undefined); }} />)}</div></section>}
    {!!threads.data?.items?.length && <section className="content-section"><div className="section-label"><h2>最近问答</h2>{threadId && <Link to="/assistant">新问题</Link>}</div><div className="rows">{threads.data.items.slice(0, 8).map(item => <Row key={item.id} title={item.title} to={"/assistant/" + item.id} meta={formatDate(item.updated_at)} />)}</div></section>}
  </Page>;
}
