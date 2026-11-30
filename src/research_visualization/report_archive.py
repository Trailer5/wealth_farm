"""SQLite archive for report exports and their associated artifacts."""

from __future__ import annotations

import hashlib
import json
import re
import sqlite3
from contextlib import closing
from datetime import date
from pathlib import Path, PurePosixPath
from typing import Iterable


DEFAULT_REPORT_STAGING = "temp/report"
REPORT_ARCHIVE_FILENAME = "research_reports.sqlite3"
MAX_MARKDOWN_BYTES = 512 * 1024
REPORT_CATEGORIES = ("review", "reference", "material", "unclassified")
REPORT_AUDIENCES = ("user", "material")
_AUDIENCE_TABLES = {"user": "user_reports", "material": "research_materials"}
_MEDIA_TYPES = {
    ".md": "text/markdown",
    ".json": "application/json",
    ".html": "text/html",
    ".png": "image/png",
    ".svg": "image/svg+xml",
}
_SCHEMA = """
CREATE TABLE IF NOT EXISTS report_artifacts (
    artifact_id INTEGER PRIMARY KEY,
    source_path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    media_type TEXT NOT NULL,
    content BLOB NOT NULL,
    archived_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (source_path, sha256)
)
"""
_FIELDS = "artifact_id, source_path, sha256, media_type, length(content) AS byte_count, archived_at"
_CATEGORY_SCHEMA = """
CREATE TABLE IF NOT EXISTS report_categories (
    source_path TEXT PRIMARY KEY,
    category TEXT NOT NULL CHECK (category IN ('review', 'reference', 'material', 'unclassified'))
)
"""
_INSERT_CATEGORY = "INSERT INTO report_categories (source_path, category) VALUES (?, ?) ON CONFLICT (source_path)"
_EDITOR_SCHEMA = """
CREATE TABLE IF NOT EXISTS report_editor_revisions (
    artifact_id INTEGER PRIMARY KEY REFERENCES report_artifacts(artifact_id),
    base_sha256 TEXT NOT NULL
)
"""


class ReportRevisionConflict(ValueError):
    """The current report changed before this revision could be archived."""


class ReportArchive:
    """Store immutable copies under logical report/ paths, independent of export location."""

    def __init__(self, path: str | Path = Path("data/database") / REPORT_ARCHIVE_FILENAME):
        self.path = Path(path).resolve()

    def add_files(self, root: str | Path, paths: Iterable[str | Path], *, category: str | None = None,
                  audience: str | None = None, tags: Iterable[str] = ()) -> list[dict]:
        """Archive immutable versions and optionally assign a category to uncategorized Markdown paths."""
        if category is not None and category not in REPORT_CATEGORIES:
            raise ValueError("invalid report category")
        normalized_tags = _report_tags(tags)
        if (audience is not None and (audience not in REPORT_AUDIENCES or category is not None)) or (normalized_tags and audience is None):
            raise ValueError("an explicit report audience is required for tags")
        root = Path(root).resolve()
        versions = []
        for path in paths:
            path = Path(path).resolve(strict=True)
            relative = path.relative_to(root)
            source_path = _report_path(f"report/{relative.as_posix()}")
            media_type = _MEDIA_TYPES.get(path.suffix.lower())
            if not media_type:
                raise ValueError(f"unsupported report artifact: {source_path}")
            content = path.read_bytes()
            versions.append((source_path, hashlib.sha256(content).hexdigest(), media_type, content))
        markdown = [source_path for source_path, _, media_type, _ in versions if media_type == "text/markdown"]
        if (category is not None or audience is not None) and not markdown:
            raise ValueError("a report category requires a Markdown report")
        if not versions:
            return []

        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path, timeout=30)) as connection, connection:
            connection.row_factory = sqlite3.Row
            connection.execute(_SCHEMA)
            connection.executemany(
                "INSERT INTO report_artifacts (source_path, sha256, media_type, content) "
                "VALUES (?, ?, ?, ?) ON CONFLICT (source_path, sha256) DO NOTHING",
                versions,
            )
            if category is not None:
                connection.execute(_CATEGORY_SCHEMA)
                connection.executemany(_INSERT_CATEGORY + " DO NOTHING", ((source_path, category) for source_path in markdown))
            if audience is not None:
                for source_path in markdown:
                    _write_report_metadata(connection, source_path, audience, normalized_tags, replace=False)
            return [dict(connection.execute(
                f"SELECT {_FIELDS} FROM report_artifacts WHERE source_path = ? AND sha256 = ?",
                (source_path, digest),
            ).fetchone()) for source_path, digest, _, _ in versions]

    def inventory(self) -> list[dict]:
        """List metadata for every stored version; no bodies are loaded."""
        if not self.path.is_file():
            return []
        with closing(self._read_connection()) as connection:
            return [dict(row) for row in connection.execute(
                f"SELECT {_FIELDS} FROM report_artifacts ORDER BY source_path, artifact_id DESC"
            )]

    def list_reports(self, *, query: str = "", since: str | None = None, before: str | None = None,
                     category: str | None = None, audience: str | None = None, tag: str = "", offset: int = 0, limit: int = 25) -> dict:
        """List latest Markdown by purpose before paging. Legacy inference never writes to the archive."""
        if (len(query) > 120 or len(tag) > 32 or not 1 <= limit <= 50 or offset < 0
            or category not in (None, *REPORT_CATEGORIES) or audience not in (None, *REPORT_AUDIENCES)):
            raise ValueError("invalid report search")
        if since is not None:
            since = date.fromisoformat(since).isoformat()
        if before is not None:
            before = date.fromisoformat(before).isoformat()
        folded = query.strip().casefold()
        with closing(self._read_connection()) as connection:
            connection.create_function("casefold", 1, str.casefold, deterministic=True)
            connection.create_function("legacy_category", 1, _legacy_category, deterministic=True)
            connection.create_function("has_tag", 2, lambda tags, value: any(tag.casefold() == value for tag in json.loads(tags)), deterministic=True)
            has_categories = connection.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'report_categories'").fetchone()
            join = "LEFT JOIN report_categories USING (source_path)" if has_categories else ""
            effective = "COALESCE(report_categories.category, legacy_category(source_path))" if has_categories else "legacy_category(source_path)"
            catalogs = _catalog_exists(connection)
            if catalogs:
                join += " LEFT JOIN user_reports USING (source_path) LEFT JOIN research_materials USING (source_path)"
                effective = f"CASE WHEN user_reports.source_path IS NOT NULL THEN 'reference' WHEN research_materials.source_path IS NOT NULL THEN 'material' ELSE {effective} END"
            tags_sql = "COALESCE(user_reports.tags, research_materials.tags, '[]')" if catalogs else "'[]'"
            rows = connection.execute(
                "WITH versions AS (SELECT MAX(artifact_id) AS head, MIN(archived_at) AS published_at "
                "FROM report_artifacts WHERE media_type = 'text/markdown' GROUP BY source_path), "
                f"latest AS (SELECT report_artifacts.*, published_at, {effective} AS effective_category, {tags_sql} AS tags "
                f"FROM report_artifacts JOIN versions ON artifact_id = head {join}), "
                "classified AS (SELECT *, CASE WHEN effective_category IN ('review', 'reference') THEN 'user' ELSE 'material' END AS audience FROM latest) "
                f"SELECT {_FIELDS}, published_at, effective_category AS category, audience, tags FROM classified "
                "WHERE (? IS NULL OR effective_category = ?) "
                "AND (? IS NULL OR audience = ?) "
                "AND (? IS NULL OR published_at >= ?) AND (? IS NULL OR published_at < ?) "
                "AND (? = '' OR has_tag(tags, ?)) "
                "AND (? = '' OR instr(casefold(source_path), ?) > 0 OR instr(casefold(CAST(content AS TEXT)), ?) > 0) "
                "ORDER BY archived_at DESC, artifact_id DESC LIMIT ? OFFSET ?",
                (category, category, audience, audience, since, since, before, before, tag.strip().casefold(), tag.strip().casefold(),
                 folded, folded, folded, limit + 1, offset),
            ).fetchall()
        return {"reports": [{**dict(row), "tags": json.loads(row["tags"])} for row in rows[:limit]],
                "next_offset": offset + limit if len(rows) > limit else None}

    def set_report_metadata(self, reference: str, audience: str, tags: Iterable[str] = ()) -> dict:
        """Assign a report to one catalog and replace its tags without changing archived content."""
        source_path = _report_path(reference)
        normalized_tags = _report_tags(tags)
        if audience not in REPORT_AUDIENCES:
            raise ValueError("invalid report audience")
        with closing(sqlite3.connect(f"{self.path.as_uri()}?mode=rw", uri=True, timeout=4)) as connection, connection:
            connection.execute("BEGIN IMMEDIATE")
            if not connection.execute("SELECT 1 FROM report_artifacts WHERE source_path = ? AND media_type = 'text/markdown' LIMIT 1", (source_path,)).fetchone():
                raise KeyError(f"Markdown report not found: {source_path}")
            _write_report_metadata(connection, source_path, audience, normalized_tags, replace=True)
        return {"source_path": source_path, "audience": audience, "tags": normalized_tags}

    def classify_report(self, reference: str, category: str) -> dict:
        """Set the purpose of an existing Markdown path without changing any artifact versions."""
        source_path = _report_path(reference)
        if category not in REPORT_CATEGORIES:
            raise ValueError("invalid report category")
        with closing(sqlite3.connect(f"{self.path.as_uri()}?mode=rw", uri=True, timeout=4)) as connection, connection:
            connection.execute("BEGIN IMMEDIATE")
            if not connection.execute("SELECT 1 FROM report_artifacts WHERE source_path = ? AND media_type = 'text/markdown' LIMIT 1", (source_path,)).fetchone():
                raise KeyError(f"Markdown report not found: {source_path}")
            connection.execute(_CATEGORY_SCHEMA)
            connection.execute(_INSERT_CATEGORY + " DO UPDATE SET category = excluded.category", (source_path, category))
            if _catalog_exists(connection):
                for table in _AUDIENCE_TABLES.values():
                    catalog = connection.execute(f"SELECT tags FROM {table} WHERE source_path = ?", (source_path,)).fetchone()
                    if catalog is not None:
                        _write_report_metadata(connection, source_path, "user" if category in ("review", "reference") else "material",
                                               json.loads(catalog[0]), replace=True)
                        break
        return {"source_path": source_path, "category": category}

    def report_versions(self, reference: str) -> list[dict]:
        """List immutable Markdown versions, newest first."""
        with closing(self._read_connection()) as connection:
            return [dict(row) for row in connection.execute(
                f"SELECT {_FIELDS} FROM report_artifacts WHERE source_path = ? AND media_type = 'text/markdown' ORDER BY artifact_id DESC LIMIT 50",
                (_report_path(reference),),
            )]

    def report_image(self, reference: str, relative: str, *, max_bytes: int) -> bytes:
        """Resolve an unambiguous PNG under the report's relative assets directory."""
        path = PurePosixPath(relative)
        if not relative.startswith("assets/") or "\\" in relative or ".." in path.parts or path.suffix.lower() != ".png":
            raise ValueError("unsupported report image reference")
        asset = _report_path((PurePosixPath(_report_path(reference)).parent / path).as_posix())
        with closing(self._read_connection()) as connection:
            rows = connection.execute(
                "SELECT artifact_id, length(content) AS byte_count FROM report_artifacts "
                "WHERE source_path = ? AND media_type = 'image/png' LIMIT 2", (asset,),
            ).fetchall()
            if len(rows) != 1 or rows[0]["byte_count"] > max_bytes:
                raise KeyError("report PNG is missing, too large, or has ambiguous versions")
            content = connection.execute("SELECT content FROM report_artifacts WHERE artifact_id = ?", (rows[0]["artifact_id"],)).fetchone()[0]
        if not content.startswith(b"\x89PNG\r\n\x1a\n"):
            raise ValueError("invalid report PNG")
        return content

    def revise_markdown(self, reference: str, expected_sha256: str, content: bytes) -> dict:
        """Append a Markdown revision if the selected path still has the expected head."""
        source_path = _report_path(reference)
        if not re.fullmatch(r"[a-f0-9]{64}", expected_sha256) or not content or len(content) > MAX_MARKDOWN_BYTES:
            raise ValueError("invalid Markdown revision")
        content.decode("utf-8")
        digest = hashlib.sha256(content).hexdigest()
        with closing(sqlite3.connect(f"{self.path.as_uri()}?mode=rw", uri=True, timeout=4)) as connection, connection:
            connection.row_factory = sqlite3.Row
            connection.execute("BEGIN IMMEDIATE")
            head = connection.execute(
                f"SELECT {_FIELDS} FROM report_artifacts WHERE source_path = ? AND media_type = 'text/markdown' ORDER BY artifact_id DESC LIMIT 1",
                (source_path,),
            ).fetchone()
            if head is None or head["sha256"] != expected_sha256:
                raise ReportRevisionConflict("the report has a newer version")
            if digest == expected_sha256:
                return dict(head)
            duplicate = connection.execute("SELECT 1 FROM report_artifacts WHERE source_path = ? AND sha256 = ?", (source_path, digest)).fetchone()
            if duplicate is not None:
                raise ValueError("identical content is already archived as an older version")
            result = connection.execute(
                "INSERT INTO report_artifacts (source_path, sha256, media_type, content) VALUES (?, ?, 'text/markdown', ?)",
                (source_path, digest, content),
            )
            connection.execute(_EDITOR_SCHEMA)
            connection.execute("INSERT INTO report_editor_revisions (artifact_id, base_sha256) VALUES (?, ?)",
                               (result.lastrowid, expected_sha256))
            return dict(connection.execute(f"SELECT {_FIELDS} FROM report_artifacts WHERE artifact_id = ?", (result.lastrowid,)).fetchone())

    def feedback(self, reference: str, *, sha256: str | None = None) -> dict:
        """Read an explicitly saved editor revision and its predecessor, with no business side effects."""
        source_path = _report_path(reference)
        if sha256 is not None and not re.fullmatch(r"[a-f0-9]{64}", sha256):
            raise ValueError("invalid feedback SHA-256")
        with closing(self._read_connection()) as connection:
            connection.execute("BEGIN")
            head = connection.execute(
                "SELECT sha256 FROM report_artifacts WHERE source_path = ? AND media_type = 'text/markdown' ORDER BY artifact_id DESC LIMIT 1",
                (source_path,),
            ).fetchone()
            if head is None:
                raise KeyError(f"Markdown report not found: {source_path}")
            record = None
            if connection.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'report_editor_revisions'").fetchone():
                record = connection.execute(
                    f"SELECT {_FIELDS}, content, base_sha256 FROM report_artifacts JOIN report_editor_revisions USING (artifact_id) "
                    "WHERE source_path = ? AND (? IS NULL OR sha256 = ?) ORDER BY artifact_id DESC LIMIT 1",
                    (source_path, sha256, sha256),
                ).fetchone()
        result = {"report_ref": f"report:{source_path}", "latest_sha256": head["sha256"]}
        if record is None:
            return {**result, "status": "no_recorded_feedback", "feedback": None}
        feedback = dict(record)
        feedback["content"] = feedback["content"].decode("utf-8-sig")
        return {**result, "status": "recorded", "feedback": feedback}

    def read(self, reference: str, *, sha256: str | None = None) -> tuple[dict, bytes]:
        """Resolve report:report/<path> with optional exact version selection."""
        source_path = _report_path(reference)
        if not self.path.is_file():
            raise KeyError(f"report archive is missing: {self.path}")
        with closing(self._read_connection()) as connection:
            record = connection.execute(
                f"SELECT {_FIELDS}, content FROM report_artifacts "
                "WHERE source_path = ? AND (? IS NULL OR sha256 = ?) ORDER BY artifact_id DESC LIMIT 1",
                (source_path, sha256, sha256),
            ).fetchone()
        if record is None:
            raise KeyError(f"report artifact not found: {source_path}")
        metadata = dict(record)
        content = metadata.pop("content")
        return metadata, content

    def _read_connection(self) -> sqlite3.Connection:
        connection = sqlite3.connect(f"{self.path.as_uri()}?mode=ro", uri=True, timeout=30)
        connection.row_factory = sqlite3.Row
        return connection


def archive_for_staging(db_path: str | Path, report_root: str | Path) -> ReportArchive | None:
    """Use a sibling archive for default staging; custom roots are explicit file exports."""
    if Path(report_root).resolve() != Path(DEFAULT_REPORT_STAGING).resolve():
        return None
    return ReportArchive(Path(db_path).with_name(REPORT_ARCHIVE_FILENAME))


def _report_tags(tags: Iterable[str]) -> list[str]:
    unique: dict[str, str] = {}
    if isinstance(tags, str):
        raise ValueError("report tags must be a list")
    for tag in tags:
        if not isinstance(tag, str) or not 1 <= len(tag.strip()) <= 32 or re.search(r"[\x00-\x1f\x7f,]", tag):
            raise ValueError("invalid report tag")
        unique.setdefault(tag.strip().casefold(), tag.strip())
        if len(unique) > 8:
            raise ValueError("at most eight report tags are allowed")
    return list(unique.values())


def _catalog_exists(connection: sqlite3.Connection) -> bool:
    return connection.execute("SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name IN ('user_reports', 'research_materials')").fetchone()[0] == 2


def _write_report_metadata(connection: sqlite3.Connection, path: str, audience: str, tags: list[str], *, replace: bool) -> None:
    for table in _AUDIENCE_TABLES.values():
        connection.execute(f"CREATE TABLE IF NOT EXISTS {table} (source_path TEXT PRIMARY KEY, tags TEXT NOT NULL)")
        if not replace and connection.execute(f"SELECT 1 FROM {table} WHERE source_path = ?", (path,)).fetchone():
            return
    table = _AUDIENCE_TABLES[audience]
    other = _AUDIENCE_TABLES["material" if audience == "user" else "user"]
    connection.execute(f"DELETE FROM {other} WHERE source_path = ?", (path,))
    connection.execute(f"INSERT INTO {table} (source_path, tags) VALUES (?, ?) ON CONFLICT (source_path) DO UPDATE SET tags = excluded.tags",
                       (path, json.dumps(tags, ensure_ascii=False)))


def _report_path(reference: str) -> str:
    reference = reference.removeprefix("report:").replace("\\", "/")
    path = PurePosixPath(reference)
    if not reference.startswith("report/") or ".." in path.parts or ":" in reference or len(path.parts) < 2:
        raise ValueError("a logical report/ path is required")
    return path.as_posix()


def _legacy_category(reference: str) -> str:
    name = PurePosixPath(reference).stem
    if re.search(r"(?:^|-)基础研究包(?:-|$)", name):
        return "material"
    if re.search(r"(?:^|-)完整决策报告(?:-|$)", name) or name.startswith("事件研究-"):
        return "review"
    if name.startswith(("决策复盘-", "组合诊断-")) or (name.startswith("执行计划-") and name.endswith("-登记核对")):
        return "reference"
    return "unclassified"