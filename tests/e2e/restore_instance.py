"""Reopen a workbench export in an independent empty database."""

import os
from pathlib import Path
import unittest

from fastapi.testclient import TestClient

from server.main import app
from server.worker import run


@unittest.skipUnless(os.getenv("ZHIXU_TEST_BACKUP"), "run from test_workbench")
class RestoreFlow(unittest.TestCase):
    def test_new_database_restore(self):
        with TestClient(app) as web:
            root = "/api/v1"
            setup = web.post(root + "/setup", json={"username": "restorer", "password": "restore-password"})
            self.assertEqual(setup.status_code, 201, setup.text)
            self.assertEqual(web.get(root + "/notes").json()["items"], [])
            package = Path(os.environ["ZHIXU_TEST_BACKUP"]).read_bytes()
            corrupted = web.post(root + "/restores", files={"file": ("tampered.zip", package[:-10])})
            self.assertEqual(corrupted.status_code, 422, corrupted.text)
            self.assertEqual(web.get(root + "/notes").json()["items"], [])
            preview = web.post(root + "/restores", files={"file": ("workbench.zip", package)})
            self.assertEqual(preview.status_code, 202, preview.text)
            self.assertGreater(preview.json()["counts"]["note"], 1)
            path = root + f"/restores/{preview.json()['id']}/confirm"
            final = web.post(path)
            self.assertEqual(final.status_code, 200, final.text)
            self.assertEqual(final.json(), web.post(path).json())
            run(once=True)
            notes = web.get(root + "/notes").json()["items"]
            note = next(item for item in notes if item["title"] == "预览验证额外样例")
            self.assertEqual(note["index_status"], "ready")
            original = web.get(root + f"/attachments/{note['source']['attachment_id']}")
            self.assertEqual(original.status_code, 200)
            self.assertIn(b"preview_probe_47", original.content)
            self.assertTrue(web.get(root + "/cards").json()["items"])
            self.assertEqual(len(web.get(root + "/workspaces").json()["items"]), 3)
