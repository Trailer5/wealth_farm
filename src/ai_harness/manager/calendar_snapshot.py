"""Project a read-only execution calendar for the Manager reporting job."""

import argparse
from contextlib import closing, redirect_stderr, redirect_stdout
from datetime import datetime, timedelta, timezone
import hmac
import io
import json
from pathlib import Path
import re
import sqlite3
from tempfile import TemporaryDirectory
from time import monotonic
from zoneinfo import ZoneInfo


GROUPS = ("overdue", "due", "blocked", "upcoming", "closed")
ROOT = Path(__file__).resolve().parents[3]


def _utc(value: datetime) -> str:
    if value.utcoffset() is None:
        raise ValueError("calendar timestamp is missing a timezone")
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _require_full_page(result: dict) -> None:
    page = result["page"]
    if page["offset"] != 0 or page["next_offset"] is not None or page["total"] != sum(len(result[group]) for group in GROUPS):
        raise ValueError("incomplete calendar page")


def _anonymous_node(row: dict, user_id: str, key: bytes) -> str:
    identity = json.dumps([user_id, row["plan_id"], row["task_id"], row["occurrence"]], separators=(",", ":"))
    return hmac.digest(key, identity.encode("ascii"), "sha256").hex()


def _project(result: dict, user_id: str, stamp: datetime, key: bytes) -> dict:
    _require_full_page(result)
    rows = []
    nodes = set()
    for group in GROUPS[:-1]:
        for row in result[group]:
            status = "delayed" if row["status"] == "delayed" else group
            if status == "upcoming":
                continue
            node = _anonymous_node(row, user_id, key)
            if node in nodes:
                raise ValueError("duplicate calendar occurrence")
            nodes.add(node)
            deadline = _utc(datetime.fromisoformat(row["deadline_at"].replace("Z", "+00:00")))
            rows.append({"node": node, "deadline": deadline, "status": status})
    return {"createdAt": _utc(stamp), "gapCount": len(result["gaps"]), "rows": rows}


def _read_calendar(database: Path, user_id: str, stamp: datetime, scratch: Path, *, locate: bool = False) -> dict:
    """Use a bounded local backup because the public CLI initializes its DB."""
    _utc(stamp)
    local = stamp.astimezone(ZoneInfo("Asia/Shanghai"))
    budget = monotonic() + 30

    def progress(_status: int, _remaining: int, _total: int) -> None:
        if monotonic() >= budget:
            raise TimeoutError("calendar backup timed out")

    scratch.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="calendar-source-", dir=scratch) as work:
        copy = Path(work) / "readonly-source-copy.sqlite3"
        uri = database.resolve(strict=True).as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=5)) as source:
            source.execute("PRAGMA query_only=ON")
            with closing(sqlite3.connect(copy)) as target:
                source.backup(target, pages=128, progress=progress)

        output, errors = io.StringIO(), io.StringIO()
        with redirect_stdout(errors), redirect_stderr(errors):
            from src.research_orchestration.cli import main as research_main

            options = ["calendar", "--user-id", user_id, "--db-path", str(copy),
                       "--report-root", str(Path(work) / "reports"), "--at", local.isoformat(),
                       "--through", (local.date() + timedelta(days=7)).isoformat(), "--limit", "500",
                       "--fields", "deadline_at,status,title,revision" if locate else "deadline_at,status"]
            if locate:
                options.append("--include-closed")
            code = research_main(options, stdout=output, stderr=errors)
        if code:
            raise ValueError(f"calendar source CLI exited {code}")
        return json.loads(output.getvalue())


def snapshot(database: Path, user_id: str, key: bytes, scratch: Path) -> dict:
    if len(key) != 32:
        raise ValueError("expected a persistent 32-byte calendar key")
    stamp = datetime.now(timezone.utc)
    return _project(_read_calendar(database, user_id, stamp, scratch), user_id, stamp, key)


def attach_review_briefs(payload: dict, file: Path) -> dict:
    """Attach only owner-approved text bound to a unique projected node and deadline."""
    with file.open("rb") as source:
        raw = source.read(12_001)
    if len(raw) > 12_000:
        raise ValueError("calendar brief file is too large")
    briefs = json.loads(raw)
    if not isinstance(briefs, list) or len(briefs) > 8:
        raise ValueError("expected at most eight calendar review briefs")
    seen = set()
    for brief in briefs:
        if not isinstance(brief, dict) or set(brief) != {"node", "deadline", "objective", "acceptance", "expiresAt"} or not all(isinstance(value, str) for value in brief.values()):
            raise ValueError("invalid calendar review brief")
        locator = brief["node"]
        if locator in seen or not re.fullmatch(r"CAL-[a-f0-9]{16}", locator):
            raise ValueError("invalid or duplicate calendar review locator")
        seen.add(locator)
        matches = [row for row in payload["rows"] if f"CAL-{row['node'][:16]}" == locator]
        if len(matches) == 1 and matches[0]["deadline"] == brief["deadline"] and matches[0]["status"] in {"due", "overdue"}:
            matches[0]["review"] = {key: brief[key] for key in ("objective", "acceptance", "expiresAt")}
    return payload


def resolve_node(database: Path, user_id: str, key: bytes, scratch: Path, locator: str, stamp: datetime) -> dict:
    """Resolve one anonymous reference locally; never emit the result to WSL."""
    if len(key) != 32 or not re.fullmatch(r"CAL-[a-f0-9]{16}", locator):
        raise ValueError("expected a calendar locator and a persistent 32-byte calendar key")
    result = _read_calendar(database, user_id, stamp, scratch, locate=True)
    try:
        _require_full_page(result)
    except ValueError:
        return {"status": "incomplete_calendar", "locator": locator}
    if result["gaps"]:
        return {"status": "incomplete_calendar", "locator": locator}
    matches = [row for group in GROUPS for row in result[group]
               if hmac.compare_digest(_anonymous_node(row, user_id, key)[:16], locator[4:])]
    if len(matches) != 1:
        return {"status": "ambiguous" if matches else "not_found", "locator": locator}
    row = matches[0]
    return {"status": "resolved", "locator": locator, "calendar_at": _utc(stamp), "node": row,
            "next_actions": [{"operation": "plan-show", "arguments": {"user_id": user_id, "plan_id": row["plan_id"],
                                                                      "task_id": row["task_id"], "db_path": str(database)}}]}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("--user-id", required=True)
    parser.add_argument("--key-file", type=Path, required=True, help="owner-only local file with a stable 64-digit hex key")
    parser.add_argument("--resolve", metavar="CAL-ID", help="locate the original occurrence locally; never send this output to WSL")
    parser.add_argument("--at", help="optional report snapshot timestamp for local lookup")
    parser.add_argument("--brief-file", type=Path, help="owner-approved review requirements for calendar-publish only")
    args = parser.parse_args()
    try:
        key = bytes.fromhex(args.key_file.read_text(encoding="ascii").strip())
        if args.resolve:
            if args.brief_file:
                raise ValueError("--brief-file cannot be used with --resolve")
            stamp = datetime.fromisoformat(args.at.replace("Z", "+00:00")) if args.at else datetime.now(timezone.utc)
            payload = resolve_node(args.database, args.user_id, key, ROOT / "temp", args.resolve, stamp)
        elif args.at:
            raise ValueError("--at requires --resolve")
        else:
            payload = snapshot(args.database, args.user_id, key, ROOT / "temp")
            if args.brief_file:
                payload = attach_review_briefs(payload, args.brief_file)
    except Exception as error:
        print(json.dumps({"status": "read_failed", "errorType": type(error).__name__}))
        return 2
    print(json.dumps(payload, separators=(",", ":")))
    return 2 if args.resolve and payload["status"] != "resolved" else 0


if __name__ == "__main__":
    raise SystemExit(main())