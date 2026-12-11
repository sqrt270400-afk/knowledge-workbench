"""Native Windows desktop launcher for 知序 · 个人知识工作台."""

from __future__ import annotations

import argparse
import io
import logging
import multiprocessing
import os
import socket
import sys
import threading
import time
import webbrowser
from pathlib import Path
from urllib.error import URLError
from urllib.request import urlopen


def _configure_windowed_stdio(log_path: Path) -> None:
    """Redirect None stdio streams in PyInstaller --windowed mode so logging/uvicorn never crash."""
    log_path.parent.mkdir(parents=True, exist_ok=True)
    if sys.stdout is None or sys.stderr is None:
        try:
            stream = open(log_path, "a", encoding="utf-8", buffering=1)
        except OSError:
            stream = io.StringIO()
        if sys.stdout is None:
            sys.stdout = stream
        if sys.stderr is None:
            sys.stderr = stream
    logging.basicConfig(
        filename=str(log_path),
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        encoding="utf-8",
    )


def _pick_port(preferred: int, host: str) -> int:
    for candidate in (preferred, 0):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                sock.bind((host, candidate))
                return int(sock.getsockname()[1])
            except OSError:
                continue
    raise RuntimeError("无法分配可用的本地服务端口。")


def _wait_ready(url: str, server_thread: threading.Thread, timeout_s: float = 20.0) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if not server_thread.is_alive():
            raise RuntimeError("工作台本地服务启动失败，请查看 .data/desktop.log。")
        try:
            with urlopen(f"{url}/api/v1/health/ready", timeout=1.0) as response:
                if response.status == 200:
                    return
        except (OSError, URLError):
            time.sleep(0.1)
    raise RuntimeError("工作台本地服务在超时时间内未就绪。")


def _run_worker(stop_event: threading.Event) -> None:
    from server.worker import claim, process

    logger = logging.getLogger("zhixu.worker")
    while not stop_event.is_set():
        try:
            job = claim()
            if job:
                process(job)
            else:
                stop_event.wait(0.25)
        except Exception:
            logger.exception("后台任务循环出现异常，将在 1 秒后继续。")
            stop_event.wait(1.0)


def _open_native_window(url: str, icon_path: Path, storage_dir: Path) -> bool:
    try:
        import webview

        storage_dir.mkdir(parents=True, exist_ok=True)
        webview.create_window(
            title="知序 · 个人知识工作台",
            url=url,
            width=1360,
            height=860,
            min_size=(1024, 680),
            resizable=True,
            background_color="#e0e5ec",
            text_select=True,
        )
        start_kwargs: dict[str, object] = {
            "gui": "edgechromium",
            "private_mode": False,
            "storage_path": str(storage_dir),
        }
        if icon_path.is_file():
            start_kwargs["icon"] = str(icon_path)
        webview.start(**start_kwargs)
        return True
    except Exception:
        logging.getLogger("zhixu.desktop").exception("原生 WebView2 窗口启动失败，将回退到系统浏览器。")
        return False


def _run_smoke_test(url: str) -> None:
    with urlopen(f"{url}/api/v1/health/ready", timeout=3.0) as health:
        if health.status != 200:
            raise RuntimeError(f"健康检查返回异常状态码: {health.status}")
    with urlopen(f"{url}/", timeout=3.0) as index:
        body = index.read().decode("utf-8", errors="ignore")
        if index.status != 200 or "<div id=\"root\">" not in body:
            raise RuntimeError("前端入口页未能正确加载。")


def main() -> int:
    parser = argparse.ArgumentParser(description="知序 · 个人知识工作台桌面端")
    parser.add_argument("--port", type=int, default=18081, help="首选本地监听端口（占用时自动切换）")
    parser.add_argument("--host", default="127.0.0.1", help="本地监听地址")
    parser.add_argument("--browser", action="store_true", help="使用默认浏览器打开而非内置桌面窗口")
    parser.add_argument("--smoke-test", action="store_true", help="启动自检后自动退出（用于打包验收）")
    args = parser.parse_args()

    # Import core early to resolve portable DATA_DIR before setting up log streams.
    from server import core as c

    _configure_windowed_stdio(c.DATA_DIR / "desktop.log")
    logger = logging.getLogger("zhixu.desktop")
    logger.info("启动知序桌面端（DATA_DIR=%s, BUNDLE_ROOT=%s）", c.DATA_DIR, c.BUNDLE_ROOT)

    import uvicorn
    from server.main import app

    c.migrate()
    port = _pick_port(args.port, args.host)
    url = f"http://{args.host}:{port}"

    stop_event = threading.Event()
    worker_thread = threading.Thread(target=_run_worker, args=(stop_event,), name="zhixu-worker", daemon=True)
    config = uvicorn.Config(app, host=args.host, port=port, access_log=False, log_config=None)
    server = uvicorn.Server(config)
    server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
    server_thread = threading.Thread(target=server.run, name="zhixu-api", daemon=True)

    worker_thread.start()
    server_thread.start()
    try:
        _wait_ready(url, server_thread)
        logger.info("本地工作台服务就绪: %s", url)

        if args.smoke_test:
            _run_smoke_test(url)
            logger.info("打包自检通过。")
            return 0

        icon_path = c.BUNDLE_ROOT / "desktop" / "zhixu.ico"
        storage_dir = c.DATA_DIR / "webview2"
        launched_native = False if args.browser else _open_native_window(url, icon_path, storage_dir)
        if not launched_native:
            webbrowser.open(url)
            # Keep local server alive until interrupted when falling back to browser mode.
            while server_thread.is_alive() and not stop_event.is_set():
                time.sleep(0.5)
        return 0
    finally:
        logger.info("正在关闭知序桌面端服务…")
        stop_event.set()
        server.should_exit = True
        worker_thread.join(timeout=4)
        server_thread.join(timeout=5)
        c.engine.dispose()
        logger.info("知序桌面端已安全退出。")


if __name__ == "__main__":
    multiprocessing.freeze_support()
    raise SystemExit(main())
