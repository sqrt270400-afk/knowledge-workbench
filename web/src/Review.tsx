import { Activity, CalendarClock, ChevronRight, Layers, Plus } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, type List, type Note, type Session, type Workspace, formatDate, noteHref, useResource, withQuery } from "./api";
import { Badge, Empty, ErrorBox, Field, Loading, Modal, Notice, Page, Row, Segmented, submit, useAction } from "./ui";
import { Markdown } from "./markdown";
import { gsap, MOTION_EASE, MotionPreference, useGSAP } from "./motion";

type Props = { workspace: Workspace; session: Session };
type Card = { id: string; note_id?: string; title?: string; note_title?: string; question: string; answer: string; version_id?: string; current_version_id?: string; due_at?: string; enabled: boolean; source_changed?: boolean; history?: Array<{ id: string; rating: number; created_at?: string; reviewed_at?: string; due_at?: string }> };
type Due = { items: Card[]; total: number; completed: number; next_due_at?: string; timezone?: string; source_changed?: number };
type Item = { id: string; type: string; note_id: string; title: string; message: string; related_note_id?: string };
type Health = { id: string; created_at: string; scanned: number; total: number; counts: Record<string, number>; issues: Item[] };
type Merge = { id: string; status: string; created_at?: string; keep_note_id?: string; duplicate_note_id?: string };
type MergePreview = { keep: Note; duplicate: Note; linked_notes: Array<{ id: string; title: string }>; task_references: string[]; attachment_ids: string[]; reversible: boolean };
const issueNames: Record<string, string> = { orphan: "孤立", uncategorized: "未分类", duplicate: "重复", review_due: "待复核", broken_link: "链接异常", link_pending: "链接待查" };
const scores = [[1, "重来"], [2, "困难"], [3, "良好"], [4, "简单"]] as const;
const dueUrl = (workspace: Workspace) => withQuery("/review/due", { workspace_id: workspace.id });

export function ReviewHome({ workspace, session }: Props) {
  const record = useResource<Due>(dueUrl(workspace));
  const due = record.data;
  const cards = due?.items || [];
  return <Page title="复习" description={workspace.name + " · " + (due?.timezone || session.settings.timezone || "Asia/Shanghai")} actions={<><Link className="button" to="/review/cards">卡片管理</Link>{!!cards.length && <Link className="button primary" to="/review/session">开始复习 <ChevronRight size={15} /></Link>}</>}>
    {record.loading && <Loading />}<ErrorBox message={record.error} />
    {due && <><div className="stats-strip"><div><strong>{due.total ?? cards.length}</strong><span>今日到期</span></div><div><strong>{due.completed || 0}</strong><span>今日已复习</span></div><div><strong>{due.source_changed || 0}</strong><span>来源有变更</span></div><div><strong className="date-stat">{formatDate(due.next_due_at)}</strong><span>下次复习</span></div></div>
      {cards.length ? <section className="content-section"><h2>今日队列</h2><div className="rows">{cards.map(card => <Row key={card.id} icon={<Layers size={17} />} title={card.question} subtitle={card.note_title || card.title} meta={card.source_changed ? "来源需复核" : formatDate(card.due_at)} />)}</div></section> : <Empty title="今日没有到期卡片" action={<Link className="button" to="/review/cards">管理卡片</Link>} />}
    </>}
  </Page>;
}

export function ReviewSession({ workspace }: Props) {
  const queueKey = "zhixu-review:" + workspace.id + ":" + new Date().toISOString().slice(0, 10);
  const record = useResource<Due>(dueUrl(workspace));
  const [cards, setCards] = useState<Card[]>([]);
  const [position, setPosition] = useState(0);
  const [answer, setAnswer] = useState(false);
  const [ready, setReady] = useState(false);
  const requestId = useRef<string>(crypto.randomUUID());
  const action = useAction();
  useEffect(() => {
    if (!record.data || ready) return;
    try {
      const saved = JSON.parse(sessionStorage.getItem(queueKey) || "null") as { cards: Card[]; position: number; requestId: string } | null;
      if (saved && saved.position < saved.cards.length) { setCards(saved.cards); setPosition(saved.position); requestId.current = saved.requestId; }
      else setCards(record.data.items || []);
    } catch { setCards(record.data.items || []); }
    setReady(true);
  }, [record.data, queueKey, ready]);
  useEffect(() => { if (ready) sessionStorage.setItem(queueKey, JSON.stringify({ cards, position, requestId: requestId.current })); }, [cards, position, ready, queueKey]);
  const current = cards[position];
  const studyCard = useRef<HTMLDivElement>(null);
  const revealedAnswer = useRef<HTMLDivElement>(null);
  const revealButton = useRef<HTMLButtonElement>(null);
  const reduced = useContext(MotionPreference);
  useGSAP(() => {
    if (reduced || !studyCard.current) return;
    gsap.from(studyCard.current, { y: 10, opacity: 0.65, duration: 0.3, ease: MOTION_EASE.out, clearProps: "transform,opacity" });
  }, { scope: studyCard, dependencies: [current?.id, reduced], revertOnUpdate: true });
  useGSAP(() => {
    if (!answer || reduced || !revealedAnswer.current) return;
    gsap.timeline({ defaults: { ease: MOTION_EASE.out, clearProps: "transform,opacity" } })
      .from(revealedAnswer.current, { y: 9, opacity: 0, duration: .3 }, 0)
      .from(".ratings .button", { y: 6, scale: .96, opacity: 0, duration: .24, ease: MOTION_EASE.spring, stagger: .045 }, .08);
  }, { scope: studyCard, dependencies: [answer, current?.id, reduced], revertOnUpdate: true });
  useEffect(() => {
    if (answer) revealedAnswer.current?.focus({ preventScroll: true });
    else if (position > 0) revealButton.current?.focus({ preventScroll: true });
  }, [answer, position]);

  const score = (rating: number) => {
    if (!current) return;
    void action.run(() => api("/cards/" + current.id + "/reviews", "POST", { rating }, undefined, { "Idempotency-Key": requestId.current + ":" + rating }), () => {
      requestId.current = crypto.randomUUID(); setPosition(previous => previous + 1); setAnswer(false);
    });
  };
  return <Page title="单卡复习" description={current ? `第 ${position + 1} 张 / 共 ${cards.length} 张` : workspace.name} back={{ to: "/review", label: "退出复习" }}>
    {!ready && !record.error && <Loading />}<ErrorBox message={record.error || action.error} />
    {ready && !current && <Empty title={position ? "本轮复习已完成" : "没有到期卡片"} body={position ? `已复习 ${position} 张卡片，下一次到期时间已更新。` : undefined} action={<Link className="button primary" to="/review">返回复习</Link>} />}
    {current && <div className="study-card" ref={studyCard}>
      <progress className="study-progress" value={position} max={Math.max(1, cards.length)} aria-label="复习进度" />
      {current.source_changed && <Notice>来源笔记已更新，请核对卡片内容。</Notice>}
      <h2>{current.question}</h2><p className="muted">{workspace.name}</p>
      {current.note_id && <Link to={noteHref(current.note_id, current.version_id)}>查看来源笔记</Link>}
      {answer ? <><div className="study-answer" ref={revealedAnswer} role="region" aria-label="答案" tabIndex={-1}><Markdown>{current.answer}</Markdown></div><div className="ratings">{scores.map(([id, label]) => <button key={id} className={id === 3 ? "button primary" : "button"} disabled={action.busy} onClick={() => score(id)}>{label}</button>)}</div></> : <div className="list-actions"><button ref={revealButton} className="button primary" onClick={() => setAnswer(true)}>显示答案</button></div>}
    </div>}
  </Page>;
}

const cardInitial = { question: "", answer: "", note_id: "", enabled: true };
export function CardsPage({ workspace }: Props) {
  const [status, setStatus] = useState("");
  const [revision, setRevision] = useState(0);
  const [editing, setEditing] = useState<Card | "new">();
  const [values, setValues] = useState(cardInitial);
  const [generate, setGenerate] = useState("");
  const [generateOpen, setGenerateOpen] = useState(false);
  const list = useResource<List<Card>>(withQuery("/cards", { workspace_id: workspace.id, status }), revision);
  const notes = useResource<List<Note>>(withQuery("/notes", { workspace_id: workspace.id, limit: 150 }));
  const details = useResource<Card>(editing && editing !== "new" ? "/cards/" + editing.id : null);
  const action = useAction();
  const refresh = () => setRevision(value => value + 1);
  function edit(card: Card | "new") { setEditing(card); setValues(card === "new" ? cardInitial : { question: card.question, answer: card.answer, note_id: card.note_id || "", enabled: card.enabled }); }
  function save() { void action.run(() => api(editing === "new" ? "/cards" : "/cards/" + (editing && editing.id), editing === "new" ? "POST" : "PATCH", { ...values, workspace_id: workspace.id, note_id: values.note_id || undefined }), () => { setEditing(undefined); refresh(); }); }
  function create() { void action.run(() => api("/cards/generate", "POST", { workspace_id: workspace.id, note_id: generate }), () => { setGenerateOpen(false); refresh(); }); }
  return <Page title="卡片管理" description={workspace.name} back={{ to: "/review", label: "复习" }} actions={<><button className="button" onClick={() => setGenerateOpen(true)}>从笔记生成</button><button className="button primary" onClick={() => edit("new")}><Plus size={16} />创建卡片</button></>}>
    <div className="filter-toolbar"><Segmented label="卡片状态" values={[["", "全部"], ["active", "已启用"], ["draft", "草稿"], ["source_changed", "来源待复核"]]} value={status} onChange={setStatus} /></div>
    {list.loading && <Loading />}<ErrorBox message={list.error || action.error} />
    {!list.loading && !list.error && !list.data?.items?.length && <Empty title="没有符合条件的卡片" />}
    <div className="rows">{list.data?.items?.map(card => <Row key={card.id} icon={<Layers size={17} />} title={card.question} subtitle={card.note_title || formatDate(card.due_at)} meta={<>{card.source_changed ? "来源需复核" : card.enabled ? "已启用" : "草稿"}</>} onClick={() => edit(card)} />)}</div>
    {editing && <Modal title={editing === "new" ? "创建卡片" : "编辑卡片"} onClose={() => setEditing(undefined)}><form className="form-stack" onSubmit={submit(save)}>
      <Field label="问题"><input required value={values.question} onChange={event => setValues({ ...values, question: event.target.value })} /></Field><Field label="答案"><textarea rows={5} required value={values.answer} onChange={event => setValues({ ...values, answer: event.target.value })} /></Field>
      {editing === "new" ? <Field label="来源笔记"><select value={values.note_id} onChange={event => setValues({ ...values, note_id: event.target.value })}><option value="">无</option>{notes.data?.items?.map(note => <option value={note.id} key={note.id}>{note.title}</option>)}</select></Field> : editing.note_id && <div className="list-actions"><Link to={noteHref(editing.note_id, editing.version_id)}>打开来源版本</Link>{editing.source_changed && <Link to={noteHref(editing.note_id, editing.current_version_id)}>打开当前版本</Link>}</div>}
      <label className="checkbox"><input type="checkbox" checked={values.enabled} onChange={event => setValues({ ...values, enabled: event.target.checked })} />启用复习</label>
      {editing !== "new" && <><p className="muted">下次复习 · {formatDate(editing.due_at)}</p>{editing.source_changed && <button className="button" type="button" onClick={() => action.run(() => api("/cards/" + editing.id, "PATCH", { acknowledge_source: true }), () => { setEditing(undefined); refresh(); })}>确认来源仍然有效</button>}{details.data?.history?.map(item => <Row key={item.id} icon={<CalendarClock size={16} />} title={scores.find(([score]) => score === item.rating)?.[1] || "复习"} subtitle={formatDate(item.reviewed_at || item.created_at)} meta={formatDate(item.due_at)} />)}</>}
      <ErrorBox message={action.error} /><button className="button primary" disabled={action.busy}>保存卡片</button>
    </form></Modal>}
    {generateOpen && <Modal title="从已验证笔记生成卡片" onClose={() => setGenerateOpen(false)}><form className="form-stack" onSubmit={submit(create)}><Field label="来源笔记"><select required value={generate} onChange={event => setGenerate(event.target.value)}><option value="">请选择笔记</option>{notes.data?.items?.filter(note => note.verification_status === "verified").map(note => <option value={note.id} key={note.id}>{note.title}</option>)}</select></Field><ErrorBox message={action.error} /><button className="button primary" disabled={!generate || action.busy}>生成草稿卡片</button></form></Modal>}
  </Page>;
}

export function HealthPage({ workspace, session }: Props) {
  const [revision, setRevision] = useState(0);
  const [fresh, setFresh] = useState<Health>();
  const [filter, setFilter] = useState("");
  const [merge, setMerge] = useState<MergePreview>();
  const [undo, setUndo] = useState<Merge>();
  const list = useResource<List<Health>>(withQuery("/health/reports", { workspace_id: workspace.id }), revision);
  const history = useResource<List<Merge>>(withQuery("/health/merges", { workspace_id: workspace.id }), revision);
  const action = useAction();
  const report = fresh || list.data?.items?.[0];
  const issues = (report?.issues || []).filter(item => !filter || item.type === filter);
  const run = () => action.run(() => api<Health>("/health/checks", "POST", { workspace_id: workspace.id, check_links: Boolean(session.settings.link_checks) }), output => { setFresh(output); setRevision(value => value + 1); });
  const preview = (item: Item) => action.run(() => api<MergePreview>("/health/merges/preview", "POST", { workspace_id: workspace.id, keep_note_id: item.related_note_id, duplicate_note_id: item.note_id }), setMerge);
  const mergeNow = () => merge && action.run(() => api("/health/merges", "POST", { workspace_id: workspace.id, keep_note_id: merge.keep.id, duplicate_note_id: merge.duplicate.id, keep_version_id: merge.keep.current_version_id, duplicate_version_id: merge.duplicate.current_version_id }), () => { setMerge(undefined); setFresh(undefined); setRevision(value => value + 1); });
  return <Page title="健康检查" description={workspace.name + (report ? " · 上次扫描 " + formatDate(report.created_at) : "")} actions={<button className="button primary" disabled={action.busy} onClick={run}><Activity size={17} />{action.busy ? "正在运行…" : "运行检查"}</button>}>
    <ErrorBox message={action.error || list.error} />{list.loading && !report && <Loading />}
    {!list.loading && !report && !list.error && <Empty title="还没有扫描记录" body="运行检查可定位孤立条目、重复资料和待复核笔记。" />}
    {report && <>
      <div className="stats-strip"><div><strong>{report.scanned}</strong><span>已扫描笔记</span></div><div><strong>{report.total}</strong><span>发现问题</span></div>{Object.entries(report.counts || {}).slice(0, 4).map(([type, count]) => <div key={type}><strong>{count}</strong><span>{issueNames[type] || type}</span></div>)}</div>
      <div className="filter-toolbar"><select aria-label="问题类型" value={filter} onChange={event => setFilter(event.target.value)}><option value="">全部问题</option>{Object.entries(issueNames).map(([key, title]) => <option key={key} value={key}>{title}</option>)}</select>{list.data && list.data.items.length > 1 && <span className="muted">最近问题数 {list.data.items.slice(0, 4).map(item => item.total).join(" / ")}</span>}</div>
      {!issues.length && <Empty title="当前筛选没有问题" />}
      <div className="rows">{issues.map(item => <div className="task-inline" key={item.id}><Row title={item.title} subtitle={item.message} to={noteHref(item.note_id)} meta={issueNames[item.type] || item.type} />{item.type === "duplicate" && item.related_note_id && <button className="button small" onClick={() => preview(item)} disabled={action.busy}>对比合并</button>}</div>)}</div>
    </>}
    {!!history.data?.items?.length && <section className="content-section"><h2>合并记录</h2><div className="rows">{history.data.items.map(item => <div className="task-inline" key={item.id}><Row title={item.status === "reverted" ? "合并已回退" : "已合并重复笔记"} subtitle={formatDate(item.created_at)} meta={<Badge value={item.status} />} />{item.status !== "reverted" && <button className="button small" onClick={() => setUndo(item)}>回退合并</button>}</div>)}</div></section>}
    {merge && <Modal title="对比并合并重复笔记" onClose={() => setMerge(undefined)} footer={<button className="button primary" disabled={action.busy} onClick={mergeNow}>确认合并</button>}><div className="comparison"><div><h3>保留 · {merge.keep.title}</h3><Markdown>{merge.keep.body_md}</Markdown></div><div><h3>归档 · {merge.duplicate.title}</h3><Markdown>{merge.duplicate.body_md}</Markdown></div></div><p>关联笔记 {merge.linked_notes?.length || 0} 条，任务引用 {merge.task_references?.length || 0} 条，附件 {merge.attachment_ids?.length || 0} 个。</p><ErrorBox message={action.error} /></Modal>}
    {undo && <Modal title="回退此次合并" onClose={() => setUndo(undefined)} footer={<button className="button primary" disabled={action.busy} onClick={() => action.run(() => api(`/health/merges/${undo.id}/undo`, "POST"), () => { setUndo(undefined); setRevision(value => value + 1); })}>确认回退</button>}><p>恢复这次合并涉及的笔记及关联。</p><ErrorBox message={action.error} /></Modal>}
  </Page>;
}
