import { Activity, ArrowUpRight, Database, Download, KeyRound, LockKeyhole, Plus, Settings2, Sparkles } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, errorMessage, formatDate, type Job, type List, type Session, type Settings, useResource, withQuery, type Workspace } from "./api";
import { decryptBackup, encryptBackup, isEncrypted } from "./backup-crypto";
import { gsap, MOTION_EASE, MotionPreference, useGSAP } from "./motion";
import { Badge, CopyButton, Empty, ErrorBox, Field, Loading, Modal, Notice, Page, Row, submit, useAction } from "./ui";

type Props = { workspace: Workspace; session: Session; refresh: () => void };
type Token = { id: string; workspace_id: string; name: string; prefix: string; expires_at: string; revoked_at?: string; token?: string };
type Ready = { services: Record<string, string>; model: string; storage?: string };
type Model = { providers: Array<{ id: string; model: string; status: string }>; example: string };
type Backup = { id: string; status: string; counts?: Record<string, number>; workspace_mapping?: Record<string, string>; warnings?: string[]; download_url?: string; size?: number; created_at?: string };
const groups = [["general", "通用与外观", Settings2], ["capture", "采集连接", KeyRound], ["model", "模型与隐私", Sparkles], ["runtime", "运行状态", Activity], ["data", "数据与恢复", Database]] as const;
const serviceNames: Record<string, string> = { database: "业务数据库", attachments: "附件存储", parser: "文档解析", ocr: "OCR", search: "词法检索", graph: "图谱投影", vectors: "向量模型", model: "本机生成模型" };
const serviceStates: Record<string, string> = { ready: "就绪", configured: "已配置", disabled: "未启用", unavailable: "不可用", offline: "离线", degraded: "已降级" };
const countNames: Record<string, string> = { workspace: "空间", note: "笔记", version: "笔记版本", folder: "目录", attachment: "附件", project: "项目", task: "任务", incident: "排障", draft: "草稿", card: "卡片", review: "复习", conversation: "对话", retrospective: "复盘" };

export function SettingsPage({ workspace, session, refresh }: Props) {
  const [params, setParams] = useSearchParams();
  const current = params.get("group") || "general";
  const [revision, setRevision] = useState(0);
  const [values, setValues] = useState<Settings>(session.settings);
  const [feedback, setFeedback] = useState("");
  const [consent, setConsent] = useState(false);
  const [modelPreview, setModelPreview] = useState("");
  const [example, setExample] = useState("联系 sample@example.com，密码 password=example1234，令牌 Bearer test_token_1234567890");
  const [newToken, setNewToken] = useState(false);
  const [tokenName, setTokenName] = useState("桌面采集端");
  const [days, setDays] = useState(30);
  const [target, setTarget] = useState(workspace.id);
  const [secret, setSecret] = useState<Token>();
  const [revoke, setRevoke] = useState<Token>();
  const [reindex, setReindex] = useState(false);
  const settings = useResource<Settings>("/settings", revision);
  const tokens = useResource<List<Token>>(current === "capture" ? "/tokens" : null, revision);
  const runtime = useResource<Ready>(current === "runtime" ? "/health/ready" : null, revision);
  const model = useResource<Model>(current === "model" ? "/models" : null, revision);
  const captureJobs = useResource<List<Job>>(current === "capture" ? withQuery("/jobs", { workspace_id: workspace.id, limit: 30 }) : null, revision);
  const action = useAction();
  const panelRef = useRef<HTMLDivElement>(null);
  const reduced = useContext(MotionPreference);
  useGSAP(() => {
    if (reduced || !panelRef.current) return;
    gsap.from(panelRef.current, { y: 8, opacity: 0.6, duration: 0.26, ease: MOTION_EASE.out, clearProps: "transform,opacity" });
  }, { scope: panelRef, dependencies: [current, reduced], revertOnUpdate: true });
  useEffect(() => { if (settings.data) setValues(settings.data); }, [settings.data]);
  function save() { void action.run(() => api<Settings>("/settings", "PATCH", { timezone: values.timezone, reduced_motion: Boolean(values.reduced_motion), cloud_enabled: Boolean(values.cloud_enabled), cloud_consent: consent, link_checks: Boolean(values.link_checks) }), result => { setValues(result); setFeedback("设置已保存。"); refresh(); }); }
  const create = () => action.run(() => api<Token>("/tokens", "POST", { name: tokenName, workspace_id: target, days }), result => { setSecret(result); setNewToken(false); setRevision(value => value + 1); });
  return <Page title="设置" description="管理本机工作台、采集连接和运行状态。">
    <div className="settings-layout">
      <nav className="settings-nav" aria-label="设置分组">{groups.map(([id, title, Icon]) => id === "data" ? <Link className="tree-item" key={id} to="/settings/data"><Icon size={17} />{title}</Link> : <button className={id === current ? "tree-item selected" : "tree-item"} key={id} onClick={() => { setParams({ group: id }); setFeedback(""); action.setError(""); }}><Icon size={17} />{title}</button>)}</nav>
      <div ref={panelRef}>
        <ErrorBox message={action.error || settings.error || runtime.error || model.error || tokens.error} />
        {feedback && <Notice success>{feedback}</Notice>}
        {current === "general" && <form className="form-stack settings-form" onSubmit={submit(save)}><h2>通用与外观</h2><dl className="facts"><dt>本机用户</dt><dd>{session.user?.username}</dd><dt>当前空间</dt><dd>{workspace.name}</dd></dl><Field label="复习时区"><input required value={String(values.timezone || "")} onChange={event => setValues({ ...values, timezone: event.target.value })} placeholder="Asia/Shanghai" /></Field><label className="option"><input type="checkbox" checked={Boolean(values.reduced_motion)} onChange={event => setValues({ ...values, reduced_motion: event.target.checked })} /><span><strong>减少动态效果</strong><small>关闭页面和图谱中的非必要动效。</small></span></label><div className="list-actions"><button className="button primary" disabled={action.busy}>保存设置</button></div></form>}
        {current === "capture" && <div className="form-stack settings-form"><div className="section-label"><h2>采集连接</h2><button className="button primary" onClick={() => setNewToken(true)}><Plus size={16} />创建令牌</button></div><p className="muted">浏览器扩展、CLI 和目录监听使用绑定到指定空间的采集令牌。</p><div className="rows">{tokens.data?.items?.map(item => <div className="task-inline" key={item.id}><Row title={item.name} icon={<KeyRound size={17} />} subtitle={item.prefix + "… · " + (session.workspaces.find(space => space.id === item.workspace_id)?.name || "空间")} meta={item.revoked_at ? "已撤销" : formatDate(item.expires_at)} />{!item.revoked_at && <button className="button small" onClick={() => setRevoke(item)}>撤销</button>}</div>)}</div>{!tokens.loading && !tokens.data?.items?.length && <Empty title="还没有采集令牌" />}<section className="content-section"><h2>最近采集任务</h2><div className="rows">{captureJobs.data?.items?.filter(job => /import|capture/i.test(job.kind || job.type || "")).slice(0, 8).map(job => <Row key={job.id} to="/imports" title={job.title || "导入资料"} subtitle={job.error || formatDate(job.created_at)} meta={<Badge value={job.status} />} />)}</div><div className="list-actions"><Link className="button" to="/imports">打开采集中心 <ArrowUpRight size={15} /></Link></div></section></div>}
        {current === "model" && <form className="form-stack settings-form" onSubmit={submit(save)}><div className="section-label"><h2>模型与隐私</h2><button type="button" className="button small" onClick={() => setRevision(value => value + 1)}>检测连接</button></div><div className="rows">{model.data?.providers.map(provider => <Row key={provider.id} title={provider.id === "ollama" ? "Ollama 本机模型" : "DeepSeek 云模型"} subtitle={provider.model} meta={serviceStates[provider.status] || provider.status} />)}</div><label className="option"><input type="checkbox" checked={Boolean(values.cloud_enabled)} onChange={event => setValues({ ...values, cloud_enabled: event.target.checked })} /><span><strong>启用云模型</strong><small>发送前可确认脱敏后的对话。云 API 凭据由本机环境配置。</small></span></label>{values.cloud_enabled && !settings.data?.cloud_enabled && <label className="checkbox"><input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} />我同意向 DeepSeek 发送已确认的脱敏对话</label>}<Field label="虚构脱敏示例"><textarea rows={3} value={example} onChange={event => setExample(event.target.value)} /></Field><div className="list-actions"><button className="button" type="button" disabled={action.busy} onClick={() => action.run(() => api<{ text: string }>("/conversations/preview", "POST", { text: example }), result => setModelPreview(result.text))}>预览脱敏结果</button><button className="button primary" disabled={action.busy || (!!values.cloud_enabled && !settings.data?.cloud_enabled && !consent)}>保存设置</button></div>{modelPreview && <pre className="soft-code">{modelPreview}</pre>}<label className="option"><input type="checkbox" checked={Boolean(values.link_checks)} onChange={event => setValues({ ...values, link_checks: event.target.checked })} /><span><strong>允许检查外部链接</strong><small>健康扫描可查询公开链接的可用状态。</small></span></label></form>}
        {current === "runtime" && <div className="form-stack settings-form"><div className="section-label"><h2>运行状态</h2><button className="button small" onClick={() => setRevision(value => value + 1)}>刷新状态</button></div>{runtime.loading && <Loading />}<div className="rows">{Object.entries(runtime.data?.services || {}).map(([key, status]) => <Row key={key} title={serviceNames[key] || key} icon={<Activity size={17} />} meta={serviceStates[status] || status} />)}</div><div className="list-actions"><button className="button" onClick={() => setReindex(true)}>重建当前空间索引</button></div></div>}
      </div>
    </div>
    {newToken && <Modal title="创建采集令牌" onClose={() => setNewToken(false)}><form className="form-stack" onSubmit={submit(() => void create())}><Field label="令牌名称"><input required autoFocus value={tokenName} onChange={event => setTokenName(event.target.value)} /></Field><Field label="授权空间"><select value={target} onChange={event => setTarget(event.target.value)}>{session.workspaces.map(space => <option value={space.id} key={space.id}>{space.name}</option>)}</select></Field><Field label="有效期（天）"><input type="number" value={days} min={1} max={365} onChange={event => setDays(Number(event.target.value))} required /></Field><ErrorBox message={action.error} /><button className="button primary" disabled={action.busy}>创建采集令牌</button></form></Modal>}
    {secret && <Modal title="保存采集令牌" onClose={() => setSecret(undefined)}><p>此完整令牌只显示一次，可用于已授权空间的导入。</p><pre className="soft-code">{secret.token}</pre><CopyButton text={secret.token || ""} /></Modal>}
    {revoke && <Modal title="撤销采集令牌" onClose={() => setRevoke(undefined)} footer={<button className="button primary danger-action" disabled={action.busy} onClick={() => action.run(() => api("/tokens/" + revoke.id, "DELETE"), () => { setRevoke(undefined); setRevision(value => value + 1); })}>确认撤销</button>}><p>依赖「{revoke.name}」的扩展、CLI 或目录监听将需要新令牌。</p><ErrorBox message={action.error} /></Modal>}
    {reindex && <Modal title="重建空间索引" onClose={() => setReindex(false)} footer={<button className="button primary" disabled={action.busy} onClick={() => action.run(() => api<{ queued: number }>(`/workspaces/${workspace.id}/reindex`, "POST"), result => { setReindex(false); setFeedback(`${result.queued} 条笔记已加入索引队列。`); })}>确认重建</button>}><p>重新排队构建「{workspace.name}」中的所有笔记索引。</p></Modal>}
  </Page>;
}

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url; link.download = name;
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function DataSettings({ workspace, session, refresh }: Props) {
  const [selected, setSelected] = useState([workspace.id]);
  const [encryption, setEncryption] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [exported, setExported] = useState<Backup>();
  const [file, setFile] = useState<File>();
  const [encrypted, setEncrypted] = useState(false);
  const [restorePassword, setRestorePassword] = useState("");
  const [restore, setRestore] = useState<Backup>();
  const [revision, setRevision] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const histories = useResource<List<Job>>("/jobs?limit=80", revision);
  const exports = useResource<List<Backup>>("/exports?limit=20", revision);
  const restores = useResource<List<Backup>>("/restores?limit=20", revision);
  const exportAction = useAction();
  const restoreAction = useAction();
  const records = (histories.data?.items || []).filter(job => /export|restore|index/i.test(job.kind || job.type || ""));

  function createExport() {
    if (encryption && (password.length < 8 || password !== confirmPassword)) { exportAction.setError("加密密码至少 8 个字符，两次输入需一致。"); return; }
    return exportAction.run(() => api<Backup>("/exports", "POST", { workspace_ids: selected }), result => { setExported(result); setRevision(value => value + 1); });
  }
  function downloadPackage() {
    if (!exported) return;
    if (encryption && (password.length < 8 || password !== confirmPassword)) { exportAction.setError("请重新填写并确认加密密码。"); return; }
    return exportAction.run(async () => {
      const source = await fetch(exported.download_url || "/api/v1/exports/" + exported.id + "/download", { credentials: "same-origin", cache: "no-store" });
      if (!source.ok) throw new Error("备份包暂不可下载。");
      const data = await source.arrayBuffer();
      const filename = "zhixu-" + exported.id.slice(0, 8);
      download(encryption ? await encryptBackup(data, password) : new Blob([data], { type: "application/zip" }), filename + (encryption ? ".zhixu" : ".zip"));
    });
  }
  async function pick(value?: File) {
    setFile(value); setRestore(undefined); setRestorePassword(""); restoreAction.setError("");
    try { setEncrypted(value ? await isEncrypted(value) : false); } catch (reason) { restoreAction.setError(errorMessage(reason)); }
  }
  function preflight() {
    if (!file) return;
    return restoreAction.run(async () => {
      const maxSize = (encrypted ? 201 : 200) * 1024 * 1024;
      if (file.size > maxSize) throw new Error("恢复文件超过 200 MB 限制。");
      const payload = new FormData();
      payload.append("file", encrypted ? await decryptBackup(file, restorePassword) : file);
      return api<Backup>("/restores", "POST", payload);
    }, result => { setRestore(result); setRevision(value => value + 1); });
  }
  function applyRestore() {
    if (!restore) return;
    return restoreAction.run(() => api<Backup>(`/restores/${restore.id}/confirm`, "POST"), output => { setRestore(output); setConfirm(false); setRevision(value => value + 1); refresh(); });
  }
  return <Page title="数据与恢复" description="导出可迁移备份，在本机解密并预检恢复内容。" back={{ to: "/settings", label: "设置" }}>
    <section className="data-section"><div className="data-icon"><Download size={21} /></div><div className="data-body"><h2>导出备份</h2><form className="form-stack" onSubmit={submit(() => void createExport())}><fieldset className="check-list"><legend>选择空间</legend>{session.workspaces.map(space => <label className="checkbox" key={space.id}><input type="checkbox" checked={selected.includes(space.id)} onChange={event => { setSelected(previous => event.target.checked ? [...previous, space.id] : previous.filter(id => id !== space.id)); setExported(undefined); }} />{space.name}</label>)}</fieldset><p className="muted">备份包含 Markdown、业务 JSON 和原始附件。</p><label className="checkbox"><input type="checkbox" checked={encryption} onChange={event => setEncryption(event.target.checked)} />使用密码在本设备加密</label>{encryption && <div className="form-grid"><Field label="加密密码"><input type="password" autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} /></Field><Field label="确认密码"><input type="password" autoComplete="new-password" value={confirmPassword} onChange={event => setConfirmPassword(event.target.value)} /></Field></div>}
      <ErrorBox message={exportAction.error} /><div className="list-actions"><button className="button primary" disabled={!selected.length || exportAction.busy}>{exportAction.busy ? "正在处理…" : "生成导出包"}</button>{exported && <button type="button" className="button" disabled={exportAction.busy} onClick={downloadPackage}><Download size={16} />{encryption ? "加密并下载" : "下载 ZIP"}</button>}</div>{exported && <><Notice success>备份包已准备好。</Notice><Counts data={exported.counts} /></>}
    </form></div></section>
    <section className="data-section"><div className="data-icon"><LockKeyhole size={21} /></div><div className="data-body"><h2>恢复备份</h2><form className="form-stack" onSubmit={submit(() => void preflight())}><Field label="选择备份文件"><input type="file" accept=".zip,.zhixu" onChange={event => void pick(event.target.files?.[0])} /></Field>{encrypted && <Field label="解密密码"><input required type="password" value={restorePassword} onChange={event => setRestorePassword(event.target.value)} autoComplete="current-password" /></Field>}<ErrorBox message={restoreAction.error} /><div className="list-actions"><button className="button primary" disabled={restoreAction.busy || !file}>预检备份</button></div></form>
      {restore && (restore.status === "preview" ? <div className="restore-preview"><h3>恢复预检</h3><Counts data={restore.counts} />{Object.entries(restore.workspace_mapping || {}).map(([source, destination]) => <Row key={source} title={source} meta={destination} />)}{restore.warnings?.map(warning => <Notice key={warning}>{warning}</Notice>)}<button className="button primary" onClick={() => setConfirm(true)}>确认恢复</button></div> : <div className="restore-preview"><Notice success>备份已恢复，索引更新可在后台任务中查看。</Notice><Link className="button" to="/library">打开知识库</Link></div>)}
    </div></section>
    <section className="content-section"><h2>数据任务历史</h2><div className="rows">
      {exports.data?.items?.map(item => <Row key={item.id} title="导出备份" subtitle={formatDate(item.created_at)} meta={<Badge value={item.status} />} onClick={() => setExported(item)} />)}
      {restores.data?.items?.map(item => <Row key={item.id} title="恢复备份" subtitle={formatDate(item.created_at)} meta={<Badge value={item.status === "preview" ? "待确认" : item.status} />} onClick={() => setRestore(item)} />)}
      {records.map(job => <div className="task-inline" key={job.id}><Row title={job.title || job.kind || job.type || "数据任务"} subtitle={job.error || formatDate(job.created_at)} meta={<Badge value={job.status} />} />{job.status === "failed" && <button className="button small" disabled={restoreAction.busy} onClick={() => restoreAction.run(() => api("/jobs/" + job.id + "/retry", "POST"), () => setRevision(value => value + 1))}>重试</button>}</div>)}
    </div>{!histories.loading && !records.length && !exports.data?.items?.length && !restores.data?.items?.length && <p className="muted">暂无索引重建和备份任务。</p>}</section>
    {confirm && <Modal title="确认写入恢复数据" onClose={() => setConfirm(false)} footer={<button className="button primary" disabled={restoreAction.busy} onClick={applyRestore}>确认恢复</button>}><p>将按预检的空间映射写入资料和附件，并重新构建可检索索引。</p><ErrorBox message={restoreAction.error} /></Modal>}
  </Page>;
}

function Counts({ data }: { data?: Record<string, number> }) {
  return data ? <div className="count-chips">{Object.entries(data).filter(([, count]) => count > 0).map(([key, count]) => <span className="tag" key={key}>{countNames[key] || key} {count}</span>)}</div> : null;
}

