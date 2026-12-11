import { Activity, ArrowUpRight, BookOpen, ClipboardList, FolderKanban, ListTodo, Plus } from "lucide-react";
import { useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api, formatDate, labelOf, type Incident, type List, noteHref, type Project, type Report, type Session, type Task, useResource, withQuery, type Workspace } from "./api";
import { Badge, Empty, ErrorBox, Field, Loading, Modal, Notice, Page, Row, Segmented, submit, useAction } from "./ui";
import { Markdown } from "./markdown";
import { useStaggerReveal } from "./motion";

type Props = { workspace: Workspace; session: Session; refresh: () => void };
const route = () => window.location.pathname.split("/").filter(Boolean);
const projectUrl = (id: string, tab?: string) => withQuery("/projects/" + id, { tab });
const tabs: Array<[string, string]> = [["overview", "概览"], ["materials", "资料"], ["tasks", "任务"], ["incidents", "排障"], ["retrospectives", "复盘"]];
const taskStates: Array<[string, string]> = [["todo", "待办"], ["in_progress", "进行中"], ["done", "已完成"]];
const incidentFields: Array<[keyof Incident, string]> = [["symptom", "现象与错误"], ["error_text", "错误原文"], ["environment", "运行环境"], ["reproduction", "复现条件"], ["diagnosis", "诊断过程"], ["root_cause", "根因"], ["solution", "解决方案"], ["verification_result", "验证结果"], ["evidence", "验证证据"]];

export function ProjectList({ refresh }: Props) {
  const [params, setParams] = useSearchParams();
  const [form, setForm] = useState({ name: "", description: "", goal: "" });
  const [status, setStatus] = useState("active");
  const [revision, setRevision] = useState(0);
  const record = useResource<List<Project>>("/projects", revision);
  const items = (record.data?.items || []).filter(item => status === "active" ? !item.archived : item.archived);
  const navigate = useNavigate();
  const action = useAction();
  const cardsRef = useRef<HTMLDivElement>(null);
  useStaggerReveal(cardsRef, ".project-card", [status, items.length], { y: 12, stagger: 0.045 });
  return <Page title="项目" description="在专属工作区组织资料、任务和排障。" actions={<button className="button primary" onClick={() => setParams({ new: "1" })}><Plus size={16} />新建项目</button>}>
    <div className="filter-toolbar"><Segmented label="项目状态" values={[["active", "活动项目"], ["archived", "已归档"]]} value={status} onChange={setStatus} /></div>
    {record.loading && <Loading />}<ErrorBox message={record.error} retry={() => setRevision(value => value + 1)} />
    {!record.loading && !record.error && !items.length && <Empty title={status === "active" ? "还没有项目" : "没有已归档项目"} action={status === "active" && <button className="button primary" onClick={() => setParams({ new: "1" })}>创建项目</button>} />}
    <div className="project-cards" ref={cardsRef}>{items.map(item => <Link className="project-card" to={projectUrl(item.id)} key={item.id}><span className="project-icon"><FolderKanban size={20} /></span><ArrowUpRight className="project-arrow" size={17} /><h2>{item.name}</h2><p>{item.goal || item.description || "尚未填写项目目标"}</p><small>{formatDate(item.updated_at)}{item.open_tasks !== undefined && " · " + item.open_tasks + " 个待办"}</small></Link>)}</div>
    {params.get("new") && <Modal title="新建项目" onClose={() => setParams({})}><form className="form-stack" onSubmit={submit(() => void action.run(() => api<Project>("/projects", "POST", form), result => { refresh(); navigate(projectUrl(result.id)); }))}>
      <Field label="名称"><input autoFocus required value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} /></Field><Field label="简介"><textarea rows={2} value={form.description} onChange={event => setForm({ ...form, description: event.target.value })} /></Field><Field label="项目目标"><textarea rows={3} value={form.goal} onChange={event => setForm({ ...form, goal: event.target.value })} /></Field><Notice>项目将拥有独立的知识空间。</Notice><ErrorBox message={action.error} /><button className="button primary" disabled={action.busy}>创建项目</button>
    </form></Modal>}
  </Page>;
}

export function ProjectPage({ workspace }: Props) {
  const id = route()[1];
  const [params, setParams] = useSearchParams();
  const tab = tabs.some(([value]) => value === params.get("tab")) ? params.get("tab")! : "overview";
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [material, setMaterial] = useState("");
  const [form, setForm] = useState({ title: "", description: "" });
  const [goal, setGoal] = useState<string>();
  const record = useResource<Project>("/projects/" + id, revision);
  const navigate = useNavigate();
  const action = useAction();
  const tabPanelRef = useRef<HTMLDivElement>(null);
  const current = record.data;
  const projectTasks = current?.tasks || [];
  useStaggerReveal(tabPanelRef, ".goal-panel, .overview-card, .task-column, .rows > .row", [tab, current?.id], { y: 10, stagger: 0.04 });
  function refresh() { setRevision(value => value + 1); }
  function generate() { void action.run(() => api<Report>(`/projects/${id}/retrospectives`, "POST", {}), report => navigate(`/projects/${id}/retrospectives/${report.id}`)); }
  function changeTask(task: Task, next: string) { void action.run(() => api("/tasks/" + task.id, "PATCH", { status: next }), refresh); }
  const taskLink = (task: Task) => `/projects/${id}/tasks/${task.id}`;
  const incidentLink = (incident: Incident) => `/projects/${id}/incidents/${incident.id}`;
  const reports = current?.retrospectives || [];
  const actions = tab === "tasks" ? <button className="button primary" onClick={() => setParams({ tab, new: "1" })}><Plus size={16} />新建任务</button> : tab === "incidents" ? <Link className="button primary" to={`/projects/${id}/incidents/new`}><Plus size={16} />新建排障</Link> : tab === "retrospectives" ? <button className="button primary" onClick={generate} disabled={action.busy}>生成复盘</button> : <Link className="button primary" to="/imports"><Plus size={16} />导入资料</Link>;
  return <Page title={current?.name || "项目工作区"} description={current?.description || workspace.name} back={{ to: "/projects", label: "项目" }} actions={actions}>
    {record.loading && <Loading />}<ErrorBox message={record.error || action.error} retry={record.error ? refresh : undefined} />
    {current && <><div className="tabs" role="navigation" aria-label="项目分栏">{tabs.map(([value, name]) => <Link key={value} aria-current={value === tab ? "page" : undefined} to={projectUrl(id, value)}>{name}</Link>)}</div>
      <div ref={tabPanelRef}>
      {tab === "overview" && <div>
        <section className="goal-panel"><div className="section-label"><h2>项目目标</h2><button className="button small" onClick={() => setGoal(current.goal || "")}>编辑目标</button></div><Markdown>{current.goal || "还没有填写项目目标。"}</Markdown></section>
        <div className="overview-grid">
          <section className="overview-card"><div className="section-label"><h2>进行中的任务</h2><Link to={projectUrl(id, "tasks")}>全部任务</Link></div><div className="rows">{projectTasks.filter(item => item.status !== "done").slice(0, 5).map(item => <Row key={item.id} icon={<ListTodo size={17} />} to={taskLink(item)} title={item.title} meta={<Badge value={item.status} />} />)}</div>{!projectTasks.some(item => item.status !== "done") && <p className="muted">当前没有进行中的任务。</p>}</section>
          <section className="overview-card"><div className="section-label"><h2>最近资料</h2><Link to={projectUrl(id, "materials")}>全部资料</Link></div><div className="rows">{current.notes?.slice(0, 5).map(note => <Row key={note.id} icon={<BookOpen size={17} />} to={noteHref(note.id)} title={note.title} />)}</div>{!current.notes?.length && <p className="muted">尚未导入项目资料。</p>}</section>
          <section className="overview-card"><div className="section-label"><h2>近期排障</h2><Link to={projectUrl(id, "incidents")}>全部排障</Link></div><div className="rows">{current.incidents?.slice(0, 5).map(item => <Row key={item.id} icon={<Activity size={17} />} to={incidentLink(item)} title={item.title} />)}</div>{!current.incidents?.length && <p className="muted">尚未记录排障档案。</p>}</section>
        </div>
      </div>}
      {tab === "materials" && <><div className="filter-toolbar"><select aria-label="资料来源" value={material} onChange={event => setMaterial(event.target.value)}><option value="">全部资料</option>{[...new Set(current.notes?.map(note => note.source_type).filter((value): value is string => !!value))].map(item => <option key={item} value={item}>{labelOf(item)}</option>)}</select></div><div className="rows">{current.notes?.filter(note => !material || note.source_type === material).map(note => <Row key={note.id} to={noteHref(note.id)} title={note.title} subtitle={note.summary || labelOf(note.source_type)} meta={formatDate(note.updated_at)} />)}</div>{!current.notes?.length && <Empty title="还没有项目资料" action={<Link className="button" to="/imports">导入资料</Link>} />}</>}
      {tab === "tasks" && <div className="task-columns">{taskStates.map(([value, title]) => <section className="task-column" key={value}><h2>{title} <span className="muted">{projectTasks.filter(item => item.status === value).length}</span></h2>{projectTasks.filter(item => item.status === value).map(item => <article key={item.id} className="task-card"><Link to={taskLink(item)}><strong>{item.title}</strong><p>{item.description}</p></Link><select aria-label={"更新 " + item.title + " 的状态"} value={item.status} onChange={event => changeTask(item, event.target.value)} disabled={action.busy}>{taskStates.map(([state, name]) => <option key={state} value={state}>{name}</option>)}</select></article>)}</section>)}</div>}
      {tab === "incidents" && <><div className="filter-toolbar"><input aria-label="搜索排障档案" placeholder="搜索症状、报错和环境" value={query} onChange={event => setQuery(event.target.value)} /></div><div className="rows">{current.incidents?.filter(item => [item.title, item.symptom, item.error_text, item.environment].join(" ").toLowerCase().includes(query.toLowerCase())).map(item => <Row key={item.id} to={incidentLink(item)} icon={<Activity size={17} />} title={item.title} subtitle={item.environment || item.symptom} meta={<Badge value={item.verification_result ? "verified" : "unverified"} />} />)}</div>{!current.incidents?.length && <Empty title="还没有排障档案" />}</>}
      {tab === "retrospectives" && <div className="rows">{reports.length ? reports.map(item => <Row key={item.id} to={`/projects/${id}/retrospectives/${item.id}`} icon={<ClipboardList size={17} />} title="项目复盘" subtitle={item.summary} meta={formatDate(item.created_at)} />) : <Empty title="还没有复盘报告" body="生成报告可查看项目时间线、知识缺口和学习路线。" />}</div>}
      </div>
    </>}
    {goal !== undefined && <Modal title="编辑项目目标" onClose={() => setGoal(undefined)}><form className="form-stack" onSubmit={submit(() => void action.run(() => api(`/projects/${id}`, "PATCH", { goal }), () => { setGoal(undefined); refresh(); }))}><Field label="项目目标"><textarea rows={5} value={goal} onChange={event => setGoal(event.target.value)} /></Field><ErrorBox message={action.error} /><button className="button primary" disabled={action.busy}>保存目标</button></form></Modal>}
    {tab === "tasks" && params.get("new") && <Modal title="新建任务" onClose={() => setParams({ tab })}><form className="form-stack" onSubmit={submit(() => void action.run(() => api<Task>(`/projects/${id}/tasks`, "POST", form), task => navigate(taskLink(task))))}><Field label="任务标题"><input required autoFocus value={form.title} onChange={event => setForm({ ...form, title: event.target.value })} /></Field><Field label="任务目标"><textarea rows={4} value={form.description} onChange={event => setForm({ ...form, description: event.target.value })} /></Field><ErrorBox message={action.error} /><button className="button primary" disabled={action.busy}>创建任务</button></form></Modal>}
  </Page>;
}

export function TaskPage({ workspace, session }: Props) {
  const [, project, , id] = route();
  const [revision, setRevision] = useState(0);
  const [edit, setEdit] = useState<{ description: string; discussion: string; commands: string; result: string }>();
  const [archive, setArchive] = useState(false);
  const [target, setTarget] = useState(workspace.id);
  const record = useResource<Task>("/tasks/" + id, revision);
  const current = record.data;
  const navigate = useNavigate();
  const action = useAction();
  const update = (payload: unknown) => action.run(() => api<Task>("/tasks/" + id, "PATCH", payload), () => { setEdit(undefined); setRevision(value => value + 1); });
  const allFields: Array<[keyof NonNullable<typeof edit>, string]> = [["description", "目标"], ["discussion", "执行记录"], ["commands", "命令与过程"], ["result", "验证结果"]];
  const next = current?.status === "todo" ? ["in_progress", "开始任务"] : current?.status === "in_progress" ? ["done", "完成任务"] : ["todo", "重新打开"];
  return <Page title={current?.title || "任务详情"} description={workspace.name} back={{ to: projectUrl(project, "tasks"), label: "项目任务" }} actions={current && <button className="button primary" disabled={action.busy} onClick={() => update({ status: next[0] })}>{next[1]}</button>}>
    {record.loading && <Loading />}<ErrorBox message={record.error || action.error} />
    {current && <div className="reading-grid"><article className="reader"><div className="note-meta"><Badge value={current.status} />{current.priority && <Badge value={current.priority} />}</div>
      {edit ? <form className="form-stack" onSubmit={submit(() => void update(edit))}>{allFields.map(([key, title]) => <Field label={title} key={key}><textarea rows={4} value={edit[key]} onChange={event => setEdit({ ...edit, [key]: event.target.value })} /></Field>)}<div className="list-actions"><button className="button primary" disabled={action.busy}>保存记录</button><button type="button" className="button" onClick={() => setEdit(undefined)}>取消</button></div></form> : <>{allFields.map(([key, title]) => <section className="content-section" key={key}><h2>{title}</h2><Markdown>{current[key] || "暂无记录。"}</Markdown></section>)}<div className="list-actions"><button className="button" onClick={() => setEdit({ description: current.description || "", discussion: current.discussion || "", commands: current.commands || "", result: current.result || "" })}>编辑执行记录</button>{current.status === "done" && <button className="button primary" onClick={() => setArchive(true)}>归档为知识草稿</button>}</div></>}
    </article><aside className="reader-aside"><h2>来源与关联</h2>{current.source_note_id && <Link className="button" to={noteHref(current.source_note_id, current.source_version_id)}>打开来源笔记</Link>}<div className="rows">{current.incidents?.map(item => <Row key={item.id} title={item.title} to={`/projects/${project}/incidents/${item.id}`} />)}</div><Link className="button" to={withQuery(`/projects/${project}/incidents/new`, { task_id: id })}>记录排障</Link></aside></div>}
    {archive && <Modal title="归档为知识草稿" onClose={() => setArchive(false)}><form className="form-stack" onSubmit={submit(() => void action.run(() => api<{ id: string }>(`/tasks/${id}/draft`, "POST", { workspace_id: target }), draft => navigate("/inbox/" + draft.id)))}><Field label="目标空间"><select value={target} onChange={event => setTarget(event.target.value)}>{session.workspaces.map(space => <option value={space.id} key={space.id}>{space.name}</option>)}</select></Field><p>草稿将包含任务目标、执行记录、验证结果及关联排障。</p><ErrorBox message={action.error} /><button className="button primary" disabled={action.busy}>生成草稿</button></form></Modal>}
  </Page>;
}

export function IncidentPage({ workspace }: Props) {
  const [, project, , id] = route();
  const [params] = useSearchParams();
  const [values, setValues] = useState<Record<string, string>>({ title: "", symptom: "", task_id: params.get("task_id") || "" });
  const [similar, setSimilar] = useState<Incident[]>();
  const [picked, setPicked] = useState<Incident>();
  const current = useResource<Incident>(id !== "new" ? "/incidents/" + id : null);
  const action = useAction();
  const navigate = useNavigate();
  const recording = id === "new";
  const alternative = similar || current.data?.similar || [];
  const request = () => action.run(() => api<List<Incident>>(`/projects/${project}/incidents/similar`, "POST", values), result => setSimilar(result.items));
  const save = () => action.run(() => api<Incident>(`/projects/${project}/incidents`, "POST", { ...values, task_id: values.task_id || undefined }), result => navigate(`/projects/${project}/incidents/${result.id}`));
  return <Page title={recording ? "新建排障" : current.data?.title || "排障档案"} description={workspace.name} back={{ to: projectUrl(project, "incidents"), label: "项目排障" }} actions={recording ? <button form="incident-editor" className="button primary" disabled={action.busy}>保存档案</button> : current.data && <button className="button primary" disabled={action.busy} onClick={() => action.run(() => api<{ id: string }>(`/incidents/${id}/draft`, "POST", { workspace_id: workspace.id }), draft => navigate("/inbox/" + draft.id))}>生成知识草稿</button>}>
    {current.loading && <Loading />}<ErrorBox message={current.error || action.error} />
    <div className="reading-grid">
      {recording ? <form id="incident-editor" className="form-stack" onSubmit={submit(() => void save())}><Field label="档案标题"><input value={values.title} onChange={event => setValues({ ...values, title: event.target.value })} /></Field>{incidentFields.map(([key, label]) => <Field key={key} label={label}><textarea value={values[key] || ""} rows={key === "error_text" ? 4 : 2} required={key === "symptom"} onChange={event => setValues({ ...values, [key]: event.target.value })} /></Field>)}</form> : current.data && <article className="reader"><Badge value={current.data.verification_result ? "verified" : "unverified"} />{incidentFields.filter(([key]) => current.data?.[key]).map(([key, title]) => <section className="content-section" key={key}><h2>{title}</h2><Markdown>{String(current.data?.[key])}</Markdown></section>)}{current.data.task_id && <Link className="button" to={`/projects/${project}/tasks/${current.data.task_id}`}>打开关联任务</Link>}</article>}
      <aside className="reader-aside"><h2>相似历史</h2>{recording && <button className="button" disabled={action.busy || !values.symptom && !values.error_text} onClick={request}>查找相似案例</button>}{!alternative.length && <p className="muted">{similar || !recording ? "当前空间暂无相似档案。" : "填写现象或错误后查找。"}</p>}<div className="rows">{alternative.map(item => <Row key={item.id} title={item.title} subtitle={item.environment || item.verification_result} meta={item.score ? Math.round(item.score * 100) + "%" : undefined} onClick={() => setPicked(item)} />)}</div></aside>
    </div>
    {picked && <Modal title={picked.title} onClose={() => setPicked(undefined)} footer={<Link className="button" to={`/projects/${picked.project_id || project}/incidents/${picked.id}`}>打开历史档案</Link>}><div className="comparison"><div><h3>历史案例</h3><Markdown>{picked.solution}</Markdown><Markdown>{picked.verification_result}</Markdown></div><div><h3>当前方案</h3><Markdown>{recording ? values.solution : current.data?.solution}</Markdown></div></div></Modal>}
  </Page>;
}

const routeState: Record<string, string> = { missing: "缺资料", pending_verification: "待验证", pending_review: "待复习", covered: "已覆盖" };
export function RetrospectivePage({ workspace }: Props) {
  const [, project, , id] = route();
  const report = useResource<Report>("/retrospectives/" + id);
  const action = useAction();
  const navigate = useNavigate();
  const record = report.data;
  const newReport = () => action.run(() => api<Report>(`/projects/${project}/retrospectives`, "POST", {}), item => navigate(`/projects/${project}/retrospectives/${item.id}`));
  return <Page title="项目复盘" description={workspace.name + " · " + formatDate(record?.created_at)} back={{ to: projectUrl(project, "retrospectives"), label: "项目复盘列表" }} actions={<button className="button primary" disabled={action.busy} onClick={newReport}>生成新报告</button>}>
    {report.loading && <Loading />}<ErrorBox message={report.error || action.error} />
    {record && <div className="retrospective"><section className="goal-panel"><h2>目标完成情况</h2><Markdown>{record.goal}</Markdown><p>{record.summary}</p></section><section className="content-section"><h2>项目时间线</h2><div className="rows">{record.timeline?.map((item, index) => <Row key={index} icon={<Activity size={16} />} title={String(item.title || item.action || item.event || item.kind || "项目活动")} subtitle={formatDate(String(item.created_at || ""), { dateStyle: "medium", timeStyle: "short" })} />)}</div>{!record.timeline?.length && <p className="muted">暂无时间线事件。</p>}</section><section className="content-section"><h2>知识缺口与学习路线</h2><div className="rows">{record.learning_route?.map((item, index) => <Row key={index} title={typeof item === "string" ? item : String(item.title || "学习项")} meta={typeof item !== "string" ? routeState[String(item.status)] : undefined} to={typeof item !== "string" && typeof item.note_id === "string" ? noteHref(item.note_id) : undefined} />)}</div>{!record.learning_route?.length && <p className="muted">添加项目目标后可生成学习路线。</p>}</section></div>}
  </Page>;
}
