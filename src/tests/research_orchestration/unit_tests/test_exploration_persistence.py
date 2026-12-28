import io
import json
import sqlite3
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

from src.benchmark_analysis import (
    BenchmarkDefinitionIncompleteError,
    BenchmarkKind,
)
from src.fundamental_analysis.growth_screen import GrowthScreen
from src.sector_state.transmission import SectorComparison, SectorTransmission
from src.master_data import (
    ASSET_TYPE_STOCK,
    Asset,
    MasterDataService,
    SQLiteMasterDataRepository,
)
from src.data_access import (
    DataAccessFetchError,
    DataAccessResponse,
)
from src.research_orchestration import (
    CAPABILITY_BENCHMARK_QUERY,
    CAPABILITY_DATASET_QUERY,
    CAPABILITY_EVENT_QUERY,
    CAPABILITY_EXTERNAL_OFFICIAL_WEB,
    CAPABILITY_INDUSTRY_QUERY,
    CAPABILITY_OFFICIAL_DOCUMENT_QUERY,
    CAPABILITY_PEER_QUERY,
    CAPABILITY_PORTFOLIO_QUERY,
    EvidenceTier,
    ExplorationGapKind,
    ExplorationQueryGap,
    ExplorationQuestion,
    ExplorationLedgerEntryKind,
    ExplorationStatus,
    ExplorationTrack,
    HypothesisImpact,
    HypothesisImpactRecord,
    HypothesisRole,
    HypothesisStatus,
    PersistentResearchExplorationService,
    QuestionStatus,
    ResearchExplorationRound,
    ResearchExplorationSession,
    ResearchFinding,
    ResearchFindingKind,
    ResearchExplorationQueryService,
    ResearchQueryOutcome,
    ResearchQueryPlan,
    ResearchQueryRoute,
    ResearchQueryRouter,
    ResearchRunRequest,
    ResearchRunStatus,
    ResearchWorkflowCoordinator,
    default_capability_registry,
)
from src.research_ledger import LedgerScope, ResearchLedgerService, SQLiteResearchLedgerRepository
from src.research_orchestration.correction_review import review_correction
from src.research_orchestration.cli import main
from src.research_orchestration.container import create_default_container
from src.tests.user_space.unit_tests.test_plan_registry import sample_plan
from src.tests.research_ledger.unit_tests.test_research_ledger import _view
from src.research_orchestration.query_routing import (
    DataAccessQueryHandler,
    BenchmarkQueryHandler,
    EventKnowledgeQueryHandler,
    ExternalOfficialWebQueryHandler,
    IndustryAnalysisQueryHandler,
    PortfolioRiskQueryHandler,
    ResearchEvidenceQueryHandler,
    ResearchQueryHandlerOutput,
)
from src.research_orchestration.exploration_persistence import (
    _seed_hypotheses,
)
from src.research_orchestration.sqlite_repository import (
    SQLiteResearchWorkflowRepository,
)
from src.research_state import (
    ResearchStateService,
    SQLiteResearchStateRepository,
)
from src.research_contracts import (
    PROFILE_ORDINARY_COMPANY,
    PROFILE_EXCHANGE_FUND,
    PROFILE_OPEN_FUND,
    DecisionIntent,
    DecisionLane,
    ResearchHorizon,
    ResearchQuestionType,
    ResearchTaskSpec,
)
from src.research_workflow import ResearchExecutionGap
from src.user_space import (
    SQLiteUserSpaceRepository,
    UserSpaceService,
)


class PersistentResearchExplorationTest(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.db_path = (
            Path(self.temp_dir.name) / "exploration.sqlite3"
        )
        self.user_space = UserSpaceService(
            SQLiteUserSpaceRepository(self.db_path)
        )
        self.context = self.user_space.default_context()
        self.master_data = MasterDataService(
            SQLiteMasterDataRepository(self.db_path)
        )
        self.asset = self.master_data.register_asset(
            Asset(
                asset_id="stock:600519",
                asset_type=ASSET_TYPE_STOCK,
                standard_symbol="600519",
                display_name="贵州茅台",
                market="cn",
                exchange="sh",
            ),
            source="unit_test",
            raw_symbol="600519",
        )
        self.task = ResearchTaskSpec(
            task_id="research:test:exploration",
            asset_id=self.asset.asset_id,
            profile_id=PROFILE_ORDINARY_COMPANY,
            question_type=ResearchQuestionType.INVESTMENT,
            horizon=ResearchHorizon.MEDIUM_LONG,
            as_of_date="2026-08-23",
        )
        self.workflow_coordinator = (
            self._new_workflow_coordinator()
        )
        self.exploration = self._new_exploration_service(
            self.workflow_coordinator,
            self.user_space,
        )

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_evidence_use_survives_restart_without_guessing_legacy_citations(self):
        run = self._create_workflow("workflow:correction")
        session = self.exploration.start_from_handoff(self.context, workflow_run_id=run.workflow_run_id)
        impact = HypothesisImpactRecord(
            hypothesis_id=session.hypotheses[0].hypothesis_id, impact=HypothesisImpact.SUPPORTS,
            rationale="按正式列报选样",
        )
        result = self._round(impact, as_of_date=self.task.as_of_date)
        (original,) = result.structured_findings
        self.assertNotIn("evidence_use", original.to_dict())
        with self.assertRaisesRegex(ValueError, "evidence_use"):
            replace(original, evidence_use="guess")
        sector = "sector:sw:801730"
        comparison = SectorTransmission(sector, self.task.asset_id, "2024-01-01", "2024-06-30", (
            SectorComparison("adoption", sector, "新增装机", "GW", 78.42, 102.48, "2024-08-31", "evidence:round"),
        ))
        findings = (replace(original, evidence_use="latest", sector_transmission=comparison),
                    replace(original, finding_id="original", evidence_use="as_disclosed"),
                    replace(original, finding_id="legacy"))
        self.exploration.add_round(self.context, session_id=session.session_id,
                                   round_result=replace(result, structured_findings=findings))
        repository = SQLiteResearchStateRepository(self.db_path)
        self.assertEqual(repository.list_exploration_sessions("another-user"), ())
        (saved,) = repository.list_exploration_sessions(self.context.user_id)
        restored = ResearchExplorationSession.from_dict(saved.payload)
        self.assertEqual(restored.rounds[0].structured_findings, findings)
        restarted = self._new_exploration_service(self._new_workflow_coordinator(), self.user_space)
        (match,) = restarted.evidence_uses(self.context, evidence_ref="evidence:round")
        self.assertEqual(match["workflow_run_id"], run.workflow_run_id)
        self.assertEqual([item["evidence_use"] for item in match["uses"]], ["latest", "as_disclosed", None])
        (premise,) = match["uses"][0]["hypotheses"]
        self.assertEqual(premise["statement"], session.hypotheses[0].statement)
        self.assertEqual(premise["rationale"], impact.rationale)
        self.assertEqual(restarted.evidence_uses(self.context, evidence_ref="evidence:rou"), [])

    def test_correction_alone_recovers_the_right_tasks_and_keeps_old_views(self):
        ledger = ResearchLedgerService(SQLiteResearchLedgerRepository(self.db_path))
        (original,) = ledger.record(
            (replace(_view(), proposition="原报营业利润 6773/6142"),),
            scope=LedgerScope.OBJECTIVE, user_id=None, source_ref="filing:original",
        )
        ref = original.entry_id
        for purpose, text in (("as_disclosed", "原报列示 6773"), ("latest", "最新列报增长至少 9% 才入选")):
            run = self._create_workflow(f"workflow:{purpose}")
            session = self.exploration.start_from_handoff(self.context, workflow_run_id=run.workflow_run_id)
            thesis = session.hypotheses[0]
            impact = HypothesisImpactRecord(hypothesis_id=thesis.hypothesis_id,
                                            impact=HypothesisImpact.SUPPORTS, rationale=text)
            result = self._round(impact, as_of_date=self.task.as_of_date)
            finding = replace(result.structured_findings[0], evidence_refs=(ref,), evidence_use=purpose, text=text)
            if purpose == "latest":
                finding = replace(finding, growth_screen=GrowthScreen("营业利润", "2016", "2017", "百万美元", 6142, 6773, 900))
            self.exploration.add_round(self.context, session_id=session.session_id, round_result=replace(
                result, evidence_refs=(ref,), structured_findings=(finding,), findings=(text,),
            ))
            if purpose == "latest":
                self.exploration.update_hypothesis(
                    self.context, session_id=session.session_id, reason="原报不再可靠，否决沿用筛选",
                    hypothesis=replace(thesis, status=HypothesisStatus.REJECTED, counterevidence_refs=(ref,),
                                       expected_observations=("等正式重述",), falsification_conditions=("最新列报未达标",)),
                )
        ledger.record(tuple(replace(_view(), view_id=f"view:{key}", proposition=claim, support_refs=(ref,))
                            for key, claim in (("history", "原报列示 6773"), ("screen", "按最新列报仍入选"))),
                      scope=LedgerScope.OBJECTIVE, user_id=None, source_ref="views:prior")
        notice = ledger.record_revision(
            replace(_view(), view_id="view:notice", proposition="暂停采用"),
            supersedes_entry_id=ref, user_id=None, source_ref="filing:notice",
        )
        corrected = ledger.record_revision(
            replace(_view(), view_id="view:corrected", proposition="最新列报 6057/5601"),
            supersedes_entry_id=notice.entry_id, user_id=None, source_ref="filing:recast",
        )
        before = ledger.track_record(user_id=self.context.user_id)
        fresh = self._new_exploration_service(self._new_workflow_coordinator(), self.user_space)
        request = dict(ledger=ResearchLedgerService(SQLiteResearchLedgerRepository(self.db_path, read_only=True)),
                       exploration=fresh, context=self.context, correction_ref=corrected.entry_id)
        review = review_correction(**request)
        self.assertEqual(review_correction(**request), review)
        self.assertEqual(ledger.track_record(user_id=self.context.user_id), before)
        upstream, source = review["originals"]
        self.assertEqual(upstream["original_ref"], notice.entry_id)
        self.assertEqual(source["original_ref"], ref)
        self.assertEqual(len(source["views"]), 2)
        self.assertTrue(all(row["disposition"] == "verify_use" for row in source["views"]))
        self.assertEqual({task["workflow_run_id"]: task["uses"][0]["disposition"] for task in source["tasks"]},
                         {"workflow:as_disclosed": "retain_disclosure", "workflow:latest": "recompute"})
        self.assertIn("暂停采用", str(review["gaps"]))
        amounts = dict(original_ref=ref, correction_ref=corrected.entry_id, metric="营业利润", base_period="2016",
                       period="2017", unit="百万美元", value=6057, base=5601)
        revised = review_correction(**request, revised_growth=amounts)
        uses = {task["workflow_run_id"]: task["uses"][0] for task in revised["originals"][1]["tasks"]}
        self.assertNotIn("comparison", uses["workflow:as_disclosed"])
        screen = uses["workflow:latest"]
        self.assertTrue(screen["comparison"]["original"]["selected"])
        self.assertFalse(screen["comparison"]["revised"]["selected"])
        (prior,) = screen["hypotheses"]
        self.assertEqual(prior["status"], "rejected")
        self.assertIn("否决沿用", prior["history"][-1]["reason"])
        self.assertEqual(prior["expected_observations"], ["等正式重述"])
        for wrong in (dict(unit="元"), dict(period="2018"), dict(minimum_bps=800), dict(base=0)):
            blocked = review_correction(**request, revised_growth={**amounts, **wrong})
            self.assertIn("不能确认入选", str(blocked["gaps"]))
        public = review_correction(**{**request, "context": None})
        self.assertFalse(public["originals"][1]["tasks"])
        missing = review_correction(**{**request, "correction_ref": "filing:v2"}, original_ref="filing:missing")
        self.assertIn("原件未在", str(missing["gaps"]))
        with self.assertRaisesRegex(ValueError, "predecessor"):
            review_correction(**request, original_ref="unrelated")
        late = review_correction(**{**request, "correction_ref": notice.entry_id},
                                 revised_growth={**amounts, "correction_ref": notice.entry_id})
        self.assertEqual(late["superseded_by"], [corrected.entry_id])
        self.assertNotIn("comparison", str(late["originals"][0]["tasks"]))
        container = create_default_container(db_path=self.db_path, report_root=self.temp_dir.name)
        plan = sample_plan()
        plan["source_refs"].append(ref)
        registered = container.execution_plans.register(user_id=self.context.user_id, registration_key="prior", plan=plan)
        plan_key = dict(user_id=self.context.user_id, plan_id=registered["plan_id"])
        snapshot = container.execution_plans.show(**plan_key)
        output = io.StringIO()
        with tempfile.NamedTemporaryFile(mode="w+", suffix=".json") as handle:
            json.dump(amounts, handle)
            handle.flush()
            code = main(["review-correction", "--user-id", self.context.user_id, "--correction-ref", corrected.entry_id,
                         "--db-path", str(self.db_path), "--report-root", self.temp_dir.name,
                         "--revised-growth", handle.name], stdout=output)
        self.assertEqual(code, 0, output.getvalue())
        self.assertEqual(json.loads(output.getvalue()), revised)
        self.assertEqual(container.execution_plans.show(**plan_key), snapshot)
        self.assertEqual(ledger.track_record(user_id=self.context.user_id), before)

    def test_start_links_handoff_and_preserves_user_isolation(self):
        workflow_run = self._create_workflow(
            "workflow:exploration:start"
        )

        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
            session_id="exploration:test",
        )

        linked = self.workflow_coordinator.get_workflow_run(
            workflow_run.workflow_run_id
        )
        assert linked is not None
        self.assertEqual(
            linked.exploration_session_id,
            session.session_id,
        )
        self.assertEqual(
            session.workflow_run_id,
            workflow_run.workflow_run_id,
        )
        self.assertEqual(session.handoff_id, workflow_run.handoff_id)
        self.assertEqual(
            session.decision_lanes,
            (DecisionLane.SUITABILITY,),
        )
        self.assertTrue(
            any(question.blocking for question in session.questions)
        )
        self.assertTrue(
            any(
                hypothesis.role
                is HypothesisRole.COUNTERARGUMENT
                for hypothesis in session.hypotheses
            )
        )
        ledger = self.exploration.list_ledger(
            self.context,
            session_id=session.session_id,
        )
        self.assertEqual(
            [item.entry_kind for item in ledger],
            [ExplorationLedgerEntryKind.SESSION_STARTED.value],
        )

        other = self.user_space.context_for_user(
            self.user_space.create_user("Other").user_id
        )
        self.assertIsNone(
            self.exploration.get_session(
                other,
                session_id=session.session_id,
            )
        )
        self.assertEqual(
            self.exploration.list_ledger(
                other,
                session_id=session.session_id,
            ),
            (),
        )
        with self.assertRaisesRegex(
            ValueError,
            "cannot be overwritten",
        ):
            self.workflow_coordinator.record_result(
                ResearchRunRequest(
                    task=self.task,
                    workflow_run_id=workflow_run.workflow_run_id,
                ),
                self._result(ResearchRunStatus.COMPLETE),
            )

    def test_append_only_history_and_session_survive_restart(self):
        workflow_run = self._create_workflow(
            "workflow:exploration:restart"
        )
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
            session_id="exploration:restart",
        )
        for question in session.questions:
            if not question.blocking:
                continue
            session = self.exploration.answer_question(
                self.context,
                session_id=session.session_id,
                question_id=question.question_id,
                answer="已验证或正式判定当前不可用。",
                evidence_refs=("evidence:question",),
            )

        thesis = next(
            item
            for item in session.hypotheses
            if item.role is HypothesisRole.THESIS
        )
        for status in (
            HypothesisStatus.SUPPORTED,
            HypothesisStatus.WEAKENED,
            HypothesisStatus.REJECTED,
        ):
            thesis = replace(
                thesis,
                status=status,
                supporting_evidence_refs=(
                    "evidence:thesis:support",
                ),
                counterevidence_refs=(
                    "evidence:thesis:counter",
                ),
                falsification_conditions=(
                    "核心收益来源无法持续。",
                ),
            )
            session = self.exploration.update_hypothesis(
                self.context,
                session_id=session.session_id,
                hypothesis=thesis,
                reason=f"Moved to {status.value}.",
            )
        for other_thesis in (
            item
            for item in session.hypotheses
            if (
                item.role is HypothesisRole.THESIS
                and item.hypothesis_id != thesis.hypothesis_id
            )
        ):
            session = self.exploration.update_hypothesis(
                self.context,
                session_id=session.session_id,
                hypothesis=replace(
                    other_thesis,
                    status=HypothesisStatus.SUPPORTED,
                    supporting_evidence_refs=(
                        "evidence:other-thesis",
                    ),
                    falsification_conditions=(
                        "该补充假设的预期观察不再出现。",
                    ),
                ),
                reason="Supplementary thesis evaluated.",
            )

        counterargument = next(
            item
            for item in session.hypotheses
            if item.role is HypothesisRole.COUNTERARGUMENT
        )
        session = self.exploration.update_hypothesis(
            self.context,
            session_id=session.session_id,
            hypothesis=replace(
                counterargument,
                status=HypothesisStatus.WEAKENED,
                counterevidence_refs=(
                    "evidence:counterargument",
                ),
            ),
            reason="Independent evidence weakened the counterargument.",
        )
        impact = HypothesisImpactRecord(
            hypothesis_id=thesis.hypothesis_id,
            impact=HypothesisImpact.REJECTS,
            rationale="Counterevidence invalidates persistence.",
        )
        session = self.exploration.add_round(
            self.context,
            session_id=session.session_id,
            round_result=(
                self._round(
                    impact,
                    as_of_date=self.task.as_of_date,
                )
            ),
        )
        session = self.exploration.mark_ready(
            self.context,
            session_id=session.session_id,
        )
        self.assertIs(
            session.status,
            ExplorationStatus.READY_FOR_REPORT,
        )

        history = [
            item.new_status
            for item in session.hypothesis_history
            if item.hypothesis_id == thesis.hypothesis_id
        ]
        self.assertEqual(
            history,
            [
                HypothesisStatus.ACTIVE,
                HypothesisStatus.SUPPORTED,
                HypothesisStatus.WEAKENED,
                HypothesisStatus.REJECTED,
            ],
        )
        ledger = self.exploration.list_ledger(
            self.context,
            session_id=session.session_id,
        )
        self.assertEqual(
            [item.sequence_no for item in ledger],
            list(range(1, len(ledger) + 1)),
        )
        self.assertEqual(
            ledger[-1].entry_kind,
            ExplorationLedgerEntryKind.READY_FOR_REPORT.value,
        )

        restarted_users = UserSpaceService(
            SQLiteUserSpaceRepository(self.db_path)
        )
        restarted_context = restarted_users.default_context()
        restarted_coordinator = (
            self._new_workflow_coordinator()
        )
        restarted = self._new_exploration_service(
            restarted_coordinator,
            restarted_users,
        )
        recovered = restarted.resume_for_workflow(
            restarted_context,
            workflow_run_id=workflow_run.workflow_run_id,
        )

        self.assertEqual(recovered, session)
        self.assertEqual(
            restarted.start_from_handoff(
                restarted_context,
                workflow_run_id=workflow_run.workflow_run_id,
            ),
            session,
        )

    def test_conflict_survives_restart_and_requires_new_targeted_evidence(self):
        run = self._create_workflow("workflow:exploration:conflict")
        session = self.exploration.start_from_handoff(self.context, workflow_run_id=run.workflow_run_id)
        thesis = next(item for item in session.hypotheses if item.role is HypothesisRole.THESIS)
        impact = HypothesisImpactRecord(
            thesis.hypothesis_id, HypothesisImpact.CONFLICT, "换基年使参与变放弃，哪一年的成本可持续？"
        )
        self.exploration.add_round(
            self.context, session_id=session.session_id,
            round_result=self._round(impact, as_of_date=self.task.as_of_date),
        )
        restarted = self._new_exploration_service(
            self._new_workflow_coordinator(), UserSpaceService(SQLiteUserSpaceRepository(self.db_path))
        )
        session = restarted.resume_for_workflow(self.context, workflow_run_id=run.workflow_run_id)
        question = session.questions[-1]
        self.assertTrue(question.blocking)
        self.assertEqual(question.reason, thesis.statement)
        self.assertEqual(question.text, impact.rationale)
        self.assertEqual(question.evidence_refs, ("evidence:round",))
        review = session.conflict_review()
        self.assertIn(thesis.statement, review["gaps"][0])
        self.assertIn("evidence:round", review["gaps"][0])
        self.assertIn(question.question_id, review["next_actions"][0])
        session = restarted.record_query_result(
            self.context, session_id=session.session_id, question_id=question.question_id,
            query_id="query:unsupported", outcome="unsupported", summary="暂不支持",
            evidence_refs=(), plan_payload={}, result_payload={}, defer_question=True,
        )
        self.assertEqual(session.questions[-1].status, question.status)
        with self.assertRaisesRegex(ValueError, "换基年"):
            restarted.mark_ready(self.context, session_id=session.session_id)
        with self.assertRaisesRegex(ValueError, "延期"):
            restarted.defer_question(self.context, session_id=session.session_id,
                                     question_id=question.question_id, reason="暂缺")
        with self.assertRaisesRegex(ValueError, "须先"):
            restarted.update_hypothesis(self.context, session_id=session.session_id,
                                        hypothesis=replace(thesis, status=HypothesisStatus.SUPPORTED), reason="沿用")
        for ref in ("evidence:round", "evidence:other-session"):
            with self.assertRaisesRegex(ValueError, "新发现"):
                restarted.answer_question(self.context, session_id=session.session_id,
                                          question_id=question.question_id, answer="仍可参与", evidence_refs=(ref,))

    def test_ready_gate_requires_tracks_falsification_and_counterargument(self):
        workflow_run = self._create_workflow(
            "workflow:exploration:gates"
        )
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
        )
        with self.assertRaisesRegex(ValueError, "round"):
            self.exploration.mark_ready(
                self.context,
                session_id=session.session_id,
            )

        thesis = next(
            item
            for item in session.hypotheses
            if item.role is HypothesisRole.THESIS
        )
        session = self.exploration.add_round(
            self.context,
            session_id=session.session_id,
            round_result=self._round(
                HypothesisImpactRecord(
                    hypothesis_id=thesis.hypothesis_id,
                    impact=HypothesisImpact.SUPPORTS,
                    rationale="One finding supports the thesis.",
                ),
                as_of_date=self.task.as_of_date,
            ),
        )
        with self.assertRaisesRegex(
            ValueError,
            "blocking questions",
        ):
            self.exploration.mark_ready(
                self.context,
                session_id=session.session_id,
            )
        for question in session.questions:
            if question.blocking:
                session = self.exploration.defer_question(
                    self.context,
                    session_id=session.session_id,
                    question_id=question.question_id,
                    reason="正式不可回答，保留缺口。",
                )
        with self.assertRaisesRegex(
            ValueError,
            "falsification conditions",
        ):
            self.exploration.mark_ready(
                self.context,
                session_id=session.session_id,
            )

    def test_blocked_workflow_cannot_start_exploration(self):
        workflow_run, handoff = (
            self.workflow_coordinator.record_result(
                ResearchRunRequest(
                    task=self.task,
                    workflow_run_id="workflow:exploration:blocked",
                ),
                self._result(
                    ResearchRunStatus.BLOCKED,
                    execution_gaps=(
                        ResearchExecutionGap(
                            module="data_access",
                            code="required_data_missing",
                            message="Required data are missing.",
                            blocking=True,
                        ),
                    ),
                ),
            )
        )
        self.assertIsNone(handoff)

        with self.assertRaisesRegex(ValueError, "no baseline handoff"):
            self.exploration.start_from_handoff(
                self.context,
                workflow_run_id=workflow_run.workflow_run_id,
            )

    def test_ledger_rows_cannot_be_updated(self):
        workflow_run = self._create_workflow(
            "workflow:exploration:append-only"
        )
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
        )
        ledger = self.exploration.list_ledger(
            self.context,
            session_id=session.session_id,
        )

        with sqlite3.connect(self.db_path) as conn:
            with self.assertRaisesRegex(
                sqlite3.IntegrityError,
                "append-only",
            ):
                conn.execute(
                    """
                    UPDATE research_exploration_ledger_entries
                    SET entry_kind = 'rewritten'
                    WHERE entry_id = ?
                    """,
                    [ledger[0].entry_id],
                )

    def test_question_bound_query_updates_session_and_ledger(self):
        workflow_run = self._create_workflow(
            "workflow:query:success"
        )
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
        )
        question = next(
            item for item in session.questions if item.blocking
        )
        query_service = ResearchExplorationQueryService(
            capability_registry=default_capability_registry(),
            router=ResearchQueryRouter(
                {
                    ResearchQueryRoute.DATA_ACCESS: (
                        _StaticQueryHandler(
                            ResearchQueryHandlerOutput(
                                outcome=(
                                    ResearchQueryOutcome.SUCCESS
                                ),
                                summary="Expected records were found.",
                                evidence_refs=(
                                    "evidence:query:success",
                                ),
                                evidence_tier=EvidenceTier.DERIVED,
                            )
                        )
                    )
                }
            ),
            exploration=self.exploration,
        )
        plan = self._plan(
            session_id=session.session_id,
            question_id=question.question_id,
            query_id="query:success",
            capability_id=CAPABILITY_DATASET_QUERY,
            route=ResearchQueryRoute.DATA_ACCESS,
        )

        execution = query_service.execute(
            self.context,
            session_id=session.session_id,
            plan=plan,
        )

        updated_question = next(
            item
            for item in execution.session.questions
            if item.question_id == question.question_id
        )
        self.assertIs(updated_question.status, QuestionStatus.OPEN)
        self.assertEqual(
            updated_question.query_ids,
            (plan.query_id,),
        )
        self.assertEqual(
            updated_question.last_query_outcome,
            ResearchQueryOutcome.SUCCESS.value,
        )
        self.assertEqual(
            execution.result.findings[0].track,
            question.track,
        )
        ledger = self.exploration.list_ledger(
            self.context,
            session_id=session.session_id,
        )
        self.assertEqual(
            ledger[-1].entry_kind,
            ExplorationLedgerEntryKind.QUERY_EXECUTED.value,
        )
        self.assertEqual(
            ledger[-1].payload["plan"]["expected_evidence"],
            ["requested public records"],
        )
        with self.assertRaisesRegex(
            ValueError,
            "already recorded",
        ):
            query_service.execute(
                self.context,
                session_id=session.session_id,
                plan=plan,
            )
        answered = self.exploration.answer_question(
            self.context,
            session_id=session.session_id,
            question_id=question.question_id,
            answer=(
                "Agent interpreted the query evidence against "
                "the completion criteria."
            ),
            evidence_refs=execution.result.evidence_refs,
        )
        restarted_users = UserSpaceService(
            SQLiteUserSpaceRepository(self.db_path)
        )
        restarted = self._new_exploration_service(
            self._new_workflow_coordinator(),
            restarted_users,
        )
        self.assertEqual(
            restarted.resume_for_workflow(
                restarted_users.default_context(),
                workflow_run_id=workflow_run.workflow_run_id,
            ),
            answered,
        )
        with self.assertRaisesRegex(
            ValueError,
            "no longer open",
        ):
            query_service.execute(
                self.context,
                session_id=session.session_id,
                plan=replace(plan, query_id="query:after-answer"),
            )

    def test_data_query_distinguishes_business_empty_and_remote_failure(self):
        workflow_run = self._create_workflow(
            "workflow:query:classification"
        )
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
        )
        question = session.questions[0]
        plan = self._plan(
            session_id=session.session_id,
            question_id=question.question_id,
            query_id="query:classification",
            capability_id=CAPABILITY_DATASET_QUERY,
            route=ResearchQueryRoute.DATA_ACCESS,
            parameters={
                "dataset": "stock_daily_bars",
                "start_date": "2026-08-01",
                "end_date": "2026-12-31",
            },
        )
        empty_service = _FakeDataAccess(
            response=DataAccessResponse(
                asset=self.asset,
                dataset="stock_daily_bars",
                records=(),
                complete=True,
                metadata={"empty_sources": ["source-a"]},
            )
        )
        empty_handler = DataAccessQueryHandler(empty_service)
        remote_handler = DataAccessQueryHandler(
            _FakeDataAccess(
                error=DataAccessFetchError(
                    "all providers failed",
                    {"source-a": "timeout"},
                )
            )
        )

        business_empty = empty_handler.execute(
            plan=plan,
            session=session,
            context=self.context,
        )
        remote_failure = remote_handler.execute(
            plan=plan,
            session=session,
            context=self.context,
        )

        self.assertIs(
            business_empty.outcome,
            ResearchQueryOutcome.BUSINESS_EMPTY,
        )
        self.assertIs(
            business_empty.gap_kind,
            ExplorationGapKind.BUSINESS_EMPTY,
        )
        self.assertEqual(
            empty_service.request.end_date,
            self.task.as_of_date,
        )
        self.assertIs(
            remote_failure.outcome,
            ResearchQueryOutcome.REMOTE_FAILURE,
        )
        self.assertIs(
            remote_failure.gap_kind,
            ExplorationGapKind.REMOTE_FAILURE,
        )

    def test_question_required_capability_is_enforced_before_routing(self):
        workflow_run = self._create_workflow(
            "workflow:query:required-capability"
        )
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
        )
        session = self.exploration.add_question(
            self.context,
            session_id=session.session_id,
            question=ExplorationQuestion(
                question_id="question:event-only",
                text="哪些正式事件会改变当前判断？",
                reason="Test explicit capability binding.",
                blocking=False,
                track=ExplorationTrack.GENERAL,
                required_capability=CAPABILITY_EVENT_QUERY,
            ),
        )
        handler = _CountingQueryHandler()
        query_service = ResearchExplorationQueryService(
            capability_registry=default_capability_registry(),
            router=ResearchQueryRouter(
                {
                    ResearchQueryRoute.DATA_ACCESS: handler,
                }
            ),
            exploration=self.exploration,
        )
        plan = self._plan(
            session_id=session.session_id,
            question_id="question:event-only",
            query_id="query:wrong-capability",
            capability_id=CAPABILITY_DATASET_QUERY,
            route=ResearchQueryRoute.DATA_ACCESS,
        )

        with self.assertRaisesRegex(
            ValueError,
            "does not match question",
        ):
            query_service.execute(
                self.context,
                session_id=session.session_id,
                plan=plan,
            )
        self.assertEqual(handler.call_count, 0)

    def test_blocking_question_cannot_close_without_evidence(self):
        workflow_run = self._create_workflow(
            "workflow:question:evidence-gate"
        )
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
        )
        question = next(
            item for item in session.questions if item.blocking
        )

        with self.assertRaisesRegex(
            ValueError,
            "requires evidence_refs",
        ):
            self.exploration.answer_question(
                self.context,
                session_id=session.session_id,
                question_id=question.question_id,
                answer="Unsupported assertion without evidence.",
            )

    def test_unsupported_route_creates_capability_gap(self):
        self.task = replace(
            self.task,
            profile_id=PROFILE_EXCHANGE_FUND,
        )
        workflow_run = self._create_workflow(
            "workflow:query:unsupported"
        )
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
        )
        question = session.questions[0]
        query_service = ResearchExplorationQueryService(
            capability_registry=default_capability_registry(),
            router=ResearchQueryRouter({}),
            exploration=self.exploration,
        )
        plan = self._plan(
            session_id=session.session_id,
            question_id=question.question_id,
            query_id="query:unsupported",
            capability_id=CAPABILITY_PEER_QUERY,
            route=ResearchQueryRoute.PEER_ANALYSIS,
        )

        execution = query_service.execute(
            self.context,
            session_id=session.session_id,
            plan=plan,
        )

        self.assertIs(
            execution.result.outcome,
            ResearchQueryOutcome.UNSUPPORTED,
        )
        self.assertIsNotNone(execution.result.gap)
        assert execution.result.gap is not None
        self.assertIs(
            execution.result.gap.kind,
            ExplorationGapKind.CAPABILITY,
        )
        updated_question = next(
            item
            for item in execution.session.questions
            if item.question_id == question.question_id
        )
        self.assertIs(
            updated_question.status,
            QuestionStatus.DEFERRED,
        )
        self.assertEqual(
            execution.session.query_gaps,
            (execution.result.gap,),
        )

    def test_external_official_source_is_registered_without_fetching(self):
        workflow_run = self._create_workflow(
            "workflow:query:external"
        )
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
        )
        question = session.questions[0]
        query_service = ResearchExplorationQueryService(
            capability_registry=default_capability_registry(),
            router=ResearchQueryRouter(
                {
                    ResearchQueryRoute.EXTERNAL_OFFICIAL_WEB: (
                        ExternalOfficialWebQueryHandler()
                    )
                }
            ),
            exploration=self.exploration,
        )
        plan = self._plan(
            session_id=session.session_id,
            question_id=question.question_id,
            query_id="query:external",
            capability_id=CAPABILITY_EXTERNAL_OFFICIAL_WEB,
            route=ResearchQueryRoute.EXTERNAL_OFFICIAL_WEB,
            parameters={
                "url": "https://example.gov.cn/disclosure/1",
                "title": "官方披露",
                "source_name": "示例监管机构",
                "published_at": "2026-08-20",
                "content_excerpt": "经 Agent 阅读的官方原文摘录。",
            },
        )

        execution = query_service.execute(
            self.context,
            session_id=session.session_id,
            plan=plan,
        )

        self.assertIs(
            execution.result.outcome,
            ResearchQueryOutcome.SUCCESS,
        )
        self.assertTrue(
            execution.result.evidence_refs[0].startswith(
                "evidence:external:"
            )
        )
        self.assertTrue(
            execution.result.metadata["registration_only"]
        )

    def test_event_query_clamps_cutoff_and_uses_derived_tier(self):
        workflow_run = self._create_workflow(
            "workflow:query:event-cutoff"
        )
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
        )
        service = _FakeEventService()
        handler = EventKnowledgeQueryHandler(service)
        plan = self._plan(
            session_id=session.session_id,
            question_id=session.questions[0].question_id,
            query_id="query:event-cutoff",
            capability_id=CAPABILITY_EVENT_QUERY,
            route=ResearchQueryRoute.EVENT_KNOWLEDGE,
            parameters={
                "end_date": "2026-12-31",
            },
        )

        output = handler.execute(
            plan=plan,
            session=session,
            context=self.context,
        )

        self.assertEqual(
            service.end_date,
            self.task.as_of_date,
        )
        self.assertIs(
            output.evidence_tier,
            EvidenceTier.DERIVED,
        )
        self.assertEqual(
            output.metadata["events"][0]["title"],
            "半年度业绩披露",
        )

    def test_benchmark_data_access_failure_is_remote_failure(self):
        workflow_run = self._create_workflow(
            "workflow:query:benchmark-remote"
        )
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
        )
        handler = BenchmarkQueryHandler(
            _FailingBenchmarkService()
        )
        plan = self._plan(
            session_id=session.session_id,
            question_id=session.questions[0].question_id,
            query_id="query:benchmark-remote",
            capability_id=CAPABILITY_BENCHMARK_QUERY,
            route=ResearchQueryRoute.BENCHMARK_ANALYSIS,
            parameters={
                "start_date": "2026-08-01",
                "end_date": "2026-08-23",
            },
        )

        output = handler.execute(
            plan=plan,
            session=session,
            context=self.context,
        )

        self.assertIs(
            output.outcome,
            ResearchQueryOutcome.REMOTE_FAILURE,
        )

    def test_open_fund_benchmark_uses_composite_public_route(self):
        workflow_run = self._create_workflow(
            "workflow:query:open-fund-benchmark"
        )
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
        )
        session = replace(
            session,
            task=replace(
                session.task,
                profile_id=PROFILE_OPEN_FUND,
            ),
        )
        benchmark_service = _OpenFundBenchmarkService()
        handler = BenchmarkQueryHandler(
            benchmark_service,
            open_fund_data_access=_OpenFundDataAccess(),
            open_fund_research=_OpenFundResearchService(),
            open_fund_resolver=_OpenFundResolver(),
        )
        plan = self._plan(
            session_id=session.session_id,
            question_id=session.questions[0].question_id,
            query_id="query:open-fund-benchmark",
            capability_id=CAPABILITY_BENCHMARK_QUERY,
            route=ResearchQueryRoute.BENCHMARK_ANALYSIS,
            parameters={
                "start_date": "2026-08-01",
                "end_date": "2026-08-23",
            },
        )

        output = handler.execute(
            plan=plan,
            session=session,
            context=self.context,
        )

        self.assertIs(
            output.outcome,
            ResearchQueryOutcome.SUCCESS,
        )
        self.assertEqual(
            benchmark_service.composite_call_count,
            1,
        )

    def test_open_fund_malformed_definition_is_classified(self):
        workflow_run = self._create_workflow(
            "workflow:query:open-fund-definition"
        )
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
        )
        session = replace(
            session,
            task=replace(
                session.task,
                profile_id=PROFILE_OPEN_FUND,
            ),
        )
        handler = BenchmarkQueryHandler(
            _OpenFundBenchmarkService(),
            open_fund_data_access=_OpenFundDataAccess(),
            open_fund_research=_OpenFundResearchService(),
            open_fund_resolver=_FailingOpenFundResolver(),
        )
        plan = self._plan(
            session_id=session.session_id,
            question_id=session.questions[0].question_id,
            query_id="query:open-fund-definition",
            capability_id=CAPABILITY_BENCHMARK_QUERY,
            route=ResearchQueryRoute.BENCHMARK_ANALYSIS,
            parameters={
                "start_date": "2026-08-01",
                "end_date": "2026-08-23",
            },
        )

        output = handler.execute(
            plan=plan,
            session=session,
            context=self.context,
        )

        self.assertIs(
            output.outcome,
            ResearchQueryOutcome.FAILED,
        )
        self.assertEqual(
            output.gap_code,
            "benchmark_definition_incomplete",
        )

    def test_open_fund_nav_remote_failure_is_not_business_empty(self):
        workflow_run = self._create_workflow(
            "workflow:query:open-fund-nav-remote"
        )
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
        )
        session = replace(
            session,
            task=replace(
                session.task,
                profile_id=PROFILE_OPEN_FUND,
            ),
        )
        handler = BenchmarkQueryHandler(
            _OpenFundBenchmarkService(),
            open_fund_data_access=_OpenFundDataAccess(
                _FakeNavResponse(
                    records=(),
                    provider_errors={"fund-source": "timeout"},
                )
            ),
            open_fund_research=_OpenFundResearchService(),
            open_fund_resolver=_OpenFundResolver(),
        )
        plan = self._plan(
            session_id=session.session_id,
            question_id=session.questions[0].question_id,
            query_id="query:open-fund-nav-remote",
            capability_id=CAPABILITY_BENCHMARK_QUERY,
            route=ResearchQueryRoute.BENCHMARK_ANALYSIS,
            parameters={
                "start_date": "2026-08-01",
                "end_date": "2026-08-23",
            },
        )

        output = handler.execute(
            plan=plan,
            session=session,
            context=self.context,
        )

        self.assertIs(
            output.outcome,
            ResearchQueryOutcome.REMOTE_FAILURE,
        )

    def test_open_fund_unresolved_definition_is_classified(self):
        workflow_run = self._create_workflow(
            "workflow:query:open-fund-unresolved"
        )
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
        )
        session = replace(
            session,
            task=replace(
                session.task,
                profile_id=PROFILE_OPEN_FUND,
            ),
        )
        handler = BenchmarkQueryHandler(
            _IncompleteOpenFundBenchmarkService(),
            open_fund_data_access=_OpenFundDataAccess(),
            open_fund_research=_OpenFundResearchService(),
            open_fund_resolver=_OpenFundResolver(),
        )
        plan = self._plan(
            session_id=session.session_id,
            question_id=session.questions[0].question_id,
            query_id="query:open-fund-unresolved",
            capability_id=CAPABILITY_BENCHMARK_QUERY,
            route=ResearchQueryRoute.BENCHMARK_ANALYSIS,
            parameters={
                "start_date": "2026-08-01",
                "end_date": "2026-08-23",
            },
        )

        output = handler.execute(
            plan=plan,
            session=session,
            context=self.context,
        )

        self.assertIs(
            output.outcome,
            ResearchQueryOutcome.FAILED,
        )
        self.assertEqual(
            output.gap_code,
            "benchmark_definition_incomplete",
        )

    def test_document_query_preserves_conservative_evidence_tier(self):
        workflow_run = self._create_workflow(
            "workflow:query:evidence-tier"
        )
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
        )
        service = _FakeEvidenceService("third_party")
        handler = ResearchEvidenceQueryHandler(service)
        plan = self._plan(
            session_id=session.session_id,
            question_id=session.questions[0].question_id,
            query_id="query:evidence-tier",
            capability_id=CAPABILITY_OFFICIAL_DOCUMENT_QUERY,
            route=ResearchQueryRoute.RESEARCH_EVIDENCE,
            parameters={
                "start_date": "2026-08-01",
                "end_date": "2026-12-31",
            },
        )

        output = handler.execute(
            plan=plan,
            session=session,
            context=self.context,
        )

        self.assertIs(
            output.evidence_tier,
            EvidenceTier.SECONDARY,
        )
        self.assertEqual(
            output.metadata["items"][0]["title"],
            "第三方深度报告",
        )
        self.assertEqual(
            output.metadata["items"][0]["tier"],
            "third_party",
        )
        self.assertEqual(
            service.parameters["end_date"],
            self.task.as_of_date,
        )

    def test_data_and_industry_queries_return_values(self):
        workflow_run = self._create_workflow("workflow:query:values")
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
        )
        question_id = session.questions[0].question_id
        data_plan = self._plan(
            session_id=session.session_id,
            question_id=question_id,
            query_id="query:values:data",
            capability_id=CAPABILITY_DATASET_QUERY,
            route=ResearchQueryRoute.DATA_ACCESS,
            parameters={
                "dataset": "stock_daily_bars",
                "start_date": "2026-08-01",
                "end_date": "2026-08-20",
            },
        )
        industry_plan = self._plan(
            session_id=session.session_id,
            question_id=question_id,
            query_id="query:values:industry",
            capability_id=CAPABILITY_INDUSTRY_QUERY,
            route=ResearchQueryRoute.INDUSTRY_ANALYSIS,
        )

        data_output = DataAccessQueryHandler(
            _FakeDataAccess(
                response=DataAccessResponse(
                    asset=self.asset,
                    dataset="stock_daily_bars",
                    records=(
                        {"trade_date": "2026-08-19", "close": 10.0},
                        {"trade_date": "2026-08-20", "close": 10.5},
                    ),
                    complete=True,
                    coverage_start="2026-08-19",
                    coverage_end="2026-08-20",
                )
            )
        ).execute(
            plan=data_plan,
            session=session,
            context=self.context,
        )
        industry_output = IndustryAnalysisQueryHandler(
            SimpleNamespace(get_industry=lambda **kwargs: None),
            profile_assignment=SimpleNamespace(
                get_assignment=lambda asset_id, *, as_of_date: (
                    SimpleNamespace(
                        industry_name="酒、饮料和精制茶制造业",
                        source="baostock:csrc_industry",
                        profile_id=PROFILE_ORDINARY_COMPANY,
                        effective_date=as_of_date,
                    )
                ),
            ),
        ).execute(
            plan=industry_plan,
            session=session,
            context=self.context,
        )

        self.assertEqual(
            data_output.metadata["latest_records"][-1]["close"],
            10.5,
        )
        self.assertEqual(
            data_output.metadata["coverage_end"],
            "2026-08-20",
        )
        self.assertIs(
            industry_output.outcome,
            ResearchQueryOutcome.PARTIAL,
        )
        self.assertEqual(
            industry_output.metadata["industry_name"],
            "酒、饮料和精制茶制造业",
        )
        self.assertEqual(
            industry_output.gap_code,
            "peer_industry_assignment_missing",
        )

    def test_seed_hypotheses_follow_declaring_decision_lane(self):
        handoff = SimpleNamespace(
            candidate_hypotheses=(
                "盈利质量能够持续而非仅由一次性因素驱动。",
                "当前市场状态提供了可执行且有失效条件的窗口。",
                "在显式风险预算下存在可承受的非零仓位区间。",
            )
        )

        hypotheses = _seed_hypotheses(
            handoff,
            (
                DecisionLane.TIMING,
                DecisionLane.SUITABILITY,
                DecisionLane.POSITION_SIZING,
            ),
        )

        self.assertEqual(
            [item.track for item in hypotheses[:3]],
            [
                ExplorationTrack.SUITABILITY,
                ExplorationTrack.TIMING,
                ExplorationTrack.POSITION_SIZING,
            ],
        )

    def test_brief_binds_to_run_without_brief_on_first_session(self):
        workflow_run, _ = self.workflow_coordinator.record_result(
            ResearchRunRequest(
                task=self.task,
                workflow_run_id="workflow:brief:bind",
                decision_lanes=(DecisionLane.SUITABILITY,),
            ),
            self._result(ResearchRunStatus.COMPLETE),
        )
        self.assertIsNone(workflow_run.decision_brief_id)
        state = ResearchStateService(
            SQLiteResearchStateRepository(self.db_path),
            self.user_space,
            self.master_data,
        )
        brief = state.save_decision_brief(
            self.context,
            asset_id=self.asset.asset_id,
            decision_intent=DecisionIntent.EVALUATE_PURCHASE,
            decision_lanes=(DecisionLane.SUITABILITY,),
            horizon=ResearchHorizon.MEDIUM_LONG,
            as_of_date=self.task.as_of_date,
        )

        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
            decision_brief=brief,
        )
        bound = self.workflow_coordinator.get_workflow_run(
            workflow_run.workflow_run_id
        )

        self.assertEqual(session.decision_brief_id, brief.brief_id)
        self.assertEqual(bound.decision_brief_id, brief.brief_id)

    def test_answered_question_resolves_its_blocking_query_gap(self):
        gap = ExplorationQueryGap(
            query_id="query:a",
            capability_id=CAPABILITY_INDUSTRY_QUERY,
            kind=ExplorationGapKind.BUSINESS_EMPTY,
            code="peer_industry_assignment_missing",
            message="no peer industry",
            blocking=True,
        )
        session = ResearchExplorationSession(
            session_id="exploration:gaps",
            task=self.task,
            baseline_path=None,
            questions=(
                ExplorationQuestion(
                    question_id="q:open",
                    text="open",
                    reason="r",
                    blocking=True,
                    query_ids=("query:b",),
                ),
                ExplorationQuestion(
                    question_id="q:done",
                    text="done",
                    reason="r",
                    blocking=True,
                    status=QuestionStatus.ANSWERED,
                    answer="answered with other evidence",
                    evidence_refs=("evidence:x",),
                    query_ids=("query:a",),
                ),
            ),
            query_gaps=(gap, replace(gap, query_id="query:b")),
        )

        self.assertEqual(
            [item.query_id for item in session.unresolved_blocking_query_gaps()],
            ["query:b"],
        )

    def test_portfolio_query_excludes_post_cutoff_snapshots(self):
        workflow_run = self._create_workflow(
            "workflow:query:portfolio-cutoff"
        )
        session = self.exploration.start_from_handoff(
            self.context,
            workflow_run_id=workflow_run.workflow_run_id,
        )
        handler = PortfolioRiskQueryHandler(
            _FakePortfolioService()
        )
        plan = self._plan(
            session_id=session.session_id,
            question_id=session.questions[0].question_id,
            query_id="query:portfolio-cutoff",
            capability_id=CAPABILITY_PORTFOLIO_QUERY,
            route=ResearchQueryRoute.PORTFOLIO_RISK,
            parameters={"operation": "list_snapshots"},
        )

        output = handler.execute(
            plan=plan,
            session=session,
            context=self.context,
        )

        self.assertEqual(
            output.metadata["snapshot_ids"],
            ["snapshot:past"],
        )

    def _create_workflow(self, workflow_run_id):
        workflow_run, handoff = (
            self.workflow_coordinator.record_result(
                ResearchRunRequest(
                    task=self.task,
                    workflow_run_id=workflow_run_id,
                    decision_brief_id="decision-brief:test",
                    decision_lanes=(DecisionLane.SUITABILITY,),
                ),
                self._result(ResearchRunStatus.COMPLETE),
            )
        )
        self.assertIsNotNone(handoff)
        return workflow_run

    def _result(
        self,
        status,
        *,
        execution_gaps=(),
    ):
        report = (
            None
            if status is ResearchRunStatus.BLOCKED
            else SimpleNamespace(
                fact_sections=(
                    SimpleNamespace(section_id="identity"),
                ),
                gaps=(),
            )
        )
        return SimpleNamespace(
            task=self.task,
            status=status,
            report_path=Path("report") / "baseline.md",
            execution=SimpleNamespace(
                gaps=execution_gaps,
                phases=(),
            ),
            report=report,
            review=SimpleNamespace(findings=()),
        )

    def _round(self, impact, *, as_of_date):
        finding = ResearchFinding(
            finding_id=f"finding:{_impact_suffix(impact)}",
            text="结构化发现影响核心论文。",
            kind=ResearchFindingKind.FACT,
            as_of_date=as_of_date,
            track=ExplorationTrack.SUITABILITY,
            evidence_refs=("evidence:round",),
            source_tier=EvidenceTier.PRIMARY,
            hypothesis_impacts=(impact,),
        )
        return ResearchExplorationRound(
            round_id=f"round:{_impact_suffix(impact)}",
            objective="验证适配性论文",
            queries=("官方资料查询",),
            findings=(finding.text,),
            evidence_refs=finding.evidence_refs,
            structured_findings=(finding,),
            next_step="继续验证反方或准备报告门禁。",
        )

    def _plan(
        self,
        *,
        session_id,
        question_id,
        query_id,
        capability_id,
        route,
        parameters=None,
    ):
        return ResearchQueryPlan(
            query_id=query_id,
            session_id=session_id,
            question_id=question_id,
            capability_id=capability_id,
            route=route,
            expected_evidence=("requested public records",),
            completion_criteria=(
                "Evidence directly addresses the question."
            ),
            as_of_date=self.task.as_of_date,
            parameters=parameters or {},
        )

    def _new_workflow_coordinator(self):
        return ResearchWorkflowCoordinator(
            master_data=self.master_data,
            capability_registry=default_capability_registry(),
            repository=SQLiteResearchWorkflowRepository(
                self.db_path
            ),
            exploration_repository=SQLiteResearchStateRepository(
                self.db_path
            ),
        )

    def _new_exploration_service(
        self,
        coordinator,
        user_space,
    ):
        return PersistentResearchExplorationService(
            repository=SQLiteResearchStateRepository(
                self.db_path
            ),
            workflow_coordinator=coordinator,
            user_space=user_space,
        )


def _impact_suffix(impact):
    return f"{impact.hypothesis_id}:{impact.impact.value}"


class _StaticQueryHandler:
    def __init__(self, output):
        self.output = output

    def execute(self, **kwargs):
        del kwargs
        return self.output


class _CountingQueryHandler:
    def __init__(self):
        self.call_count = 0

    def execute(self, **kwargs):
        del kwargs
        self.call_count += 1
        raise AssertionError("handler must not be called")


class _FakeDataAccess:
    def __init__(self, *, response=None, error=None):
        self.response = response
        self.error = error
        self.request = None

    def get(self, request):
        self.request = request
        if self.error is not None:
            raise self.error
        return self.response


class _FakeEventService:
    def __init__(self):
        self.end_date = None

    def list_events(
        self,
        asset_id,
        *,
        start_date=None,
        end_date=None,
        event_type=None,
    ):
        del asset_id, start_date, event_type
        self.end_date = end_date
        return [_FakeEvent("event:one")]


class _FakeEvent:
    def __init__(self, event_id):
        self.event_id = event_id
        self.event_type = "earnings"
        self.event_date = "2026-08-20"
        self.title = "半年度业绩披露"
        self.summary = "营业收入同比增长"
        self.source = "cninfo"
        self.source_url = "https://example.test/event"
        self.confidence = 0.9


class _FailingBenchmarkService:
    def compare(self, **kwargs):
        del kwargs
        raise DataAccessFetchError("benchmark provider timeout")


class _OpenFundBenchmarkService:
    def __init__(self):
        self.composite_call_count = 0

    def compare_composite(self, **kwargs):
        del kwargs
        self.composite_call_count += 1
        return _FakeBenchmarkResult()


class _IncompleteOpenFundBenchmarkService:
    def compare_composite(self, **kwargs):
        del kwargs
        raise BenchmarkDefinitionIncompleteError(
            "benchmark definition has unresolved components"
        )


class _OpenFundDataAccess:
    def __init__(self, response=None):
        self.response = response or _FakeNavResponse()

    def get(self, request):
        del request
        return self.response


class _OpenFundResearchService:
    def get_open_fund_profile_snapshot(self, **kwargs):
        del kwargs
        return _FakeOpenFundProfile()


class _OpenFundResolver:
    def resolve(self, profile):
        del profile
        return object()


class _FailingOpenFundResolver:
    def resolve(self, profile):
        del profile
        raise ValueError("unparseable benchmark weights")


class _FakeNavResponse:
    def __init__(
        self,
        *,
        records=None,
        provider_errors=None,
    ):
        self.records = (
            records
            if records is not None
            else (
                {
                    "trade_date": "2026-08-20",
                    "unit_nav": 1.0,
                },
            )
        )
        self.sources = ("official:fund",)
        self.complete = not provider_errors
        self.stale = False
        self.error = None
        self.metadata = {
            "provider_errors": provider_errors or {},
        }


class _FakeOpenFundProfile:
    benchmark_text = "80%×指数 + 20%×现金"


class _FakeBenchmarkResult:
    benchmark_asset_id = "composite:fund"
    benchmark_kind = BenchmarkKind.COMPOSITE
    aligned = type(
        "_Aligned",
        (),
        {"dates": ("2026-08-20",)},
    )()
    metrics = ()


class _FakeEvidenceService:
    def __init__(self, tier):
        self.tier = tier
        self.parameters = None

    def get_bundle(self, **kwargs):
        self.parameters = kwargs
        return _FakeEvidenceBundle(self.tier)


class _FakeEvidenceBundle:
    def __init__(self, tier):
        self.evidence = (
            _FakeEvidenceItem("evidence:third-party", tier),
        )
        self.events = ()
        self.document_states = ()
        self.sources = ("source:test",)
        self.complete = True
        self.errors = {}


class _FakeEvidenceItem:
    def __init__(self, evidence_id, tier):
        self.evidence_id = evidence_id
        self.tier = _FakeTier(tier)
        self.evidence_type = "research_report"
        self.title = "第三方深度报告"
        self.event_date = "2026-08-19"
        self.source = "eastmoney"
        self.source_url = "https://example.test/report"


class _FakeTier:
    def __init__(self, value):
        self.value = value


class _FakePortfolioService:
    def list_snapshots(self, context):
        del context
        return [
            _FakeSnapshot("snapshot:past", "2026-08-20"),
            _FakeSnapshot("snapshot:future", "2026-08-25"),
        ]


class _FakeSnapshot:
    def __init__(self, snapshot_id, as_of_date):
        self.snapshot_id = snapshot_id
        self.as_of_date = as_of_date


if __name__ == "__main__":
    unittest.main()
