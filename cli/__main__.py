"""Capture local files and stdin, or watch an explicitly selected directory."""

import argparse
import hashlib
import json
import os
import sys
import tempfile
import time
import uuid
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


MAX_BYTES = 20 * 1024 * 1024
KINDS = ("markdown", "rich_text", "code", "log", "conversation", "web")
EXTENSIONS = {
    ".pdf", ".doc", ".docx", ".png", ".jpg", ".jpeg", ".tif", ".tiff", ".webp", ".bmp",
    ".txt", ".md", ".markdown", ".html", ".htm", ".log", ".out", ".c", ".cpp", ".cs",
    ".css", ".go", ".h", ".hpp", ".java", ".js", ".json", ".jsx", ".kt", ".lua", ".ps1",
    ".py", ".rb", ".rs", ".sh", ".sql", ".swift", ".toml", ".ts", ".tsx", ".xml", ".yaml", ".yml",
}


class ClientError(RuntimeError):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Client:
    def __init__(self, base: str, token: str):
        try:
            url = urlsplit(base.strip())
            _ = url.port
        except ValueError as exc:
            raise ClientError("服务地址格式不正确。") from exc
        if (url.scheme not in {"http", "https"} or url.hostname not in {"127.0.0.1", "localhost", "::1"}
                or url.username or url.password or url.path.rstrip("/") not in {"", "/api/v1"} or url.query or url.fragment):
            raise ClientError("服务地址应为本机 HTTP(S) 入口，例如 http://127.0.0.1:8080。")
        if not token.strip():
            raise ClientError("请先在工作台设置生成采集令牌，并设置 KNOWLEDGE_CAPTURE_TOKEN。")
        self.base = f"{url.scheme}://{url.netloc}/api/v1"
        self.token = token.strip()
        self.opener = build_opener(ProxyHandler({}), NoRedirect())

    def request(self, path: str, *, data=None, content_type=None, key=None) -> dict:
        headers = {"Authorization": f"Bearer {self.token}", "Accept": "application/json"}
        if content_type:
            headers["Content-Type"] = content_type
        if key:
            headers["Idempotency-Key"] = key
        try:
            with self.opener.open(Request(self.base + path, data=data, headers=headers), timeout=30) as response:
                return json.load(response)
        except HTTPError as exc:
            try:
                detail = json.loads(exc.read(65536)).get("detail")
            except (ValueError, AttributeError):
                detail = None
            raise ClientError(f"HTTP {exc.code} · {detail or '采集请求失败，请检查本机服务。'}") from exc
        except (URLError, OSError, ValueError) as exc:
            raise ClientError("无法连接本机工作台，请确认服务正在运行。") from exc

    def import_bytes(self, values: dict, data: bytes, *, filename: str = "", key=None) -> dict:
        if not data or len(data) > MAX_BYTES:
            raise ClientError("资料为空或超过 20 MiB。")
        if not filename:
            try:
                text = data.decode("utf-8-sig")
            except UnicodeDecodeError as exc:
                raise ClientError("标准输入须为 UTF-8 文本。") from exc
            payload = values | {"text": text, "kind": values.get("kind") or "markdown"}
            packed = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            return self.request("/imports", data=packed, content_type="application/json", key=key)
        boundary = uuid.uuid4().hex
        parts = []
        filename = "".join(char for char in filename if char.isprintable() and char not in {'"', "\\"})
        for field, value in values.items():
            if value:
                parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{field}"\r\n\r\n{value}\r\n'.encode("utf-8"))
        parts += [
            f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode("utf-8"),
            data, f"\r\n--{boundary}--\r\n".encode("ascii"),
        ]
        return self.request("/imports", data=b"".join(parts), content_type=f"multipart/form-data; boundary={boundary}", key=key)


def output(value: dict) -> None:
    print(json.dumps(value, ensure_ascii=False), flush=True)


def read_file(path: Path) -> bytes:
    with path.open("rb") as stream:
        return stream.read(MAX_BYTES + 1)


def fields(args, title: str | None = None) -> dict:
    return {
        key: value for key, value in {
            "workspace_id": args.workspace, "folder_id": args.folder,
            "title": title or args.title, "kind": args.kind, "language": args.language,
            "environment": args.environment, "source_url": getattr(args, "source_url", None),
        }.items() if value
    }


def watch_files(root: Path):
    for folder, directories, filenames in os.walk(root, followlinks=False):
        current = Path(folder)
        directories[:] = [
            name for name in directories
            if not (current / name).is_symlink() and not getattr(os.path, "isjunction", lambda _: False)(current / name)
        ]
        for name in filenames:
            path = current / name
            if path.suffix.casefold() in EXTENSIONS and not path.is_symlink() and path.is_file():
                yield path


def load_state(path: Path) -> dict:
    try:
        with path.open(encoding="utf-8") as file:
            value = json.load(file)
            if isinstance(value, dict):
                return value
    except (OSError, ValueError):
        pass
    return {}


def store_state(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8", delete=False) as file:
        temporary = Path(file.name)
        json.dump(state, file, ensure_ascii=False, indent=2)
    try:
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def signature(path: Path) -> tuple[int, int]:
    stat = path.stat()
    return stat.st_size, stat.st_mtime_ns


def watch(args, client: Client) -> int:
    root = Path(args.directory).resolve(strict=True)
    if not root.is_dir():
        raise ClientError("监听目标须为目录。")
    connection = client.request("/capture/connection")
    scope = connection["workspace"]["id"]
    if args.workspace and args.workspace != scope:
        raise ClientError("监听目标与令牌空间不一致。")
    scope_key = hashlib.sha256(f"{root}|{client.base}|{scope}|{args.folder or ''}".encode()).hexdigest()[:20]
    state_path = Path(args.state).resolve() if args.state else Path.home() / ".knowledge-capture" / f"{scope_key}.json"
    state = load_state(state_path)
    observations = {}
    checked = {}
    failed = {}
    if not args.once:
        output({"status": "watching", "directory": str(root), "workspace": connection["workspace"]["name"]})
    cycles = 0
    had_error = False
    while True:
        present = set()
        for path in watch_files(root):
            relative = path.relative_to(root).as_posix()
            present.add(relative)
            try:
                if path.resolve() == state_path or not path.resolve().is_relative_to(root):
                    continue
                stamp = signature(path)
                previous = observations.get(relative)
                if not previous or previous[0] != stamp:
                    observations[relative] = (stamp, time.monotonic())
                    continue
                if time.monotonic() - previous[1] < args.settle:
                    continue
                retry = failed.get(relative)
                if retry and retry[0] == stamp and time.monotonic() < retry[1]:
                    continue
                if checked.get(relative) == stamp:
                    continue
                data = read_file(path)
                if signature(path) != stamp:
                    observations.pop(relative, None)
                    continue
                sha256 = hashlib.sha256(data).hexdigest()
                if isinstance(state.get(relative), dict) and state[relative].get("sha256") == sha256:
                    state[relative]["stamp"] = list(stamp)
                    store_state(state_path, state)
                    checked[relative] = stamp
                    continue
                payload = fields(args, title=path.stem)
                key_data = json.dumps([scope_key, relative, sha256, payload], ensure_ascii=False, sort_keys=True)
                key = "watch-" + hashlib.sha256(key_data.encode("utf-8")).hexdigest()
                result = client.import_bytes(payload, data, filename=path.name, key=key)
                state[relative] = {"stamp": list(stamp), "sha256": sha256, "import_id": result["import_id"]}
                store_state(state_path, state)
                checked[relative] = stamp
                failed.pop(relative, None)
                output({"file": relative, **result})
            except (ClientError, OSError) as exc:
                had_error = True
                failed[relative] = (observations.get(relative, (None, 0))[0], time.monotonic() + 15)
                print(f"{relative} · {exc}", file=sys.stderr, flush=True)
        observations = {key: value for key, value in observations.items() if key in present}
        checked = {key: value for key, value in checked.items() if key in present}
        failed = {key: value for key, value in failed.items() if key in present}
        cycles += 1
        if args.once and cycles >= 2:
            return int(had_error)
        time.sleep(args.settle + 0.02 if args.once else args.interval)


def wait_for_import(client: Client, import_id: str, seconds: float) -> int:
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        record = client.request(f"/imports/{import_id}")
        if record["status"] in {"completed", "failed"}:
            output({name: record.get(name) for name in ("id", "status", "draft_id", "error")})
            return int(record["status"] == "failed")
        time.sleep(1)
    print("解析仍在进行，可使用 status 查询。", file=sys.stderr)
    return 2


def arguments():
    parser = argparse.ArgumentParser(description="个人知识工作台采集工具")
    parser.add_argument("--url", default=os.environ.get("KNOWLEDGE_CAPTURE_URL", "http://127.0.0.1:8080"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("connection", help="查看令牌绑定的空间与目录")
    status = commands.add_parser("status", help="查询采集进度")
    status.add_argument("id")
    submit = commands.add_parser("import", help="导入文件，使用 - 从标准输入导入")
    submit.add_argument("file")
    submit.add_argument("--source-url")
    submit.add_argument("--idempotency-key")
    submit.add_argument("--wait", type=float, default=0, metavar="SECONDS")
    listener = commands.add_parser("watch", help="监听指定目录并导入稳定写入的文件")
    listener.add_argument("directory")
    listener.add_argument("--state")
    listener.add_argument("--settle", type=float, default=2)
    listener.add_argument("--interval", type=float, default=2)
    listener.add_argument("--once", action="store_true")
    for command in (submit, listener):
        command.add_argument("--workspace")
        command.add_argument("--folder")
        command.add_argument("--title")
        command.add_argument("--kind", choices=KINDS)
        command.add_argument("--language")
        command.add_argument("--environment")
    return parser.parse_args()


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    args = arguments()
    try:
        client = Client(args.url, os.environ.get("KNOWLEDGE_CAPTURE_TOKEN", ""))
        if args.command == "connection":
            output(client.request("/capture/connection"))
        elif args.command == "status":
            if not args.id.isalnum():
                raise ClientError("采集记录标识无效。")
            output(client.request(f"/imports/{args.id}"))
        elif args.command == "watch":
            if args.settle <= 0 or args.interval <= 0:
                raise ClientError("稳定检测时间和扫描间隔须大于零。")
            return watch(args, client)
        else:
            filename = "" if args.file == "-" else Path(args.file).name
            data = sys.stdin.buffer.read(MAX_BYTES + 1) if args.file == "-" else read_file(Path(args.file))
            result = client.import_bytes(fields(args), data, filename=filename, key=args.idempotency_key)
            output(result)
            if args.wait > 0:
                return wait_for_import(client, result["import_id"], args.wait)
        return 0
    except (ClientError, OSError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
