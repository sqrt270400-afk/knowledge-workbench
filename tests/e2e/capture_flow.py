"""Verify capture formats, retries, connection scope and conversation streaming."""

import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
from threading import Thread
import time
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient
import uvicorn


ROOT = Path(__file__).resolve().parents[1] / "fixtures"
BASE = "/api/v1"
TEMP = tempfile.TemporaryDirectory(prefix="zhixu-capture-")
os.environ.update(
    KNOWLEDGE_DATA_DIR=TEMP.name,
    DATABASE_URL="sqlite:///" + (Path(TEMP.name) / "capture.sqlite3").as_posix(),
    OLLAMA_URL="",
    OLLAMA_HOST="",
    KNOWLEDGE_E5_MODEL="",
)

from server.core import engine
from server.import_parsers import executable
from server.main import app
from server.worker import run


def tearDownModule():
    engine.dispose()
    TEMP.cleanup()


class CaptureFlow(unittest.TestCase):
    def result(self, response, expected=200):
        self.assertEqual(response.status_code, expected, response.text)
        return response.json()

    def test_capture(self):
        with TestClient(app) as workbench:
            setup = self.result(workbench.post(BASE + "/setup", json={"username": "capture", "password": "capture-test-pass"}), 201)
            workspace_id = setup["workspaces"][0]["id"]
            token = self.result(workbench.post(BASE + "/tokens", json={"name": "clip"}), 201)
            bearer = {"Authorization": f"Bearer {token['token']}"}

            expected = {
                "import_note.md": "## 解决与验证",
                "import_rich.html": "# 报表字体检查",
                "import_word.docx": "| 字体嵌入 | 通过 |",
                "import_text.pdf": "embedded CJK font",
                "import_terminal.log": "no Chinese fonts available",
                "import_sample.py": "```python",
            }
            if executable("TESSERACT_CMD", "tesseract"):
                expected.update({"import_image.png": "report preview", "import_scan.pdf": "report preview"})
            if (ROOT / "import_word.doc").exists() and executable("SOFFICE_CMD", "soffice", "libreoffice"):
                expected["import_word.doc"] = "中文预览验证"
            imports = {}
            for name in expected:
                body = (ROOT / name).read_bytes()
                upload = self.result(workbench.post(BASE + "/imports", files={"file": (name, body)}, data={"workspace_id": workspace_id}), 202)
                imports[name] = upload["import_id"]
            broken = self.result(workbench.post(BASE + "/imports", files={"file": ("broken.docx", b"invalid")}), 202)
            with TestClient(app) as clipper:
                clip = self.result(clipper.post(BASE + "/imports", headers=bearer, json={
                    "kind": "web", "title": "剪藏样例", "text": "本机剪藏正文", "source_url": "https://example.com/note",
                }), 202)
                self.result(clipper.get(f"{BASE}/imports/{next(iter(imports.values()))}", headers=bearer), 404)
                listed = self.result(clipper.get(BASE + "/imports", headers=bearer))
                self.assertEqual([item["id"] for item in listed["items"]], [clip["id"]])

                fields = {"source_session_id": "chat_capture", "turn_id": "turn_1"}
                events = [
                    ("assistant", "a", 2, "final", ""),
                    ("user", "u", 1, "final", ""),
                    ("assistant", "a", 1, "delta", "本机字体。"),
                    ("user", "u", 0, "delta", "为什么报告标题显示方框？"),
                    ("assistant", "a", 0, "delta", "先检查"),
                ]
                for index, (role, message_id, seq, kind, text) in enumerate(events):
                    payload = fields | {"role": role, "message_id": message_id, "seq": seq, "kind": kind, "text": text}
                    event = self.result(clipper.post(BASE + "/conversations/events", headers=bearer, json=payload), 202)
                    self.assertEqual(event["complete"], index == len(events) - 1)
                replay = self.result(clipper.post(BASE + "/conversations/events", headers=bearer, json=payload), 202)
                self.assertEqual(replay["import_id"], event["import_id"])
                self.result(clipper.post(BASE + "/conversations/events", headers=bearer, json=payload | {"text": "重复分片已改变"}), 409)

            run(once=True)
            for filename, import_id in imports.items():
                with self.subTest(filename=filename):
                    record = self.result(workbench.get(f"{BASE}/imports/{import_id}"))
                    self.assertEqual(record["status"], "completed", record)
                    draft = self.result(workbench.get(f"{BASE}/drafts/{record['draft_id']}"))
                    self.assertIn(expected[filename], draft["body_md"])
                    self.assertTrue(draft["source"]["anchors"])
                    if filename in {"import_image.png", "import_scan.pdf"}:
                        self.assertTrue(any(anchor.get("regions") for anchor in draft["source"]["anchors"]))
                    attachment = workbench.get(f"{BASE}/attachments/{draft['source']['attachment_id']}")
                    self.assertEqual(attachment.content, (ROOT / filename).read_bytes())

            broken_id = broken["import_id"]
            bad_source = self.result(workbench.get(f"{BASE}/imports/{broken_id}"))
            self.assertEqual(bad_source["status"], "failed")
            self.assertIn("Word", bad_source["error"])
            self.assertEqual(workbench.get(f"{BASE}/attachments/{bad_source['source']['attachment_id']}").content, b"invalid")
            retry = self.result(workbench.post(f"{BASE}/imports/{broken_id}/retry"), 202)
            self.assertNotEqual(retry["job_id"], broken["job_id"])
            run(once=True)
            self.assertEqual(self.result(workbench.get(f"{BASE}/imports/{broken_id}"))["status"], "failed")
            captured = self.result(workbench.get(f"{BASE}/imports/{event['import_id']}"))
            draft = self.result(workbench.get(f"{BASE}/drafts/{captured['draft_id']}"))
            self.assertIn("先检查本机字体。", draft["body_md"])
            self.assertEqual(draft["source"]["message_ids"], ["u", "a"])

            chat = self.result(workbench.post(BASE + "/conversations", json={}), 201)
            path = f"{BASE}/conversations/{chat['id']}"
            preview = self.result(workbench.post(BASE + "/conversations/preview", json={
                "text": "联系 demo@example.com password=secret-pass", "conversation_id": chat["id"],
            }))
            self.assertNotIn("demo@example.com", preview["text"])
            self.assertNotIn("secret-pass", preview["text"])
            self.result(workbench.post(path + "/chat", json={"provider": "deepseek", "text": "云端请求", "allow_cloud": True}), 403)

            async def simulated_stream(*args, **kwargs):
                yield "检查"
                yield "字体。"

            with patch("server.capture_chat.model_stream", simulated_stream):
                stream = workbench.post(path + "/chat", json={"text": "如何解决中文 PDF 方框？", "capture": True})
            self.assertEqual(stream.status_code, 200, stream.text)
            messages = [json.loads(line) for line in stream.text.splitlines()]
            self.assertEqual([event["kind"] for event in messages], ["delta", "delta", "done"])
            self.assertEqual(messages[-1]["conversation"]["messages"][-1]["text"], "检查字体。")
            run(once=True)
            latest = self.result(workbench.get(path))
            self.assertTrue(latest["messages"][-1]["draft_id"])
            self.assertTrue(messages[-1]["import_id"])
            self.cli_roundtrip(token["token"])

    def cli_roundtrip(self, token: str):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
            config = uvicorn.Config(app, log_level="error", lifespan="off")
            server = uvicorn.Server(config)
            thread = Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
            thread.start()
            try:
                deadline = time.monotonic() + 10
                while not server.started and time.monotonic() < deadline:
                    time.sleep(0.03)
                self.assertTrue(server.started)
                with tempfile.TemporaryDirectory(prefix="zhixu-watch-") as directory:
                    target = Path(directory) / "checked.md"
                    target.write_text("# 已复核目录监听", encoding="utf-8")
                    env = os.environ | {"KNOWLEDGE_CAPTURE_TOKEN": token, "KNOWLEDGE_CAPTURE_URL": f"http://127.0.0.1:{port}"}
                    executable = [sys.executable, "-m", "cli"]
                    watch = ["watch", directory, "--state", str(Path(directory) / "state.json"), "--once", "--settle", "0.05"]
                    first = subprocess.run(executable + watch, env=env, encoding="utf-8", capture_output=True, timeout=15)
                    self.assertEqual(first.returncode, 0, first.stderr)
                    self.assertEqual(json.loads(first.stdout)["file"], target.name)
                    repeated = subprocess.run(executable + watch, env=env, encoding="utf-8", capture_output=True, timeout=15)
                    self.assertEqual(repeated.returncode, 0, repeated.stderr)
                    self.assertEqual(repeated.stdout, "")
                    from_stdin = subprocess.run(
                        executable + ["import", "-", "--kind", "log", "--environment", "PowerShell"],
                        input="Status: Completed".encode(), env=env, capture_output=True, timeout=15,
                    )
                    self.assertEqual(from_stdin.returncode, 0, from_stdin.stderr)
                    self.assertIn("import_id", json.loads(from_stdin.stdout))
            finally:
                server.should_exit = True
                thread.join(10)


if __name__ == "__main__":
    unittest.main()
