import { useEffect, useState } from "react";

export const apiBase = "/api/v1";
export type List<T> = { items: T[]; next_cursor?: string };
export type Workspace = { id: string; name: string; kind: string; project_id?: string; library_root_id?: string; library_home_note_id?: string };
export type Settings = { reduced_motion?: boolean; timezone?: string; cloud_enabled?: boolean; [key: string]: unknown };
export type Session = { initialized: boolean; user: { id: string; username: string } | null; workspaces: Workspace[]; settings: Settings };

export class ApiError extends Error {
  constructor(public status: number, public detail: unknown) {
    super(typeof detail === "string" ? detail : status === 401 ? "登录已失效，请重新登录。" : status === 404 ? "无法打开此条目。" : status === 409 ? "此操作与当前数据冲突，请检查最新状态。" : status === 422 ? "请检查填写的字段。" : "本机服务暂时无法处理此请求。");
  }
}

export async function api<T>(path: string, method = "GET", data?: unknown, signal?: AbortSignal, headers?: Record<string, string>): Promise<T> {
  const file = data instanceof FormData;
  const response = await fetch(apiBase + path, {
    method, signal, credentials: "same-origin",
    headers: { ...(data && !file ? { "Content-Type": "application/json" } : {}), ...headers },
    body: data ? file ? data : JSON.stringify(data) : undefined,
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    if (response.status === 401 && !["/login", "/session"].includes(path)) window.dispatchEvent(new Event("zhixu-session-expired"));
    throw new ApiError(response.status, result.detail);
  }
  if (response.status === 204) return undefined as T;
  return response.json();
}

export function withQuery(path: string, params: Record<string, unknown> = {}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
  return query.size ? path + "?" + query : path;
}

export function noteHref(noteId: string, versionId?: string, chunkId?: string) {
  return withQuery("/notes/" + encodeURIComponent(noteId), { version_id: versionId, chunk_id: chunkId });
}

type Resource<T> = { key: string | null; data?: T; error?: string; loading: boolean };
export function useResource<T>(path: string | null, revision = 0): Resource<T> {
  const [record, setRecord] = useState<Resource<T>>({ key: path, loading: !!path });
  useEffect(() => {
    const controller = new AbortController();
    setRecord(previous => previous.key === path && previous.data ? { key: path, data: previous.data, loading: false } : { key: path, loading: !!path });
    if (path) api<T>(path, "GET", undefined, controller.signal).then(data => {
      if (!controller.signal.aborted) setRecord({ key: path, data, loading: false });
    }).catch(error => {
      if (!controller.signal.aborted) setRecord(previous => ({ key: path, data: previous.key === path ? previous.data : undefined, error: errorMessage(error), loading: false }));
    });
    return () => controller.abort();
  }, [path, revision]);
  return record.key === path ? record : { key: path, loading: !!path };
}

export const errorMessage = (error: unknown) => error instanceof TypeError && /fetch/i.test(error.message) ? "无法连接本机服务，请确认服务已启动。" : error instanceof Error ? error.message : "操作未能完成。";
export const splitTags = (value: string) => [...new Set(value.split(/[,，]/).map(tag => tag.trim()).filter(Boolean))];
export const formatDate = (value?: string | null, options?: Intl.DateTimeFormatOptions) => {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", options || { year: "numeric", month: "short", day: "numeric" });
};

export type Chunk = { id?: string; chunk_id?: string; anchor?: string | { line_start?: number; line_end?: number; heading?: string; page?: number }; text?: string; body_md?: string; content?: string; locator?: string | Record<string, unknown>; page?: number; position?: number };
export type TodoItem = { id: string; title: string; line: number; checked: boolean };
export type Version = { id: string; version_id?: string; number?: number; title?: string; body_md?: string; created_at?: string; chunks?: Chunk[]; todo_items?: TodoItem[]; change_summary?: string };
export type LinkData = { id?: string; title?: string; note_id?: string; source_note_id?: string; target_note_id?: string; type?: string };
export type Note = {
  id: string; workspace_id: string; title: string; body_md: string; summary?: string; tags: string[]; folder_id?: string;
  source_type?: string; verification_status?: string; source?: Record<string, unknown>; links?: Array<string | LinkData>;
  current_version_id?: string; index_status?: string; archived?: boolean; created_at?: string; updated_at?: string;
  review_due_at?: string; chunks?: Chunk[]; todo_items?: TodoItem[]; versions?: Version[]; inbound?: LinkData[]; outbound?: LinkData[]; tasks?: Task[];
  evidence?: string; trust_level?: string; environment?: string; verification_evidence?: string;
};
export type Folder = { id: string; name: string; parent_id?: string };
export type Project = { id: string; workspace_id?: string; name: string; description?: string; goal?: string; archived?: boolean; updated_at?: string; open_tasks?: number; notes?: Note[]; tasks?: Task[]; incidents?: Incident[]; retrospectives?: Report[] };
export type Task = { id: string; project_id: string; title: string; description?: string; status: string; priority?: string; source_note_id?: string; source_version_id?: string; source_item_id?: string; result?: string; discussion?: string; commands?: string; updated_at?: string; incidents?: Incident[] };
export type Incident = { id: string; project_id?: string; title: string; symptom?: string; error_text?: string; environment?: string; reproduction?: string; diagnosis?: string; root_cause?: string; solution?: string; verification_result?: string; evidence?: string; task_id?: string; created_at?: string; similar?: Incident[]; score?: number };
export type Report = { id: string; project_id?: string; created_at?: string; goal?: string; summary?: string; status?: string; timeline?: Array<Record<string, unknown>>; gaps?: Array<string | Record<string, unknown>>; learning_route?: Array<string | Record<string, unknown>>; start_at?: string; end_at?: string };
export type Job = { id: string; kind?: string; type?: string; status: string; title?: string; created_at?: string; error?: string; result?: Record<string, unknown>; workspace_id?: string };

export const statusText: Record<string, string> = {
  verified: "已验证", unverified: "待验证", pending: "待处理", ready: "已就绪", failed: "失败", queued: "排队中", processing: "处理中",
  completed: "已完成", done: "已完成", confirmed: "已入库", parsed: "待审阅", draft: "待审阅", archived: "已归档", rejected: "已拒绝",
  duplicate: "重复", active: "进行中", in_progress: "进行中", todo: "待办", open: "待办", working: "处理中", resolved: "已解决",
  manual: "手工笔记", markdown: "Markdown", rich_text: "富文本", code: "代码", log: "日志", web: "网页剪藏", file: "文件", conversation: "AI 对话",
  task: "任务归档", incident: "排障归档", assistant: "知识库助手", pdf: "PDF", image: "图片", word: "Word", personal: "个人笔记", project: "项目空间", ai: "AI 草稿",
  note: "笔记", folder: "目录", tag: "标签", entity: "实体", explicit: "显式关联", semantic: "语义关联",
};
export const labelOf = (value?: string) => value ? statusText[value] || value : "—";
