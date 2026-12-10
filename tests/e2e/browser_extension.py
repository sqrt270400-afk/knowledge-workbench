"""Verify the unpacked extension, real active-tab selection and clip submission."""

import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
from threading import Thread
import time
from urllib.parse import parse_qs, urlsplit

import httpx
from playwright.sync_api import sync_playwright
import uvicorn
from websocket import create_connection

from .browser_workbench import ROOT


FIXTURE_URL = "https://clip.example.test/sample"
SELECTION = "浏览器剪藏选区的正文"


def poll(read, predicate, *, timeout=10):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = read()
        if predicate(value):
            return value
        time.sleep(0.08)
    raise AssertionError("浏览器扩展在限定时间内未到达期望状态。")


def evaluate(socket, expression):
    socket.send(json.dumps({
        "id": 1, "method": "Runtime.evaluate",
        "params": {"expression": expression, "returnByValue": True, "awaitPromise": True},
    }))
    while True:
        response = json.loads(socket.recv())
        if response.get("id") != 1:
            continue
        reply = response["result"]
        if "exceptionDetails" in reply:
            raise RuntimeError(reply["exceptionDetails"])
        return reply["result"].get("value")


def terminate(process):
    if process.poll() is None:
        process.terminate()
        process.wait(timeout=12)


def main():
    chrome = os.getenv("CHROME_TEST_BINARY")
    if not chrome:
        chrome = str(Path(os.getenv("ProgramFiles", "C:/Program Files")) / "Google" / "Chrome" / "Application" / "chrome.exe")
    if not Path(chrome).is_file():
        raise SystemExit("此测试需要支持 Extensions.triggerAction 的 Chromium。请设置 CHROME_TEST_BINARY。")
    with tempfile.TemporaryDirectory(prefix="zhixu-extension-") as directory:
        work = Path(directory)
        profile = work / "profile"
        data = work / "data"
        os.environ.update({
            "KNOWLEDGE_DATA_DIR": str(data),
            "DATABASE_URL": "sqlite:///" + (data / "test.sqlite3").as_posix(),
            "OLLAMA_URL": "", "OPENSEARCH_URL": "", "NEO4J_URL": "", "KNOWLEDGE_E5_MODEL": "",
        })
        from server.core import engine
        from server.main import app
        from server.worker import run

        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            base = f"http://127.0.0.1:{listener.getsockname()[1]}"
            server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
            thread = Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
            thread.start()
            try:
                poll(lambda: server.started, bool)
                with httpx.Client(base_url=base + "/api/v1", trust_env=False) as api:
                    setup = api.post("/setup", json={"username": "clip-browser", "password": "test-browser-password"})
                    setup.raise_for_status()
                    token = api.post("/tokens", json={"name": "剪藏扩展验收"}).raise_for_status().json()["token"]
                    import_id = browser_clip(chrome, profile, base, token, flags)
                    run(once=True)
                    item = api.get(f"/imports/{import_id}").raise_for_status().json()
                    assert item["status"] == "completed", item
                    assert item["source"]["source_url"] == FIXTURE_URL
                    draft = api.get(f"/drafts/{item['draft_id']}").raise_for_status().json()
                    assert draft["body_md"] == SELECTION
                    assert len(api.get("/imports").raise_for_status().json()["items"]) == 1
                    print("浏览器扩展已通过选区抓取、本机令牌配对、重复提交和草稿生成检查。")
            finally:
                server.should_exit = True
                thread.join(10)
                engine.dispose()


def browser_clip(chrome, profile, base, token, flags):
    process = subprocess.Popen([
        chrome, "--headless=new", "--remote-debugging-port=0", f"--user-data-dir={profile}",
        "--enable-unsafe-extension-debugging", "--no-first-run", "about:blank",
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=flags)
    try:
        endpoint = profile / "DevToolsActivePort"
        poll(endpoint.is_file, bool)
        debug_port = endpoint.read_text().splitlines()[0]
        with sync_playwright() as playwright:
            browser = playwright.chromium.connect_over_cdp(f"http://127.0.0.1:{debug_port}")
            try:
                cdp = browser.new_browser_cdp_session()
                ext = cdp.send("Extensions.loadUnpacked", {"path": str(ROOT / "extension")})["id"]
                page = browser.contexts[0].pages[0]
                page.route(FIXTURE_URL, lambda route: route.fulfill(
                    content_type="text/html; charset=utf-8",
                    body=f'<title>剪藏测试页</title><article><p id="chosen">{SELECTION}</p><p>正文之外的片段</p></article>',
                ))
                page.goto(FIXTURE_URL)
                page.evaluate("window.getSelection().selectAllChildren(document.getElementById('chosen'))")
                tabs = cdp.send("Target.getTargets", {"filter": [{"type": "tab", "exclude": False}, {"exclude": True}]})
                tab = next(item for item in tabs["targetInfos"] if item["url"] == FIXTURE_URL)
                cdp.send("Extensions.triggerAction", {"id": ext, "targetId": tab["targetId"]})
                popup_url = f"chrome-extension://{ext}/popup.html"
                target = poll(
                    lambda: next((target for target in cdp.send("Target.getTargets")["targetInfos"]
                                  if target.get("url") == popup_url), None), bool,
                )
                socket = create_connection(f"ws://127.0.0.1:{debug_port}/devtools/page/{target['targetId']}",
                                           timeout=10, suppress_origin=True)
                try:
                    return exercise_popup(socket, base, token)
                finally:
                    socket.close()
            finally:
                browser.close()
    finally:
        terminate(process)


def exercise_popup(socket, base, token):
    poll(lambda: evaluate(socket, "document.querySelector('#content')?.value"), lambda text: text == SELECTION)
    assert evaluate(socket, "document.querySelector('#title').value") == "剪藏测试页"
    assert evaluate(socket, "document.querySelector('#source').value") == FIXTURE_URL
    evaluate(socket, f"""
        document.querySelector('#server').value = {json.dumps(base)};
        document.querySelector('#token').value = {json.dumps(token)};
        document.querySelector('#connect').requestSubmit();
    """)
    poll(lambda: evaluate(socket, "document.querySelector('#submit').disabled"), lambda disabled: disabled is False)
    for _ in range(2):
        evaluate(socket, "document.querySelector('#clip').requestSubmit()")
        poll(lambda: evaluate(socket, "document.querySelector('#status').textContent"),
             lambda text: "已加入待沉淀队列" in text)
    href = evaluate(socket, "document.querySelector('#open-import').href")
    return parse_qs(urlsplit(href).query)["record"][0]


if __name__ == "__main__":
    main()
