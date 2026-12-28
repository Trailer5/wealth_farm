import io
import json
import tempfile
import unittest
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from src.research_ledger import LedgerAccessError, LedgerConflictError, LedgerScope
from src.research_orchestration.cli import main
from src.research_orchestration.container import create_default_container
from src.research_orchestration.reconsideration import ReconsiderationService
from src.research_orchestration.routine import RoutineService
from src.research_orchestration.thesis import DEVIATING, ON_TRACK
from src.tests.research_ledger.unit_tests.test_research_ledger import _view
from src.tests.user_space.unit_tests.test_plan_registry import sample_plan

AS_OF = "2026-10-29"


class _Settlement:
    def __init__(self, appended=("settlement:1",)):
        self.appended = appended

    def settle_due(self, as_of_date):
        return SimpleNamespace(
            to_dict=lambda: {
                "as_of_date": as_of_date,
                "appended_settlement_ids": list(self.appended),
                "status_counts": {"settled_view": len(self.appended)},
            }
        )


class _Archive:
    def __init__(self, label, fail=False):
        self.label = label
        self.fail = fail
        self.calls = []

    def run(self, as_of_date, *, allow_remote=True):
        self.calls.append((as_of_date, allow_remote))
        if self.fail:
            raise RuntimeError("source down")
        return {
            "assessment": {"label": self.label, "confidence": "medium", "change_signals": ["x"]},
            "ledger_entry_id": f"ledger:{self.label}",
            "gaps": [],
        }


class _Ledger:
    def list_entries(self, **kwargs):
        return [
            SimpleNamespace(artifact=SimpleNamespace(asset_id="asset:a")),
            SimpleNamespace(artifact=SimpleNamespace(asset_id="asset:b")),
        ]


class _Thesis:
    STATUS = {"asset:a": (ON_TRACK, "按预期"), "asset:b": (DEVIATING, "偏离")}

    def check(self, asset_id, *, as_of_date, user_id):
        status, label = self.STATUS[asset_id]
        return {
            "theses": [
                {"thesis_entry_id": f"thesis:{asset_id}", "summary": "s", "status": status, "status_label": label}
            ]
        }


class _Review:
    def __init__(self, due=()):
        self.due = list(due)
        self.kwargs = None

    def run(self, **kwargs):
        self.kwargs = kwargs
        return {"review_nodes": {"due": self.due, "upcoming": []}}


class _Master:
    def get_asset(self, asset_id):
        return SimpleNamespace(display_name={"asset:a": "甲", "asset:b": "乙"}[asset_id])


def _service(market=None, macro=None, review=None, settlement=None, cooldowns=None):
    return RoutineService(
        settlement=settlement or _Settlement(),
        market=market or _Archive("震荡"),
        macro=macro or _Archive("温和"),
        ledger=_Ledger(),
        thesis=_Thesis(),
        decision_review=review or _Review(),
        master_data=_Master(),
        cooldowns=cooldowns or (lambda: {}),
    )


class RoutineServiceTest(unittest.TestCase):
    def test_runs_all_steps_and_points_to_follow_ups(self):
        review = _Review(due=[{"plan_entry_id": "plan:1", "review_on": "2026-10-01", "focus": "f"}])
        payload = _service(review=review).run(user_id="user:u", as_of_date=AS_OF)
        self.assertEqual(payload["gaps"], [])
        self.assertEqual(payload["steps"]["market"]["label"], "震荡")
        self.assertEqual([row["status"] for row in payload["steps"]["theses"]], [ON_TRACK, DEVIATING])
        self.assertFalse(review.kwargs["calibrate"])
        self.assertFalse(review.kwargs["write_report"])
        commands = [item["command"] for item in payload["next_actions"]]
        self.assertTrue(any("exit-plan" in item and "asset:b" in item for item in commands))
        self.assertTrue(any("decision-review" in item for item in commands))
        self.assertTrue(any("乙偏离" in line for line in payload["summary"]))

    def test_failed_step_is_isolated(self):
        payload = _service(market=_Archive("x", fail=True)).run(user_id="user:u", as_of_date=AS_OF)
        self.assertIsNone(payload["steps"]["market"])
        self.assertEqual(payload["steps"]["macro"]["label"], "温和")
        self.assertEqual(len(payload["gaps"]), 1)
        self.assertIn("市场档案失败", payload["gaps"][0])
        self.assertIsNotNone(payload["steps"]["theses"])

    def test_execution_calendar_survives_remote_failure_and_is_failure_isolated(self):
        service = _service(market=_Archive("x", fail=True))
        service.calendar = lambda user, day: {
            "counts": {"overdue": 2, "due": 1, "blocked": 0},
            "gaps": ["One task has an invalid schedule"],
            "next_actions": [{"command": "plan-show", "reason": "Read plan"}],
        }
        payload = service.run(user_id="user:u", as_of_date=AS_OF)
        self.assertEqual(payload["steps"]["calendar"]["counts"]["overdue"], 2)
        self.assertTrue(any(item["command"] == "plan-show" for item in payload["next_actions"]))
        self.assertTrue(any("执行日历" in line for line in payload["summary"]))
        self.assertIn("One task has an invalid schedule", payload["gaps"])

        def unavailable(user, day):
            raise RuntimeError("registry unavailable")

        service.calendar = unavailable
        payload = service.run(user_id="user:u", as_of_date=AS_OF)
        self.assertIsNone(payload["steps"]["calendar"])
        self.assertIsNotNone(payload["steps"]["review"])
        self.assertTrue(any("全局执行日历失败" in gap for gap in payload["gaps"]))

    def test_source_cooldowns_are_reported(self):
        cooldowns = {"baostock": {"until": "2026-10-29 20:00:00", "reason": "黑名单"}}
        payload = _service(cooldowns=lambda: cooldowns).run(user_id="user:u", as_of_date=AS_OF)
        self.assertEqual(payload["source_cooldowns"], cooldowns)
        self.assertTrue(any("baostock" in gap for gap in payload["gaps"]))

    def test_skip_archives_and_no_remote(self):
        market = _Archive("震荡")
        payload = _service(market=market).run(user_id="user:u", as_of_date=AS_OF, archives=False, allow_remote=False)
        self.assertNotIn("market", payload["steps"])
        self.assertEqual(market.calls, [])

    def test_inspection_never_invokes_mutating_or_remote_steps(self):
        service = _service()
        service.settlement.settle_due = lambda day: self.fail("inspection must not settle")
        service.strategies = lambda *args: self.fail("inspection must not track strategies")
        service.calendar = lambda user, day: {"counts": {"overdue": 0, "due": 0, "blocked": 0}, "next_actions": [], "gaps": []}
        inspected = service.run(user_id="user:u", as_of_date=AS_OF, mode="inspect")
        self.assertFalse(inspected["writes"])
        self.assertEqual(set(inspected["steps"]), {"calendar"})
        selected = service.run(user_id="user:u", as_of_date=AS_OF, mode="maintain", only=("calendar",))
        self.assertIsNone(selected["steps"]["settlement"])

    def test_reconsider_is_a_read_only_step_independent_of_calendar(self):
        service = _service()
        service.calendar = lambda *args: self.fail("not selected")
        action = {"command": "ledger", "reason": "复查原估值"}
        service.reconsider = lambda user, day: {
            "pending": [{"entry_id": "expired"}], "waiting": [],
            "gaps": ["缺经营证据"], "next_actions": [action],
        }
        result = service.run(user_id="user:u", as_of_date=AS_OF, mode="inspect", only=("reconsider",))
        self.assertFalse(result["writes"])
        self.assertEqual(set(result["steps"]), {"reconsider"})
        self.assertEqual(result["steps"]["reconsider"]["pending"][0]["entry_id"], "expired")
        self.assertEqual(result["gaps"], ["缺经营证据"])
        self.assertEqual(result["next_actions"], [action])

    def test_new_settlements_suggest_review_when_nothing_else_is_due(self):
        class _QuietThesis(_Thesis):
            STATUS = {"asset:a": (ON_TRACK, "按预期"), "asset:b": (ON_TRACK, "按预期")}

        service = _service()
        service.thesis = _QuietThesis()
        payload = service.run(user_id="user:u", as_of_date=AS_OF)
        self.assertEqual(len(payload["next_actions"]), 1)
        self.assertIn("decision-review", payload["next_actions"][0]["command"])


class ReconsiderationTest(unittest.TestCase):
    user = "user:default"

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.db = Path(directory.name) / "routine.sqlite3"
        self.container = create_default_container(db_path=self.db)
        self.ledger = self.container.ledger
        self.service = ReconsiderationService(self.ledger)
        self.day = 1
        self.ledger.clock = lambda: datetime(2026, 9, self.day, tzinfo=timezone.utc)
        self.view = replace(_view(), expires_on="2026-09-04", support_refs=("report:old",))
        self.original, = self.ledger.record((self.view,), scope=LedgerScope.PERSONAL,
                                            user_id=self.user, source_ref="report:test")
        self.watch = dict(action="watch", entry_id=self.original.entry_id, disposition="not_bought",
                          veto="需要的盈利增速过高", reason="valuation", metric="required_growth", unit="%",
                          comparison="at_most", threshold="12", baseline="18", as_of_date="2026-09-01",
                          evidence_ref="pricing:old")
        self.observation = dict(action="observe", asset_id=self.view.subject_id, reason="valuation",
                                metric="required_growth", unit="%", value="12", as_of_date="2026-09-05",
                                evidence_ref="pricing:new")

    def cli(self, spec=None):
        command = ["routine", "--as-of-date", AS_OF] if spec is None else ["reconsider", "--json", "-"]
        output, errors = io.StringIO(), io.StringIO()
        with patch("sys.stdin", io.StringIO(json.dumps(spec))):
            status = main([*command, "--user-id", self.user], stdout=output, stderr=errors,
                          container_factory=lambda **kwargs: self.container)
        self.assertEqual(status, 0, errors.getvalue())
        return json.loads(output.getvalue())

    def test_cli_reopens_expired_view_once_across_restart_without_changing_plan(self):
        registry = self.container.execution_plans.registry
        self.container.operations.run(user_id=self.user, apply=True, request={
            "request_id": "plan:before", "steps": [{"step_id": "register", "kind": "plan_revision",
            "arguments": {"registration_key": "before", "plan": sample_plan()}}]})
        before = registry.list_plans(user_id=self.user)
        self.assertTrue(before)
        watch = self.cli(self.watch)
        self.day = 6
        observation = self.cli(self.observation)
        self.assertEqual(self.cli(self.observation), observation)
        self.assertFalse(self.ledger.list_entries(user_id=self.user, active_on=AS_OF))
        entries = self.ledger.list_entries(user_id=self.user)
        self.container = create_default_container(db_path=self.db)
        self.container.ledger.clock = self.ledger.clock
        result = self.cli()
        self.assertFalse(result["writes"])
        self.assertIn("calendar", result["steps"])
        row, = result["steps"]["reconsider"]["pending"]
        self.assertTrue(row["expired"])
        self.assertEqual((row["original"], row["original_refs"]), (self.view.proposition, ["report:old"]))
        self.assertEqual((row["baseline"], row["value"], row["threshold"]), ("18", "12", "12"))
        self.assertEqual((row["watch_id"], row["observation_id"]), (watch["entry_id"], observation["entry_id"]))
        self.assertTrue(any("报价" in item["reason"] for item in result["next_actions"]))
        self.assertEqual(self.ledger.list_entries(user_id=self.user), entries)
        self.day = 7
        receipt = dict(action="review", watch_id=row["watch_id"], observation_id=row["observation_id"],
                       conclusion="原盈利依据需重查", as_of_date="2026-09-07", evidence_ref="review:note")
        self.cli(receipt)
        self.assertEqual(self.cli(self.observation), observation)
        self.cli(dict(self.observation, evidence_ref="pricing:same_day"))
        after = self.cli()["steps"]["reconsider"]
        self.assertFalse(after["pending"])
        self.assertEqual(after["waiting"][0]["conclusion"], receipt["conclusion"])
        self.assertEqual(registry.list_plans(user_id=self.user), before)
        self.assertEqual(self.ledger.list_settlements(self.original.entry_id, user_id=self.user), ())

    def test_sold_and_paused_follow_their_own_evidence_not_a_price_change(self):
        self.service.record(self.user, self.watch)
        for reason, disposition, metric, unit in (("operations", "sold", "repeat_orders", "件"),
                                                   ("funding", "paused", "available_term", "月")):
            self.service.record(self.user, dict(self.watch, reason=reason, disposition=disposition, metric=metric,
                                                unit=unit, veto=metric, baseline="0", comparison="at_least"))
        self.day = 6
        self.service.record(self.user, self.observation)
        self.service.record(self.user, dict(self.observation, reason="operations", metric="repeat_orders",
                                            unit="件", value="11", evidence_ref="buyer:1"))
        first = self.service.inspect(self.user, AS_OF)
        self.assertEqual([item["reason"] for item in first["pending"]], ["valuation"])
        self.assertEqual({item["status"] for item in first["waiting"]}, {"not_met", "no_new_evidence"})
        self.day = 9
        self.service.record(self.user, dict(self.observation, reason="operations", metric="repeat_orders",
                                            unit="件", as_of_date="2026-09-07", evidence_ref="buyer:2"))
        self.service.record(self.user, dict(self.observation, reason="funding", metric="available_term",
                                            unit="月", evidence_ref="user:confirmation"))
        self.assertEqual(self.service.inspect(self.user, "2026-09-08")["pending"], first["pending"])
        rows = self.container.routine.run(user_id=self.user, as_of_date=AS_OF, mode="maintain",
                                          only=("reconsider",))["steps"]["reconsider"]["pending"]
        by_state = {row["disposition"]: row["follow_up"] for row in rows}
        self.assertIn("买方", by_state["sold"])
        self.assertIn("用途", by_state["paused"])
        self.assertIn("报价", by_state["not_bought"])
        self.assertFalse(self.service.inspect("user:other", AS_OF)["pending"])
        self.assertFalse(self.ledger.list_entries(user_id=None))
        with self.assertRaises(LedgerAccessError):
            self.service.record("user:other", self.watch)

    def test_old_unrelated_and_conflicting_evidence_never_reopens(self):
        self.service.record(self.user, self.watch)
        self.day = 8
        for index, changes in enumerate(({"unit": "ratio"}, {"asset_id": "stock:other"}, {"metric": "other"},
                                         {"as_of_date": "2026-09-01"}, {"evidence_ref": "report:old"},
                                         {"evidence_ref": "pricing:old"})):
            self.service.record(self.user, {**self.observation, "evidence_ref": f"other:{index}", **changes})
        self.assertEqual(self.service.inspect(self.user, AS_OF)["waiting"][0]["status"], "no_new_evidence")
        self.service.record(self.user, self.observation)
        with self.assertRaises(LedgerConflictError):
            self.service.record(self.user, dict(self.observation, value="13"))
        self.service.record(self.user, dict(self.observation, evidence_ref="pricing:other", value="13"))
        result = self.service.inspect(self.user, AS_OF)
        self.assertFalse(result["pending"])
        self.assertEqual(result["waiting"][0]["status"], "conflict")
        self.assertIn("冲突", result["gaps"][0])
        for invalid in (dict(self.watch, baseline="12"), dict(self.observation, value="NaN"),
                        dict(self.observation, as_of_date="2026-09-09"), dict(self.observation, evidence_ref="")):
            with self.assertRaises(ValueError):
                self.service.record(self.user, invalid)

    def test_only_latest_eligible_observation_can_be_reviewed(self):
        watch = self.service.record(self.user, self.watch)
        self.day = 6
        first = self.service.record(self.user, self.observation)
        self.day = 7
        self.service.record(self.user, dict(self.observation, value="13", as_of_date="2026-09-07",
                                            evidence_ref="pricing:rebound"))
        receipt = dict(action="review", watch_id=watch["entry_id"], observation_id=first["entry_id"],
                       as_of_date="2026-09-07", conclusion="继续观察", evidence_ref="review:note")
        with self.assertRaisesRegex(ValueError, "待重估"):
            self.service.record(self.user, receipt)
        self.assertFalse(self.service.inspect(self.user, AS_OF)["pending"])
        self.day = 8
        latest = self.service.record(self.user, dict(self.observation, as_of_date="2026-09-08",
                                                     evidence_ref="pricing:latest"))
        pending, = self.service.inspect(self.user, AS_OF)["pending"]
        self.assertEqual(pending["observation_id"], latest["entry_id"])

    def test_replacement_or_explicit_stop_preserves_the_historical_question(self):
        watch = self.service.record(self.user, self.watch)
        self.day = 6
        self.service.record(self.user, self.observation)
        self.day = 9
        self.service.record(self.user, dict(action="close", watch_id=watch["entry_id"], conclusion="业务退出",
                                            as_of_date="2026-09-09", evidence_ref="report:exit"))
        self.assertEqual(self.service.inspect(self.user, AS_OF)["closed"][0]["conclusion"], "业务退出")
        self.day = 10
        revision = self.ledger.record_revision(replace(self.view, view_id="view:revision"),
            supersedes_entry_id=self.original.entry_id, user_id=self.user, source_ref="report:revision")
        self.assertEqual(len(self.service.inspect(self.user, "2026-09-08")["pending"]), 1)
        result = self.service.inspect(self.user, AS_OF)
        self.assertFalse(result["pending"])
        self.assertEqual(result["closed"][0]["replaced_by"], revision.entry_id)


if __name__ == "__main__":
    unittest.main()
