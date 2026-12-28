import tempfile
import unittest
from dataclasses import replace
from decimal import Decimal
from pathlib import Path

from src.master_data import (
    ASSET_TYPE_EXCHANGE_FUND,
    ASSET_TYPE_OPEN_FUND,
    ASSET_TYPE_STOCK,
    Asset,
)
from src.portfolio_risk import (
    InvestmentMandate,
    PortfolioConstraintSnapshot,
    portfolio_valuation_digest,
)
from src.research_orchestration import (
    EntryPlanService,
    ExplorationQuestion,
    ExplorationTrack,
    PositionAction,
    PositionCalculationInput,
    PositionPlan,
    PositionPlanStatus,
    QuestionStatus,
    TimingConditionState,
    create_default_container,
)
from src.research_orchestration.position_models import (
    position_plan_id,
)
from src.research_contracts import (
    PROFILE_EXCHANGE_FUND,
    PROFILE_OPEN_FUND,
    PROFILE_ORDINARY_COMPANY,
    DecisionLane,
    PositionState,
)

from src.tests.research_orchestration.unit_tests import (
    test_entry_plan as entry_fixtures,
)


class PositionPlanTest(unittest.TestCase):
    def test_plan_preview_and_replanning_use_the_same_confirmed_pending_amount(self):
        import io
        import json
        from unittest.mock import patch

        from src.portfolio_risk import PreferenceHorizon, RiskProfile, initial_preference
        from src.research_orchestration.cli import main
        from src.tests.research_orchestration.unit_tests.test_portfolio_plan import _proposal

        with tempfile.TemporaryDirectory() as root:
            fixture = _fixture(Path(root), PROFILE_EXCHANGE_FUND, held=False, constraint_overrides={
                "pending_buy": Decimal(50), "pending_cash": Decimal(50), "min_target_weight": Decimal("0.05"),
            })
            container, context = fixture.container, fixture.context
            user = context.user_id
            date = fixture.session.task.as_of_date
            container.portfolio_risk.record_preference(context, initial_preference(
                user_id=user, recorded_on=date, risk_profile=RiskProfile.GROWTH,
                horizon=PreferenceHorizon.OVER_3Y, user_statement="成长",
            ))
            plan = container.position.assemble(**fixture.assemble_kwargs())
            valuation = container.portfolio_risk.get_snapshot(context, plan.portfolio_snapshot_id)
            proposal = _proposal()
            proposal.update(holding_values={item.asset_id: str(item.market_value) for item in valuation.positions},
                            total_market_value=2000, summary=[], before={}, after={}, gaps=[])
            proposal["targets"] = [dict(proposal["targets"][2], asset_id=plan.asset_id, target=0.15)]
            for step in proposal["migration"]["steps"]:
                step["legs"] = [dict(step["legs"][-1], asset_id=plan.asset_id, amount=100)]
            path = Path(root) / "position.json"
            path.write_text(json.dumps(plan.to_dict()), encoding="utf-8")
            common = ["--user-id", user, "--as-of-date", date, "--position-plan", str(path),
                      "--db-path", str(Path(root) / "test.sqlite3"), "--report-root", root]

            def invoke(command, *args):
                output, errors = io.StringIO(), io.StringIO()
                status = main([command, *common, *args], container_factory=lambda **kwargs: container,
                              stdout=output, stderr=errors)
                self.assertEqual(status, 0, errors.getvalue())
                return json.loads(output.getvalue())

            guidance = invoke("position-guidance", "--asset-id", plan.asset_id, "--target", "0.12", "--range", "0.1,0.14",
                              "--review-on", "2027-01-01", "--basis", "计划复核")
            service = container.portfolio_plan
            with patch.object(service.adjustment, "run", return_value=proposal):
                preview = invoke("portfolio-plan", "--cash", "1000", "--no-report", "--no-remote")
                self.assertFalse(preview["recorded"])
                self.assertEqual(preview["budgets"][plan.asset_id], guidance["budget"])
                self.assertEqual(len(preview["nodes"]), 2)
                self.assertIsNone(preview["after"])
                self.assertTrue(preview["gaps"])
                request = dict(user_id=user, as_of_date=date, position_plans=(plan,), record=True, write_report=False)
                with self.assertRaisesRegex(ValueError, "现金"):
                    service.run(**request, cash=2000)
                recorded = service.run(**request, cash=1000)
                repeated = service.run(**request, cash=1000)
                self.assertTrue(repeated["unchanged_from_recorded"])
                self.assertEqual(repeated["plan"], recorded["plan"])
                self.assertEqual(preview["plan"], recorded["plan"])

    def test_confirmed_loss_and_cash_needs_override_a_looser_snapshot(self):
        from src.portfolio_risk import PreferenceHorizon, RiskProfile, initial_preference

        with tempfile.TemporaryDirectory() as root:
            fixture = _fixture(Path(root), PROFILE_ORDINARY_COMPANY, held=False, constraint_overrides={
                "min_target_weight": Decimal(0), "stress_scenario_return": Decimal("-0.40"),
                "max_stress_loss": Decimal("0.08"),
            })
            service = fixture.container.position
            prior = service.assemble(**fixture.assemble_kwargs())
            preference = initial_preference(
                user_id=fixture.context.user_id, recorded_on=prior.as_of_date, risk_profile=RiskProfile.GROWTH,
                horizon=PreferenceHorizon.OVER_3Y, user_statement="预留 900 元，单只压力损失不超过 2%",
            )
            fixture.container.portfolio_risk.record_preference(fixture.context, replace(
                preference, max_single_loss=Decimal("0.02"), liquidity_need_amount=Decimal(900),
                liquidity_need_by="2026-12-31", preference_id="",
            ))
            request = dict(user_id=fixture.context.user_id, asset_id=prior.asset_id, as_of_date=prior.as_of_date)
            with self.assertRaisesRegex(ValueError, "偏好"):
                service.verify_capacity(**request, plan=prior)
            plan = service.assemble(**fixture.assemble_kwargs())
            self.assertIn("stress_loss", plan.binding_constraints)
            self.assertEqual(plan.target_weight_max, Decimal("0.05"))
            self.assertEqual(service.verify_capacity(**request, plan=plan).cash_available, Decimal(100))

    def test_stress_ceiling_and_open_orders_share_one_budget(self):
        for loss, ceiling in (("0.08", "0.20"), ("0.02", "0.05")):
            with self.subTest(loss=loss), tempfile.TemporaryDirectory() as root:
                fixture = _fixture(Path(root), PROFILE_ORDINARY_COMPANY, held=True, constraint_overrides={
                    "current_cash": Decimal(9000), "planned_deployable_cash": Decimal(3000),
                    "min_target_weight": Decimal(0), "stress_scenario_return": Decimal("-0.40"),
                    "max_stress_loss": Decimal(loss),
                })
                plan = fixture.container.position.assemble(**fixture.assemble_kwargs())
                self.assertEqual(plan.current_weight, Decimal("0.10"))
                self.assertEqual(plan.target_weight_max, Decimal(ceiling))
                self.assertNotIn(plan.action, (PositionAction.NEW_ALLOCATION, PositionAction.INCREASE))
                capacity = fixture.container.position.verify_capacity(
                    user_id=fixture.context.user_id, asset_id=plan.asset_id, as_of_date=plan.as_of_date, plan=plan,
                )
                self.assertEqual(capacity.headroom, Decimal(1000 if loss == "0.08" else 0))
                self.assertEqual(capacity.allowed, Decimal(0))
                guidance = fixture.container.position_guidance.record(
                    user_id=fixture.context.user_id, asset_id=plan.asset_id, as_of_date=plan.as_of_date,
                    current=Decimal("0.10"), target=Decimal("0.30"), low=Decimal("0.28"), high=Decimal("0.32"),
                    review_on="2027-01-01", basis="目标三成", position_plan=plan, dry_run=True,
                )
                self.assertEqual(guidance["conclusion"], "blocked")
                self.assertEqual(guidance["execution"], [])

    def test_held_and_pending_use_the_original_capital_once(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = _fixture(Path(root), PROFILE_ORDINARY_COMPANY, held=True, constraint_overrides={
                "current_cash": Decimal(9000), "planned_deployable_cash": Decimal(3000),
                "min_target_weight": Decimal("0.15"), "stress_scenario_return": Decimal("-0.40"),
                "max_stress_loss": Decimal("0.08"), "pending_buy": Decimal(400), "pending_cash": Decimal(400),
            })
            service = fixture.container.position
            plan = service.assemble(**fixture.assemble_kwargs())
            capacity = service.verify_capacity(user_id=fixture.context.user_id, asset_id=plan.asset_id,
                                               as_of_date=plan.as_of_date, plan=plan)
            self.assertEqual((capacity.total_value, capacity.held, capacity.pending), (10000, 1000, 400))
            self.assertEqual((capacity.headroom, capacity.allowed), (600, 600))
            self.assertEqual(plan.tranche_adjustments[0].notional_min, 100)

    def test_capacity_rechecks_user_snapshot_and_rejects_old_budget(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = _fixture(Path(root), PROFILE_ORDINARY_COMPANY, held=False)
            service = fixture.container.position
            plan = service.assemble(**fixture.assemble_kwargs())
            request = dict(user_id=fixture.context.user_id, asset_id=plan.asset_id, as_of_date=plan.as_of_date, plan=plan)
            self.assertEqual(service.verify_capacity(**request).allowed, Decimal(300))
            for mismatch in (dict(asset_id="stock:other"), dict(as_of_date="2026-08-24"), dict(user_id="other")):
                with self.assertRaises((KeyError, ValueError)):
                    service.verify_capacity(**{**request, **mismatch})
            risk = fixture.container.portfolio_risk
            snapshot = risk.get_constraint_snapshot(fixture.context, plan.constraint_snapshot_id)
            risk.save_constraint_snapshot(fixture.context, replace(
                snapshot, snapshot_id="constraints:tighter", created_at="2026-08-23T03:00:00Z",
                max_stress_loss=Decimal("0.02"),
            ))
            with self.assertRaisesRegex(ValueError, "更新"):
                service.verify_capacity(**request)

    def test_guidance_uses_formal_capacity_not_a_written_target(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = _fixture(Path(root), PROFILE_ORDINARY_COMPANY, held=False, constraint_overrides={
                "pending_buy": Decimal(50), "pending_cash": Decimal(50),
            })
            params = fixture.assemble_kwargs()
            plan = fixture.container.position.assemble(**params)
            with self.assertRaisesRegex(ValueError, "在途"):
                fixture.container.position.assemble(**{**params, "calculation_inputs": replace(
                    plan.calculation_inputs, pending_buy=Decimal(0), pending_cash=Decimal(0),
                    evidence_refs=("other-reason",),
                )})
            guidance = fixture.container.position_guidance
            request = dict(user_id=fixture.context.user_id, asset_id=plan.asset_id, as_of_date=plan.as_of_date,
                           review_on="2027-01-01", basis="给定目标", position_plan=plan)
            rejected = guidance.record(**request, target=Decimal("0.30"), low=Decimal("0.28"), high=Decimal("0.32"), dry_run=True)
            self.assertEqual(rejected["budget_status"], "blocked")
            self.assertEqual(rejected["execution"], [])
            accepted = guidance.record(**request, target=Decimal("0.12"), low=Decimal("0.10"), high=Decimal("0.14"))
            self.assertEqual(accepted["budget_status"], "verified")
            self.assertEqual(Decimal(accepted["budget"]["max_additional"]), Decimal(250))
            self.assertIn("190", accepted["execution"][0])
            (row,) = guidance.history(user_id=fixture.context.user_id, asset_id=plan.asset_id)
            self.assertEqual(row["budget"]["position_plan_id"], plan.plan_id)
            self.assertEqual(row["budget"]["constraint_snapshot_id"], plan.constraint_snapshot_id)

    def test_committed_cash_limits_the_sum_of_fresh_tranches(self):
        for pending, total, reserved, expected in ((50, 50, 0, 250), (50, 100, 0, 200), (50, 50, 550, 200),
                                                   (None, None, None, 0), (300, 300, 0, 0), (0, 0, 900, 0)):
            with self.subTest(pending=pending, total=total, reserved=reserved), tempfile.TemporaryDirectory() as root:
                fixture = _fixture(Path(root), PROFILE_ORDINARY_COMPANY, held=False, constraint_overrides={
                    "pending_buy": Decimal(pending) if pending is not None else None,
                    "pending_cash": Decimal(total) if total is not None else None,
                    "reserved_cash": Decimal(reserved) if reserved is not None else None,
                })
                plan = fixture.container.position.assemble(**fixture.assemble_kwargs())
                self.assertEqual(sum(item.notional_max for item in plan.tranche_adjustments), Decimal(expected))
                self.assertEqual(PositionPlan.from_dict(plan.to_dict()), plan)
                if pending is None:
                    self.assertIn("cash_commitments_unknown", plan.assembly_gaps)

    def test_stock_range_uses_multiple_formal_constraint_minimums(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            fixture = _fixture(
                Path(temp_dir),
                PROFILE_ORDINARY_COMPANY,
                held=False,
            )

            plan = fixture.container.position.assemble(
                **fixture.assemble_kwargs()
            )

            self.assertIs(plan.status, PositionPlanStatus.AVAILABLE)
            self.assertIs(
                plan.action,
                PositionAction.NEW_ALLOCATION,
            )
            self.assertEqual(
                plan.target_weight_min,
                Decimal("0.10"),
            )
            self.assertEqual(
                plan.target_weight_max,
                Decimal("0.15"),
            )
            self.assertEqual(
                set(plan.binding_constraints),
                {"stress_loss", "planned_deployable_cash"},
            )
            self.assertEqual(plan.stress_loss, Decimal("60.000"))
            self.assertEqual(len(plan.tranche_adjustments), 1)
            self.assertEqual(
                plan.tranche_adjustments[0].notional_max,
                Decimal("300.00"),
            )
            self.assertEqual(
                PositionPlan.from_dict(plan.to_dict()),
                plan,
            )
            self.assertNotIn("order", plan.to_dict())

    def test_single_concentration_constraint_binds(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            fixture = _fixture(
                Path(temp_dir),
                PROFILE_ORDINARY_COMPANY,
                held=False,
                constraint_overrides={
                    "max_single_asset_weight": Decimal("0.12"),
                    "max_stress_loss": Decimal("0.20"),
                    "planned_deployable_cash": Decimal("1000"),
                },
            )

            plan = fixture.container.position.assemble(
                **fixture.assemble_kwargs()
            )

            self.assertEqual(
                plan.target_weight_max,
                Decimal("0.12"),
            )
            self.assertEqual(
                plan.binding_constraints,
                ("single_asset_concentration",),
            )

    def test_stress_overrun_for_held_stock_requires_reduction(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            fixture = _fixture(
                Path(temp_dir),
                PROFILE_ORDINARY_COMPANY,
                held=True,
            )

            plan = fixture.container.position.assemble(
                **fixture.assemble_kwargs()
            )

            self.assertIs(plan.action, PositionAction.REDUCE)
            stress = next(
                item
                for item in plan.constraint_blocks
                if item.constraint == "stress_loss"
            )
            self.assertTrue(stress.current_breach)
            self.assertEqual(
                plan.tranche_adjustments[0].notional_min,
                Decimal("700.00"),
            )
            self.assertEqual(
                plan.tranche_adjustments[0].notional_max,
                Decimal("800.00"),
            )

    def test_etf_staging_uses_user_confirmed_tranche_fraction(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            fixture = _fixture(
                Path(temp_dir),
                PROFILE_EXCHANGE_FUND,
                held=False,
                tranche_state=TimingConditionState.MET,
                constraint_overrides={
                    "tranche_fractions": (Decimal("1"),),
                },
            )

            plan = fixture.container.position.assemble(
                **fixture.assemble_kwargs()
            )

            self.assertIs(plan.status, PositionPlanStatus.AVAILABLE)
            self.assertIs(
                plan.action,
                PositionAction.NEW_ALLOCATION,
            )
            self.assertEqual(len(plan.tranche_adjustments), 1)
            self.assertIsNotNone(
                plan.tranche_adjustments[0].source_condition_id
            )
            self.assertIn(
                "ETF 流动性上限",
                " ".join(plan.limitations),
            )

    def test_missing_tranche_fractions_requires_user_context(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            fixture = _fixture(
                Path(temp_dir),
                PROFILE_EXCHANGE_FUND,
                held=False,
                tranche_state=TimingConditionState.MET,
            )

            plan = fixture.container.position.assemble(
                **fixture.assemble_kwargs()
            )

            self.assertIs(
                plan.status,
                PositionPlanStatus.USER_CONTEXT_REQUIRED,
            )
            self.assertIn(
                "tranche_fractions_do_not_match_active_entry_rules",
                plan.assembly_gaps,
            )
            self.assertIsNone(plan.target_weight_max)

    def test_conflicting_minimum_and_ceiling_requires_context(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            fixture = _fixture(
                Path(temp_dir),
                PROFILE_ORDINARY_COMPANY,
                held=False,
                constraint_overrides={
                    "min_target_weight": Decimal("0.20"),
                    "max_single_asset_weight": Decimal("0.20"),
                    "max_stress_loss": Decimal("0.02"),
                },
            )

            plan = fixture.container.position.assemble(
                **fixture.assemble_kwargs()
            )

            self.assertIs(
                plan.status,
                PositionPlanStatus.USER_CONTEXT_REQUIRED,
            )
            self.assertTrue(
                any(
                    item.startswith("constraint_conflict:")
                    for item in plan.assembly_gaps
                )
            )

    def test_held_position_inside_range_is_maintained(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            fixture = _fixture(
                Path(temp_dir),
                PROFILE_ORDINARY_COMPANY,
                held=True,
                constraint_overrides={
                    "min_target_weight": Decimal("0.40"),
                    "max_single_asset_weight": Decimal("0.80"),
                    "min_cash_weight": Decimal("0"),
                    "max_stress_loss": Decimal("0.20"),
                    "planned_deployable_cash": Decimal("1000"),
                },
            )

            plan = fixture.container.position.assemble(
                **fixture.assemble_kwargs()
            )

            self.assertIs(plan.action, PositionAction.MAINTAIN)
            self.assertEqual(plan.current_weight, Decimal("0.5"))
            self.assertFalse(plan.tranche_adjustments)

    def test_negative_correlation_does_not_trigger_positive_cap(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            fixture = _fixture(
                Path(temp_dir),
                PROFILE_ORDINARY_COMPANY,
                held=False,
                constraint_overrides={
                    "observed_correlation_to_portfolio": Decimal(
                        "-0.90"
                    ),
                    "max_high_correlation_weight": Decimal("0.05"),
                },
            )

            plan = fixture.container.position.assemble(
                **fixture.assemble_kwargs()
            )

            self.assertEqual(
                plan.target_weight_max,
                Decimal("0.15"),
            )
            correlation = next(
                item
                for item in plan.constraint_blocks
                if item.constraint == "portfolio_correlation"
            )
            self.assertEqual(correlation.ceiling_weight, Decimal("1"))

    def test_unknown_position_state_requires_user_context(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            fixture = _fixture(
                Path(temp_dir),
                PROFILE_ORDINARY_COMPANY,
                held=False,
            )
            fixture.brief = replace(
                fixture.brief,
                position_state=PositionState.UNKNOWN,
            )

            plan = fixture.container.position.assemble(
                **fixture.assemble_kwargs()
            )

            self.assertIs(
                plan.status,
                PositionPlanStatus.USER_CONTEXT_REQUIRED,
            )
            self.assertIn(
                "user_context_missing:position_state",
                plan.assembly_gaps,
            )

    def test_calculation_input_asset_mismatch_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            fixture = _fixture(
                Path(temp_dir),
                PROFILE_ORDINARY_COMPANY,
                held=False,
            )
            arguments = fixture.assemble_kwargs()
            arguments["calculation_inputs"] = _calculation_inputs(
                "asset:wrong"
            )

            with self.assertRaisesRegex(
                ValueError,
                "calculation input asset mismatch",
            ):
                fixture.container.position.assemble(**arguments)

    def test_fractional_holding_uses_decimal_notional_consistently(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            fixture = _fixture(
                Path(temp_dir),
                PROFILE_ORDINARY_COMPANY,
                held=True,
                holding_quantity=Decimal("0.1"),
                subject_price=Decimal("0.2"),
            )

            plan = fixture.container.position.assemble(
                **fixture.assemble_kwargs()
            )

            self.assertIs(plan.status, PositionPlanStatus.AVAILABLE)
            self.assertIs(plan.action, PositionAction.INCREASE)
            self.assertTrue(plan.tranche_adjustments)

    def test_tracking_error_conflict_is_not_available(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            fixture = _fixture(
                Path(temp_dir),
                PROFILE_ORDINARY_COMPANY,
                held=False,
                mandate_overrides={
                    "objective": "relative_return",
                    "max_tracking_error": Decimal("0.04"),
                },
            )
            arguments = fixture.assemble_kwargs()
            arguments["calculation_inputs"] = replace(
                arguments["calculation_inputs"],
                benchmark_volatility=Decimal("0.20"),
            )

            plan = fixture.container.position.assemble(**arguments)

            self.assertIs(
                plan.status,
                PositionPlanStatus.USER_CONTEXT_REQUIRED,
            )
            self.assertIn(
                "constraint_conflict:"
                "tracking_error_budget_exceeded",
                plan.assembly_gaps,
            )

    def test_open_fund_position_sizing_uses_dealing_liquidity(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            fixture = _fixture(
                Path(temp_dir),
                PROFILE_OPEN_FUND,
                held=False,
            )

            plan = fixture.container.position.assemble(
                **fixture.assemble_kwargs()
            )

            self.assertIs(plan.status, PositionPlanStatus.AVAILABLE)
            self.assertIs(
                plan.action,
                PositionAction.NEW_ALLOCATION,
            )
            self.assertIn(
                "按净值申赎",
                " ".join(plan.limitations),
            )

    def test_missing_recorded_mandate_requires_user_context(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            container = create_default_container(
                db_path=Path(temp_dir) / "missing.sqlite3",
                report_root=Path(temp_dir) / "report",
            )
            session, brief, suitability, entry_plan = _upstream(
                PROFILE_ORDINARY_COMPANY,
            )
            brief = replace(
                brief,
                mandate_id="mandate:missing",
                portfolio_constraint_snapshot_id=(
                    "constraints:missing"
                ),
            )

            plan = container.position.assemble(
                context=container.user_space.default_context(),
                session=session,
                suitability=suitability,
                entry_plan=entry_plan,
                decision_brief=brief,
                calculation_inputs=_calculation_inputs(
                    session.task.asset_id
                ),
            )

            self.assertIs(
                plan.status,
                PositionPlanStatus.USER_CONTEXT_REQUIRED,
            )
            self.assertIn(
                "investment_mandate_not_recorded",
                plan.assembly_gaps,
            )

    def test_deserialization_revalidates_id_and_status(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            fixture = _fixture(
                Path(temp_dir),
                PROFILE_ORDINARY_COMPANY,
                held=False,
            )
            plan = fixture.container.position.assemble(
                **fixture.assemble_kwargs()
            )
            payload = plan.to_dict()
            payload["target_weight_max"] = "0.99"
            with self.assertRaisesRegex(
                ValueError,
                "plan_id does not match",
            ):
                PositionPlan.from_dict(payload)

            payload = plan.to_dict()
            payload["unknown"] = True
            with self.assertRaisesRegex(ValueError, "Unknown"):
                PositionPlan.from_dict(payload)

            payload = plan.to_dict()
            payload["tranche_adjustments"][0][
                "target_fraction"
            ] = "0.5"
            payload["plan_id"] = position_plan_id(payload)
            with self.assertRaisesRegex(
                ValueError,
                "fractions must sum",
            ):
                PositionPlan.from_dict(payload)

            payload = plan.to_dict()
            payload["calculation_inputs"]["asset_id"] = "asset:wrong"
            payload["plan_id"] = position_plan_id(payload)
            with self.assertRaisesRegex(
                ValueError,
                "identity must match",
            ):
                PositionPlan.from_dict(payload)

            payload = plan.to_dict()
            payload["tranche_adjustments"] = []
            payload["plan_id"] = position_plan_id(payload)
            with self.assertRaisesRegex(
                ValueError,
                "requires tranche",
            ):
                PositionPlan.from_dict(payload)

            payload = plan.to_dict()
            payload["tranche_adjustments"][0][
                "quantity_max"
            ] = "999"
            payload["plan_id"] = position_plan_id(payload)
            with self.assertRaisesRegex(
                ValueError,
                "fraction and price",
            ):
                PositionPlan.from_dict(payload)


class _Fixture:
    def __init__(
        self,
        *,
        container,
        context,
        session,
        suitability,
        entry_plan,
        brief,
        subject_price,
    ):
        self.container = container
        self.context = context
        self.session = session
        self.suitability = suitability
        self.entry_plan = entry_plan
        self.brief = brief
        self.subject_price = subject_price

    def assemble_kwargs(self):
        return {
            "context": self.context,
            "session": self.session,
            "suitability": self.suitability,
            "entry_plan": self.entry_plan,
            "decision_brief": self.brief,
            "calculation_inputs": _calculation_inputs(
                self.session.task.asset_id,
                self.subject_price,
            ),
        }


def _fixture(
    root,
    profile_id,
    *,
    held,
    tranche_state=TimingConditionState.NOT_APPLICABLE,
    constraint_overrides=None,
    mandate_overrides=None,
    holding_quantity=100,
    subject_price=Decimal("10"),
):
    container = create_default_container(
        db_path=root / "position.sqlite3",
        report_root=root / "report",
    )
    context = container.user_space.default_context()
    session, brief, suitability, _ = _upstream(
        profile_id,
        tranche_state=tranche_state,
    )
    asset_type = {
        PROFILE_EXCHANGE_FUND: ASSET_TYPE_EXCHANGE_FUND,
        PROFILE_OPEN_FUND: ASSET_TYPE_OPEN_FUND,
    }.get(profile_id, ASSET_TYPE_STOCK)
    _register_asset(
        container,
        session.task.asset_id,
        asset_type,
    )
    auxiliary_id = f"asset:auxiliary:{profile_id}"
    _register_asset(
        container,
        auxiliary_id,
        ASSET_TYPE_EXCHANGE_FUND,
    )
    held_asset_id = session.task.asset_id if held else auxiliary_id
    container.portfolio_risk.research_state.upsert_holding(
        context,
        asset_id=held_asset_id,
        quantity=holding_quantity,
        average_cost=Decimal("9"),
    )
    valuation = container.portfolio_risk.value_current_holdings(
        context,
        as_of_date=session.task.as_of_date,
        prices={held_asset_id: float(subject_price)},
        holdings_as_of_date=session.task.as_of_date,
        evidence_refs=(
            "user-confirmation:holdings",
            "evidence:portfolio-prices",
        ),
    )
    mandate_values = {
        "mandate_id": f"mandate:{profile_id}",
        "objective": "absolute_return",
        "implementation_asset_id": session.task.asset_id,
        "benchmark_asset_id": f"benchmark:{profile_id}",
        "defensive_asset_id": None,
        "target_volatility": Decimal("0.10"),
        "max_drawdown": Decimal("0.20"),
        "max_tracking_error": None,
        "max_risk_weight": Decimal("0.80"),
        "min_cash_weight": Decimal("0.10"),
    }
    mandate_values.update(mandate_overrides or {})
    mandate = InvestmentMandate(**mandate_values)
    container.portfolio_risk.save_mandate(context, mandate)
    values = {
        "snapshot_id": f"constraints:{profile_id}",
        "user_id": context.user_id,
        "mandate_id": mandate.mandate_id,
        "portfolio_snapshot_id": valuation.snapshot.snapshot_id,
        "portfolio_valuation_digest": (
            portfolio_valuation_digest(valuation)
        ),
        "subject_asset_id": session.task.asset_id,
        "as_of_date": session.task.as_of_date,
        "currency": "CNY",
        "current_cash": Decimal("1000"),
        "pending_buy": Decimal(0), "pending_cash": Decimal(0), "reserved_cash": Decimal(0),
        "planned_deployable_cash": Decimal("300"),
        "min_target_weight": Decimal("0.10"),
        "max_single_asset_weight": Decimal("0.40"),
        "min_cash_weight": Decimal("0.10"),
        "max_stress_loss": Decimal("0.03"),
        "stress_scenario_return": Decimal("-0.20"),
        "max_correlation_to_portfolio": Decimal("0.80"),
        "observed_correlation_to_portfolio": Decimal("0.20"),
        "max_high_correlation_weight": Decimal("0.25"),
        "average_daily_traded_notional": Decimal("10000"),
        "max_liquidity_participation": Decimal("0.10"),
        "liquidity_horizon_days": 1,
        "tranche_fractions": (),
        "evidence_refs": (
            "user-confirmation:risk-constraints",
            "evidence:liquidity-and-correlation",
        ),
        "created_at": "2026-08-23T02:00:00+00:00",
    }
    values.update(constraint_overrides or {})
    constraints = PortfolioConstraintSnapshot(**values)
    container.portfolio_risk.save_constraint_snapshot(
        context,
        constraints,
    )
    brief = replace(
        brief,
        position_state=(
            PositionState.HELD
            if held
            else PositionState.NOT_HELD
        ),
        mandate_id=mandate.mandate_id,
        portfolio_constraint_snapshot_id=constraints.snapshot_id,
    )
    entry_plan = EntryPlanService().assemble(
        session=session,
        suitability=suitability,
        decision_brief=brief,
    )
    return _Fixture(
        container=container,
        context=context,
        session=session,
        suitability=suitability,
        entry_plan=entry_plan,
        brief=brief,
        subject_price=subject_price,
    )


def _upstream(
    profile_id,
    *,
    tranche_state=TimingConditionState.NOT_APPLICABLE,
):
    session, brief, suitability = entry_fixtures._entry_fixture(
        entry_fixtures.SuitabilityAssessmentService(),
        profile_id,
        tranche_state=tranche_state,
    )
    session = replace(
        session,
        questions=(
            *session.questions,
            ExplorationQuestion(
                question_id="decision-question:position-sizing",
                text="Which portfolio constraints bind sizing?",
                reason="Position decision gate.",
                blocking=True,
                status=QuestionStatus.ANSWERED,
                answer=(
                    "The mandate and constraint snapshot were "
                    "confirmed."
                ),
                evidence_refs=(
                    "user-confirmation:risk-constraints",
                ),
                track=ExplorationTrack.POSITION_SIZING,
            ),
        ),
        decision_lanes=(
            DecisionLane.SUITABILITY,
            DecisionLane.TIMING,
            DecisionLane.POSITION_SIZING,
        ),
    )
    brief = replace(
        brief,
        decision_lanes=(
            DecisionLane.SUITABILITY,
            DecisionLane.TIMING,
            DecisionLane.POSITION_SIZING,
        ),
    )
    entry_plan = EntryPlanService().assemble(
        session=session,
        suitability=suitability,
        decision_brief=brief,
    )
    return session, brief, suitability, entry_plan


def _register_asset(container, asset_id, asset_type):
    container.master_data.register_asset(
        Asset(
            asset_id=asset_id,
            asset_type=asset_type,
            standard_symbol=asset_id.replace(":", "_"),
            display_name=asset_id,
            market="cn",
            exchange="sh",
        ),
        source="unit-test",
        raw_symbol=asset_id,
    )


def _calculation_inputs(asset_id, subject_price=Decimal("10")):
    return PositionCalculationInput(
        asset_id=asset_id,
        as_of_date="2026-08-23",
        subject_price=subject_price,
        realized_volatility=Decimal("0.20"),
        current_drawdown=Decimal("-0.05"),
        timing_score_percentile=None,
        benchmark_volatility=None,
        evidence_refs=(
            "evidence:latest-price",
            "evidence:risk-metrics",
        ),
        limitations=(
            "Risk metrics use the recorded trailing window.",
        ),
    )


if __name__ == "__main__":
    unittest.main()
