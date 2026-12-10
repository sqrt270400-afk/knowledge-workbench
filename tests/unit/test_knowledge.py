"""Focused tests for evidence validation, review timing and health privacy."""

import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from fastapi import HTTPException, Request
from sqlalchemy import create_engine
from sqlalchemy.orm import Session


class KnowledgeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from server import backup, core, integrations, knowledge
        cls.backup, cls.core, cls.integrations, cls.knowledge = backup, core, integrations, knowledge
        cls.engine = create_engine("sqlite+pysqlite:///:memory:")
        core.Base.metadata.create_all(cls.engine)

    @classmethod
    def tearDownClass(cls):
        cls.engine.dispose()

    def setUp(self):
        self.db = Session(self.engine)
        self.addCleanup(self.db.close)
        self.core.put(self.db, "workspace", {
            "id": "space-a", "owner_id": "user-a", "kind": "personal",
            "name": "个人知识库", "created_at": self.core.now(),
        })
        self.core.put(self.db, "workspace", {
            "id": "space-b", "owner_id": "user-b", "kind": "personal",
            "name": "独立知识库", "created_at": self.core.now(),
        })

    def test_removing_scope_removes_history_paragraph_and_evidence(self):
        note = self.core.publish(self.db, "space-b", {"title": "授权范围", "body_md": "仅允许查看当前空间。"})
        version = self.core.row(self.db, "version", note["current_version_id"])
        chunk = version["chunks"][0]
        workspace = self.core.row(self.db, "workspace", "space-b")
        quote = self.knowledge.citation_item(note, version, chunk, workspace)
        item = {
            "id": "persisted-answer", "status": "answered", "paragraphs": [{"text": quote["text"], "citations": [quote]}],
            "sources": [quote], "workspace_id": "space-a",
        }
        returned = self.knowledge.visible_history_answer(self.db, {"id": "user-a"}, item)
        self.assertEqual(returned["status"], "insufficient_evidence")
        self.assertEqual(returned["paragraphs"], [])
        self.assertEqual(returned["sources"], [])

    def test_old_citation_keeps_its_anchor_after_publication(self):
        note = self.core.publish(self.db, "space-a", {"title": "记录", "body_md": "旧版内容"})
        workspace = self.core.row(self.db, "workspace", "space-a")
        version = self.core.row(self.db, "version", note["current_version_id"])
        quote = self.knowledge.citation_item(note, version, version["chunks"][0], workspace)
        self.core.publish(self.db, "space-a", {"body_md": "修订内容"}, note)
        self.assertFalse(self.knowledge.citation_available(self.db, quote, current=True))
        self.assertTrue(self.knowledge.citation_available(self.db, quote))
        self.assertFalse(self.knowledge.citation_available(self.db, {**quote, "chunk_id": "unknown"}))

    def test_unknown_model_references_cannot_be_published(self):
        evidence = [{"title": "记录", "text": "本机服务监听回环地址。"}]
        model_response = '{"paragraphs":[{"text":"已验证的段落","ids":[1]}, {"text":"错误段落","ids":[2]}]}'
        with patch.object(self.integrations, "generate_local", return_value=model_response):
            output = self.knowledge.generated_paragraphs(self.knowledge.SearchBody(query="监听地址"), evidence)
        self.assertEqual(output, [{"text": "已验证的段落", "citations": evidence}])

    def test_troubleshooting_can_cite_incident_without_note_id(self):
        workspace = self.core.row(self.db, "workspace", "space-a")
        self.core.put(self.db, "workspace", {**workspace, "project_id": "project-a", "kind": "project"})
        incident = self.core.add(self.db, "incident", "space-a", title="TLS 证书过期", error_text="ERR_CERT_DATE_INVALID",
                                 solution="更新证书", verification_result="安全握手恢复。")
        payload = self.knowledge.SearchBody(workspace_id="space-a", mode="troubleshooting", query="ERR_CERT_DATE_INVALID")
        with patch.object(self.integrations, "generate_local", return_value=None):
            answer = self.knowledge.calculate_answer(payload, self.db, {"id": "user-a"})
        self.assertEqual(answer["status"], "answered")
        self.assertEqual(answer["sources"][0]["incident_id"], incident["id"])
        self.assertEqual(answer["sources"][0]["href"], f"/projects/project-a/incidents/{incident['id']}")

    def test_scheduler_uses_all_four_grades_and_preserves_utc(self):
        current = datetime(2026, 12, 3, 10, 5, tzinfo=timezone.utc)
        state = self.knowledge.Card(card_id=888).to_dict()
        due_times = []
        for rating in self.knowledge.Rating:
            card = self.knowledge.Card.from_dict(state)
            updated, event = self.knowledge.REVIEW_SCHEDULER.review_card(card, rating, current)
            self.assertEqual(event.rating, rating)
            self.assertEqual(updated.due.tzinfo, timezone.utc)
            self.assertGreater(updated.due, current)
            due_times.append(updated.due)
        self.assertEqual(sorted(set(due_times)), due_times)

    def test_due_review_uses_account_timezone_with_optional_override(self):
        account = {"id": "user-a", "settings": {"timezone": "America/Los_Angeles"}}
        queue = self.knowledge.due_review(self.db, account, "space-a")
        self.assertEqual(queue["timezone"], "America/Los_Angeles")
        overridden = self.knowledge.due_review(self.db, account, "space-a", timezone_name="UTC")
        self.assertEqual(overridden["timezone"], "UTC")

    def test_periodic_health_scan_queues_once_and_disables_public_links(self):
        workspace = self.core.row(self.db, "workspace", "space-a")
        previous = datetime.now(timezone.utc) - timedelta(days=2)
        self.core.put(self.db, "workspace", {**workspace, "created_at": previous.isoformat()})
        self.knowledge.schedule_health_checks(self.db)
        self.knowledge.schedule_health_checks(self.db)
        health_jobs = [job for job in self.core.rows(self.db, "job", "space-a") if job["job_type"] == "health"]
        self.assertEqual(len(health_jobs), 1)
        result = self.knowledge.health_check_job(self.db, health_jobs[0])
        report = self.core.row(self.db, "health_report", result["report_id"], "space-a")
        self.assertEqual(report["scope"], "internal")
        self.assertTrue(report["automatic"])

    def test_link_probe_stops_before_connecting_to_a_private_address(self):
        resolved = [(2, 1, 6, "", ("127.0.0.1", 443))]
        with patch.object(self.knowledge.socket, "getaddrinfo", return_value=resolved):
            with patch.object(self.knowledge.socket, "create_connection") as connect:
                status, _ = self.knowledge.public_head("https://test.invalid/")
        self.assertEqual(status, "link_pending")
        connect.assert_not_called()

    def test_public_link_capture_requires_account_opt_in(self):
        request = Request({"type": "http", "headers": []})
        self.core.publish(self.db, "space-a", {"title": "资料出处", "body_md": "https://test.invalid/"})
        payload = self.knowledge.HealthCheck(workspace_id="space-a", check_links=True)
        with patch.object(self.knowledge, "probe_link", return_value=(None, "")) as probe:
            with self.assertRaises(HTTPException) as error:
                self.knowledge.health_check(payload, self.db, {"id": "user-a"}, request)
            self.assertEqual(error.exception.status_code, 403)
            probe.assert_not_called()
            account = {"id": "user-a", "settings": {"link_checks": True}}
            report = self.knowledge.health_check(payload, self.db, account, request)
            self.assertEqual(report["scope"], "internal_and_public_links")
            self.assertEqual(report["external_links_checked"], 1)
            probe.assert_called_once_with("https://test.invalid/")

    def test_redaction_removes_fixture_credentials_and_contact_details(self):
        fixture = "api_key: \"test-secret-value\"\n邮箱 demo@example.com\n手机号 13800138000"
        redacted = self.integrations.redact(fixture)
        for value in ("test-secret-value", "demo@example.com", "13800138000"):
            self.assertNotIn(value, redacted)
        self.assertEqual(redacted.count("[已脱敏]"), 3)

    def test_backup_remaps_inline_links_citation_versions_and_turn_imports(self):
        private_import = self.core.add(self.db, "import", "space-a", status="completed", capture_token_id="old-credential")
        self.core.add(self.db, "conversation", "space-a", turn_imports={"external-turn": private_import["id"]})
        target = self.core.publish(self.db, "space-a", {"title": "来源", "body_md": "原文的独立证据"})
        old_version = self.core.row(self.db, "version", target["current_version_id"])
        workspace = self.core.row(self.db, "workspace", "space-a")
        old_citation = self.knowledge.citation_item(target, old_version, old_version["chunks"][0], workspace)
        published = self.core.publish(self.db, "space-a", {
            "title": "含内部链接",
            "body_md": f"## 参考\n[来源]({old_citation['href']})\n\n`[原始写法]({old_citation['href']})`",
            "links": [target["id"]],
        })
        self.core.add(self.db, "assistant_answer", "space-a", status="answered", paragraphs=[{
            "text": "可回看原文", "citations": [old_citation],
        }])
        items = self.backup.snapshot(self.db, {"id": "user-a"})
        self.assertNotIn("capture_token_id", items["import"][0])
        with TemporaryDirectory() as folder, patch.object(self.core, "DATA_DIR", Path(folder)):
            path = Path(folder) / "backup.zip"
            self.backup.make_zip(path, items)
            verified = self.backup.verify_zip(path)
            destination = self.core.row(self.db, "workspace", "space-b")
            self.backup.restore_items(self.db, {"id": "user-b"}, destination, verified, path)
        notes = {note["title"]: note for note in self.core.rows(self.db, "note", "space-b")}
        restored_target = notes["来源"]
        restored_version = self.core.row(self.db, "version", restored_target["current_version_id"], "space-b")
        new_citation = self.knowledge.citation_item(restored_target, restored_version, restored_version["chunks"][0], destination)
        self.assertNotEqual(new_citation["href"], old_citation["href"])
        restored_note = notes["含内部链接"]
        self.assertEqual(restored_note["links"], [restored_target["id"]])
        self.assertIn(f"[来源]({new_citation['href']})", restored_note["body_md"])
        self.assertIn(f"`[原始写法]({old_citation['href']})`", restored_note["body_md"])
        link_version = self.core.row(self.db, "version", restored_note["current_version_id"], "space-b")
        prior_link_version = self.core.row(self.db, "version", published["current_version_id"], "space-a")
        self.assertIn(new_citation["href"], link_version["chunks"][0]["text"])
        self.assertEqual(link_version["chunks"][0]["anchor"], prior_link_version["chunks"][0]["anchor"])
        self.assertNotEqual(link_version["chunks"][0]["id"], prior_link_version["chunks"][0]["id"])
        archived = self.core.rows(self.db, "assistant_answer", "space-b")[0]
        validated = self.knowledge.visible_history_answer(self.db, {"id": "user-b"}, archived)
        self.assertEqual(validated["sources"][0]["href"], new_citation["href"])
        restored_import = self.core.rows(self.db, "import", "space-b")[0]
        conversation = self.core.rows(self.db, "conversation", "space-b")[0]
        self.assertEqual(conversation["turn_imports"], {"external-turn": restored_import["id"]})

    def test_malformed_backup_workspace_reference_returns_validation_error(self):
        records = {
            "workspace": [{"id": "home", "kind": "personal", "name": "个人知识库"}],
            "note": [{"id": "malformed-note", "workspace_id": ["home"]}],
        }
        with self.assertRaises(HTTPException) as error:
            self.backup.checked_records(records, {})
        self.assertEqual(error.exception.status_code, 422)


if __name__ == "__main__":
    unittest.main()
