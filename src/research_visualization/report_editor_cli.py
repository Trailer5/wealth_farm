"""Bounded stdio adapter for the VS Code research report editor (stdlib only)."""

import base64
import json
import re
import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from report_archive import MAX_MARKDOWN_BYTES, ReportArchive, ReportRevisionConflict


def _text(value: object, max_chars: int, pattern: str | None = None) -> str:
    if not isinstance(value, str) or len(value) > max_chars or (pattern and not re.fullmatch(pattern, value)):
        raise ValueError("invalid report text parameter")
    return value


def request(archive: ReportArchive, payload: object) -> dict:
    if not isinstance(payload, dict) or payload.get("version") != 1:
        raise ValueError("invalid report request")
    operation = payload.get("op")
    if operation == "list":
        since = payload.get("since")
        before = payload.get("before")
        category = payload.get("category")
        audience = payload.get("audience")
        offset = payload.get("offset", 0)
        if type(offset) is not int or not 0 <= offset <= 100_000:
            raise ValueError("invalid report page")
        return archive.list_reports(query=_text(payload.get("query", ""), 120),
                                    since=None if since is None else _text(since, 10, r"\d{4}-\d{2}-\d{2}"),
                                    before=None if before is None else _text(before, 10, r"\d{4}-\d{2}-\d{2}"),
                                    category=None if category is None else _text(category, 16),
                                    audience=None if audience is None else _text(audience, 16),
                                    tag=_text(payload.get("tag", ""), 32), offset=offset)

    ref = _text(payload.get("ref"), 512, r"report/[^\x00-\x1f]+\.(?i:md)")
    if operation == "get":
        versions = archive.report_versions(ref)
        if not versions:
            raise KeyError("report not found")
        selected = payload.get("sha256")
        version = next((entry for entry in versions if entry["sha256"] == selected), None) if selected is not None else versions[0]
        if version is None:
            raise KeyError("report version not found")
        if version["byte_count"] > MAX_MARKDOWN_BYTES:
            raise ValueError("report Markdown exceeds 512 KiB")
        metadata, content = archive.read(ref, sha256=version["sha256"])
        return {"report": metadata, "versions": versions, "body": content.decode("utf-8")}
    if operation == "image":
        relative = _text(payload.get("relative"), 512, r"assets/[^\x00-\x1f]+\.(?i:png)")
        return {"data": base64.b64encode(archive.report_image(ref, relative, max_bytes=1024 * 1024)).decode("ascii")}
    if operation == "save":
        version = _text(payload.get("sha256"), 64, r"[a-f0-9]{64}")
        body = _text(payload.get("body"), MAX_MARKDOWN_BYTES)
        return {"report": archive.revise_markdown(ref, version, body.encode("utf-8"))}
    if operation == "classify":
        return archive.classify_report(ref, _text(payload.get("category"), 16))
    if operation == "metadata":
        tags = payload.get("tags", [])
        if not isinstance(tags, list) or len(tags) > 8:
            raise ValueError("invalid report tags")
        return archive.set_report_metadata(ref, _text(payload.get("audience"), 16), tags)
    raise ValueError("unknown report operation")


def main() -> None:
    if sys.argv[1:] == ["--help"]:
        print("Usage: python -I -B report_editor_cli.py ARCHIVE_DB < request.json\n"
              "Read one UTF-8 request (version 1) and write a JSON envelope.\n"
              "list: query, since (inclusive), before (exclusive), audience, tag, offset; get: ref, optional sha256;\n"
              "image: ref, relative under assets/; save: ref, expected sha256, Markdown body;\n"
              "metadata: ref, audience (user or material), tags (up to 8 labels).")
        return
    try:
        if len(sys.argv) != 2 or sys.stdin.isatty():
            raise ValueError("archive path and JSON stdin required")
        data = sys.stdin.buffer.read(4 * 1024 * 1024 + 1)
        if len(data) > 4 * 1024 * 1024:
            raise ValueError("research report request too large")
        archive = ReportArchive(sys.argv[1])
        if not archive.path.is_file():
            response = {"ok": False, "code": "archive_missing"}
        else:
            response = {"ok": True, "data": request(archive, json.loads(data.decode("utf-8")))}
    except ReportRevisionConflict:
        response = {"ok": False, "code": "conflict"}
    except KeyError:
        response = {"ok": False, "code": "not_found"}
    except (ValueError, RecursionError):
        response = {"ok": False, "code": "invalid"}
    except (OSError, sqlite3.Error):
        response = {"ok": False, "code": "unavailable"}
    sys.stdout.buffer.write(json.dumps({"version": 1, **response}, ensure_ascii=False).encode("utf-8"))


if __name__ == "__main__":
    main()