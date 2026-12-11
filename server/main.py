"""Local API and optional same-origin static frontend."""

from contextlib import asynccontextmanager
import os
from time import perf_counter

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from sqlalchemy import text
from starlette.middleware.gzip import GZipMiddleware
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.staticfiles import StaticFiles

from . import backup, capture, capture_chat, core as c, knowledge, workbench
from .import_parsers import executable


@asynccontextmanager
async def startup(app):
    if c.engine.dialect.name == "sqlite" or os.getenv("KNOWLEDGE_AUTO_MIGRATE") == "1":
        c.migrate()
    yield


app = FastAPI(title="知序 · 个人知识工作台", version="1.0.0", lifespan=startup,
              docs_url="/api/docs", openapi_url="/api/openapi.json", redoc_url=None)
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"^(chrome|moz)-extension://[a-zA-Z0-9-]+$",
    allow_methods=["GET", "POST"],
    allow_headers=["Authorization", "Content-Type", "Idempotency-Key"],
)
app.add_middleware(
    TrustedHostMiddleware,
    allowed_hosts=[host.strip() for host in os.getenv("KNOWLEDGE_ALLOWED_HOSTS", "*").split(",") if host.strip()] or ["*"],
    www_redirect=False,
)
app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=3)

for router in (workbench.router, capture.router, capture_chat.router, knowledge.router, backup.router):
    app.include_router(router, prefix="/api/v1")


@app.exception_handler(RequestValidationError)
async def validation_error(_request, exc):
    fields = [{"loc": item["loc"], "msg": item["msg"], "type": item["type"]} for item in exc.errors()]
    return JSONResponse({"detail": fields}, status_code=422)


@app.middleware("http")
async def request_context(request: Request, call_next):
    request_id = c.new_id()
    began = perf_counter()
    response = await call_next(request)
    response.headers["X-Request-ID"] = request_id
    response.headers["Server-Timing"] = f"app;dur={(perf_counter() - began) * 1000:.1f}"
    if request.url.path.startswith("/api/v1/"):
        response.headers.setdefault("Cache-Control", "no-store")
    return response


def remote_status(url, path="", check=None):
    if not url:
        return "disabled"
    try:
        with httpx.Client(timeout=1.5, trust_env=False) as client:
            response = client.get(url.rstrip("/") + path)
            response.raise_for_status()
            return "ready" if not check or check(response) else "unavailable"
    except (httpx.HTTPError, ValueError):
        return "unavailable"


@app.get("/api/v1/health/ready")
def readiness():
    try:
        with c.engine.connect() as connection:
            connection.execute(text("SELECT 1 FROM knowledge_records LIMIT 1"))
        database = "ready"
    except Exception:
        database = "unavailable"
    try:
        target = c.DATA_DIR / "attachments"
        target.mkdir(parents=True, exist_ok=True)
        probe = target / f".ready-{c.new_id()}"
        probe.touch(exist_ok=False)
        probe.unlink()
        attachments = "ready"
    except OSError:
        attachments = "unavailable"
    model = os.getenv("OLLAMA_MODEL", "qwen3:4b")
    services = {
        "database": database,
        "attachments": attachments,
        "parser": "ready",
        "ocr": "ready" if executable("TESSERACT_CMD", "tesseract") else "unavailable",
        "search": remote_status(os.getenv("OPENSEARCH_URL") or os.getenv("OPEN_SEARCH_URL")),
        "graph": remote_status(os.getenv("NEO4J_URL")),
        "vectors": "configured" if os.getenv("KNOWLEDGE_E5_MODEL") else "disabled",
        "model": remote_status(os.getenv("OLLAMA_URL"), "/api/tags",
                               lambda result: any(item["name"] == model for item in result.json().get("models", []))),
    }
    ready = database == attachments == "ready"
    return JSONResponse({"ok": ready, "status": "ready" if ready else "unavailable", "services": services,
                         "storage": c.engine.dialect.name, "model": model},
                        status_code=200 if ready else 503)


@app.get("/api/v1/models")
def models(user: c.User):
    from . import integrations
    return {
        "providers": [{"id": "ollama", "model": os.getenv("OLLAMA_MODEL", "qwen3:4b"),
                       "status": remote_status(os.getenv("OLLAMA_URL"), "/api/tags")},
                      {"id": "deepseek", "model": os.getenv("DEEPSEEK_MODEL", "deepseek-chat"),
                       "status": "configured" if os.getenv("DEEPSEEK_API_KEY") else "disabled"}],
        "example": integrations.redact("联系 sample@example.com，密码 password=example1234，令牌 Bearer test_token_1234567890"),
    }


dist = c.BUNDLE_ROOT / "web" / "dist"
if (dist / "assets").is_dir():
    app.mount("/assets", StaticFiles(directory=dist / "assets"), name="web-assets")


@app.get("/{path:path}", include_in_schema=False)
def frontend(path: str):
    if path == "api" or path.startswith("api/") or path.startswith("assets/"):
        raise HTTPException(404, "无法打开此条目")
    candidate = (dist / path).resolve()
    if path and candidate.is_relative_to(dist.resolve()) and candidate.is_file():
        return FileResponse(candidate)
    index = dist / "index.html"
    if index.is_file():
        return FileResponse(index, headers={"Cache-Control": "no-cache"})
    raise HTTPException(503, "前端尚未构建，请在 web 目录执行 npm ci 和 npm run build")


