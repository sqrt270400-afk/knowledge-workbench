import { Activity, ArrowUpRight, BookOpen, Check, ChevronDown, ChevronRight, ClipboardList, Database, FolderKanban, GitFork, HardDrive, Inbox, Layers, ListTodo, LogOut, Menu, MessageSquare, PanelLeftClose, PanelLeftOpen, Plus, Search, Settings2, Sparkles, Upload, X } from "lucide-react";
import { lazy, type ReactNode, Suspense, useContext, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, Link, NavLink, Navigate, RouterProvider, useLocation, useNavigate } from "react-router-dom";
import { api, errorMessage, formatDate, type Job, type List, type Session, type Workspace, useResource, withQuery } from "./api";
import { Badge, Empty, ErrorBox, Field, Loading, Modal, Notice, Row, submit, useAction } from "./ui";
import { gsap, MOTION_EASE, MotionPreference, useGSAP, useReducedMotion } from "./motion";
import "./styles.css";
import "./workbench.css";
import "./controls.css";

type Props = { workspace: Workspace; session: Session; refresh: () => void };
type Readiness = { services: Record<string, string>; storage?: string; model?: string };
const loadGraphPage = () => import("./GraphPage");
const GraphPage = lazy(() => loadGraphPage().then(module => ({ default: module.GraphPage })));

function prepareHomeGraph() {
  void loadGraphPage().catch(() => undefined);
  void import("./Graph3D").catch(() => undefined);
}
const Library = lazy(() => import("./Notes").then(module => ({ default: module.Library })));
const NoteEditor = lazy(() => import("./Notes").then(module => ({ default: module.NoteEditor })));
const NoteHistory = lazy(() => import("./Notes").then(module => ({ default: module.NoteHistory })));
const NoteReader = lazy(() => import("./Notes").then(module => ({ default: module.NoteReader })));
const Assistant = lazy(() => import("./Search").then(module => ({ default: module.Assistant })));
const SearchPage = lazy(() => import("./Search").then(module => ({ default: module.SearchPage })));
const Conversations = lazy(() => import("./Capture").then(module => ({ default: module.Conversations })));
const ImportCenter = lazy(() => import("./Capture").then(module => ({ default: module.ImportCenter })));
const InboxPage = lazy(() => import("./Capture").then(module => ({ default: module.InboxPage })));
const IncidentPage = lazy(() => import("./Projects").then(module => ({ default: module.IncidentPage })));
const ProjectList = lazy(() => import("./Projects").then(module => ({ default: module.ProjectList })));
const ProjectPage = lazy(() => import("./Projects").then(module => ({ default: module.ProjectPage })));
const RetrospectivePage = lazy(() => import("./Projects").then(module => ({ default: module.RetrospectivePage })));
const TaskPage = lazy(() => import("./Projects").then(module => ({ default: module.TaskPage })));
const CardsPage = lazy(() => import("./Review").then(module => ({ default: module.CardsPage })));
const HealthPage = lazy(() => import("./Review").then(module => ({ default: module.HealthPage })));
const ReviewHome = lazy(() => import("./Review").then(module => ({ default: module.ReviewHome })));
const ReviewSession = lazy(() => import("./Review").then(module => ({ default: module.ReviewSession })));
const DataSettings = lazy(() => import("./Settings").then(module => ({ default: module.DataSettings })));
const SettingsPage = lazy(() => import("./Settings").then(module => ({ default: module.SettingsPage })));
const nav = [
  [["/", "知识图谱", GitFork], ["/library", "知识库", BookOpen], ["/imports", "采集中心", Upload], ["/inbox", "待沉淀", Inbox]],
  [["/assistant", "知识库助手", Sparkles], ["/conversations", "AI 对话", MessageSquare], ["/projects", "项目", FolderKanban], ["/review", "复习", Layers]],
  [["/health", "健康检查", Activity], ["/settings", "设置", Settings2]],
] as const;
const pageMap: Array<[RegExp, string]> = [
  [/^\/$/, "知识图谱"], [/^\/graph$/, "专注图谱"], [/^\/library$/, "知识库"], [/^\/notes\//, "笔记"], [/^\/imports$/, "采集中心"],
  [/^\/inbox/, "待沉淀"], [/^\/search$/, "全局搜索"], [/^\/assistant/, "知识库助手"], [/^\/conversations/, "AI 对话"],
  [/^\/projects/, "项目"], [/^\/review/, "复习"], [/^\/health/, "健康检查"], [/^\/settings/, "设置"],
];
const routes: Array<[RegExp, (props: Props) => ReactNode]> = [
  [/^\/(graph)?$/, props => <GraphPage workspace={props.workspace} reducedMotion={Boolean(props.session.settings.reduced_motion)} />],
  [/^\/library$/, props => <Library {...props} />],
  [/^\/notes\/new$/, props => <NoteEditor {...props} />],
  [/^\/notes\/[^/]+\/edit$/, props => <NoteEditor {...props} />],
  [/^\/notes\/[^/]+\/history$/, props => <NoteHistory {...props} />],
  [/^\/notes\/[^/]+$/, props => <NoteReader {...props} />],
  [/^\/imports$/, props => <ImportCenter {...props} />],
  [/^\/inbox(\/[^/]+)?$/, props => <InboxPage {...props} />],
  [/^\/search$/, props => <SearchPage {...props} />],
  [/^\/assistant(\/[^/]+)?$/, props => <Assistant {...props} />],
  [/^\/conversations(\/[^/]+)?$/, props => <Conversations {...props} />],
  [/^\/projects$/, props => <ProjectList {...props} />],
  [/^\/projects\/[^/]+\/tasks\/[^/]+$/, props => <TaskPage {...props} />],
  [/^\/projects\/[^/]+\/incidents\/[^/]+$/, props => <IncidentPage {...props} />],
  [/^\/projects\/[^/]+\/retrospectives\/[^/]+$/, props => <RetrospectivePage {...props} />],
  [/^\/projects\/[^/]+$/, props => <ProjectPage {...props} />],
  [/^\/review$/, props => <ReviewHome {...props} />],
  [/^\/review\/session$/, props => <ReviewSession {...props} />],
  [/^\/review\/cards$/, props => <CardsPage {...props} />],
  [/^\/health$/, props => <HealthPage {...props} />],
  [/^\/settings\/data$/, props => <DataSettings {...props} />],
  [/^\/settings$/, props => <SettingsPage {...props} />],
];

function WorkspaceRoute({ children }: { children: ReactNode }) {
  const region = useRef<HTMLDivElement>(null);
  const reduced = useContext(MotionPreference);
  useGSAP(() => {
    if (reduced || !region.current) return;
    gsap.from(region.current, {
      y: 10, opacity: .68, ease: MOTION_EASE.out, duration: .34, clearProps: "transform,opacity",
    });
  }, { scope: region, dependencies: [reduced], revertOnUpdate: true });
  return <div ref={region} className="route-surface" data-route-motion>{children}</div>;
}

function Authentication({ session, onSession, setup }: { session: Session; onSession: (value: Session) => void; setup: boolean }) {
  const navigate = useNavigate();
  const action = useAction();
  const [values, setValues] = useState({ username: "", password: "", name: "个人知识库", demo: true });
  const [step, setStep] = useState(1);
  const [restore, setRestore] = useState(false);
  const scene = useRef<HTMLElement>(null);
  const reduced = useContext(MotionPreference);
  useGSAP(() => {
    if (reduced) return;
    const entrance = gsap.timeline({ defaults: { ease: MOTION_EASE.out, clearProps: "transform,opacity" } });
    entrance.from(".auth-header", { y: -8, opacity: 0, duration: .34 }, 0)
      .from(".auth-card", { y: 12, opacity: 0, duration: .42 }, .04)
      .from(".auth-map-title", { y: -6, opacity: 0, duration: .34 }, .08)
      .from(".auth-map-edge", { scaleX: .2, opacity: 0, duration: .46, stagger: .045 }, .08)
      .from(".auth-map-node", { scale: .82, opacity: 0, duration: .38, ease: MOTION_EASE.spring, stagger: .055 }, .18);
  }, { scope: scene, dependencies: [reduced], revertOnUpdate: true });
  const ready = useResource<Readiness>(setup && step === 2 ? "/health/ready" : null);
  const change = <K extends keyof typeof values>(key: K, value: (typeof values)[K]) => setValues(previous => ({ ...previous, [key]: value }));
  const authenticate = () => action.run(() => {
    if (!restore && !sessionStorage.getItem("login-redirect")) prepareHomeGraph();
    return api<Session>(setup ? "/setup" : "/login", "POST", setup ? values : { username: values.username, password: values.password });
  }, value => {
    onSession(value);
    const redirect = sessionStorage.getItem("login-redirect");
    sessionStorage.removeItem("login-redirect");
    navigate(restore ? "/settings/data" : redirect?.startsWith("/") && !redirect.startsWith("//") ? redirect : "/", { replace: true });
  });
  return <main className="auth-page auth-workspace" ref={scene}>
    <div className="auth-frame">
      <div className="auth-form-side">
        <div className="auth-header"><span className="brand-mark"><GitFork size={22} strokeWidth={2} /></span><strong>知序</strong><span>个人知识工作台</span></div>
        <form className="auth-card" onSubmit={submit(() => setup && step < 3 ? setStep(step + 1) : void authenticate())}>
      <header><h1>{setup ? "创建本机知识库" : "登录知序"}</h1><p>{setup ? "建立账户，把笔记、资料与项目放在一起。" : "使用本机账户继续访问你的知识空间。"}</p></header>
      {setup && <ol className="setup-steps" aria-label="配置步骤">{["本机账户", "服务状态", "建立知识库"].map((item, index) => <li key={item} aria-current={step === index + 1 ? "step" : undefined}><span>{step > index + 1 ? <Check size={13} /> : index + 1}</span>{item}</li>)}</ol>}
      {(!setup || step === 1) && <div className="form-stack">
        <Field label="用户名"><input autoFocus value={values.username} onChange={event => change("username", event.target.value)} required minLength={setup ? 2 : undefined} autoComplete="username" /></Field>
        <Field label="密码" hint={setup ? "至少 8 个字符。" : undefined}><input type="password" value={values.password} onChange={event => change("password", event.target.value)} required minLength={setup ? 8 : undefined} autoComplete={setup ? "new-password" : "current-password"} /></Field>
        {setup && <Field label="个人库名称"><input value={values.name} onChange={event => change("name", event.target.value)} required /></Field>}
      </div>}
      {setup && step === 2 && <div className="rows setup-status">
        <Row icon={<Database size={17} />} title="业务数据库" subtitle={ready.data?.storage} meta={<Badge value={ready.error ? "failed" : ready.loading ? "pending" : ready.data?.services.database} />} />
        <Row icon={<HardDrive size={17} />} title="本机附件目录" meta={<Badge value={ready.error ? "failed" : ready.loading ? "pending" : ready.data?.services.attachments} />} />
        <Row icon={<Sparkles size={17} />} title="本机模型" subtitle={ready.data?.services.model === "ready" ? ready.data.model : "可在进入工作台后配置"} meta={ready.data?.services.model === "ready" ? <Badge value="ready" /> : "待配置"} />
        <ErrorBox message={ready.error} />
      </div>}
      {setup && step === 3 && <div className="form-stack">
        <label className="option"><input type="radio" name="initial" checked={!restore} onChange={() => setRestore(false)} /><span><strong>创建知识库</strong><small>开始导入资料，探索笔记和知识图谱。</small></span></label>
        <label className="option"><input type="radio" name="initial" checked={restore} onChange={() => { setRestore(true); change("demo", false); }} /><span><strong>从备份恢复</strong><small>完成账户创建后进入恢复页面。</small></span></label>
        {!restore && <label className="checkbox"><input type="checkbox" checked={values.demo} onChange={event => change("demo", event.target.checked)} />加入可删除的演示笔记与项目</label>}
      </div>}
      <ErrorBox message={action.error} />
      <div className={`auth-actions${setup ? "" : " login-actions"}`}>{setup && step > 1 && <button className="button" type="button" onClick={() => setStep(step - 1)}>上一步</button>}<button className="button primary" disabled={action.busy || (!!ready.error && step === 2)}>{action.busy ? "正在处理…" : setup && step === 3 ? "创建并进入" : setup ? "继续" : "登录"}</button></div>
      {!setup && !session.initialized && <Link to="/setup">配置本机账户</Link>}
    </form>
      </div>
      <aside className="auth-map" aria-hidden="true">
        <div className="auth-map-title"><strong>从资料到知识图谱</strong></div>
        <div className="auth-map-diagram">
          <span className="auth-map-edge auth-edge-import" /><span className="auth-map-edge auth-edge-notes" />
          <span className="auth-map-edge auth-edge-project" /><span className="auth-map-edge auth-edge-review" />
          <span className="auth-map-node auth-node-import"><Inbox size={17} />资料</span>
          <span className="auth-map-node auth-node-notes"><BookOpen size={17} />笔记</span>
          <span className="auth-map-node auth-node-project"><FolderKanban size={17} />项目</span>
          <span className="auth-map-node auth-node-review"><Layers size={17} />复习</span>
          <span className="auth-map-node auth-node-graph"><GitFork size={27} strokeWidth={1.7} />图谱</span>
        </div>
      </aside>
    </div>
  </main>;
}

function Workbench({ session, refresh, setSession }: { session: Session; refresh: () => void; setSession: (next: Session) => void }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [selectedId, setSelectedId] = useState(() => localStorage.getItem("zhixu-workspace") || "");
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("zhixu-sidebar") === "collapsed" || (window.innerWidth >= 768 && window.innerWidth < 1280));
  const [mobileOpen, setMobileOpen] = useState(false);
  const [menu, setMenu] = useState(false);
  const [jobsOpen, setJobsOpen] = useState(false);
  const [jobRevision, setJobRevision] = useState(0);
  const [search, setSearch] = useState("");
  const toolbarInput = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  const sidebarButton = useRef<HTMLButtonElement>(null);
  const breadcrumbRef = useRef<HTMLSpanElement>(null);
  const reduced = useContext(MotionPreference);
  useGSAP(() => {
    if (reduced || !menu) return;
    const tl = gsap.timeline({ defaults: { ease: MOTION_EASE.out, clearProps: "transform,opacity" } });
    tl.from(".dropdown", { y: -8, scale: .975, opacity: 0, duration: .22 }, 0)
      .from(".dropdown a", { y: -4, opacity: 0, duration: .2, stagger: .025 }, .04);
  }, { scope: shell, dependencies: [menu, reduced], revertOnUpdate: true });
  useGSAP(() => {
    if (reduced || !mobileOpen) return;
    const screen = gsap.matchMedia();
    screen.add("(max-width: 767px)", () => {
      gsap.timeline({ defaults: { duration: .26, ease: MOTION_EASE.out, clearProps: "transform,opacity" } })
        .from(".sidebar", { x: -20, opacity: .6 }, 0)
        .from(".nav-scrim", { opacity: 0 }, 0);
    }, shell.current ?? undefined);
    return () => screen.revert();
  }, { scope: shell, dependencies: [mobileOpen, reduced], revertOnUpdate: true });
  const projectId = location.pathname.match(/^\/projects\/([^/]+)/)?.[1];
  const linkedWorkspaceId = new URLSearchParams(location.search).get("workspace_id");
  const routedWorkspace = session.workspaces.find(item => projectId && item.project_id === projectId) || session.workspaces.find(item => linkedWorkspaceId && item.id === linkedWorkspaceId);
  const workspace = routedWorkspace || session.workspaces.find(item => item.id === selectedId) || session.workspaces[0];
  const tasks = useResource<List<Job>>(jobsOpen && workspace ? withQuery("/jobs", { workspace_id: workspace.id }) : null, jobRevision);
  const counts = useResource<List<Job>>(workspace ? withQuery("/jobs", { workspace_id: workspace.id }) : null, jobRevision);
  const pending = counts.data?.items?.filter(job => ["running", "queued", "pending", "processing"].includes(job.status)).length || 0;
  const heading = pageMap.find(([pattern]) => pattern.test(location.pathname))?.[1] || "工作台";
  useGSAP(() => {
    if (reduced || !breadcrumbRef.current) return;
    gsap.from(breadcrumbRef.current, { x: -6, opacity: 0.45, duration: 0.24, ease: MOTION_EASE.out, clearProps: "transform,opacity" });
  }, { scope: shell, dependencies: [heading, reduced], revertOnUpdate: true });
  const page = routes.find(([pattern]) => pattern.test(location.pathname));
  const jobAction = useAction();
  const logout = useAction();

  useEffect(() => {
    if (workspace) localStorage.setItem("zhixu-workspace", workspace.id);
  }, [workspace]);
  useEffect(() => {
    if (routedWorkspace) setSelectedId(routedWorkspace.id);
  }, [routedWorkspace]);
  useEffect(() => { localStorage.setItem("zhixu-sidebar", collapsed ? "collapsed" : "expanded"); }, [collapsed]);
  useEffect(() => { setMobileOpen(false); setMenu(false); mainRef.current?.scrollTo(0, 0); }, [location.pathname]);
  useEffect(() => {
    const id = setInterval(() => setJobRevision(previous => previous + 1), pending || jobsOpen ? 2000 : 8000);
    return () => clearInterval(id);
  }, [pending, jobsOpen]);
  useEffect(() => {
    const onGlobal = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") { event.preventDefault(); toolbarInput.current?.focus(); }
      if (event.key === "Escape" && event.target instanceof Element && event.target.closest("select:is(:open), select option")) return;
      if (event.key === "Escape" && menuRef.current?.querySelector(".dropdown")) {
        setMenu(false);
        menuButton.current?.focus();
      }
      if (event.key === "Escape" && !event.defaultPrevented && shell.current?.classList.contains("mobile-open")) {
        setMobileOpen(false);
        sidebarButton.current?.focus();
      }
    };
    const outside = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) setMenu(false); };
    window.addEventListener("keydown", onGlobal);
    window.addEventListener("pointerdown", outside);
    return () => { window.removeEventListener("keydown", onGlobal); window.removeEventListener("pointerdown", outside); };
  }, []);

  function chooseWorkspace(id: string) {
    setSelectedId(id);
    setSearch("");
    setMobileOpen(false);
    if (location.pathname.startsWith("/projects/") || location.pathname.startsWith("/notes/") || location.pathname.startsWith("/inbox/") || location.pathname.startsWith("/conversations/") || location.pathname === "/graph") navigate("/");
  }

  if (!workspace) return <main className="auth-page"><Empty title="找不到个人知识库" action={<button className="button" onClick={refresh}>重新加载</button>} /></main>;
  const selectedProject = projectId || workspace.project_id;
  return <div ref={shell} data-motion={reduced ? "reduced" : "full"} className={`workbench ${collapsed ? "is-collapsed" : ""} ${mobileOpen ? "mobile-open" : ""} ${reduced ? "reduce-motion" : ""}`}>
    <a className="skip-link" href="#workspace-main">跳到主内容</a>
    <header className="topbar">
      <div className="topbar-start">
        <button ref={sidebarButton} className="icon-button sidebar-toggle" aria-controls="workbench-sidebar" aria-expanded={window.innerWidth < 768 ? mobileOpen : !collapsed} aria-label={collapsed ? "展开侧栏" : "折叠侧栏"} onClick={() => window.innerWidth < 768 ? setMobileOpen(!mobileOpen) : setCollapsed(!collapsed)}>
          <span className="desktop-toggle">{collapsed ? <PanelLeftOpen size={19} /> : <PanelLeftClose size={19} />}</span><span className="mobile-toggle"><Menu size={21} /></span>
        </button>
        <Link className="brand" to="/" aria-label="知序首页"><span className="brand-mark"><GitFork size={18} strokeWidth={2.25} /></span><strong>知序</strong></Link>
        <span className="breadcrumb" ref={breadcrumbRef}><ChevronRight size={14} />{heading}</span>
      </div>
      <form className="top-search input-icon" onSubmit={submit(() => navigate("/search", { state: { query: search.trim(), nonce: Date.now() } }))}>
        <Search size={16} /><input ref={toolbarInput} aria-label="全局搜索" placeholder="搜索笔记、代码或问题" value={search} onChange={event => setSearch(event.target.value)} /><kbd>Ctrl K</kbd>
      </form>
      <div className="topbar-actions">
        <button className="icon-button job-button" onClick={() => setJobsOpen(true)} aria-label={`后台任务，${pending} 项待处理`} title="后台任务"><ClipboardList size={20} />{pending > 0 && <span className="count-dot">{pending}</span>}</button>
        <div className="menu-anchor" ref={menuRef}><button ref={menuButton} className="button primary create-button" aria-label="新建与导入" aria-controls={menu ? "workbench-create-menu" : undefined} aria-expanded={menu} onClick={() => setMenu(!menu)}><Plus size={18} /><span>新建与导入</span><ChevronDown size={14} aria-hidden="true" /></button>
          {menu && <div id="workbench-create-menu" className="dropdown">
            <Link to="/notes/new" onClick={() => setMenu(false)}><BookOpen size={17} />新建笔记</Link><Link to="/imports" onClick={() => setMenu(false)}><Upload size={17} />导入资料</Link><Link to="/projects?new=1" onClick={() => setMenu(false)}><FolderKanban size={17} />新建项目</Link>
            {selectedProject && <><Link to={`/projects/${selectedProject}?tab=tasks&new=1`} onClick={() => setMenu(false)}><ListTodo size={17} />创建任务</Link><Link to={`/projects/${selectedProject}/incidents/new`} onClick={() => setMenu(false)}><Activity size={17} />新建排障</Link></>}
          </div>}
        </div>
      </div>
    </header>
    {mobileOpen && <button className="nav-scrim" aria-label="关闭导航" onClick={() => setMobileOpen(false)} />}
    <aside id="workbench-sidebar" className="sidebar" aria-label="工作区导航">
      <div className="workspace-picker">
        <div className="workspace-avatar">{workspace.kind === "project" ? <FolderKanban size={18} /> : <BookOpen size={18} />}</div>
        <label className="space-select"><span className="workspace-label">当前空间</span><select aria-label="切换空间" value={workspace.id} onChange={event => chooseWorkspace(event.target.value)}>{session.workspaces.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
      </div>
      <nav className="nav-groups">{nav.map((group, index) => <div className="nav-group" key={index}><div className="nav-heading">{["知识", "工作区", "管理"][index]}</div>{group.map(([to, label, Icon]) => <NavLink end={to === "/"} key={to} to={to} title={label} aria-label={label} className={({ isActive }) => isActive || (to === "/" && location.pathname === "/graph") ? "nav-item active" : "nav-item"}><Icon size={18} strokeWidth={1.8} /><span>{label}</span></NavLink>)}</div>)}</nav>
      <div className="sidebar-bottom">
        <div className="local-indicator"><span className="status-dot" />本机工作台</div>
        <div className="profile"><div className="profile-mark">{session.user?.username.slice(0, 1).toUpperCase()}</div><span className="profile-name">{session.user?.username}</span><button className="icon-button" title="退出登录" aria-label="退出登录" disabled={logout.busy} onClick={() => logout.run(() => api("/logout", "POST"), () => { setSession({ initialized: true, user: null, workspaces: [], settings: {} }); navigate("/login", { replace: true }); })}><LogOut size={17} /></button></div>
        <ErrorBox message={logout.error} />
      </div>
    </aside>
    <main id="workspace-main" className="main" ref={mainRef} tabIndex={-1}>
      <Suspense key={workspace.id + ":" + location.pathname} fallback={<section className="page"><Loading /></section>}>
        <WorkspaceRoute>{page ? page[1]({ workspace, session, refresh }) : <section className="page"><Empty title="无法打开此条目" action={<Link className="button" to="/">返回图谱</Link>} /></section>}</WorkspaceRoute>
      </Suspense>
    </main>
    {jobsOpen && <Modal title="后台任务" onClose={() => setJobsOpen(false)}>
      {tasks.loading && <Loading />}{tasks.error && <ErrorBox message={tasks.error} retry={() => setJobRevision(value => value + 1)} />}
      <ErrorBox message={jobAction.error} />
      {!tasks.loading && !tasks.error && !tasks.data?.items?.length && <Empty title="暂无后台任务" />}
      <div className="rows">{tasks.data?.items?.map(job => <div key={job.id} className="job-row"><Row title={job.title || job.kind || job.type || "后台任务"} subtitle={job.error || formatDate(job.created_at)} meta={<Badge value={job.status} />} />{job.status === "failed" && <button className="button small" onClick={() => jobAction.run(() => api("/jobs/" + job.id + "/retry", "POST"), () => setJobRevision(value => value + 1))}>重试</button>}</div>)}</div>
      <div className="list-actions"><Link className="button" to="/imports" onClick={() => setJobsOpen(false)}>采集记录 <ArrowUpRight size={15} /></Link><Link className="button" to="/settings/data" onClick={() => setJobsOpen(false)}>数据任务 <ArrowUpRight size={15} /></Link></div>
    </Modal>}
  </div>;
}

function App() {
  const location = useLocation();
  const [session, setSession] = useState<Session>();
  const [error, setError] = useState("");
  const reduceMotion = useReducedMotion(Boolean(session?.settings.reduced_motion));
  function refresh() {
    setError("");
    api<Session>("/session").then(setSession).catch(reason => setError(errorMessage(reason)));
  }
  useEffect(() => {
    refresh();
    const expired = () => api<Session>("/session").then(setSession).catch(reason => setError(errorMessage(reason)));
    window.addEventListener("zhixu-session-expired", expired);
    return () => window.removeEventListener("zhixu-session-expired", expired);
  }, []);
  useEffect(() => { if (location.pathname === "/") prepareHomeGraph(); }, [location.pathname]);
  useEffect(() => { document.title = (pageMap.find(([pattern]) => pattern.test(location.pathname))?.[1] || "个人知识工作台") + " · 知序"; }, [location.pathname]);
  if (!session) return <main className="auth-page">{error ? <div className="auth-card"><h1>连接本机服务</h1><ErrorBox message={error} retry={refresh} /></div> : <Loading label="正在连接知序" />}</main>;
  if (!session.initialized) return location.pathname === "/setup" ? <MotionPreference.Provider value={reduceMotion}><Authentication session={session} onSession={setSession} setup /></MotionPreference.Provider> : <Navigate to="/setup" replace />;
  if (!session.user) {
    if (!["/setup", "/login", "/"].includes(location.pathname)) sessionStorage.setItem("login-redirect", location.pathname + location.search);
    return location.pathname === "/login" ? <MotionPreference.Provider value={reduceMotion}><Authentication session={session} onSession={setSession} setup={false} /></MotionPreference.Provider> : <Navigate to="/login" replace />;
  }
  if (location.pathname === "/login" || location.pathname === "/setup") return <Navigate to="/" replace />;
  return <>{error && <div className="global-error"><Notice>{error} <button className="link-button" onClick={refresh}>重新连接</button></Notice><button className="icon-button" aria-label="关闭提示" onClick={() => setError("")}><X size={15} /></button></div>}<MotionPreference.Provider value={reduceMotion}><Workbench session={session} refresh={refresh} setSession={setSession} /></MotionPreference.Provider></>;
}

const router = createBrowserRouter([{ path: "*", element: <App /> }]);
createRoot(document.getElementById("root")!).render(<RouterProvider router={router} future={{ v7_startTransition: true }} />);
