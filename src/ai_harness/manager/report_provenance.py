"""Owner-only projection of one published report for the local Manager CLI."""

import json
import sys
from datetime import datetime
from pathlib import Path

from src.master_data import SQLiteMasterDataRepository
from src.research_ledger import LedgerEntryType, LedgerScope, SQLiteResearchLedgerRepository
from src.research_ledger.settlement import settlement_schedule
from src.research_orchestration.ledger_projection import final_report_source_ref


def report_judgements(database: Path, user_id: str, report_id: str) -> list[dict]:
    if not user_id.strip() or not report_id.strip():
        raise ValueError("user and report are required")
    repository = SQLiteResearchLedgerRepository(database, read_only=True)
    master = SQLiteMasterDataRepository(database, read_only=True)
    entries = repository.list_entries(user_id=user_id, source_ref=final_report_source_ref(report_id))
    result = []
    for entry in entries:
        if entry.scope != LedgerScope.PERSONAL or entry.user_id != user_id:
            continue
        if entry.entry_type not in (LedgerEntryType.VIEW, LedgerEntryType.ACTION):
            continue
        if entry.entry_type == LedgerEntryType.VIEW and entry.payload.get("origin") != "system":
            continue
        asset = master.get_asset(entry.subject_id)
        if not asset or asset.market != "cn_a" or asset.asset_type != "stock":
            raise ValueError("unresolved A-share report subject")
        schedule = settlement_schedule(entry.artifact)
        final = None
        if schedule and not schedule.unsettleable_reason and schedule.condition is None:
            final = schedule.checkpoints[-1]
        latest = max(
            (item for item in repository.list_settlements(entry.entry_id) if item.checkpoint_date == final),
            key=lambda item: datetime.fromisoformat(item.computed_at), default=None,
        )
        result.append({
            "entryId": entry.entry_id, "kind": entry.entry_type.value, "digest": entry.content_digest,
            "symbol": asset.standard_symbol, "asOf": entry.as_of_date, "recordedAt": entry.recorded_at,
            "outcome": {
                "checkpoint": final, "settlementId": latest.settlement_id if latest else None,
                "status": latest.status.value if latest else ("no_fixed_checkpoint" if not final else "missing_final"),
                "result": latest.claim_result.value if latest else None,
            },
        })
    if not result:
        raise ValueError("no matching published judgements")
    return result


if __name__ == "__main__":
    request = json.load(sys.stdin)
    print(json.dumps(report_judgements(Path(request["database"]), request["user"], request["report"])))