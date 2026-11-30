import base64
import json
import sqlite3
import subprocess
import sys
import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from tempfile import TemporaryDirectory


MODULE = Path(__file__).resolve().parents[3] / "research_visualization"
SPEC = spec_from_file_location("tested_report_archive", MODULE / "report_archive.py")
ARCHIVE = module_from_spec(SPEC)
SPEC.loader.exec_module(ARCHIVE)


class TestReportEditor(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.db = self.root / "archive.sqlite3"
        self.archive = ARCHIVE.ReportArchive(self.db)

    def add(self, name, content):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        return self.archive.add_files(self.root, [path])[0]

    def send(self, op, **payload):
        result = subprocess.run([sys.executable, "-I", "-B", str(MODULE / "report_editor_cli.py"), str(self.db)],
                                input=json.dumps({"version": 1, "op": op, **payload}).encode(), capture_output=True, check=True, timeout=10)
        reply = json.loads(result.stdout)
        self.assertEqual(reply["version"], 1)
        return reply

    def test_latest_search_paging_and_stale_save(self):
        self.assertEqual(self.send("list")["code"], "archive_missing")
        self.assertFalse(self.db.exists())
        older = self.add("first.md", b"# First\r\nOld body\r\n")
        self.add("second.md", b"# Second\n")
        ref = older["source_path"]
        body = "# First\r\nNew body 5%_ \u6d4b\u8bd5\r\n"
        saved = self.send("save", ref=ref, sha256=older["sha256"], body=body)["data"]["report"]
        page = self.archive.list_reports(limit=1)
        self.assertEqual(page["reports"][0]["sha256"], saved["sha256"])
        self.assertEqual(self.archive.list_reports(offset=page["next_offset"])["reports"][0]["source_path"], "report/second.md")
        self.assertEqual(self.send("list", query="NEW BODY 5%_ \u6d4b\u8bd5")["data"]["reports"],
                 [{**saved, "category": "unclassified", "audience": "material", "published_at": older["archived_at"], "tags": []}])
        self.assertEqual(self.send("list", query="old body")["data"]["reports"], [])
        self.assertEqual(self.send("list", since="2999-01-01")["data"]["reports"], [])
        self.assertEqual(self.send("save", ref=ref, sha256=older["sha256"], body="stale")["code"], "conflict")
        self.assertEqual(self.send("save", ref=ref, sha256=saved["sha256"], body=body)["data"]["report"], saved)
        history = self.send("get", ref=ref, sha256=older["sha256"])["data"]
        self.assertEqual(history["body"], "# First\r\nOld body\r\n")
        self.assertEqual(history["versions"], [saved, older])
        self.assertEqual(self.send("save", ref=ref, sha256=saved["sha256"], body=history["body"])["code"], "invalid")
        published = self.add("first.md", b"Republished after feedback")
        before = self.db.read_bytes()
        self.assertEqual(self.archive.feedback(ref, sha256=older["sha256"])["status"], "no_recorded_feedback")
        feedback = self.archive.feedback(f"report:{ref}", sha256=saved["sha256"])
        self.assertEqual(feedback, self.archive.feedback(ref))
        self.assertEqual(feedback["latest_sha256"], published["sha256"])
        self.assertEqual(feedback["feedback"], {**saved, "base_sha256": older["sha256"], "content": body})
        self.assertEqual(self.db.read_bytes(), before)

    def test_png_is_local_and_never_chooses_between_versions(self):
        report = self.add("nested/example.md", b"# Example")
        png = b"\x89PNG\r\n\x1a\nexample fixture"
        self.add("nested/assets/chart.png", png)
        ref = report["source_path"]
        self.assertEqual(base64.b64decode(self.send("image", ref=ref, relative="assets/chart.png")["data"]["data"]), png)
        self.assertEqual(self.send("image", ref=ref, relative="assets/../chart.png")["code"], "invalid")
        self.add("nested/assets/chart.png", png + b" updated")
        self.assertEqual(self.send("image", ref=ref, relative="assets/chart.png")["code"], "not_found")

    def test_category_filters_before_paging_and_survives_revisions(self):
        review = self.add("\u4e8b\u4ef6\u7814\u7a76-case.md", b"shared")
        material = self.add("stock-\u57fa\u7840\u7814\u7a76\u5305-2026.md", b"shared")
        unclassified = self.add("unknown.md", b"shared")
        before = self.db.read_bytes()
        self.assertEqual(self.archive.list_reports(category="review", query="shared", limit=1)["reports"][0]["sha256"], review["sha256"])
        self.assertEqual({row["source_path"] for row in self.archive.list_reports(audience="material")["reports"]},
                 {material["source_path"], unclassified["source_path"]})
        self.assertEqual(self.db.read_bytes(), before)
        self.assertTrue(self.send("classify", ref=review["source_path"], category="reference")["ok"])
        self.archive.add_files(self.root, [self.root / "\u4e8b\u4ef6\u7814\u7a76-case.md"], category="review")
        self.archive.add_files(self.root, [self.root / "unknown.md"], category="review")
        revised = self.archive.revise_markdown(unclassified["source_path"], unclassified["sha256"], b"updated")
        self.assertEqual([row["sha256"] for row in self.send("list", category="review")["data"]["reports"]], [revised["sha256"]])
        self.assertEqual(self.send("classify", ref="report/missing.md", category="review")["code"], "not_found")
        self.assertEqual([row["source_path"] for row in self.archive.list_reports(audience="user")["reports"]],
                         [revised["source_path"], review["source_path"]])
        self.assertEqual(self.archive.read(review["source_path"]), (review, b"shared"))

    def test_catalog_tags_and_first_publication_survive_revisions(self):
        published = self.add("publication.md", b"old publication")
        material = self.add("material.md", b"other material")
        ref = published["source_path"]
        with sqlite3.connect(self.db) as connection:
            connection.execute("UPDATE report_artifacts SET archived_at = '2025-01-01T00:00:00Z' WHERE source_path = ?", (ref,))
        self.archive.add_files(self.root, [self.root / "publication.md"], audience="user", tags=["AI", "ai", "Review"])
        self.archive.add_files(self.root, [self.root / "material.md"], audience="material", tags=["ai"])
        revised = self.archive.revise_markdown(ref, published["sha256"], b"new publication")
        self.assertEqual(self.archive.list_reports(audience="user", since="2025-01-02")["reports"], [])
        rows = self.send("list", audience="user", before="2025-01-02", query="New", tag="ai")["data"]["reports"]
        self.assertEqual([(row["sha256"], row["tags"]) for row in rows], [(revised["sha256"], ["AI", "Review"])])
        self.assertTrue(self.send("metadata", ref=ref, audience="material", tags=["Research"])["ok"])
        self.assertEqual(self.send("metadata", ref=ref, audience="user", tags=["a,b"])["code"], "invalid")
        self.archive.add_files(self.root, [self.root / "publication.md"], audience="user", tags=["New"])
        self.assertEqual(self.archive.list_reports(audience="user")["reports"], [])
        self.assertEqual(self.archive.list_reports(audience="material", tag="research")["reports"][0]["source_path"], ref)
        with sqlite3.connect(self.db) as connection:
            self.assertEqual(connection.execute("SELECT count(*) FROM user_reports").fetchone()[0], 0)
            self.assertEqual({row[0] for row in connection.execute("SELECT source_path FROM research_materials")}, {ref, material["source_path"]})