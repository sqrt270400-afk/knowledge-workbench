"""Portable, verifiable snapshots. Password encryption happens in the browser."""

import hashlib
import json
from pathlib import Path, PurePosixPath
import re
from typing import Annotated
from urllib.parse import parse_qsl, unquote, urlencode, urlsplit, urlunsplit
from zipfile import ZIP_DEFLATED, BadZipFile, ZipFile

from fastapi import APIRouter, File, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse

from . import core as c

router = APIRouter()
FORMAT = "zhixu-knowledge-backup"
MAX_PACKAGE = 200 * 1024 * 1024
MAX_TOTAL = 250 * 1024 * 1024
MAX_ENTRIES = 20000
KINDS = (
    "workspace", "project", "folder", "note", "version", "attachment", "draft", "import",
    "conversation", "conversation_event", "conversation_turn", "capture_event", "message", "turn",
    "chat", "chat_turn", "task", "incident", "retrospective", "edge", "card", "review", "review_event",
    "health_report", "assistant_thread", "assistant_answer", "answer", "merge", "audit", "source",
)
DERIVED_FIELDS = {"index_status", "job_id", "lease_token", "capture_token_id"}
REFERENCE_KEYS = {
    "workspace_id", "project_id", "folder_id", "parent_id", "parent_folder_id", "note_id",
    "source_note_id", "related_note_id", "target_note_id", "archive_note_id", "current_version_id",
    "previous_version_id", "version_id", "source_version_id", "chunk_id", "attachment_id",
    "task_id", "source_task_id", "incident_id", "import_id", "draft_id", "card_id", "review_id",
    "source_id", "target_id", "object_id", "conversation_id", "thread_id", "answer_id", "merged_into",
    "archived_note_id", "review_event_id", "target", "from", "to", "turn_record_id", "source_workspace_id",
    "focus_id", "library_root_id", "library_home_note_id",
}
REFERENCE_LISTS = {"links", "task_ids", "incident_ids", "note_ids", "workspace_ids", "attachment_ids"}
HASH = re.compile(r"[a-f0-9]{64}\Z")
IDENTIFIER = re.compile(r"[a-zA-Z0-9_:.\-]{1,128}\Z")
LINK_PATHS = {"notes", "versions", "projects", "incidents", "tasks", "attachments", "answers", "assistant", "inbox", "conversations", "retrospectives"}
QUERY_ONLY_PATHS = {"/", "/library", "/graph", "/assistant", "/search", "/review", "/health"}
MARKDOWN_LINKS = re.compile(r"(\]\(<?)(/[^\s)>]+)|\[\[([a-zA-Z0-9_:.\-]{1,128})([^\]\r\n]*)\]\]")
FENCE = re.compile(r"^\s{0,3}(`{3,}|~{3,})(.*)$")
INLINE_CODE = re.compile(r"(?<!`)(`+)(?!`).+?\1(?!`)")


def as_json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


def failure(message):
    raise HTTPException(422, message)


def file_digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def clean_record(value):
    if isinstance(value, dict):
        return {key: clean_record(item) for key, item in value.items() if key not in DERIVED_FIELDS}
    if isinstance(value, list):
        return [clean_record(item) for item in value]
    return value


def snapshot(db, user, requested=None):
    spaces = c.account_spaces(db, user)
    if requested:
        if not isinstance(requested, list) or not all(isinstance(item, str) for item in requested):
            failure("备份空间参数无效")
        spaces = [c.need_space(db, user, space_id) for space_id in dict.fromkeys(requested)]
    items = {"workspace": [clean_record({k: v for k, v in space.items() if k != "owner_id"}) for space in spaces]}
    for kind in KINDS[1:]:
        items[kind] = [
            clean_record(item)
            for space in spaces for item in c.rows(db, kind, space["id"])
        ]
    return items


def make_zip(path, items):
    manifest = {}
    total = 0

    def write_file(archive, name, data):
        nonlocal total
        size = len(data)
        total += size
        if total > MAX_TOTAL or len(manifest) >= MAX_ENTRIES - 1:
            failure("备份包超过可处理的大小或文件数上限")
        archive.writestr(name, data)
        manifest[name] = {"size": size, "sha256": c.digest(data)}

    try:
        with ZipFile(path, "w", ZIP_DEFLATED, compresslevel=5) as archive:
            write_file(archive, "records.json", as_json(items))
            for note in items["note"]:
                write_file(archive, f"markdown/{note['workspace_id']}/{note['id']}.md", note["body_md"].encode())
            for sha in dict.fromkeys(a["sha256"] for a in items["attachment"]):
                attachment = c.DATA_DIR / "attachments" / sha
                if not attachment.is_file() or file_digest(attachment) != sha:
                    failure("附件缺失或校验失败，请检查存储后重试")
                if attachment.stat().st_size > MAX_TOTAL - total:
                    failure("附件超过备份大小上限")
                write_file(archive, f"attachments/{sha}", attachment.read_bytes())
            archive.writestr("manifest.json", as_json({"format": FORMAT, "version": 1, "files": manifest,
                                                       "created_at": c.now()}))
        if path.stat().st_size > MAX_PACKAGE:
            failure("备份压缩包超过 200 MB，请按空间分别导出")
    except Exception:
        path.unlink(missing_ok=True)
        raise


def storage_path(directory, item_id):
    directory = c.DATA_DIR / directory
    directory.mkdir(parents=True, exist_ok=True)
    return directory / f"{item_id}.zip"


@router.post("/exports", status_code=201)
def create_export(db: c.DB, user: c.User, request: Request, payload: dict | None = None):
    fields = payload or {}
    def create():
        home = c.need_space(db, user)
        export_id = c.new_id()
        if c.engine.dialect.name == "postgresql":
            with c.engine.connect().execution_options(isolation_level="REPEATABLE READ") as connection:
                with c.SessionLocal(bind=connection) as reader:
                    items = snapshot(reader, user, fields.get("workspace_ids"))
        else:
            items = snapshot(db, user, fields.get("workspace_ids"))
        path = storage_path("exports", export_id)
        make_zip(path, items)
        return c.add(db, "export", home["id"], id=export_id, status="completed", size=path.stat().st_size,
                     counts={kind: len(records) for kind, records in items.items()},
                     download_url=f"/api/v1/exports/{export_id}/download")
    return c.idem(db, request, user, "backup.export", fields, create)


def backup_history(db, user, kind, workspace_id, cursor, limit):
    spaces = [c.need_space(db, user, workspace_id)] if workspace_id else c.account_spaces(db, user)
    entries = [item for workspace in spaces for item in c.rows(db, kind, workspace["id"])]
    return c.page(sorted(entries, key=lambda item: (item["created_at"], item["id"]), reverse=True), cursor, limit)


@router.get("/exports")
def export_history(db: c.DB, user: c.User, workspace_id: str | None = None, cursor: str | None = None,
                   limit: Annotated[int, Query(ge=1, le=100)] = 20):
    return backup_history(db, user, "export", workspace_id, cursor, limit)


@router.get("/exports/{export_id}/download")
def download_export(export_id: str, db: c.DB, user: c.User):
    c.resource(db, user, "export", export_id)
    path = storage_path("exports", export_id)
    if not path.is_file():
        c.hide()
    return FileResponse(path, filename=f"zhixu-{export_id[:8]}.zip", media_type="application/zip",
                        headers={"Cache-Control": "no-store"})


@router.delete("/exports/{export_id}")
def delete_export(export_id: str, db: c.DB, user: c.User):
    c.resource(db, user, "export", export_id)
    storage_path("exports", export_id).unlink(missing_ok=True)
    c.remove(db, "export", export_id)
    return {"ok": True}


def read_json(archive, name):
    try:
        return json.loads(archive.read(name))
    except (ValueError, KeyError, UnicodeDecodeError, RecursionError):
        failure(f"备份中的 {name} 格式无效")


def valid_id(value):
    return isinstance(value, str) and bool(IDENTIFIER.fullmatch(value))


def checked_records(records, files):
    if not isinstance(records, dict) or set(records) - set(KINDS) or not records.get("workspace"):
        failure("缺少空间记录或备份数据格式不受支持")
    for kind, items in records.items():
        if not isinstance(items, list):
            failure(f"{kind} 记录应为列表")
        keys = set()
        for item in items:
            if not isinstance(item, dict) or not valid_id(item.get("id")):
                failure(f"{kind} 记录 ID 无效")
            if item["id"] in keys:
                failure(f"{kind} 包含重复记录 ID")
            keys.add(item["id"])
    space_ids = {space["id"] for space in records["workspace"]}
    if any(space.get("kind") not in ("personal", "project") or not isinstance(space.get("name"), str)
           for space in records["workspace"]):
        failure("空间记录不完整")
    for kind, items in records.items():
        if kind != "workspace" and any(not valid_id(item.get("workspace_id")) or item["workspace_id"] not in space_ids for item in items):
            failure(f"{kind} 引用了备份外的空间")
    attachments = {}
    for item in records.get("attachment", []):
        sha = item.get("sha256")
        if not isinstance(sha, str) or not HASH.fullmatch(sha) or f"attachments/{sha}" not in files:
            failure("附件记录缺少对应文件")
        if files[f"attachments/{sha}"]["sha256"] != sha:
            failure("附件文件名与其内容哈希不一致")
        attachments[item["id"]] = item["workspace_id"]
    note_ids = {item["id"]: item["workspace_id"] for item in records.get("note", [])}
    versions = {item["id"]: item for item in records.get("version", [])}
    for note in records.get("note", []):
        version_id = note.get("current_version_id")
        version = versions.get(version_id) if valid_id(version_id) else None
        if not version or version.get("note_id") != note["id"] or version["workspace_id"] != note["workspace_id"] or not isinstance(note.get("body_md"), str):
            failure("笔记与当前版本不一致")
        if version.get("body_md") != note["body_md"]:
            failure("笔记正文与当前版本正文不一致")
        mk = f"markdown/{note['workspace_id']}/{note['id']}.md"
        if mk not in files or files[mk]["sha256"] != c.digest(note["body_md"]):
            failure("笔记 Markdown 与版本记录不一致")
    chunk_ids = set()
    for version in versions.values():
        note_id = version.get("note_id")
        if not valid_id(note_id) or note_ids.get(note_id) != version["workspace_id"] or not isinstance(version.get("chunks"), list) or not isinstance(version.get("body_md"), str):
            failure("版本缺少有效的所属笔记或片段")
        for chunk in version["chunks"]:
            if not isinstance(chunk, dict) or not valid_id(chunk.get("id")) or not isinstance(chunk.get("text"), str):
                failure("笔记版本包含无效片段")
            alias = chunk.get("chunk_id", chunk["id"])
            if not valid_id(alias) or chunk_ids.intersection((chunk["id"], alias)):
                failure("笔记版本包含无效或重复片段标识")
            chunk_ids.update((chunk["id"], alias))
    for conversation in records.get("conversation", []):
        imports = conversation.get("turn_imports", {})
        if not isinstance(imports, dict) or not all(valid_id(value) for value in imports.values()):
            failure("对话的采集引用格式无效")
    for project in records.get("project", []):
        if not isinstance(project.get("name"), str):
            failure("项目缺少名称")
    for item in records.get("note", []) + records.get("version", []):
        source = item.get("source", {})
        if not isinstance(source, dict):
            failure("笔记的来源格式无效")
        referenced = source.get("attachment_ids", [])
        if not isinstance(referenced, list):
            failure("笔记的附件引用格式无效")
        original = source.get("attachment_id")
        if original is not None:
            referenced = [original, *referenced]
        if any(not valid_id(ref) or attachments.get(ref) != item["workspace_id"] for ref in referenced):
            failure("笔记的附件引用无效")
    return records


def verify_zip(path):
    try:
        with ZipFile(path) as archive:
            members = archive.infolist()
            if len(members) > MAX_ENTRIES or sum(item.file_size for item in members) > MAX_TOTAL:
                failure("解压后的包超过 250 MB 或文件数上限")
            names = [item.filename for item in members]
            if len(names) != len(set(names)) or any(
                PurePosixPath(name).is_absolute() or ".." in PurePosixPath(name).parts or "\\" in name
                for name in names
            ):
                failure("备份包包含不安全的路径")
            manifest = read_json(archive, "manifest.json")
            if not isinstance(manifest, dict) or manifest.get("format") != FORMAT or manifest.get("version") != 1:
                failure("无法识别备份格式或版本")
            files = manifest.get("files")
            if not isinstance(files, dict) or set(files) != set(names) - {"manifest.json"} or "records.json" not in files:
                failure("备份文件与清单不一致")
            for name, metadata in files.items():
                if not isinstance(metadata, dict) or metadata.get("size") != archive.getinfo(name).file_size:
                    failure("备份文件大小与清单不一致")
                with archive.open(name) as stream:
                    checksum = hashlib.file_digest(stream, "sha256").hexdigest()
                if checksum != metadata.get("sha256"):
                    failure("备份内容校验失败")
            return checked_records(read_json(archive, "records.json"), files)
    except (BadZipFile, OSError, RuntimeError, NotImplementedError):
        failure("无法读取 ZIP 备份，请先在工作台完成解密")


@router.post("/restores", status_code=202)
def prepare_restore(db: c.DB, user: c.User, file: Annotated[UploadFile, File()]):
    home = c.need_space(db, user)
    restore_id = c.new_id()
    path = storage_path("restores", restore_id)
    try:
        digest = hashlib.sha256()
        length = 0
        with path.open("wb") as target:
            while data := file.file.read(1024 * 1024):
                length += len(data)
                if length > MAX_PACKAGE:
                    failure("单个 ZIP 文件不得超过 200 MB")
                digest.update(data)
                target.write(data)
        items = verify_zip(path)
        mappings = {space["name"]: home["name"] if space["kind"] == "personal" else f"{space['name']}（恢复）"
                    for space in items["workspace"]}
        return c.add(db, "restore", home["id"], id=restore_id, status="preview", sha256=digest.hexdigest(),
                     counts={kind: len(records) for kind, records in items.items()}, workspace_mapping=mappings,
                     warnings=["备份中的个人库导入当前个人库，项目会创建独立的恢复空间。"])
    except Exception:
        path.unlink(missing_ok=True)
        raise


@router.get("/restores/{restore_id}")
def restore_status(restore_id: str, db: c.DB, user: c.User):
    return c.resource(db, user, "restore", restore_id)


@router.get("/restores")
def restore_history(db: c.DB, user: c.User, workspace_id: str | None = None, cursor: str | None = None,
                    limit: Annotated[int, Query(ge=1, le=100)] = 20):
    return backup_history(db, user, "restore", workspace_id, cursor, limit)


def remap(value, ids, key=""):
    if isinstance(value, dict):
        if key == "turn_imports":
            return {turn_id: ids.get(import_id, import_id) for turn_id, import_id in value.items()}
        return {name: remap(item, ids, name) for name, item in value.items() if name not in DERIVED_FIELDS}
    if isinstance(value, list):
        return [remap(item, ids, key) for item in value]
    if isinstance(value, str):
        if key in REFERENCE_KEYS or key in REFERENCE_LISTS or key == "id":
            return ids.get(value, value)
        if key == "href":
            return remap_href(value, ids)
        if key in {"body_md", "text", "snippet", "summary"}:
            return remap_markdown(value, ids)
    return value


def remap_href(value, ids):
    if not value.startswith("/") or value.startswith("//"):
        return value
    try:
        url = urlsplit(value)
    except ValueError:
        return value
    if url.netloc or url.scheme:
        return value
    segments = url.path.split("/")
    prefix = 3 if segments[1:3] == ["api", "v1"] else 1
    if len(segments) <= prefix or (segments[prefix] not in LINK_PATHS and url.path not in QUERY_ONLY_PATHS):
        return value
    index = prefix
    while index < len(segments) - 1:
        if segments[index] in LINK_PATHS:
            segments[index + 1] = ids.get(unquote(segments[index + 1]), segments[index + 1])
            index += 2
        else:
            index += 1
    try:
        fields = parse_qsl(url.query, keep_blank_values=True, max_num_fields=40)
    except ValueError:
        return value
    query = [(name, ids.get(item, item) if name in REFERENCE_KEYS else item) for name, item in fields]
    fragment = ids.get(unquote(url.fragment), url.fragment)
    return urlunsplit(("", "", "/".join(segments), urlencode(query) if query != fields else url.query, fragment))


def remap_markdown(value, ids):
    def replace(match):
        if match[2]:
            return match[1] + remap_href(match[2], ids)
        return "[[" + ids.get(match[3], match[3]) + match[4] + "]]"

    def normal_line(line):
        fragments, start = [], 0
        for inline in INLINE_CODE.finditer(line):
            fragments.append(MARKDOWN_LINKS.sub(replace, line[start:inline.start()]))
            fragments.append(inline.group())
            start = inline.end()
        fragments.append(MARKDOWN_LINKS.sub(replace, line[start:]))
        return "".join(fragments)

    output = []
    fence = None
    for line in value.splitlines(keepends=True):
        marker = FENCE.match(line)
        if fence:
            if marker and marker[1][0] == fence[0] and len(marker[1]) >= len(fence) and not marker[2].strip():
                fence = None
            output.append(line)
        elif marker:
            fence = marker[1]
            output.append(line)
        else:
            output.append(normal_line(line))
    return "".join(output)


def restore_chunks(previous, regenerated):
    if len(previous) != len(regenerated):
        # A rewritten link may cross a long-block split. Keep the original anchor boundaries.
        return previous
    if [chunk.get("anchor") for chunk in previous] == [chunk["anchor"] for chunk in regenerated]:
        return [{**old, "text": new["text"]} for old, new in zip(previous, regenerated)]
    return [
        {**old, "text": new["text"], "anchor": new["anchor"]}
        for old, new in zip(previous, regenerated)
    ]


def restore_items(db, user, home, items, path):
    ids = {space["id"]: home["id"] if space["kind"] == "personal" else c.new_id() for space in items["workspace"]}
    for kind, records in items.items():
        if kind == "workspace":
            continue
        for record in records:
            ids.setdefault(record["id"], c.new_id())
            # Older versions retain their new chunk ID and original source anchor.
            if kind == "version":
                for chunk in record["chunks"]:
                    mapped = ids.setdefault(chunk["id"], c.new_id())
                    ids.setdefault(chunk.get("chunk_id", chunk["id"]), mapped)

    with ZipFile(path) as archive:
        attachments = c.DATA_DIR / "attachments"
        attachments.mkdir(parents=True, exist_ok=True)
        for sha in set(item["sha256"] for item in items.get("attachment", [])):
            existing = attachments / sha
            if existing.is_file() and file_digest(existing) == sha:
                continue
            temp = attachments / f".{c.new_id()}.tmp"
            try:
                with archive.open(f"attachments/{sha}") as source, temp.open("wb") as target:
                    while data := source.read(1024 * 1024):
                        target.write(data)
                temp.replace(existing)
            finally:
                temp.unlink(missing_ok=True)

    for space in items["workspace"]:
        if space["kind"] == "project":
            c.put(db, "workspace", {**remap(space, ids), "owner_id": user["id"], "name": f"{space['name']}（恢复）"})
        elif not home.get("library_root_id") and space.get("library_root_id") in ids:
            home = c.put(db, "workspace", {**home, "library_root_id": ids[space["library_root_id"]],
                                           "library_home_note_id": ids.get(space.get("library_home_note_id"))})
    for kind in KINDS[1:]:
        for old in items.get(kind, []):
            value = remap(old, ids)
            changed_body = kind in {"note", "version"} and old["body_md"] != value["body_md"]
            if kind in {"note", "version"} and old.get("source", {}).get("vault_snapshot") == c.vault_snapshot(old):
                value["source"]["vault_snapshot"] = c.vault_snapshot(value)
            if changed_body:
                value["content_hash"] = c.digest(value["body_md"].strip())
            if kind == "version":
                if changed_body:
                    value["chunks"] = restore_chunks(value["chunks"], c.chunks(value["body_md"], value["id"]))
                else:
                    value["chunks"] = [
                        {**mapped, "text": prior["text"]} for mapped, prior in zip(value["chunks"], old["chunks"])
                    ]
            if kind == "note":
                value["index_status"] = "pending"
                c.enqueue(db, value["workspace_id"], "index", {"note_id": value["id"], "version_id": value["current_version_id"]})
            elif kind == "project":
                value["name"] += "（恢复）"
            elif kind == "import" and value.get("status") in {"queued", "processing"}:
                job = c.enqueue(db, value["workspace_id"], "import", {"import_id": value["id"]})
                value.update(status="queued", job_id=job["id"])
            c.put(db, kind, value)
    return {key: len(rows) for key, rows in items.items()}


@router.post("/restores/{restore_id}/confirm")
def confirm_restore(restore_id: str, db: c.DB, user: c.User):
    c.lock(db, f"restore:{restore_id}")
    entry = c.resource(db, user, "restore", restore_id)
    if entry["status"] == "completed":
        return entry
    home = c.need_space(db, user, entry["workspace_id"])
    path = storage_path("restores", restore_id)
    if not path.is_file() or file_digest(path) != entry["sha256"]:
        failure("暂存的备份已变化，请重新上传并预检")
    items = verify_zip(path)
    restored = restore_items(db, user, home, items, path)
    result = c.put(db, "restore", {**entry, "status": "completed", "restored": restored, "updated_at": c.now()})
    return result


@router.delete("/restores/{restore_id}")
def cancel_restore(restore_id: str, db: c.DB, user: c.User):
    c.resource(db, user, "restore", restore_id)
    storage_path("restores", restore_id).unlink(missing_ok=True)
    c.remove(db, "restore", restore_id)
    return {"ok": True}

