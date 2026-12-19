"""Local, append-only metadata revisions and per-asset provider watermarks."""

from datetime import date, datetime, timedelta, timezone
import json
from pathlib import Path
import sqlite3


REVIEW_STATUSES = ("pending", "verified", "irrelevant", "needs_research")


class InformationRepository:
    def __init__(self, path, *, preview=False, read_only=False):
        path = Path(path)
        if read_only:
            self.db = sqlite3.connect(path.resolve(strict=True).as_uri() + "?mode=ro", uri=True)
            return
        if preview:
            self.db = sqlite3.connect(":memory:")
            if path.exists():
                source = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
                try:
                    source.backup(self.db)
                finally:
                    source.close()
        else:
            self.db = sqlite3.connect(path)
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS information_revisions (
                record_id TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL,
                PRIMARY KEY(record_id, revision)
            );
            CREATE TABLE IF NOT EXISTS information_checks (
                asset_id TEXT NOT NULL, source TEXT NOT NULL, start_date TEXT NOT NULL,
                end_date TEXT NOT NULL, checked_at TEXT NOT NULL, item_count INTEGER,
                error TEXT
            );
            CREATE INDEX IF NOT EXISTS information_scope
                ON information_checks(asset_id, source, start_date, end_date);
            CREATE TABLE IF NOT EXISTS information_reviews (
                review_id INTEGER PRIMARY KEY,
                asset_id TEXT NOT NULL, record_id TEXT NOT NULL, revision INTEGER NOT NULL,
                status TEXT NOT NULL, reason TEXT NOT NULL, reviewed_at TEXT NOT NULL,
                FOREIGN KEY(record_id, revision) REFERENCES information_revisions(record_id, revision)
            );
            CREATE INDEX IF NOT EXISTS review_scope
                ON information_reviews(asset_id, record_id, revision, review_id);
        """)

    def close(self):
        self.db.close()

    def resume(self, asset_id, source, start, end):
        """Replay the last checked day; never jump over an uncovered interval."""
        through = None
        for first, last in self.db.execute(
            """SELECT start_date, end_date FROM information_checks
               WHERE asset_id=? AND source=? AND error IS NULL AND end_date>=? AND start_date<=?
               ORDER BY start_date, end_date""", (asset_id, source, start, end),
        ):
            limit = start if through is None else (date.fromisoformat(through) + timedelta(days=1)).isoformat()
            if first > limit:
                break
            through = max(through or start, last)
            if through >= end:
                return end
        return through or start

    def history(self, record_id):
        return [json.loads(row[0]) for row in self.db.execute(
            "SELECT payload FROM information_revisions WHERE record_id=? ORDER BY revision", (record_id,),
        )]

    def _has_reviews(self):
        return self.db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='information_reviews'"
        ).fetchone() is not None

    def review_history(self, asset_id, record_id):
        """Local editorial log, never part of the public research projection."""
        if not self._has_reviews():
            return []
        return [dict(revision=revision, status=status, reason=reason, reviewed_at=reviewed_at)
                for revision, status, reason, reviewed_at in self.db.execute(
                    """SELECT revision, status, reason, reviewed_at FROM information_reviews
                       WHERE asset_id=? AND record_id=? ORDER BY review_id""", (asset_id, record_id))]

    def review_states(self, asset_id, known_on):
        """Return only status and timestamp known by Shanghai day-end for this asset."""
        if not self._has_reviews():
            return {}
        rows = self.db.execute(
            """SELECT record_id, revision, status, reviewed_at FROM information_reviews
               WHERE asset_id=? AND date(reviewed_at, '+8 hours')<=? ORDER BY review_id""",
            (asset_id, known_on),
        )
        return {(key, revision): (status, timestamp) for key, revision, status, timestamp in rows}

    def review(self, asset_id, record_id, revision, status, reason):
        """Append a decision only for the current revision and an existing association."""
        if status not in REVIEW_STATUSES or not reason.strip() or type(revision) is not int or revision < 1:
            raise ValueError("Expected a valid review status, positive revision and non-empty reason")
        reason = reason.strip()
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.db.execute(
                "SELECT revision, payload FROM information_revisions WHERE record_id=? ORDER BY revision DESC LIMIT 1",
                (record_id,),
            ).fetchone()
            if not row or row[0] != revision:
                raise ValueError("Missing or stale revision; reload the follow-up list")
            if not any(link["asset_id"] == asset_id and link["review_status"] != "rejected"
                       for link in json.loads(row[1])["related_assets"]):
                raise ValueError("Record is not associated with this asset")
            history = self.review_history(asset_id, record_id)
            if history and (history[-1]["revision"], history[-1]["status"], history[-1]["reason"]) == (revision, status, reason):
                return history[-1]
            timestamp = datetime.now(timezone.utc).isoformat()
            self.db.execute(
                """INSERT INTO information_reviews(asset_id, record_id, revision, status, reason, reviewed_at)
                   VALUES (?, ?, ?, ?, ?, ?)""", (asset_id, record_id, revision, status, reason, timestamp),
            )
            return dict(revision=revision, status=status, reason=reason, reviewed_at=timestamp)

    def latest(self, asset_id, start, end, *, known_on=None):
        """Select revisions known by Shanghai day-end, or current metadata when omitted."""
        rows = self.db.execute(
            """WITH visible AS (
                   SELECT record_id, MAX(revision) AS revision FROM information_revisions
                   WHERE ? IS NULL OR date(json_extract(payload, '$.fetched_at'), '+8 hours') <= ?
                   GROUP BY record_id
               )
               SELECT current.payload FROM information_revisions current
               JOIN visible USING (record_id, revision)
               WHERE json_extract(current.payload, '$.published_on') BETWEEN ? AND ?
                 AND EXISTS (SELECT 1 FROM json_each(current.payload, '$.related_assets') link
                             WHERE json_extract(link.value, '$.asset_id')=?)
               ORDER BY json_extract(current.payload, '$.published_on') DESC, current.record_id""",
            (known_on, known_on, start, end, asset_id),
        )
        return [json.loads(row[0]) for row in rows]

    def save(self, asset_id, source, start, end, checked_at, records, *, error=None):
        """Commit one validated source window, or only its failure diagnostic."""
        counts = {"new": 0, "revised": 0, "unchanged": 0}
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            self.db.execute(
                "INSERT INTO information_checks VALUES (?, ?, ?, ?, ?, ?, ?)",
                (asset_id, source, start, end, checked_at, None if error else len(records), error),
            )
            if error:
                return counts
            for record in records:
                key = record["record_id"]
                row = self.db.execute(
                    "SELECT payload FROM information_revisions WHERE record_id=? ORDER BY revision DESC LIMIT 1",
                    (key,),
                ).fetchone()
                previous = json.loads(row[0]) if row else {}
                links = {item["asset_id"]: item for item in previous.get("related_assets", [])}
                links.update({item["asset_id"]: item for item in record["related_assets"]})
                related = [links[asset] for asset in sorted(links)]
                if (record["content_hash"] == previous.get("content_hash")
                        and related == previous["related_assets"]):
                    counts["unchanged"] += 1
                    continue
                revision = previous.get("revision", 0) + 1
                payload = {**record, "revision": revision, "operation": "upsert",
                           "fetched_at": checked_at, "related_assets": related}
                self.db.execute("INSERT INTO information_revisions VALUES (?, ?, ?)",
                                (key, revision, json.dumps(payload, ensure_ascii=False, sort_keys=True)))
                counts["revised" if previous else "new"] += 1
        return counts