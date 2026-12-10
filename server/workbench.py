"""Workbench routes for accounts, notes, projects and durable jobs."""

from collections import Counter, defaultdict
import os
import re
import secrets
from typing import Annotated, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from . import core as c

router = APIRouter()
Limit = Annotated[int, Query(ge=1, le=500)]
DEFAULTS = {"reduced_motion": False, "timezone": "Asia/Shanghai", "cloud_enabled": False,
            "link_checks": False, "provider": "ollama"}


class Login(BaseModel):
    username: str = Field(min_length=1, max_length=80)
    password: str = Field(min_length=1, max_length=256)


class Setup(Login):
    password: str = Field(min_length=8, max_length=256)
    name: str = Field(default="个人知识库", min_length=1, max_length=80)
    demo: bool = False


class Folder(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    workspace_id: str | None = None
    parent_id: str | None = None


class WorkspaceToken(BaseModel):
    name: str = Field(default="采集端", min_length=1, max_length=80)
    workspace_id: str | None = None
    days: int = Field(default=30, ge=1, le=365)


class Project(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=10000)
    goal: str = Field(default="", max_length=10000)


class Task(BaseModel):
    title: str = Field(min_length=1, max_length=240)
    description: str = Field(default="", max_length=20000)
    source_note_id: str | None = None
    source_version_id: str | None = None
    source_item_id: str | None = None


class TaskUpdate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=240)
    description: str | None = Field(default=None, max_length=20000)
    status: Literal["todo", "in_progress", "done"] | None = None
    result: str | None = Field(default=None, max_length=40000)
    discussion: str | None = Field(default=None, max_length=40000)
    commands: str | None = Field(default=None, max_length=40000)


class Incident(BaseModel):
    title: str = Field(default="", max_length=240)
    symptom: str = Field(min_length=1, max_length=40000)
    error_text: str = Field(default="", max_length=40000)
    environment: str = Field(default="", max_length=40000)
    reproduction: str = Field(default="", max_length=40000)
    diagnosis: str = Field(default="", max_length=40000)
    root_cause: str = Field(default="", max_length=40000)
    solution: str = Field(default="", max_length=40000)
    verification_result: str = Field(default="", max_length=40000)
    evidence: str = Field(default="", max_length=40000)
    task_id: str | None = None


def session_view(db, user):
    return {
        "initialized": bool(c.rows(db, "user")),
        "user": {"id": user["id"], "username": user["username"]} if user else None,
        "workspaces": c.account_spaces(db, user) if user else [],
        "settings": {**DEFAULTS, **user.get("settings", {})} if user else DEFAULTS,
    }


@router.get("/session")
def session(request: Request, db: c.DB):
    return session_view(db, c.session_user(request, db))


@router.post("/setup", status_code=201)
def setup(payload: Setup, request: Request, response: Response, db: c.DB):
    c.same_origin(request)
    c.lock(db, "setup")
    if c.rows(db, "user"):
        raise HTTPException(409, "此设备已完成初始化")
    if not payload.username.strip() or not payload.name.strip():
        raise HTTPException(422, "用户名和个人库名称不能为空")
    salt, hashed = c.password_record(payload.password)
    user = c.add(db, "user", username=payload.username.strip(), password_salt=salt, password_hash=hashed, settings=DEFAULTS)
    space = c.add(db, "workspace", name=payload.name.strip(), owner_id=user["id"], kind="personal")
    if payload.demo:
        from .demo import seed
        seed(db, user, space)
    c.establish_session(db, response, user)
    return session_view(db, user)


@router.post("/login")
def login(payload: Login, request: Request, response: Response, db: c.DB):
    c.same_origin(request)
    user = next((x for x in c.rows(db, "user") if x["username"] == payload.username.strip()), None)
    if not c.verify_password(user, payload.password):
        raise HTTPException(401, "用户名或密码有误")
    c.establish_session(db, response, user)
    return session_view(db, user)


@router.post("/logout")
def logout(request: Request, response: Response, db: c.DB, user: c.User):
    secret = request.cookies.get(c.COOKIE)
    if secret:
        c.remove(db, "session", c.digest(secret))
    response.delete_cookie(c.COOKIE)
    return {"ok": True}


@router.get("/workspaces")
def spaces(db: c.DB, user: c.User):
    return {"items": c.account_spaces(db, user), "next_cursor": None}


@router.get("/settings")
def get_settings(user: c.User):
    return {**DEFAULTS, **user.get("settings", {}), "deepseek_configured": bool(os.getenv("DEEPSEEK_API_KEY"))}


@router.patch("/settings")
def set_settings(payload: dict, db: c.DB, user: c.User):
    c.lock(db, f"user:{user['id']}")
    account = c.row(db, "user", user["id"])
    current = {**DEFAULTS, **account.get("settings", {})}
    for key in ("reduced_motion", "link_checks", "cloud_enabled"):
        if key in payload and not isinstance(payload[key], bool):
            raise HTTPException(422, f"{key} 必须为布尔值")
        if key in payload:
            current[key] = payload[key]
    if "timezone" in payload:
        try:
            ZoneInfo(payload["timezone"])
        except (ValueError, TypeError, ZoneInfoNotFoundError):
            raise HTTPException(422, "时区无效")
        current["timezone"] = payload["timezone"]
    if current["cloud_enabled"] and not account.get("settings", {}).get("cloud_enabled"):
        if not payload.get("cloud_consent") or not os.getenv("DEEPSEEK_API_KEY"):
            raise HTTPException(422, "请先配置 DeepSeek 凭据并确认发送脱敏后的对话内容")
        current["cloud_consent_at"] = c.now()
    account["settings"] = current
    c.put(db, "user", account)
    return {**current, "deepseek_configured": bool(os.getenv("DEEPSEEK_API_KEY"))}


def token_view(token):
    return {**{k: v for k, v in token.items() if k not in {"id", "user_id"}},
            "id": token["public_id"], "prefix": token["prefix"]}


@router.get("/tokens")
def tokens(db: c.DB, user: c.User):
    items = [token_view(token) for token in c.rows(db, "token") if token["user_id"] == user["id"]]
    return {"items": items, "next_cursor": None}


@router.post("/tokens", status_code=201)
def issue_token(payload: WorkspaceToken, db: c.DB, user: c.User):
    space = c.need_space(db, user, payload.workspace_id)
    secret = "capture_" + secrets.token_urlsafe(32)
    token = c.add(db, "token", space["id"], id=c.digest(secret), public_id=c.new_id(),
                  name=payload.name, prefix=secret[:15], user_id=user["id"],
                  expires_at=c.after(payload.days * 86400), revoked_at=None)
    return {**token_view(token), "token": secret}


@router.delete("/tokens/{token_id}")
def revoke_token(token_id: str, db: c.DB, user: c.User):
    token = next((item for item in c.rows(db, "token") if item["user_id"] == user["id"] and item["public_id"] == token_id), None)
    if not token:
        c.hide()
    c.put(db, "token", {**token, "revoked_at": c.now()})
    return {"ok": True}


@router.get("/folders")
def folders(db: c.DB, user: c.User, workspace_id: str | None = None, include_counts: bool = False):
    space = c.need_space(db, user, workspace_id)
    items = sorted(c.rows(db, "folder", space["id"]), key=lambda item: (item["name"].casefold(), item["id"]))
    result = {"items": items, "next_cursor": None}
    if not include_counts:
        return result

    parents = {item["id"]: item.get("parent_id") for item in items}
    counts = Counter()
    tags = set()
    active_count = 0
    all_notes = c.rows(db, "note", space["id"])
    for note in all_notes:
        tags.update(note.get("tags") or [])
        if note.get("archived"):
            continue
        active_count += 1
        folder_id, visited = note.get("folder_id"), set()
        while folder_id in parents and folder_id not in visited:
            visited.add(folder_id)
            counts[folder_id] += 1
            folder_id = parents[folder_id]

    return {**result, "items": [{**item, "note_count": counts[item["id"]]} for item in items],
            "note_count": active_count, "archived_count": len(all_notes) - active_count,
            "tags": sorted(tags, key=str.casefold)}


def save_folder(db, space_id, payload, current=None):
    c.lock(db, f"folders:{space_id}")
    name = payload.name.strip()
    if not name or "/" in name:
        raise HTTPException(422, "目录名不能为空或包含斜杠")
    all_folders = c.rows(db, "folder", space_id)
    by_id = {item["id"]: item for item in all_folders}
    parent_id = payload.parent_id
    ancestor = parent_id
    while ancestor:
        if current and ancestor == current["id"]:
            raise HTTPException(409, "目录不能移到自身或自己的子目录")
        if ancestor not in by_id:
            c.hide()
        ancestor = by_id[ancestor].get("parent_id")
    if any(item["name"] == name and item.get("parent_id") == parent_id
           and (not current or item["id"] != current["id"]) for item in all_folders):
        raise HTTPException(409, "同级目录已有此名称")
    fields = {"name": name, "parent_id": parent_id}
    if current:
        return c.put(db, "folder", {**current, **fields, "updated_at": c.now()})
    return c.add(db, "folder", space_id, **fields)


@router.post("/folders", status_code=201)
def create_folder(payload: Folder, db: c.DB, user: c.User):
    return save_folder(db, c.need_space(db, user, payload.workspace_id)["id"], payload)


@router.patch("/folders/{folder_id}")
def update_folder(folder_id: str, payload: Folder, db: c.DB, user: c.User):
    current = c.resource(db, user, "folder", folder_id, payload.workspace_id)
    return save_folder(db, current["workspace_id"], payload, current)


@router.get("/notes")
def notes(db: c.DB, user: c.User, workspace_id: str | None = None, folder_id: str | None = None,
          tag: str | None = None, source_type: str | None = None, verification_status: str | None = None,
          kind: str | None = None, cursor: str | None = None, limit: Limit = 100, archived: bool = False,
          review: bool = False, q: Annotated[str | None, Query(max_length=180)] = None,
          recursive: bool = False, include_body: bool = True):
    space = c.need_space(db, user, workspace_id)
    space_id = space["id"]
    if folder_id and not c.row(db, "folder", folder_id, space["id"]):
        c.hide()
    selected_folders = {folder_id} if folder_id else set()
    if folder_id and recursive:
        children = defaultdict(list)
        for item in c.rows(db, "folder", space_id):
            children[item.get("parent_id")].append(item["id"])
        pending = [folder_id]
        while pending:
            descendants = set(children[pending.pop()]) - selected_folders
            selected_folders.update(descendants)
            pending.extend(descendants)

    terms = (q or "").casefold().split()
    def matches(item):
        if not terms:
            return True
        text = " ".join(str(item.get(field) or "") for field in ("title", "summary", "body_md")).casefold()
        return all(term in text for term in terms)

    items = [
        item for item in c.rows(db, "note", space_id)
        if bool(item.get("archived")) == archived
        and (not selected_folders or item.get("folder_id") in selected_folders)
        and (not tag or tag in item.get("tags", []))
        and (not source_type or item.get("source_type") == source_type)
        and (not kind or item.get("kind") == kind)
        and (not verification_status or item.get("verification_status") == verification_status)
        and (not review or ((item.get("review_due_at") or "9999") <= c.now()))
        and matches(item)
    ]
    result = c.page(sorted(items, key=lambda x: (x["updated_at"], x["id"]), reverse=True), cursor, limit)
    if not include_body:
        result["items"] = [{key: value for key, value in item.items() if key != "body_md"} for item in result["items"]]
    return {**result, "total": len(items)}


def note_detail(db, user, note):
    space_id = note["workspace_id"]
    visible = c.rows(db, "note", space_id)
    by_id = {item["id"]: item for item in visible}
    def targets(item):
        return [link.get("note_id") if isinstance(link, dict) else link for link in item.get("links", [])]
    def reference(item):
        return {**{key: item[key] for key in ("id", "title", "workspace_id")}, "note_id": item["id"]}
    return {
        **note, "chunks": (c.row(db, "version", note["current_version_id"], space_id) or {}).get("chunks", []),
        "versions": note_versions(db, note), "todo_items": c.todo_items(note["body_md"]), "inbound": [reference(item) for item in visible if note["id"] in targets(item)],
        "outbound": [reference(by_id[item]) for item in targets(note) if item in by_id],
        "tasks": [task for space in c.account_spaces(db, user) for task in c.rows(db, "task", space["id"])
                  if task.get("source_note_id") == note["id"] or task.get("archive_note_id") == note["id"]],
    }


def note_versions(db, note):
    return sorted(
        [{k: v for k, v in item.items() if k not in {"body_md", "chunks"}}
         for item in c.rows(db, "version", note["workspace_id"]) if item["note_id"] == note["id"]],
        key=lambda item: item["created_at"], reverse=True,
    )


@router.post("/notes", status_code=201)
def create_note(payload: dict, request: Request, db: c.DB, user: c.User):
    space = c.need_space(db, user, payload.get("workspace_id"))
    return c.idem(db, request, user, "note.create", payload, lambda: c.publish(db, space["id"], payload))


@router.get("/notes/{note_id}")
def get_note(note_id: str, db: c.DB, user: c.User, workspace_id: str | None = None):
    return note_detail(db, user, c.resource(db, user, "note", note_id, workspace_id))


@router.patch("/notes/{note_id}")
def update_note(note_id: str, payload: dict, request: Request, db: c.DB, user: c.User):
    def edit():
        c.lock(db, f"note:{note_id}")
        note = c.resource(db, user, "note", note_id, payload.get("workspace_id"))
        version = note["current_version_id"]
        if payload.get("base_version_id") != version:
            raise HTTPException(409, {"message": "笔记已有新版本", "current_version_id": version,
                                      "current_body_md": note["body_md"]})
        if "body_md" in payload and "summary" not in payload:
            payload_with_summary = {**payload, "summary": ""}
        else:
            payload_with_summary = payload
        return c.publish(db, note["workspace_id"], payload_with_summary, note)
    return c.idem(db, request, user, f"note.update:{note_id}", payload, edit)


@router.get("/notes/{note_id}/versions")
def versions(note_id: str, db: c.DB, user: c.User, workspace_id: str | None = None):
    item = c.resource(db, user, "note", note_id, workspace_id)
    return {"items": note_versions(db, item), "next_cursor": None}


@router.get("/notes/{note_id}/versions/{version_id}")
def version(note_id: str, version_id: str, db: c.DB, user: c.User, chunk_id: str | None = None,
            workspace_id: str | None = None):
    note = c.resource(db, user, "note", note_id, workspace_id)
    item = c.row(db, "version", version_id, note["workspace_id"])
    if not item or item["note_id"] != note_id:
        c.hide()
    selected = next((chunk for chunk in item["chunks"] if chunk["id"] == chunk_id), None)
    if chunk_id and not selected:
        c.hide()
    return {**item, "current_version_id": note["current_version_id"], "selected_chunk": selected,
            "todo_items": c.todo_items(item["body_md"])}


@router.get("/attachments/{attachment_id}")
def attachment(attachment_id: str, db: c.DB, user: c.User, workspace_id: str | None = None, inline: bool = False):
    item = c.resource(db, user, "attachment", attachment_id, workspace_id)
    path = c.DATA_DIR / "attachments" / item["sha256"]
    if not path.is_file():
        c.hide()
    media_type = "application/octet-stream"
    if inline:
        media_type = item.get("media_type")
        if media_type not in {"image/png", "image/jpeg", "image/gif", "image/webp"}:
            raise HTTPException(415, "此附件类型仅可下载")
    return FileResponse(path, filename=item["filename"], media_type=media_type,
                        content_disposition_type="inline" if inline else "attachment",
                        headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store"})


@router.post("/notes/{note_id}/reindex", status_code=202)
def reindex(note_id: str, db: c.DB, user: c.User):
    c.lock(db, f"note:{note_id}")
    note = c.resource(db, user, "note", note_id)
    c.put(db, "note", {**note, "index_status": "pending"})
    return c.enqueue(db, note["workspace_id"], "index", {"note_id": note_id, "version_id": note["current_version_id"]})


@router.post("/workspaces/{workspace_id}/reindex", status_code=202)
def reindex_space(workspace_id: str, db: c.DB, user: c.User):
    c.need_space(db, user, workspace_id)
    notes_to_index = c.rows(db, "note", workspace_id)
    for note in notes_to_index:
        reindex(note["id"], db, user)
    return {"queued": len(notes_to_index)}


def make_project(db, user, fields):
    if not fields["name"].strip():
        raise HTTPException(422, "项目名不能为空")
    project_id = c.new_id()
    space = c.add(db, "workspace", name=fields["name"].strip(), owner_id=user["id"], kind="project", project_id=project_id)
    project = c.add(db, "project", space["id"], id=project_id, **fields)
    c.audit(db, space["id"], "project.created", project_id)
    return project


@router.get("/projects")
def projects(db: c.DB, user: c.User, cursor: str | None = None, limit: Limit = 100):
    items = [item for space in c.account_spaces(db, user) for item in c.rows(db, "project", space["id"])]
    return c.page(sorted(items, key=lambda x: (x["created_at"], x["id"]), reverse=True), cursor, limit)


@router.post("/projects", status_code=201)
def create_project(payload: Project, request: Request, db: c.DB, user: c.User):
    fields = payload.model_dump()
    return c.idem(db, request, user, "project.create", fields, lambda: make_project(db, user, fields))


@router.get("/projects/{project_id}")
def project(project_id: str, db: c.DB, user: c.User):
    entry = c.resource(db, user, "project", project_id)
    space_id = entry["workspace_id"]
    return {**entry, "notes": [note for note in c.rows(db, "note", space_id) if not note["archived"]],
            "tasks": c.rows(db, "task", space_id), "incidents": c.rows(db, "incident", space_id),
            "retrospectives": c.rows(db, "retrospective", space_id)}


@router.post("/projects/{project_id}/tasks", status_code=201)
def create_task(project_id: str, payload: Task, request: Request, db: c.DB, user: c.User):
    entry = c.resource(db, user, "project", project_id)
    space = entry["workspace_id"]
    fields = payload.model_dump()
    def create():
        if payload.source_note_id:
            note = c.resource(db, user, "note", payload.source_note_id)
            source_version = payload.source_version_id or note["current_version_id"]
            version = c.resource(db, user, "version", source_version, note["workspace_id"])
            if version["note_id"] != note["id"]:
                c.hide()
            fields["source_version_id"] = source_version
            if payload.source_item_id:
                c.lock(db, f"todo:{project_id}:{note['id']}:{payload.source_item_id}")
                existing = next((item for item in c.rows(db, "task", space)
                                 if item.get("source_note_id") == note["id"]
                                 and item.get("source_item_id") == payload.source_item_id), None)
                if existing:
                    return existing
        task = c.add(db, "task", space, project_id=project_id, status="todo", result="", discussion="",
                     commands="", archive_note_id=None, **fields)
        c.audit(db, space, "task.created", task["id"])
        return task
    return c.idem(db, request, user, f"task.create:{project_id}", dict(fields), create)


@router.get("/tasks/{task_id}")
def task(task_id: str, db: c.DB, user: c.User, workspace_id: str | None = None):
    entry = c.resource(db, user, "task", task_id, workspace_id)
    return {**entry, "incidents": [x for x in c.rows(db, "incident", entry["workspace_id"]) if x.get("task_id") == task_id]}


@router.patch("/tasks/{task_id}")
def update_task(task_id: str, payload: TaskUpdate, db: c.DB, user: c.User):
    c.lock(db, f"task:{task_id}")
    entry = c.resource(db, user, "task", task_id)
    output = c.put(db, "task", {**entry, **payload.model_dump(exclude_none=True), "updated_at": c.now()})
    if output["status"] != entry["status"]:
        c.audit(db, entry["workspace_id"], "task.status", task_id, status=output["status"])
    return output


@router.post("/tasks/{task_id}/draft", status_code=201)
def archive_task(task_id: str, payload: dict, request: Request, db: c.DB, user: c.User):
    c.lock(db, f"task:{task_id}")
    task_item = task(task_id, db, user)
    space = c.need_space(db, user, payload.get("workspace_id") or task_item["workspace_id"])
    if task_item["status"] != "done":
        raise HTTPException(409, "请先完成任务")
    def create():
        for candidate in c.rows(db, "draft", space["id"]):
            if candidate.get("task_id") == task_id and candidate["status"] in {"pending", "confirmed"}:
                return candidate
        sections = [f"# {task_item['title']}", f"## 任务背景\n{task_item['description']}"]
        for label, field in (("讨论", "discussion"), ("诊断命令", "commands"), ("结果", "result")):
            if task_item.get(field):
                sections.append(f"## {label}\n{task_item[field]}")
        for item in task_item["incidents"]:
            sections.append(f"## 排障 · {item['title']}\n{item['solution']}\n\n验证：{item['verification_result']}")
        draft = c.add(db, "draft", space["id"], title=f"{task_item['title']} · 复用记录",
                      body_md="\n\n".join(sections), summary=task_item.get("result") or task_item["description"],
                      task_id=task_id, folder_id=None, tags=["项目归档"], source_type="personal",
                      source={"type": "task", "task_id": task_id, "project_id": task_item["project_id"]},
                      status="pending", verification_status="unverified", duplicate_candidates=[], warnings=[])
        c.audit(db, space["id"], "task.draft", draft["id"])
        return draft
    return c.idem(db, request, user, f"task.draft:{task_id}", payload, create)


def terms(value):
    tokens = re.findall(r"[a-z0-9_+./:-]{2,}|[\u4e00-\u9fff]+", value.lower())
    return Counter(word for token in tokens for word in (
        [token[i:i + 2] for i in range(len(token) - 1)] if re.fullmatch(r"[\u4e00-\u9fff]{2,}", token) else [token]
    ))


def similar_incidents(db, workspace_id, probe):
    query = terms(" ".join(str(probe.get(key, "")) for key in ("symptom", "error_text", "environment")))
    hits = []
    for item in c.rows(db, "incident", workspace_id):
        if item["id"] == probe.get("id"):
            continue
        target = terms(" ".join(str(item.get(key, "")) for key in ("symptom", "error_text", "environment")))
        overlap = sum((query & target).values())
        if overlap:
            score = overlap / max(1, sum((query | target).values()))
            if item.get("environment") and item["environment"] == probe.get("environment"):
                score += 0.3
            if item.get("verification_result"):
                score += 0.15
            hits.append({**item, "score": round(score, 4), "verified": bool(item["verification_result"])})
    return sorted(hits, key=lambda x: x["score"], reverse=True)[:5]


@router.post("/projects/{project_id}/incidents/similar")
def recommend_incidents(project_id: str, payload: dict, db: c.DB, user: c.User):
    item = c.resource(db, user, "project", project_id)
    return {"items": similar_incidents(db, item["workspace_id"], payload)}


@router.post("/projects/{project_id}/incidents", status_code=201)
def create_incident(project_id: str, payload: Incident, request: Request, db: c.DB, user: c.User):
    item = c.resource(db, user, "project", project_id)
    workspace_id = item["workspace_id"]
    fields = payload.model_dump()
    if payload.task_id:
        c.resource(db, user, "task", payload.task_id, workspace_id)
    def create():
        incident = c.add(db, "incident", workspace_id, project_id=project_id,
                         **{**fields, "title": payload.title.strip() or payload.symptom.strip()[:120]})
        c.audit(db, workspace_id, "incident.created", incident["id"])
        return {**incident, "similar": similar_incidents(db, workspace_id, incident)}
    return c.idem(db, request, user, f"incident.create:{project_id}", fields, create)


@router.get("/incidents/{incident_id}")
def incident(incident_id: str, db: c.DB, user: c.User, workspace_id: str | None = None):
    item = c.resource(db, user, "incident", incident_id, workspace_id)
    return {**item, "similar": similar_incidents(db, item["workspace_id"], item)}


@router.post("/projects/{project_id}/retrospectives", status_code=201)
def retrospective(project_id: str, request: Request, db: c.DB, user: c.User, payload: dict | None = None):
    item = project(project_id, db, user)
    space = item["workspace_id"]
    fields = payload or {}
    def create():
        goals = [x.strip(" -") for x in re.split(r"[\n；;。]", item.get("goal", "")) if x.strip(" -")]
        verified = [x for x in item["notes"] if x.get("verification_status") == "verified"]
        cards = c.rows(db, "card", space)
        route = []
        for goal in goals:
            tokens = terms(goal)
            matches = sorted(item["notes"], key=lambda note: sum(
                (tokens & terms(note["title"] + " " + note["body_md"])).values()), reverse=True)
            matching = next((note for note in matches if sum((tokens & terms(note["title"] + " " + note["body_md"])).values()) >= 2), None)
            state = "missing"
            if matching:
                state = "pending_verification" if matching not in verified else "pending_review"
                if state == "pending_review" and any(card.get("note_id") == matching["id"] and card.get("last_review_at") for card in cards):
                    state = "covered"
            route.append({"title": goal, "status": state, "note_id": matching["id"] if matching else None})
        timeline = sorted(c.rows(db, "audit", space) + c.rows(db, "review", space),
                          key=lambda event: event.get("created_at", ""), reverse=True)[:100]
        done = sum(task["status"] == "done" for task in item["tasks"])
        return c.add(db, "retrospective", space, project_id=project_id, title=f"{item['name']} · 项目复盘",
                     goal=item["goal"], timeline=timeline, learning_route=route, gaps=route,
                     summary=f"{done}/{len(item['tasks'])} 个任务已完成，{len(verified)} 条已验证资料，{len(item['incidents'])} 条排障档案。",
                     task_ids=[task["id"] for task in item["tasks"]], incident_ids=[x["id"] for x in item["incidents"]])
    return c.idem(db, request, user, f"retrospective:{project_id}", fields, create)


@router.get("/retrospectives/{report_id}")
def get_retrospective(report_id: str, db: c.DB, user: c.User):
    return c.resource(db, user, "retrospective", report_id)


def public_job(job):
    return {k: v for k, v in job.items() if k not in {"payload", "lease_token"}}


@router.get("/jobs")
def jobs(db: c.DB, user: c.User, workspace_id: str | None = None, cursor: str | None = None, limit: Limit = 100):
    spaces = [c.need_space(db, user, workspace_id)] if workspace_id else c.account_spaces(db, user)
    items = [public_job(job) for space in spaces for job in c.rows(db, "job", space["id"])]
    return c.page(sorted(items, key=lambda item: (item["created_at"], item["id"]), reverse=True), cursor, limit)


@router.get("/jobs/{job_id}")
def get_job(job_id: str, db: c.DB, user: c.User):
    return public_job(c.resource(db, user, "job", job_id))


@router.post("/jobs/{job_id}/retry", status_code=202)
def retry_job(job_id: str, db: c.DB, user: c.User):
    c.lock(db, f"job:{job_id}")
    entry = c.resource(db, user, "job", job_id)
    if entry["status"] != "failed":
        raise HTTPException(409, "仅可重试失败任务")
    if entry["job_type"] == "index":
        note = c.row(db, "note", entry["payload"]["note_id"], entry["workspace_id"])
        if note and note["current_version_id"] == entry["payload"]["version_id"]:
            c.put(db, "note", {**note, "index_status": "pending"})
    if entry["job_type"] == "import":
        imp = c.row(db, "import", entry["payload"]["import_id"], entry["workspace_id"])
        if imp:
            c.put(db, "import", {**imp, "status": "queued", "error": None})
    return public_job(c.put(db, "job", {**entry, "status": "queued", "attempts": 0, "next_run_at": c.now(),
                                        "error": None, "lease_until": None, "lease_token": None, "updated_at": c.now()}))


class ProjectUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    description: str | None = Field(default=None, max_length=10000)
    goal: str | None = Field(default=None, max_length=10000)


@router.patch("/projects/{project_id}")
def update_project(project_id: str, payload: ProjectUpdate, db: c.DB, user: c.User):
    c.lock(db, f"project:{project_id}")
    entry = c.resource(db, user, "project", project_id)
    updates = payload.model_dump(exclude_none=True)
    if "name" in updates:
        updates["name"] = updates["name"].strip()
        if not updates["name"]:
            raise HTTPException(422, "项目名不能为空")
        space = c.need_space(db, user, entry["workspace_id"])
        c.put(db, "workspace", {**space, "name": updates["name"], "updated_at": c.now()})
    return c.put(db, "project", {**entry, **updates, "updated_at": c.now()})


@router.patch("/incidents/{incident_id}")
def update_incident(incident_id: str, payload: dict, db: c.DB, user: c.User):
    c.lock(db, f"incident:{incident_id}")
    entry = c.resource(db, user, "incident", incident_id)
    fields = Incident.model_fields
    try:
        combined = Incident.model_validate({key: payload.get(key, entry.get(key)) for key in fields})
    except ValueError:
        raise HTTPException(422, "请提供故障现象并检查排障字段长度")
    if combined.task_id:
        c.resource(db, user, "task", combined.task_id, entry["workspace_id"])
    item = c.put(db, "incident", {**entry, **combined.model_dump(), "updated_at": c.now()})
    c.audit(db, item["workspace_id"], "incident.updated", item["id"])
    return {**item, "similar": similar_incidents(db, item["workspace_id"], item)}


@router.post("/incidents/{incident_id}/draft", status_code=201)
def incident_draft(incident_id: str, request: Request, db: c.DB, user: c.User, payload: dict | None = None):
    item = c.resource(db, user, "incident", incident_id)
    fields = payload or {}
    space = c.need_space(db, user, fields.get("workspace_id") or item["workspace_id"])
    def create():
        c.lock(db, f"incident-draft:{incident_id}:{space['id']}")
        previous = next((draft for draft in c.rows(db, "draft", space["id"])
                         if draft.get("source", {}).get("incident_id") == incident_id
                         and draft.get("status") in {"pending", "confirmed"}), None)
        if previous:
            return previous
        sections = [f"# {item['title']}"]
        labels = (("故障现象", "symptom"), ("错误原文", "error_text"), ("运行环境", "environment"),
                  ("复现条件", "reproduction"), ("诊断过程", "diagnosis"), ("根因", "root_cause"),
                  ("解决方案", "solution"), ("验证结果", "verification_result"), ("证据", "evidence"))
        sections.extend(f"## {label}\n\n{item[key]}" for label, key in labels if item.get(key))
        return c.add(db, "draft", space["id"], title=f"{item['title']} · 排障归档", summary=item["symptom"],
                     body_md="\n\n".join(sections), status="pending", tags=["排障"], folder_id=None,
                     source_type="personal", source={"type": "incident", "incident_id": incident_id,
                                                      "project_id": item["project_id"]},
                     verification_status="verified" if item.get("verification_result") else "unverified",
                     warnings=[] if item.get("verification_result") else ["待补充验证结果"], duplicate_candidates=[])
    return c.idem(db, request, user, f"incident.draft:{incident_id}", fields, create)

