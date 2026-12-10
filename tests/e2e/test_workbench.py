"""Run the essential workflow against a fresh database and an independent restore."""

import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile

from fastapi.testclient import TestClient

TEMP = tempfile.TemporaryDirectory(prefix="zhixu-e2e-")
os.environ["KNOWLEDGE_DATA_DIR"] = str(Path(TEMP.name) / "origin")
os.environ["DATABASE_URL"] = "sqlite:///" + (Path(TEMP.name) / "origin" / "test.sqlite3").as_posix()
for key in ("OPENSEARCH_URL", "OPEN_SEARCH_URL", "NEO4J_URL", "OLLAMA_URL",
            "KNOWLEDGE_E5_MODEL", "KNOWLEDGE_RERANKER_MODEL", "KNOWLEDGE_POSTGRES_HOST"):
    os.environ[key] = ""

from server.main import app
from server.core import engine
from server.worker import run


def tearDownModule():
    engine.dispose()
    TEMP.cleanup()


class WorkbenchFlow(unittest.TestCase):
    def assert_status(self, response, status):
        self.assertEqual(response.status_code, status, response.text)

    def test_from_import_to_recoverable_backup(self):
        with TestClient(app) as web:
            base = "/api/v1"
            self.assert_status(web.get(base + "/notes"), 401)
            self.assert_status(web.get(base + "/health/ready"), 200)
            result = web.post(base + "/setup", json={"username": "reviewer", "password": "demo-password",
                                                    "name": "验收知识库", "demo": True})
            self.assert_status(result, 201)
            personal, project_space, other_space = result.json()["workspaces"]
            scope = personal["id"]
            self.assert_status(web.post(base + "/notes", headers={"Origin": "https://example.com"},
                                        json={"title": "Blocked", "workspace_id": scope}), 403)

            # The fixed query set exercises exact and conversational wording on the same corpus.
            fixture = Path(__file__).resolve().parents[1] / "fixtures" / "search_queries.json"
            for case in json.loads(fixture.read_text(encoding="utf-8-sig")):
                payload = {"workspace_id": scope, "query": case["query"]}
                if case["expected_title"]:
                    hits = web.post(base + "/search", json=payload).json()["items"]
                    self.assertIn(case["expected_title"], [item["title"] for item in hits[:10]], case)
                else:
                    response = web.post(base + "/answers", json=payload).json()
                    self.assertEqual(response["status"], "insufficient_evidence", response)

            # A token can only submit to its assigned project.
            tok = web.post(base + "/tokens", json={"workspace_id": project_space["id"], "name": "cli"})
            self.assert_status(tok, 201)
            token_data = tok.json()
            with TestClient(app) as client:
                headers = {"Authorization": f"Bearer {token_data['token']}"}
                self.assert_status(client.post(base + "/imports", headers=headers,
                                               json={"workspace_id": other_space["id"], "text": "其他空间", "kind": "markdown"}), 404)
                self.assert_status(client.get(base + "/notes", headers=headers), 401)
                self.assert_status(client.get(base + "/capture/connection", headers=headers), 200)

            filename = "复测.md"
            body = "# 预览验证额外样例\n\n用 preview_probe_47 确认容器中文字体是否正常。\n\n- [ ] 核对容器中字体\n"
            upload = web.post(base + "/imports", data={"workspace_id": scope},
                              files={"file": (filename, body.encode(), "text/markdown")},
                              headers={"Idempotency-Key": "replay-file"})
            self.assert_status(upload, 202)
            again = web.post(base + "/imports", data={"workspace_id": scope},
                             files={"file": (filename, body.encode(), "text/markdown")},
                             headers={"Idempotency-Key": "replay-file"})
            self.assertEqual(upload.json()["id"], again.json()["id"], again.text)
            run(once=True)
            record = web.get(base + f"/imports/{upload.json()['id']}").json()
            self.assertEqual(record["status"], "completed", record)
            draft_id = record["draft_id"]
            self.assert_status(web.patch(base + f"/drafts/{draft_id}", json={"title": "预览验证额外样例"}), 200)
            confirmed = web.post(base + f"/drafts/{draft_id}/confirm", json={},
                                 headers={"Idempotency-Key": "replay-confirm"})
            self.assert_status(confirmed, 200)
            note_id = confirmed.json()["note_id"]
            version_id = confirmed.json()["version_id"]
            self.assertEqual(web.post(base + f"/drafts/{draft_id}/confirm", json={}).json()["note_id"], note_id)
            run(once=True)
            note = web.get(base + f"/notes/{note_id}").json()
            self.assertEqual(note["index_status"], "ready", note)
            self.assert_status(web.get(base + f"/notes/{note_id}", params={"workspace_id": other_space["id"]}), 404)
            attachment_id = note["source"]["attachment_id"]
            self.assert_status(web.get(base + f"/attachments/{attachment_id}",
                                        params={"workspace_id": other_space["id"]}), 404)
            self.assertEqual(web.get(base + f"/attachments/{attachment_id}").content, body.encode())

            search = web.post(base + "/search", json={"workspace_ids": [scope], "query": "preview_probe_47"})
            self.assert_status(search, 200)
            self.assertEqual(search.json()["items"][0]["note_id"], note_id)
            answer = web.post(base + "/answers", json={"workspace_id": scope, "query": "preview_probe_47"})
            self.assert_status(answer, 200)
            self.assertEqual(answer.json()["status"], "answered", answer.text)
            ref = answer.json()["paragraphs"][0]["citations"][0]
            self.assertEqual(ref["version_id"], version_id)
            absent = web.post(base + "/answers", json={"workspace_id": scope, "query": "zz_293881_no_evidence"})
            self.assertEqual(absent.json()["status"], "insufficient_evidence", absent.text)

            update = web.patch(base + f"/notes/{note_id}", json={"base_version_id": version_id, "body_md": body + "\n复核完成。"})
            self.assert_status(update, 200)
            self.assert_status(web.patch(base + f"/notes/{note_id}", json={"base_version_id": version_id, "title": "Stale"}), 409)
            old = web.get(base + f"/notes/{note_id}/versions/{version_id}", params={"chunk_id": ref["chunk_id"]})
            self.assert_status(old, 200)
            self.assertIn("preview_probe_47", old.json()["selected_chunk"]["text"])

            project_id = project_space["project_id"]
            task_path = base + f"/projects/{project_id}/tasks"
            task_data = {"title": "核对容器中字体", "source_note_id": note_id,
                         "source_version_id": version_id, "source_item_id": "todo-1"}
            task = web.post(task_path, json=task_data)
            self.assert_status(task, 201)
            task_id = task.json()["id"]
            self.assertEqual(web.post(task_path, json=task_data).json()["id"], task_id)
            incident = web.post(base + f"/projects/{project_id}/incidents",
                                json={"title": "预览故障处理记录", "symptom": "PDF 中文预览出现方块",
                                      "error_text": "Missing glyph", "environment": "Debian 12 / Docker",
                                      "solution": "安装中文字体并复查", "verification_result": "通过中文样例", "task_id": task_id})
            self.assert_status(incident, 201)
            self.assertTrue(incident.json()["similar"])
            self.assert_status(web.patch(base + f"/tasks/{task_id}", json={"status": "done", "result": "验证通过"}), 200)
            task_draft = web.post(base + f"/tasks/{task_id}/draft", json={})
            self.assert_status(task_draft, 201)
            archived = web.post(base + f"/drafts/{task_draft.json()['id']}/confirm", json={})
            self.assert_status(archived, 200)
            self.assertEqual(web.get(base + f"/tasks/{task_id}").json()["archive_note_id"], archived.json()["note_id"])

            report = web.post(base + f"/projects/{project_id}/retrospectives", json={})
            self.assert_status(report, 201)
            self.assertTrue(report.json()["learning_route"])
            self.assert_status(web.get(base + "/graph", params={"workspace_id": scope, "mode": "overview"}), 200)
            cards = web.get(base + "/review/due", params={"workspace_id": scope}).json()["items"]
            rating = {"rating": 3}
            rate_path = base + f"/cards/{cards[0]['id']}/reviews"
            first_rating = web.post(rate_path, json=rating, headers={"Idempotency-Key": "rating-1"})
            self.assert_status(first_rating, 200)
            self.assertEqual(first_rating.json(), web.post(rate_path, json=rating, headers={"Idempotency-Key": "rating-1"}).json())

            health = web.post(base + "/health/checks", json={"workspace_id": scope})
            self.assert_status(health, 200)
            export = web.post(base + "/exports", json={})
            self.assert_status(export, 201)
            exported = web.get(base + f"/exports/{export.json()['id']}/download")
            self.assert_status(exported, 200)
            with ZipFile(io.BytesIO(exported.content)) as archive:
                self.assertIn("manifest.json", archive.namelist())
                self.assertTrue(any(name.endswith(".md") for name in archive.namelist()))
                self.assertTrue(any(name.startswith("attachments/") for name in archive.namelist()))
            package = Path(TEMP.name) / "backup.zip"
            package.write_bytes(exported.content)
            target = Path(TEMP.name) / "restore"
            result = subprocess.run(
                [sys.executable, "-X", "utf8", "-m", "unittest", "discover", "-s", "tests/e2e", "-p", "restore_instance.py"],
                env={**os.environ, "KNOWLEDGE_DATA_DIR": str(target),
                     "DATABASE_URL": "sqlite:///" + (target / "test.sqlite3").as_posix(), "ZHIXU_TEST_BACKUP": str(package)},
                capture_output=True, text=True, encoding="utf-8", timeout=60, check=False,
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()


