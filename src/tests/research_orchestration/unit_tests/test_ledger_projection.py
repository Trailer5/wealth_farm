import sqlite3
import tempfile
import unittest
from contextlib import closing
from dataclasses import replace
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace

from src.research_contracts import (
    PROFILE_ORDINARY_COMPANY,
    ActionType,
    ClaimComparison,
    DecisionLane,
    PositionState,
    ProbabilityInterval,
    QuantityRuleKind,
    ResearchHorizon,
    TriggerKind,
)
from src.research_ledger import (
    LedgerScope,
    ResearchLedgerService,
    SQLiteResearchLedgerRepository,
)
from src.research_orchestration import (
    EntryPlanService,
    EntryPlanStatus,
    EvidenceTier,
    FinalDecisionLedgerRecorder,
    FinalDecisionOutcome,
    FinalDecisionReportAssemblyService,
    FinalDecisionReportRenderer,
    FinalDecisionReportService,
    FinalDecisionResearchReport,
    HypothesisImpact,
    HypothesisImpactRecord,
    HypothesisStatus,
    LedgerRecordingStatus,
    PositionAction,
    ResearchExplorationService,
    ResearchFindingKind,
    SuitabilityAction,
    SuitabilityAssessmentService,
    SuitabilityDimension,
    SuitabilityInputKind,
    final_report_source_ref,
    project_final_decision,
)
from src.research_orchestration.final_decision_models import (
    final_decision_report_id,
)
from src.research_orchestration.correction_review import review_correction
from src.research_orchestration.sqlite_repository import (
    SQLiteResearchWorkflowRepository,
)
from src.research_visualization import ReportArtifactService
from src.tests.research_orchestration.unit_tests.test_final_decision_report import (
    AS_OF,
    EVIDENCE_URL,
    _FakePortfolioRisk,
    _inputs,
    _namespace,
)
from src.tests.research_orchestration.unit_tests.test_suitability_assessment import _brief, _session


class FinalDecisionProjectionTest(unittest.TestCase):
    def setUp(self):
        self.inputs = _inputs()
        self.report = FinalDecisionReportAssemblyService(
            _FakePortfolioRisk()
        ).assemble(**self.inputs)

    def _project(self, report=None, *, benchmark="index:test", **changes):
        objects = {
            "suitability": self.inputs["suitability"],
            "entry_plan": self.inputs["entry_plan"],
            "position_plan": self.inputs["position_plan"],
        }
        objects.update(changes)
        return project_final_decision(
            report=report or self.report,
            benchmark_asset_id=benchmark,
            **objects,
        )

    def test_consider_and_wait_become_relative_view_and_conditional_buy(self):
        judgements = self._project()

        (view,) = judgements.views
        (action,) = judgements.actions
        self.assertEqual(view.claim.comparison, ClaimComparison.OUTPERFORM)
        self.assertEqual(view.settlement_rule.benchmark_id, "index:test")
        self.assertEqual(view.expires_on, "2029-08-23")
        self.assertIn("核心收益来源连续两个复核期失效。", view.falsifiers)
        self.assertEqual(action.action_type, ActionType.BUY)
        self.assertEqual(action.trigger.kind, TriggerKind.CONDITIONAL)
        self.assertEqual(
            action.trigger.observability_key,
            "valuation_and_operations",
        )
        self.assertEqual(
            action.quantity_rule.kind,
            QuantityRuleKind.UNAVAILABLE,
        )

    def test_watch_and_missing_benchmark_stay_non_directional(self):
        watch = _with_outcomes(
            self.report,
            suitability=FinalDecisionOutcome.SUITABILITY_WATCH,
        )

        self.assertIsNone(self._project(watch).views[0].claim)
        self.assertEqual(self._project(watch).actions, ())
        self.assertIsNone(self._project(benchmark=None).views[0].claim)
        self.assertIsNotNone(
            self._project(watch).views[0].settlement_rule
        )

    def test_no_buy_from_stale_timing_after_reassessment(self):
        for outcome in (FinalDecisionOutcome.SUITABILITY_AVOID, FinalDecisionOutcome.SUITABILITY_INSUFFICIENT):
            for timing in (FinalDecisionOutcome.TIMING_WAIT, FinalDecisionOutcome.TIMING_STAGE, FinalDecisionOutcome.TIMING_ACT):
                with self.subTest(outcome=outcome, timing=timing):
                    report = _with_outcomes(self.report, suitability=outcome, timing=timing)
                    self.assertEqual(self._project(report).actions, ())

    def test_avoid_without_timing_records_only_the_view(self):
        avoid = _with_outcomes(
            self.report,
            suitability=FinalDecisionOutcome.SUITABILITY_AVOID,
            timing=FinalDecisionOutcome.TIMING_NOT_APPLICABLE,
        )

        judgements = self._project(avoid)

        self.assertEqual(
            judgements.views[0].claim.comparison,
            ClaimComparison.UNDERPERFORM,
        )
        self.assertEqual(judgements.actions, ())

    def test_pre_publication_probability_reaches_report_and_view(self):
        inputs = _inputs()
        inputs["narrative"] = replace(
            inputs["narrative"],
            claim_probability=ProbabilityInterval(
                Decimal("0.55"),
                Decimal("0.7"),
            ),
        )
        report = FinalDecisionReportAssemblyService(
            _FakePortfolioRisk()
        ).assemble(**inputs)

        markdown = FinalDecisionReportRenderer().render(report)
        (view,) = self._project(report).views

        self.assertIn("发布前概率区间：55%—70%", markdown)
        self.assertEqual(view.probability, report.claim_probability)
        with self.assertRaisesRegex(ValueError, "consider or avoid"):
            _with_outcomes(
                report,
                suitability=FinalDecisionOutcome.SUITABILITY_WATCH,
            )

    def test_act_on_held_position_adds_with_position_plan_quantity(self):
        report = _with_outcomes(
            self.report,
            timing=FinalDecisionOutcome.TIMING_ACT,
            position_sizing=FinalDecisionOutcome.POSITION_AVAILABLE,
        )
        held = _with_position_state(report, PositionState.HELD)

        (action,) = self._project(
            held,
            position_plan=_namespace(
                self.inputs["position_plan"],
                action=PositionAction.WAIT,
            ),
        ).actions

        self.assertEqual(action.action_type, ActionType.ADD)
        self.assertEqual(action.trigger.kind, TriggerKind.SCHEDULED)
        self.assertEqual(action.trigger.scheduled_on, AS_OF)
        self.assertEqual(
            action.quantity_rule.reference,
            report.position_plan_id,
        )


class FinalDecisionLedgerRecordingTest(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        (self.root / "测试标的-基础研究包-2026-08-24.md").write_text(
            "# 基础研究包\n",
            encoding="utf-8",
            newline="\n",
        )
        self.db_path = self.root / "ledger.sqlite3"
        self.ledger = ResearchLedgerService(
            SQLiteResearchLedgerRepository(self.db_path)
        )
        self.attestations = []

    def tearDown(self):
        self.temp_dir.cleanup()

    def _publish(self, ledger, inputs=None):
        recorder = FinalDecisionLedgerRecorder(
            ledger=ledger,
            publications=SimpleNamespace(
                list_final_publications=lambda: tuple(self.attestations)
            ),
        )
        service = FinalDecisionReportService(
            publisher=ReportArtifactService(self.root),
            publication_recorder=SimpleNamespace(
                record_final_publication=self.attestations.append
            ),
            ledger_recorder=recorder,
        )
        return service.assemble_and_publish(**(inputs or _inputs())), recorder

    def _explore_pricing(self, impact):
        inputs = _inputs()
        sample = _session(PROFILE_ORDINARY_COMPANY, SuitabilityInputKind.COMPANY_FUNDAMENTALS)
        task = replace(sample.task, asset_id="stock:test", as_of_date=AS_OF, horizon=ResearchHorizon.LONG)
        service = ResearchExplorationService()
        session = service.start(
            session_id="session:test", task=task, baseline_path=Path(inputs["handoff"].report_path),
            user_id="user:test", workflow_run_id="workflow:test", handoff_id="handoff:test",
            decision_brief_id="brief:test", decision_lanes=sample.decision_lanes,
            questions=sample.questions,
            hypotheses=tuple(replace(item, supporting_evidence_refs=(EVIDENCE_URL,), counterevidence_refs=())
                             for item in sample.hypotheses),
        )
        rationale = ("两种基年均可参与，差异只影响余量。" if impact is HypothesisImpact.NO_REVERSAL
                     else "换基年使参与变成放弃；哪种单位成本可持续？")
        original = sample.rounds[0]
        findings = []
        for item in original.structured_findings:
            if item.suitability_dimension is SuitabilityDimension.PRICED_EXPECTATION:
                item = replace(item, text=rationale, limitations=(rationale,),
                               hypothesis_impacts=(HypothesisImpactRecord("thesis", impact, rationale),))
            findings.append(replace(item, evidence_refs=(EVIDENCE_URL,), source_tier=EvidenceTier.PRIMARY))
        session = service.add_round(session, replace(
            original, structured_findings=tuple(findings), findings=tuple(item.text for item in findings),
            evidence_refs=(EVIDENCE_URL,),
        ))
        inputs.update(session=session, decision_brief=_brief(session))
        return inputs

    def _assess(self, inputs):
        assessment = SuitabilityAssessmentService().assemble(
            session=inputs["session"], decision_brief=inputs["decision_brief"]
        )
        inputs["suitability"] = assessment
        for name in ("entry_plan", "position_plan"):
            inputs[name] = _namespace(inputs[name], suitability_assessment_id=assessment.assessment_id)
        return assessment

    def test_text_only_or_unresolved_reversal_cannot_publish(self):
        with self.assertRaisesRegex(ValueError, "finding:priced-expectation"):
            self._explore_pricing(HypothesisImpact.SUPPORTS)
        inputs = self._explore_pricing(HypothesisImpact.CONFLICT)
        with self.assertRaisesRegex(ValueError, "换基年"):
            ResearchExplorationService().mark_ready(inputs["session"])
        self.assertIs(self._assess(inputs).action, SuitabilityAction.INSUFFICIENT)
        with self.assertRaisesRegex(ValueError, "not ready"):
            self._publish(self.ledger, inputs)
        self.assertEqual(self.attestations, [])
        self.assertFalse(self.ledger.list_entries(user_id="user:test"))
        self.assertFalse(list(self.root.glob("*完整决策报告*")))

    def test_non_reversal_can_publish_without_inventing_personal_budget(self):
        inputs = self._explore_pricing(HypothesisImpact.NO_REVERSAL)
        inputs["session"] = ResearchExplorationService().mark_ready(inputs["session"])
        assessment = self._assess(inputs)
        self.assertIs(assessment.action, SuitabilityAction.CONSIDER)
        self.assertTrue(assessment.expected_return_sources)
        self.assertIn("余量", assessment.priced_expectations[0].limitations[0])
        result, _ = self._publish(self.ledger, inputs)
        self.assertTrue(result.review.passed, result.review.findings)
        self.assertEqual(result.ledger.status, LedgerRecordingStatus.RECORDED)
        (action,) = self.attestations[0].judgements.actions
        self.assertIs(action.trigger.kind, TriggerKind.CONDITIONAL)
        self.assertIs(action.quantity_rule.kind, QuantityRuleKind.UNAVAILABLE)

    def test_resolved_reversal_publishes_recomputed_view_without_buy(self):
        inputs = self._explore_pricing(HypothesisImpact.CONFLICT)
        service = ResearchExplorationService()
        session = inputs["session"]
        original = session.rounds[0]
        resolution = "低成本源自一次性补贴，重算后不参与。"
        reference = "https://official.example/costs"
        finding = replace(
            original.structured_findings[0], finding_id="costs", text=resolution,
            kind=ResearchFindingKind.FACT, evidence_refs=(reference,),
            suitability_dimension=None, suitability_input_kind=None,
            hypothesis_impacts=(HypothesisImpactRecord("thesis", HypothesisImpact.REJECTS, resolution),),
        )
        session = service.add_round(session, replace(
            original, round_id="review", structured_findings=(finding,), evidence_refs=(reference,),
            hypothesis_impacts=(), findings=(resolution,),
        ))
        session = service.answer_question(session, question_id=session.questions[-1].question_id,
                                          answer=resolution, evidence_refs=(reference,))
        with self.assertRaisesRegex(ValueError, "换基年"):
            service.mark_ready(session)
        thesis = replace(session.hypotheses[0], unresolved_conflicts=(), counterevidence_refs=(reference,))
        with self.assertRaisesRegex(ValueError, "新发现"):
            service.update_hypothesis(session, replace(thesis, status=HypothesisStatus.SUPPORTED), reason=resolution)
        session = service.update_hypothesis(session, replace(thesis, status=HypothesisStatus.REJECTED), reason=resolution)
        inputs["session"] = service.mark_ready(session)
        self.assertIn("换基年", session.questions[-1].text)
        self.assertEqual(session.hypothesis_history[-1].reason, resolution)
        self.assertIs(self._assess(inputs).action, SuitabilityAction.AVOID)
        narrative = inputs["narrative"]
        citation = replace(narrative.evidence_citations[0], reference_id=reference, url=reference, title="成本披露")
        inputs["narrative"] = replace(narrative, evidence_citations=(*narrative.evidence_citations, citation))
        blocked, _ = self._publish(self.ledger, inputs)
        self.assertIn("suitability_entry_mismatch", {item.code for item in blocked.review.findings})
        self.assertFalse(self.attestations)
        inputs["entry_plan"] = EntryPlanService().assemble(
            session=inputs["session"], suitability=inputs["suitability"], decision_brief=inputs["decision_brief"]
        )
        self.assertIs(inputs["entry_plan"].status, EntryPlanStatus.NOT_APPLICABLE)
        inputs["position_plan"] = _namespace(inputs["position_plan"], entry_plan_id=inputs["entry_plan"].plan_id)
        result, _ = self._publish(self.ledger, inputs)
        self.assertTrue(result.review.passed, result.review.findings)
        self.assertEqual(result.ledger.status, LedgerRecordingStatus.RECORDED)
        self.assertIn(resolution, result.markdown)
        (entry,) = self.ledger.list_entries(user_id="user:test")
        self.assertIs(entry.artifact.claim.comparison, ClaimComparison.UNDERPERFORM)
        self.assertIn(reference, entry.artifact.support_refs)

    def test_publication_is_recorded_once_per_report(self):
        result, recorder = self._publish(self.ledger)

        self.assertEqual(result.ledger.status, LedgerRecordingStatus.RECORDED)
        entries = self.ledger.list_entries(user_id="user:test")
        self.assertEqual(len(entries), 2)
        self.assertTrue(
            all(item.scope is LedgerScope.PERSONAL for item in entries)
        )
        self.assertEqual(
            {item.artifact for item in entries},
            set(self.attestations[0].judgements.artifacts),
        )
        self.assertEqual(recorder.replay(), ())

    def test_external_correction_targets_published_view_without_rewriting_action(self):
        self._publish(self.ledger)
        (publication,) = self.attestations
        before = self.ledger.track_record(user_id=publication.user_id)
        session = dict(session_id=publication.session_id, workflow_run_id=publication.workflow_run_id, uses=[])
        exploration = SimpleNamespace(
            evidence_uses=lambda context, evidence_ref: [session.copy()],
            workflow_coordinator=SimpleNamespace(get_workflow_run=lambda run_id: SimpleNamespace(
                user_id=publication.user_id, exploration_session_id=publication.session_id,
                final_report_id=publication.report_id,
            )),
        )
        result = review_correction(ledger=self.ledger, exploration=exploration,
                                   context=SimpleNamespace(user_id=publication.user_id),
                                   original_ref=EVIDENCE_URL, correction_ref="filing:restated")
        (original,) = result["originals"]
        (view,) = original["views"]
        self.assertEqual(view["source_ref"], final_report_source_ref(publication.report_id))
        self.assertEqual(view["session_id"], publication.session_id)
        self.assertEqual(view["disposition"], "check_premises")
        self.assertIn("原件未在", str(result["gaps"]))
        self.assertEqual(self.ledger.track_record(user_id=publication.user_id), before)

    def test_failed_recording_is_replayed_from_publication(self):
        failing = SimpleNamespace(
            record=_raise_locked,
            has_source=lambda source_ref: False,
        )
        result, _ = self._publish(failing)

        self.assertEqual(
            result.ledger.status,
            LedgerRecordingStatus.PENDING_REPLAY,
        )
        self.assertIsNotNone(result.report_path)
        replayed = FinalDecisionLedgerRecorder(
            ledger=self.ledger,
            publications=SimpleNamespace(
                list_final_publications=lambda: tuple(self.attestations)
            ),
        ).replay()

        self.assertEqual(
            [item.status for item in replayed],
            [LedgerRecordingStatus.RECORDED],
        )
        self.assertEqual(
            {
                item.artifact
                for item in self.ledger.list_entries(
                    user_id="user:test",
                    source_ref=final_report_source_ref(
                        result.report.report_id
                    ),
                )
            },
            set(self.attestations[0].judgements.artifacts),
        )

    def test_ledger_survives_workflow_run_deletion(self):
        SQLiteResearchWorkflowRepository(self.db_path).initialize()
        self._publish(self.ledger)
        with closing(sqlite3.connect(self.db_path)) as conn, conn:
            conn.execute("PRAGMA foreign_keys = ON")
            conn.execute(
                """
                INSERT INTO research_workflow_runs VALUES (
                    'workflow:test', 'task:test', 'stock:test', NULL,
                    'complete', NULL, '{}', ?, ?
                )
                """,
                [AS_OF, AS_OF],
            )
            conn.execute(
                """
                INSERT INTO final_decision_publications VALUES (
                    'final-decision:test', 'workflow:test', '{}', ?
                )
                """,
                [AS_OF],
            )
            conn.execute(
                "DELETE FROM research_workflow_runs"
            )
            publications = conn.execute(
                "SELECT COUNT(*) FROM final_decision_publications"
            ).fetchone()[0]

        self.assertEqual(publications, 0)
        self.assertEqual(
            len(self.ledger.list_entries(user_id="user:test")),
            2,
        )


def _raise_locked(*args, **kwargs):
    raise sqlite3.OperationalError("database is locked")


def _with_outcomes(
    report: FinalDecisionResearchReport,
    **outcomes: FinalDecisionOutcome,
) -> FinalDecisionResearchReport:
    lanes = {
        DecisionLane.SUITABILITY.value: outcomes.get("suitability"),
        DecisionLane.TIMING.value: outcomes.get("timing"),
        DecisionLane.POSITION_SIZING.value: outcomes.get(
            "position_sizing"
        ),
    }
    payload = report.to_dict()
    for section in payload["decision_sections"]:
        outcome = lanes[section["lane"]]
        if outcome is not None:
            section["outcome"] = outcome.value
    payload["report_id"] = final_decision_report_id(payload)
    return FinalDecisionResearchReport.from_dict(payload)


def _with_position_state(
    report: FinalDecisionResearchReport,
    state: PositionState,
) -> FinalDecisionResearchReport:
    payload = report.to_dict()
    payload["user_boundary"]["position_state"] = state.value
    payload["report_id"] = final_decision_report_id(payload)
    return FinalDecisionResearchReport.from_dict(payload)


if __name__ == "__main__":
    unittest.main()
