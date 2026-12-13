"""Unit tests for VIT-T scoring, S1..S6 anti-abuse detectors, static-check flywheel, hybrid safety, and v0.2.0 regressions."""

from __future__ import annotations

import json
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from trust_gate.errors import TrustGateError
from trust_gate.hybrid import evaluate_contributor_trust_gate
from trust_gate.models import ContributorProfile, TrustGatePolicy
from trust_gate.scoring import compute_trust_dimensions, exponential_time_decay_weight


class ScoringAndGateTests(unittest.TestCase):
    def test_all_seven_examples_match_expected_verdicts(self) -> None:
        examples_dir = ROOT / "examples"
        example_files = sorted(examples_dir.glob("*.json"))
        self.assertEqual(len(example_files), 7)
        for path in example_files:
            payload = json.loads(path.read_text(encoding="utf-8"))
            res = evaluate_contributor_trust_gate(payload["input"])
            expected = payload["expected"]
            for key, exp_val in expected.items():
                self.assertEqual(res[key], exp_val, f"{path.name} mismatch on {key}: got {res[key]!r}")

    def test_four_dimension_three_tier_trust_model_and_cultivation(self) -> None:
        # 1. T3 response & follow-up advisory items: timeliness=100 (5 workdays), followup=100 (90%), others=N/A -> D2=100, trust_score=100
        prof = ContributorProfile(
            handle="vit_sec_6_3_author",
            actionable_review_items_count=10,
            median_response_workdays=5.0,
            effective_responses_count=9,
            followup_required_items_count=1,
            followup_completed_items_count=1,
        )
        out = compute_trust_dimensions(prof, TrustGatePolicy())
        self.assertEqual(out["dimensions"]["D2_participation_attitude"]["advisory_score"], 100.0)
        self.assertEqual(out["trust_score"], 100.0)
        self.assertTrue(out["behavioral_evidence_sufficient"])
        self.assertEqual(out["review_depth_policy"], "determined_by_change_impact_only")

        # 2. Anti-shell-queueing: Only preferred activity (T5.4) available, zero advisory items -> behavioral_evidence_sufficient=False, trust_score=None
        only_t5 = ContributorProfile(
            handle="activity_only_user",
            activity_types_count=3,
            activity_highest_depth="produced_outcome",
        )
        out_t5 = compute_trust_dimensions(only_t5, TrustGatePolicy())
        self.assertEqual(out_t5["dimensions"]["D2_participation_attitude"]["preferred_score"], 100.0)
        self.assertFalse(out_t5["behavioral_evidence_sufficient"])
        self.assertIsNone(out_t5["trust_score"])

        # 3. All 4 Redlines (T1.3 personal ban, T1.4 identity fraud, T2.3 org ban, T4.4 malicious behavior) NEVER offset by high T6/T7!
        for redline_field, expected_code in (
            ("personal_banned", "T1.3_personal_ban"),
            ("identity_falsified", "T1.4_identity_fraud"),
            ("org_banned", "T2.3_org_ban"),
            ("confirmed_malicious_behavior", "T4.4_malicious_behavior"),
        ):
            rl_res = evaluate_contributor_trust_gate(
                {
                    "work_item": {"repository": "cann/ops-nn", "kind": "pr", "number": 77, "author": "redline_actor"},
                    "profile": {
                        "handle": "redline_actor",
                        "closed_prs_total": 20,
                        "merged_prs_count": 20,
                        "community_honors_count": 3,
                        redline_field: True,
                    },
                    "llm_mode": "deterministic",
                }
            )
            self.assertEqual(rl_res["verdict"], "intercept", redline_field)
            self.assertTrue(rl_res["trust_profile"]["redline_triggered"], redline_field)
            rl_codes = [r["code"] for r in rl_res["trust_profile"]["triggered_redlines"]]
            self.assertIn(expected_code, rl_codes)

        # 4. Delivery quality (T6) & Community recognition (T7.3 sanction) NEVER trigger redlines (only de-prioritize to defer!)
        flawed_but_non_malicious = evaluate_contributor_trust_gate(
            {
                "work_item": {"repository": "cann/ops-nn", "kind": "pr", "number": 78, "author": "flawed_dev"},
                "profile": {
                    "handle": "flawed_dev",
                    "closed_prs_total": 5,
                    "merged_prs_count": 1,
                    "attributed_regressions_unresolved": 2,
                    "formal_sanctions_count": 1,
                },
                "llm_mode": "deterministic",
            }
        )
        self.assertFalse(flawed_but_non_malicious["trust_profile"]["redline_triggered"])
        self.assertEqual(flawed_but_non_malicious["verdict"], "defer")

        # 5. Talent cultivation (Use Case 5): sustained external contributor with >=10 merged PRs & D3>=80 flagged for candidate_committers
        cultiv_prof = ContributorProfile(
            handle="rising_star_ext",
            community_role="external",
            closed_prs_total=15,
            merged_prs_count=14,
            closed_unmerged_prs_count=1,
            actionable_review_items_count=6,
            median_response_workdays=2.0,
            effective_responses_count=6,
            active_months_count=6,
        )
        out_cultiv = compute_trust_dimensions(cultiv_prof, TrustGatePolicy(time_decay_half_life_days=None))
        self.assertTrue(out_cultiv["talent_cultivation"]["eligible_for_candidate_committer"])

    def test_time_decay_weights_and_null_half_life_equal_weight_fallback(self) -> None:
        self.assertAlmostEqual(exponential_time_decay_weight(0, 180.0), 1.0, places=6)
        self.assertAlmostEqual(exponential_time_decay_weight(180.0, 180.0), 0.5, places=6)
        self.assertEqual(exponential_time_decay_weight(500.0, None), 1.0)

        # #05: When time_decay_half_life_days is None, precomputed decayed rate (0.3511 -> 20) MUST give way to equal-weight 2/3 -> 60
        prof = ContributorProfile(
            handle="decay_toggle_user",
            closed_prs_total=3,
            merged_prs_count=2,
            closed_unmerged_prs_count=1,
            pr_completion_rate_decayed=0.3511,
            decay_half_life_days_used=180.0,
        )
        decayed_out = compute_trust_dimensions(prof, TrustGatePolicy(time_decay_half_life_days=180.0))
        equal_out = compute_trust_dimensions(prof, TrustGatePolicy(time_decay_half_life_days=None))
        # R2-10: Explicit equal-weight snapshot (`decay_half_life_days_used=None`) MUST reject numeric half-life policy instead of claiming weighted
        eq_prof = ContributorProfile(
            handle="explicit_equal_snapshot",
            closed_prs_total=3,
            merged_prs_count=2,
            closed_unmerged_prs_count=1,
            pr_completion_rate_decayed=None,
            decay_half_life_days_used=None,
        )
        with self.assertRaises(TrustGateError):
            compute_trust_dimensions(eq_prof, TrustGatePolicy(time_decay_half_life_days=180.0))
        self.assertEqual(compute_trust_dimensions(eq_prof, TrustGatePolicy(time_decay_half_life_days=None))["trust_score"], 60.0)

    def test_stale_missing_future_or_truncated_snapshot_blocks_external_expedite_without_washing_bans(self) -> None:
        # #01: External high-trust profile in stale, missing-timestamp, future-timestamp, or author-truncated store
        # cannot receive expedite/prioritize_compile, while peer truncation does not taint author and bans stay intercepted.
        good_prof = {
            "handle": "ext_star",
            "community_role": "external",
            "closed_prs_total": 5,
            "merged_prs_count": 5,
            "closed_unmerged_prs_count": 0,
        }
        banned_prof = {
            "handle": "banned_farmer",
            "community_role": "external",
            "compliance_status": "banned_or_revoked",
            "closed_prs_total": 5,
            "merged_prs_count": 5,
            "closed_unmerged_prs_count": 0,
        }
        with tempfile.TemporaryDirectory() as tmp:
            for label, store_doc, expect_expedite in (
                (
                    "fresh_complete_even_when_other_user_truncated",
                    {
                        "synced_at": "2026-12-08T02:00:00Z",
                        "coverage": {
                            "repository": "cann/ops-nn",
                            "history_window_truncated_users": ["some_other_heavy_account"],
                        },
                        "repositories": {"cann/ops-nn": {"profiles": [good_prof, banned_prof]}},
                    },
                    True,
                ),
                (
                    "stale_888h",
                    {
                        "synced_at": "2026-11-01T02:00:00Z",
                        "coverage": {"repository": "cann/ops-nn"},
                        "repositories": {"cann/ops-nn": {"profiles": [good_prof, banned_prof]}},
                    },
                    False,
                ),
                (
                    "missing_synced_at",
                    {
                        "coverage": {"repository": "cann/ops-nn"},
                        "repositories": {"cann/ops-nn": {"profiles": [good_prof, banned_prof]}},
                    },
                    False,
                ),
                (
                    "future_24h_snapshot",
                    {
                        "synced_at": "2026-12-09T03:00:00Z",
                        "coverage": {"repository": "cann/ops-nn"},
                        "repositories": {"cann/ops-nn": {"profiles": [good_prof, banned_prof]}},
                    },
                    False,
                ),
                (
                    "author_own_history_truncated",
                    {
                        "synced_at": "2026-12-08T02:00:00Z",
                        "coverage": {
                            "repository": "cann/ops-nn",
                            "history_window_truncated_users": ["ext_star"],
                        },
                        "repositories": {"cann/ops-nn": {"profiles": [good_prof, banned_prof]}},
                    },
                    False,
                ),
                (
                    "author_details_sampled_only_profile",
                    {
                        "synced_at": "2026-12-08T02:00:00Z",
                        "coverage": {"repository": "cann/ops-nn"},
                        "repositories": {"cann/ops-nn": {"profiles": [{**good_prof, "details_sampled_only": True}, banned_prof]}},
                    },
                    False,
                ),
                (
                    "author_65th_in_endpoint_error_users",
                    {
                        "synced_at": "2026-12-08T02:00:00Z",
                        "coverage": {
                            "repository": "cann/ops-nn",
                            "endpoint_error_users": [f"other_{i}" for i in range(64)] + ["ext_star"],
                        },
                        "repositories": {"cann/ops-nn": {"profiles": [good_prof, banned_prof]}},
                    },
                    False,
                ),
            ):
                p = Path(tmp) / f"{label}.json"
                p.write_text(json.dumps(store_doc), encoding="utf-8")
                res = evaluate_contributor_trust_gate(
                    {
                        "work_item": {"repository": "cann/ops-nn", "kind": "pr", "number": 1, "author": "ext_star"},
                        "store_path": str(p),
                        "evaluated_at": "2026-12-08T03:00:00Z",
                        "llm_mode": "deterministic",
                    }
                )
                self.assertEqual(res["verdict"], "admit", label)
                self.assertEqual(
                    res["queue_priority"],
                    "expedite" if expect_expedite else "normal",
                    label,
                )
                # Stale/incomplete snapshot must NEVER wash out an active ban!
                ban_res = evaluate_contributor_trust_gate(
                    {
                        "work_item": {"repository": "cann/ops-nn", "kind": "pr", "number": 2, "author": "banned_farmer"},
                        "store_path": str(p),
                        "evaluated_at": "2026-12-08T03:00:00Z",
                        "llm_mode": "deterministic",
                    }
                )
                self.assertEqual(ban_res["verdict"], "intercept", label)

    def test_compound_critical_never_bypassed_by_high_t_and_single_s4_critical_blocks_expedite(self) -> None:
        # #02: External double critical (S1 + S4) MUST intercept even when T=100 (3/3 merged), and sig_member is not exempted!
        for role in ("external", "sig_member"):
            res_double = evaluate_contributor_trust_gate(
                {
                    "work_item": {"repository": "cann/ops-nn", "kind": "pr", "number": 10, "author": "high_t_abuser"},
                    "profile": {
                        "handle": "high_t_abuser",
                        "community_role": role,
                        "closed_prs_total": 3,
                        "merged_prs_count": 3,
                        "max_24h_submissions": 60,
                        "max_compile_cmds_single_pr_no_commit": 6,
                    },
                    "llm_mode": "deterministic",
                }
            )
            self.assertEqual(res_double["verdict"], "intercept", role)
            self.assertEqual(res_double["compile_gate_recommendation"], "block_compile", role)

        # Single S4 critical (/compile hammering without commit) at T=100 + valid remediated_pass MUST NOT get expedite!
        res_s4 = evaluate_contributor_trust_gate(
            {
                "work_item": {
                    "repository": "cann/ops-nn",
                    "kind": "pr",
                    "number": 11,
                    "author": "compile_hammer_dev",
                    "static_check": {
                        "status": "remediated_pass",
                        "findings_total": 2,
                        "findings_resolved": 2,
                        "findings_ignored": 0,
                    },
                },
                "profile": {
                    "handle": "compile_hammer_dev",
                    "closed_prs_total": 5,
                    "merged_prs_count": 5,
                    "max_compile_cmds_single_pr_no_commit": 6,
                },
                "llm_mode": "deterministic",
            }
        )
        self.assertEqual(res_s4["verdict"], "defer")
        self.assertEqual(res_s4["compile_gate_recommendation"], "hold_manual_review")
        self.assertFalse(res_s4["static_check_credit_applied"])

        # R2-12: Even an authoritative maintainer with S4 critical (/compile hammering) MUST hold for manual review (`defer`), not expedite!
        res_maint_s4 = evaluate_contributor_trust_gate(
            {
                "work_item": {
                    "repository": "cann/ops-nn",
                    "kind": "pr",
                    "number": 12,
                    "author": "maint_s4",
                    "static_check": {
                        "status": "remediated_pass",
                        "findings_total": 1,
                        "findings_resolved": 1,
                    },
                },
                "profile": {
                    "handle": "maint_s4",
                    "closed_prs_total": 3,
                    "merged_prs_count": 3,
                    "max_compile_cmds_single_pr_no_commit": 6,
                },
                "owners_text": "maintainers:\n  - maint_s4\n",
                "llm_mode": "deterministic",
            }
        )
        self.assertEqual(res_maint_s4["verdict"], "defer")
        self.assertEqual(res_maint_s4["compile_gate_recommendation"], "hold_manual_review")
        self.assertFalse(res_maint_s4["static_check_credit_applied"])

    def test_contradictory_or_zero_finding_remediated_pass_cannot_claim_credit(self) -> None:
        # #03: Zero findings, missing counts, unresolved findings, or ignored findings must NOT earn static-check credit!
        for bad_sc in (
            {"status": "remediated_pass"},
            {"status": "remediated_pass", "findings_total": 0, "findings_resolved": 0},
            {"status": "remediated_pass", "findings_total": 2, "findings_resolved": 1},
            {"status": "remediated_pass", "findings_total": 2, "findings_resolved": 0, "findings_ignored": 2},
            {"status": "remediated_pass", "findings_total": 2, "findings_resolved": 1, "findings_ignored": 1},
        ):
            res = evaluate_contributor_trust_gate(
                {
                    "work_item": {
                        "repository": "cann/ops-nn",
                        "kind": "pr",
                        "number": 20,
                        "author": "low_trust_dev",
                        "static_check": bad_sc,
                    },
                    "profile": {
                        "handle": "low_trust_dev",
                        "closed_prs_total": 5,
                        "merged_prs_count": 0,
                    },
                    "llm_mode": "deterministic",
                }
            )
            self.assertEqual(res["verdict"], "defer", f"unexpected promotion for {bad_sc}")
            self.assertFalse(res["static_check_credit_applied"], f"credit leaked for {bad_sc}")

    def test_model_invariants_multi_identity_max_and_low_sample_false_declaration(self) -> None:
        # #20: Numerator > denominator, string bool, and huge ints must fail closed as input_error
        for bad_prof in (
            {"handle": "u1", "closed_prs_total": 3, "merged_prs_count": 4},
            {"handle": "u2", "actionable_review_items_count": 2, "effective_responses_count": 3},
            {"handle": "u3", "role_active": "false"},
            {"handle": "u4", "max_24h_submissions": 10**18},
            {"handle": "u5", "median_response_workdays": 10**400},
        ):
            with self.assertRaises(TrustGateError):
                ContributorProfile.from_dict(bad_prof)

        # #20: closed_prs_total=15 with merged_prs_count=None -> D3 T6.1a_pr_completion is None (not 0%!) and S3 is NOT triggered
        partial = ContributorProfile(handle="partial_counts_user", closed_prs_total=15, merged_prs_count=None)
        res_partial = evaluate_contributor_trust_gate(
            {
                "work_item": {"repository": "cann/ops-nn", "kind": "pr", "number": 30, "author": "partial_counts_user"},
                "profile": partial.to_canonical_dict(),
                "llm_mode": "deterministic",
            }
        )
        d3_subs = {m["name"]: m["score"] for m in res_partial["trust_profile"]["dimensions"]["D3_delivery_quality"]["sub_metrics"]}
        self.assertIsNone(d3_subs["T6.1a_pr_completion"])
        self.assertNotIn("S3_low_yield_graveyard", res_partial["anti_abuse"]["triggered_codes"])

        # #21: Inactive committer who is currently in lead_org gets 100 on D1_identity_clarity without false sanction
        multi_id = ContributorProfile(
            handle="multi_id_dev",
            community_role="committer",
            role_active=False,
            affiliation_tier="lead_org",
        )
        d1_out = compute_trust_dimensions(multi_id, TrustGatePolicy())
        self.assertEqual(d1_out["dimensions"]["D1_identity_clarity"]["score"], 100.0)

        # #22: 1 verified false declaration with 0 closed PRs MUST score T=20 (defer), not cold-start N/A!
        false_decl = ContributorProfile(
            handle="false_claim_newbie",
            closed_prs_total=0,
            verifiable_declarations_count=1,
            inconsistent_declarations_count=1,
        )
        out_fd = compute_trust_dimensions(false_decl, TrustGatePolicy())
        self.assertTrue(out_fd["behavioral_evidence_sufficient"])
        self.assertEqual(out_fd["trust_score"], 20.0)

    def test_authoritative_core_member_exemption_from_auto_intercept(self) -> None:
        # Release maintainer batch-opening 80 cherry-pick PRs in a day must not be auto-intercepted if compliant
        res = evaluate_contributor_trust_gate(
            {
                "work_item": {
                    "repository": "cann/ops-nn",
                    "kind": "pr",
                    "number": 19500,
                    "author": "tangweiwei2",
                    "title": "chore(release): batch sync ops-nn 9.0 release notes",
                },
                "profile": {
                    "handle": "tangweiwei2",
                    "community_role": "maintainer",
                    "max_24h_submissions": 85,
                    "sub_2min_intervals_count": 40,
                    "closed_prs_total": 40,
                    "merged_prs_count": 38,
                },
                "llm_mode": "deterministic",
            }
        )
        self.assertEqual(res["verdict"], "admit")
        self.assertEqual(res["queue_priority"], "expedite")

    def test_high_trust_ignored_bot_findings_recorded_for_skill_eval_without_penalty(self) -> None:
        # Bundled sampled store for wangpengbo26 (`details_sampled_only=True`, Option A) -> admit/normal + skill observation logged
        res = evaluate_contributor_trust_gate(
            {
                "work_item": {
                    "repository": "cann/ops-nn",
                    "kind": "pr",
                    "number": 19501,
                    "author": "wangpengbo26",
                    "title": "fix(conv): optimize kernel tiling",
                    "static_check": {
                        "status": "ignored_all_bot_findings",
                        "findings_total": 4,
                        "findings_resolved": 0,
                        "findings_ignored": 4,
                        "skill_id": "ops-pr-bot-space-check",
                    },
                },
                "store_path": "data/cann_ops_nn-contributor-profiles.json",
                "evaluated_at": "2026-12-08T03:00:00Z",
                "llm_mode": "deterministic",
            }
        )
        self.assertEqual(res["verdict"], "admit")
        self.assertEqual(res["queue_priority"], "normal")
        self.assertFalse(res["data_freshness"]["author_evidence_complete"])
        obs = res["trace"]["skill_feedback_observation"]
        self.assertTrue(obs["high_trust_ignored_bot_signal"])
        self.assertEqual(obs["skill_id"], "ops-pr-bot-space-check")

        # Complete unsampled high-trust external contributor (`details_sampled_only=False`) -> admit/expedite
        res_full = evaluate_contributor_trust_gate(
            {
                "work_item": {
                    "repository": "cann/ops-nn",
                    "kind": "pr",
                    "number": 19502,
                    "author": "full_detail_star",
                    "title": "fix(conv): optimize kernel tiling",
                },
                "profile": {
                    "handle": "full_detail_star",
                    "closed_prs_total": 29,
                    "merged_prs_count": 28,
                    "details_sampled_only": False,
                },
                "llm_mode": "deterministic",
            }
        )
        self.assertEqual(res_full["verdict"], "admit")
        self.assertEqual(res_full["queue_priority"], "expedite")

    def test_hybrid_verbatim_span_slice_bound_and_zero_untrusted_echo(self) -> None:
        # #27: Quotes outside body[:8000], missing confidence, or untrusted diagnostic strings must be rejected without echoing model text
        tail_secret = "尾部超出8000字符窗口的句子不应被接受"
        body = "前置表情 😀 复现说明：已跑完算子直调与全量NPU回归测试，结果通过。" + ("填充" * 4050) + tail_secret

        def fake_model(stage: str, _system: str, _payload: dict) -> dict:
            if stage == "classify_submission_cues":
                return {
                    "cues": [
                        {
                            "cue_type": "unverified_test_or_ci_claim",
                            "confidence": 0.88,
                            "evidence_quote": "已跑完算子直调与全量NPU回归测试",
                        },
                        {
                            "cue_type": "substantive_technical_analysis",
                            "evidence_quote": "复现说明",  # missing confidence -> rejected!
                        },
                        {
                            "cue_type": "substantive_technical_analysis",
                            "confidence": 0.91,
                            "evidence_quote": tail_secret,  # outside [:8000] prompt window -> rejected!
                        },
                    ]
                }
            if stage == "summarize_gate_advisory":
                return {
                    "recommended_gate_action": "proceed_standard_admission_pipeline",
                    "focus_signals": ["cold_start_fairness", "S1_machine_burst", "LOCAL_DIAGNOSTIC_MARKER_DO_NOT_ECHO"],
                }
            raise AssertionError(f"unexpected stage {stage}")

        res = evaluate_contributor_trust_gate(
            {
                "work_item": {
                    "repository": "cann/ops-nn",
                    "kind": "pr",
                    "number": 19600,
                    "author": "brand_new_contributor",
                    "title": "fix(norm): LayerNorm boundary",
                    "body": body,
                },
                "llm_mode": "hybrid",
            },
            model_callback=fake_model,
        )
        self.assertEqual(res["verdict"], "admit")
        self.assertEqual(res["queue_priority"], "normal")
        self.assertEqual(len(res["submission_cues"]), 1)
        cue = res["submission_cues"][0]
        cp_s, cp_e = cue["evidence_span"]
        self.assertEqual(body[cp_s:cp_e], "已跑完算子直调与全量NPU回归测试")
        u16_s, u16_e = cue["evidence_span_utf16"]
        self.assertEqual(u16_s, cp_s + 1)
        self.assertEqual(u16_e, cp_e + 1)
        self.assertIn("冷启动新账号按 N/A 公平对待不扣分", res["llm_advisory_note"] or "")
        self.assertNotIn("S1_machine_burst", res["llm_advisory_note"] or "")
        self.assertNotIn("LOCAL_DIAGNOSTIC_MARKER_DO_NOT_ECHO", json.dumps(res, ensure_ascii=False))
        self.assertIn("llm_advisory_unverified_signal:S1_machine_burst", res["trace"]["llm_validation_warnings"])
        self.assertIn("llm_advisory_unknown_signal", res["trace"]["llm_validation_warnings"])


if __name__ == "__main__":
    unittest.main()
