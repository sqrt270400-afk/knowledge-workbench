"""Storage, authentication and transactional operations for the knowledge workbench."""

from __future__ import annotations

from collections import Counter
import hashlib
import hmac
import json
import os
import re
import secrets
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Annotated
from urllib.parse import urlsplit
from uuid import uuid4

from dotenv import load_dotenv
from fastapi import Depends, HTTPException, Request
from sqlalchemy import JSON, Index, String, create_engine, event, select, text
from sqlalchemy.engine import URL
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, sessionmaker

def _resolve_roots() -> tuple[Path, Path]:
    if getattr(sys, "frozen", False):
        bundle = Path(getattr(sys, "_MEIPASS", Path(sys.executable).resolve().parent)).resolve()
        app_root = Path(sys.executable).resolve().parent
        return bundle, app_root
    repo = Path(__file__).resolve().parents[1]
    return repo, repo


def _resolve_data_dir(app_root: Path) -> Path:
    configured = os.getenv("KNOWLEDGE_DATA_DIR")
    if configured:
        target = Path(configured).resolve()
        target.mkdir(parents=True, exist_ok=True)
        return target
    portable = (app_root / ".data").resolve()
    try:
        portable.mkdir(parents=True, exist_ok=True)
        probe = portable / f".write-check-{os.getpid()}"
        probe.touch(exist_ok=True)
        probe.unlink(missing_ok=True)
        return portable
    except OSError:
        fallback = (Path(os.getenv("LOCALAPPDATA") or Path.home()) / "Zhixu" / "data").resolve()
        fallback.mkdir(parents=True, exist_ok=True)
        return fallback


BUNDLE_ROOT, ROOT = _resolve_roots()
load_dotenv(ROOT / ".env")
settings = os.environ
DATA_DIR = _resolve_data_dir(ROOT)
DATABASE_URL = os.getenv("DATABASE_URL") or f"sqlite:///{(DATA_DIR / 'knowledge.sqlite3').as_posix()}"
if os.getenv("KNOWLEDGE_POSTGRES_HOST") and not os.getenv("DATABASE_URL"):
    DATABASE_URL = URL.create(
        "postgresql+psycopg", username=os.getenv("POSTGRES_USER", "zhixu"),
        password=os.getenv("POSTGRES_PASSWORD"), host=os.getenv("KNOWLEDGE_POSTGRES_HOST"),
        database=os.getenv("POSTGRES_DB", "zhixu"),
    )
engine = create_engine(DATABASE_URL, pool_pre_ping=True)
SessionLocal = sessionmaker(engine, expire_on_commit=False)
COOKIE = "knowledge_session"
SESSION_DAYS = 7
MAX_BODY = 2_000_000


class Base(DeclarativeBase):
    pass


class Record(Base):
    __tablename__ = "knowledge_records"
    __table_args__ = (Index("ix_record_kind_workspace", "kind", "workspace_id", "id"),)
    kind: Mapped[str] = mapped_column(String(36), primary_key=True)
    id: Mapped[str] = mapped_column(String(128), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    data: Mapped[dict] = mapped_column(JSON, nullable=False)


class JobRecord(Base):
    __tablename__ = "knowledge_jobs"
    __table_args__ = (Index("ix_jobs_available", "status", "available_at", "lease_until"),)
    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(String(64), index=True)
    job_type: Mapped[str] = mapped_column(String(32))
    status: Mapped[str] = mapped_column(String(20))
    available_at: Mapped[str] = mapped_column(String(40))
    lease_until: Mapped[str | None] = mapped_column(String(40), nullable=True)
    data: Mapped[dict] = mapped_column(JSON, nullable=False)


if engine.dialect.name == "sqlite":
    @event.listens_for(engine, "connect")
    def sqlite_config(connection, _):
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA busy_timeout=10000")


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def after(seconds: int) -> str:
    return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat()


def new_id(prefix: str = "") -> str:
    return f"{prefix}_{uuid4().hex}" if prefix else uuid4().hex


def digest(value: str | bytes) -> str:
    return hashlib.sha256(value.encode() if isinstance(value, str) else value).hexdigest()


def begin_write(db: Session) -> None:
    if db.bind.dialect.name == "sqlite":
        driver = db.connection().connection.driver_connection
        if not driver.in_transaction:
            db.execute(text("BEGIN IMMEDIATE"))


def lock(db: Session, key: str) -> None:
    if db.bind.dialect.name == "postgresql":
        number = int.from_bytes(hashlib.sha256(key.encode()).digest()[:8], "big", signed=True)
        db.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": number})


def get_db(request: Request):
    with SessionLocal.begin() as db:
        if request.method in {"POST", "PUT", "PATCH", "DELETE"} and request.url.path not in {
            "/api/v1/search", "/api/v1/answers", "/api/v1/health/merges/preview",
            "/api/v1/conversations/preview",
        }:
            begin_write(db)
        yield db


DB = Annotated[Session, Depends(get_db, scope="function")]


def row(db, kind, id, workspace_id=None):
    if not id:
        return None
    if kind == "job":
        entry = db.get(JobRecord, id)
    else:
        entry = db.get(Record, (kind, id))
    if entry is None or (workspace_id is not None and entry.workspace_id != workspace_id):
        return None
    return dict(entry.data)


def rows(db, kind, workspace_id=None):
    if kind == "job":
        table = JobRecord
        query = select(table)
    else:
        table = Record
        query = select(table).where(table.kind == kind)
    if workspace_id is not None:
        query = query.where(table.workspace_id == workspace_id)
    return [dict(entry.data) for entry in db.scalars(query.order_by(table.id))]


def put(db, kind, item):
    item = dict(item)
    workspace_id = item.get("workspace_id") or ""
    if kind == "job":
        job = db.get(JobRecord, item["id"])
        fields = dict(
            workspace_id=workspace_id, job_type=item["job_type"], status=item["status"],
            available_at=item["next_run_at"], lease_until=item.get("lease_until"), data=item,
        )
        if job is None:
            db.add(JobRecord(id=item["id"], **fields))
        else:
            for field, value in fields.items():
                setattr(job, field, value)
    else:
        record = db.get(Record, (kind, item["id"]))
        if record is None:
            db.add(Record(kind=kind, id=item["id"], workspace_id=workspace_id, data=item))
        else:
            record.workspace_id = workspace_id
            record.data = item
    db.flush()
    return item


def add(db, record_kind, workspace_id="", **fields):
    item = {"id": new_id(), "workspace_id": workspace_id, "created_at": now(), "updated_at": now(), **fields}
    return put(db, record_kind, item)


def remove(db, kind, item_id):
    model = db.get(Record, (kind, item_id))
    if model is not None:
        db.delete(model)


def hide():
    raise HTTPException(404, "无法打开此条目")


def account_spaces(db, user):
    result = [space for space in rows(db, "workspace") if space.get("owner_id") == user["id"]]
    if user.get("token_workspace_id"):
        result = [space for space in result if space["id"] == user["token_workspace_id"]]
    return sorted(result, key=lambda x: (x["kind"] != "personal", x["created_at"]))


def need_space(db, user, workspace_id=None):
    options = account_spaces(db, user)
    if workspace_id:
        for option in options:
            if option["id"] == workspace_id:
                return option
    elif options:
        return options[0]
    hide()


def resource(db, user, kind, item_id, workspace_id=None):
    result = row(db, kind, item_id, workspace_id)
    if not result:
        hide()
    need_space(db, user, result["workspace_id"])
    return result


def same_origin(request: Request):
    if request.method in {"GET", "HEAD", "OPTIONS"}:
        return
    origin = request.headers.get("origin")
    if not origin:
        return
    parsed = urlsplit(origin)
    host = request.headers.get("host", "")
    accepted = {host.lower()}
    accepted.update(
        value.strip().lower() for value in os.getenv("KNOWLEDGE_TRUSTED_HOSTS", "").split(",") if value.strip()
    )
    if parsed.scheme not in {"http", "https"} or parsed.netloc.lower() not in accepted:
        raise HTTPException(403, "请求来源不受信任")


def session_user(request, db):
    secret = request.cookies.get(COOKIE)
    session = row(db, "session", digest(secret)) if secret else None
    if session and session["expires_at"] > now():
        return row(db, "user", session["user_id"])
    return None


def require_user(request: Request, db: DB):
    same_origin(request)
    user = session_user(request, db)
    if user is None:
        raise HTTPException(401, "请先登录")
    return user


def capture_user(request: Request, db: DB):
    scheme, _, secret = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() == "bearer":
        token = row(db, "token", digest(secret))
        if not token or token.get("revoked_at") or token["expires_at"] <= now():
            raise HTTPException(401, "采集令牌已失效")
        user = row(db, "user", token["user_id"])
        if not user:
            raise HTTPException(401, "采集令牌已失效")
        return {**user, "token_id": token["id"], "token_workspace_id": token["workspace_id"]}
    return require_user(request, db)


User = Annotated[dict, Depends(require_user)]
CaptureUser = Annotated[dict, Depends(capture_user)]


def password_record(password: str, salt: str | None = None):
    salt = salt or secrets.token_hex(16)
    hashed = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), 600_000).hex()
    return salt, hashed


def verify_password(user, password):
    if not user:
        password_record(password, "0" * 32)
        return False
    return hmac.compare_digest(password_record(password, user["password_salt"])[1], user["password_hash"])


def establish_session(db, response, user):
    secret = secrets.token_urlsafe(32)
    expires = SESSION_DAYS * 86400
    add(db, "session", id=digest(secret), user_id=user["id"], expires_at=after(expires))
    response.set_cookie(COOKIE, secret, max_age=expires, httponly=True, samesite="strict",
                        secure=os.getenv("KNOWLEDGE_SECURE_COOKIE") == "1")


def idem(db, request, user, operation, payload, callback):
    key = request.headers.get("Idempotency-Key", "")
    if not key:
        return callback()
    if len(key) > 160:
        raise HTTPException(422, "幂等键长度超过 160 字符")
    identity = digest(f"{user['id']}:{user.get('token_id', '')}:{operation}:{key}")
    fingerprint = digest(json.dumps(payload, ensure_ascii=False, sort_keys=True, default=str))
    lock(db, f"idem:{identity}")
    prior = row(db, "idempotency", identity)
    if prior:
        if prior["fingerprint"] != fingerprint:
            raise HTTPException(409, "同一幂等键对应的请求内容已变化")
        return prior["result"]
    result = callback()
    add(db, "idempotency", id=identity, fingerprint=fingerprint, result=result)
    return result


def page(items, cursor=None, limit=100):
    if cursor:
        offset = next((index + 1 for index, value in enumerate(items) if value["id"] == cursor), None)
        if offset is None:
            raise HTTPException(422, "分页游标无效")
    else:
        offset = 0
    batch = items[offset:offset + limit]
    return {"items": batch, "next_cursor": batch[-1]["id"] if offset + limit < len(items) else None}


class JobFailure(Exception):
    def __init__(self, message, retry=False):
        super().__init__(message)
        self.retry = retry


def enqueue(db, workspace_id, job_type, payload):
    return add(db, "job", workspace_id, job_type=job_type, type=job_type, payload=payload,
               status="queued", attempts=0, next_run_at=now(), lease_until=None)


def audit(db, workspace_id, action, object_id, **fields):
    return add(db, "audit", workspace_id, action=action, object_id=object_id, **fields)


def todo_items(body_md):
    """Keep the identity of unchanged to-do text stable when nearby lines move."""
    output = []
    occurrences = Counter()
    opened = ""
    for number, line in enumerate(body_md.splitlines(), 1):
        marker = re.match(r"^\s{0,3}(`{3,}|~{3,})", line)
        if marker:
            fence = marker[1]
            if not opened:
                opened = fence
            elif opened[0] == fence[0] and len(fence) >= len(opened):
                opened = ""
            continue
        if opened:
            continue
        match = re.match(r"^\s*[-*+]\s+\[([ xX])\]\s+(.+)$", line)
        if not match:
            continue
        title = match[2].strip()
        normalized = re.sub(r"\s+", " ", title).casefold()
        occurrences[normalized] += 1
        identifier = digest(f"{normalized}:{occurrences[normalized]}")[:24]
        output.append({"id": identifier, "title": title, "line": number, "checked": match[1] != " "})
    return output


def chunks(body_md, version_id):
    """Split Markdown at blank lines, keeping fenced code blocks and page hints together."""
    output = []
    lines = body_md.splitlines()
    current = []
    start = 1
    page_number = None
    heading = ""
    fence = None

    def append(end):
        value = "\n".join(current).strip()
        if not value:
            return
        parts = [value]
        if len(value) > 6000:
            parts = []
            remaining = value
            while len(remaining) > 6000:
                cut = remaining.rfind("\n", 3000, 6000)
                cut = cut + 1 if cut >= 0 else 6000
                parts.append(remaining[:cut])
                remaining = remaining[cut:]
            if remaining:
                parts.append(remaining)
        part_start = start
        for part in parts:
            part_end = min(end, part_start + part.count("\n"))
            chunk_id = digest(f"{version_id}:{len(output)}")[:32]
            anchor = {"line_start": part_start, "line_end": part_end, "heading": heading, "page": page_number}
            output.append({"id": chunk_id, "chunk_id": chunk_id, "text": part, "anchor": anchor})
            part_start += part.count("\n")

    for line_no, line in enumerate(lines, 1):
        marker = re.match(r"^\s{0,3}(`{3,}|~{3,})", line)
        header = re.match(r"^#{1,6}\s+(.+)", line)
        if fence is None and (header or marker):
            append(line_no - 1)
            current.clear()
            start = line_no
            if header:
                heading = header[1]
                page_marker = re.match(r"(?:第\s*(\d+)\s*页|Page\s+(\d+))$", heading, re.I)
                if page_marker:
                    page_number = int(page_marker[1] or page_marker[2])
            if marker:
                fence = marker[1]
        elif fence and marker and marker[1][0] == fence[0] and len(marker[1]) >= len(fence):
            current.append(line)
            append(line_no)
            current.clear()
            fence = None
            continue
        if not line.strip() and fence is None:
            append(line_no - 1)
            current.clear()
        else:
            if not current:
                start = line_no
            current.append(line)
    append(len(lines))
    return output


NOTE_FIELDS = ("title", "body_md", "tags", "folder_id", "source_type", "verification_status",
               "verified_at", "review_due_at", "verification_evidence", "source", "links", "entities",
               "kind", "summary", "archived", "environment")
VAULT_FIELDS = ("title", "body_md", "summary", "tags", "links", "folder_id")


def vault_snapshot(note):
    return digest(json.dumps([note.get(field) for field in VAULT_FIELDS], ensure_ascii=False))


def publish(db, workspace_id, payload, note=None, *, note_id=None, known_note_ids=None):
    base = dict(note or {})
    old_version = base.get("current_version_id")
    for field in NOTE_FIELDS:
        if field in payload:
            base[field] = payload[field]
    title = str(base.get("title") or "").strip()
    body = base.get("body_md") or ""
    if not title or len(title) > 240 or not isinstance(body, str) or len(body) > MAX_BODY:
        raise HTTPException(422, "需要 1–240 字标题，正文长度不得超过 200 万字符")
    folder_id = base.get("folder_id")
    if folder_id and not row(db, "folder", folder_id, workspace_id):
        hide()
    tags = base.get("tags") or []
    links = base.get("links") or []
    if not isinstance(tags, list) or not all(isinstance(item, str) for item in tags) or len(tags) > 100:
        raise HTTPException(422, "标签必须为字符串列表，最多 100 条")
    if not isinstance(links, list) or len(links) > 500:
        raise HTTPException(422, "关联笔记格式无效")
    source = base.get("source") or {}
    if not isinstance(source, dict):
        raise HTTPException(422, "来源格式无效")
    if source.get("attachment_id") and not row(db, "attachment", source["attachment_id"], workspace_id):
        hide()
    for linked in links:
        linked_id = linked.get("note_id") if isinstance(linked, dict) else linked
        if not isinstance(linked_id, str):
            hide()
        if not (linked_id in known_note_ids if known_note_ids is not None else row(db, "note", linked_id, workspace_id)):
            hide()
    if base.get("verification_status") == "verified":
        base["verified_at"] = base.get("verified_at") or now()
    updated = now()
    note_id = base.get("id") or note_id or new_id()
    version_id = new_id()
    note_record = {
        "created_at": updated, "source_type": "personal", "verification_status": "unverified",
        "archived": False, "folder_id": None, "review_due_at": None, "kind": "note", **base,
        "id": note_id, "note_id": note_id, "workspace_id": workspace_id, "title": title, "body_md": body,
        "content_hash": digest(body.strip()), "tags": list(dict.fromkeys(t.strip()[:75] for t in tags if t.strip())),
        "source": source, "links": links, "summary": base.get("summary") or re.sub(r"\s+", " ", body).strip()[:180],
        "updated_at": updated, "current_version_id": version_id, "version_id": version_id, "index_status": "pending",
    }
    version = {key: value for key, value in note_record.items() if key not in {"current_version_id", "index_status"}}
    version.update(id=version_id, note_id=note_id, version_id=version_id, created_at=updated,
                   previous_version_id=old_version, chunks=chunks(body, version_id))
    put(db, "note", note_record)
    put(db, "version", version)
    enqueue(db, workspace_id, "index", {"note_id": note_id, "version_id": version_id})
    audit(db, workspace_id, "note.updated" if note else "note.created", note_id, version_id=version_id)
    return note_record


def migrate():
    from alembic import command
    from alembic.config import Config
    config = Config(str(BUNDLE_ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(BUNDLE_ROOT / "server" / "migrations"))
    with engine.begin() as connection:
        config.attributes["connection"] = connection
        command.upgrade(config, "head")





