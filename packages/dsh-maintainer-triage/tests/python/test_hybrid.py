"""Unit tests for Plan A v0.3 hybrid orchestration: structured slot-rendered Stage 3 & case-sensitive Stage 1 spans."""

from __future__ import annotations

import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from triage.errors import TriageError
from triage.hybrid import recommend_assignees


class TestHybridOrchestration(unittest.TestCase):
    def test_labeled_issue_skips_module_infer_and_renders_structured_advisory_deterministically(self) -> None:
        fixture = json.loads((ROOT / "examples" / "01-issue-burnout-avoidance.json").read_text(encoding="utf-8"))
        payload = {**fixture["input"], "llm_mode": "hybrid"}
        stages: list[str] = []

        def fake_model(stage: str, _system: str, _data: dict) -> dict:
            stages.append(stage)
            return {
                "primary_action": "assign_top_candidate",
                "focus_handle": "li_si",
                "secondary_handle": None,
                "candidate_angles": {"li_si": ["module_match", "verified_headroom", "duty_balance"]},
            }

        res = recommend_assignees(payload, model_callback=fake_model)
        self.assertEqual(stages, ["summarize_recommendation"])
        self.assertEqual(res["summary_source"], "deterministic_plus_llm_advisory")
        self.assertIn("@li_si", res["executive_summary"])
        self.assertIn("@li_si", res["llm_advisory_note"])
        self.assertIn("@zhang_san", res["llm_advisory_note"])
        self.assertIn("模块/路径职责匹配", res["recommended_list"][0]["summary_note"])
        self.assertFalse(res["trace"]["ranking_affected_by_llm_module_hint"])

    def test_p1_04_all_freeform_swapped_token_excluded_handle_and_contradictory_slot_attacks_rejected(self) -> None:
        # Codex Round 2 scenario: ada (A, 2d=3), bea (C, 2d=7), chris (excluded: paused), title contains 99!
        payload = {
            "work_item": {
                "platform": "atomgit",
                "repository": "cann/ops-nn",
                "kind": "issue",
                "number": 301,
                "title": "conv2d batch 99 precision issue",
                "body": "conv2d detail",
                "labels": ["module:conv2d"],
            },
            "scope": {"committers": ["ada", "bea", "chris"]},
            "profiles": [
                {
                    "handle": "ada",
                    "role": "committer",
                    "modules": ["conv2d"],
                    "open_issues_assigned": 0,
                    "open_prs_reviewing": 0,
                    "recent_2d_handled": 3,
                    "recent_7d_handled": 5,
                    "module_experience": {"conv2d": {"handled_count": 20, "last_active_days_ago": 2}},
                },
                {
                    "handle": "bea",
                    "role": "committer",
                    "modules": [],
                    "open_issues_assigned": 4,
                    "open_prs_reviewing": 6,
                    "recent_2d_handled": 7,
                    "recent_7d_handled": 20,
                },
                {
                    "handle": "chris",
                    "role": "committer",
                    "modules": ["conv2d"],
                    "availability": "paused",
                },
            ],
            "llm_mode": "summary_only",
        }
        bad_replies = [
            # All 7 Round 2 free-form token-swapping / fullwidth / Chinese numeral attacks:
            {"advisory_note": "建议 @chris 接单"},
            {"advisory_note": "@ada 近两天处理 7 单"},
            {"advisory_note": "@ada 近两天处理 99 单"},
            {"advisory_note": "建议 A 档 @bea 接手"},
            {"advisory_note": "建议 @ada 近两天处理九十九单"},
            {"advisory_note": "建议 ＠ghost 跟进"},
            {"advisory_note": "建议 a 档 @bea 接手"},
            # Structured slot attacks:
            {"primary_action": "assign_top_candidate", "focus_handle": "chris"},  # excluded user!
            {"primary_action": "assign_top_candidate", "focus_handle": "bea"},  # not top & Tier C!
            {"primary_action": "co_review_with_backup", "focus_handle": "ada", "secondary_handle": "bea"},  # bea is Tier C!
            {
                "primary_action": "assign_top_candidate",
                "focus_handle": "ada",
                "candidate_angles": {"ada": ["capacity_needs_check"]},  # contradicts ada.capacity_verified=True!
            },
            {
                "primary_action": "verify_capacity_before_assign",
                "focus_handle": "ada",  # contradicts ada.capacity_verified=True on fresh data!
            },
        ]
        for reply in bad_replies:
            res = recommend_assignees(payload, model_callback=lambda *_args, r=reply: r)
            self.assertEqual(res["summary_source"], "deterministic_template", f"Should reject {reply!r}")
            self.assertIsNone(res["llm_advisory_note"])
            self.assertTrue(any(fb.startswith("summarize_fallback:") for fb in res["trace"]["llm_fallbacks"]))

    def test_p1_04_module_infer_requires_exact_case_sensitive_single_field_quote(self) -> None:
        payload = {
            "work_item": {
                "platform": "atomgit",
                "repository": "cann/ops-nn",
                "kind": "issue",
                "number": 302,
                "title": "GPU example 99",
                "body": "hangs frequently on long sequence",
                "labels": ["bug"],
            },
            "known_modules": ["attention", "runtime"],
            "module_aliases": {"phantom_not_in_known": ["gpu"]},
            "scope": {"committers": ["att_owner"]},
            "profiles": [
                {
                    "handle": "att_owner",
                    "role": "committer",
                    "modules": ["attention"],
                    "open_issues_assigned": 0,
                    "open_prs_reviewing": 0,
                    "recent_2d_handled": 0,
                    "recent_7d_handled": 1,
                }
            ],
            "llm_mode": "infer_only",
        }

        def tricky_model(_stage: str, _system: str, _data: dict) -> dict:
            return {
                "inferred_modules": [
                    # Lowercase quote `gpu example 99` against `GPU example 99` -> MUST reject!
                    {"module": "runtime", "confidence": 0.9, "evidence_quote": "gpu example 99"},
                    # Cross-field quote spanning title + body -> MUST reject!
                    {"module": "runtime", "confidence": 0.9, "evidence_quote": "99 hangs"},
                    # NaN confidence -> MUST reject!
                    {"module": "attention", "confidence": "NaN", "evidence_quote": "long sequence"},
                    # Alias outside known_modules -> MUST reject!
                    {"module": "phantom_not_in_known", "confidence": 0.9, "evidence_quote": "GPU"},
                ]
            }

        res = recommend_assignees(payload, model_callback=tricky_model)
        self.assertEqual(res["resolved_modules"], [])
        self.assertFalse(res["trace"]["module_inference_used_llm"])
        self.assertFalse(res["trace"]["ranking_affected_by_llm_module_hint"])
        self.assertIn("llm_infer_ungrounded_quote:runtime", res["trace"]["llm_fallbacks"])
        self.assertIn("llm_infer_invalid_confidence:attention", res["trace"]["llm_fallbacks"])
        self.assertIn("llm_infer_unknown_module:phantom_not_in_known", res["trace"]["llm_fallbacks"])

    def test_valid_single_field_llm_module_infer_records_exact_span_and_ranking_affected(self) -> None:
        fixture = json.loads((ROOT / "examples" / "02-issue-unlabeled-hybrid.json").read_text(encoding="utf-8"))

        def fake_model(stage: str, _system: str, _data: dict) -> dict:
            if stage == "infer_modules":
                return {
                    "inferred_modules": [
                        {"module": "attention", "confidence": 0.9, "evidence_quote": "FlashAttention 显存暴涨"}
                    ]
                }
            return {
                "primary_action": "assign_top_candidate",
                "focus_handle": "wang_wu",
                "candidate_angles": {"wang_wu": ["module_match", "verified_headroom"]},
            }

        res = recommend_assignees(fixture["input"], model_callback=fake_model)
        self.assertTrue(res["trace"]["module_inference_used_llm"])
        self.assertTrue(res["trace"]["ranking_affected_by_llm_module_hint"])
        self.assertEqual(res["resolved_modules"][0]["evidence_field"], "title")
        self.assertEqual(res["resolved_modules"][0]["evidence_span"], [7, 26])
        self.assertEqual(res["recommended_list"][0]["handle"], "wang_wu")
        self.assertEqual(res["summary_source"], "deterministic_plus_llm_advisory")

    def test_llm_failure_falls_back_cleanly_to_keyword_and_deterministic_summary(self) -> None:
        fixture = json.loads((ROOT / "examples" / "02-issue-unlabeled-hybrid.json").read_text(encoding="utf-8"))

        def failing_model(_stage: str, _system: str, _data: dict) -> dict:
            raise TriageError("provider unavailable", code="model_error", retryable=True)

        res = recommend_assignees(fixture["input"], model_callback=failing_model)
        self.assertEqual(res["summary_source"], "deterministic_template")
        self.assertIsNone(res["llm_advisory_note"])
        self.assertEqual(res["recommended_list"][0]["handle"], "wang_wu")
        self.assertEqual(res["resolved_modules"][0]["source"], "keyword")
        self.assertIn("infer_modules_fallback:model_error", res["trace"]["llm_fallbacks"])
        self.assertIn("summarize_fallback:model_error", res["trace"]["llm_fallbacks"])

    def test_r3_p2_d_unmatched_advisory_wording_and_raw_field_emoji_spans(self) -> None:
        # 1. No module/path match + capacity_unverified -> `verify_capacity_before_assign` MUST NOT say "职责匹配"!
        unconfirmed = {
            "work_item": {"repository": "example/demo", "kind": "issue", "number": 7, "title": "General follow-up"},
            "profiles": [{"handle": "ada", "role": "committer"}],
            "llm_mode": "summary_only",
        }
        res_unconf = recommend_assignees(
            unconfirmed,
            model_callback=lambda *_args: {"primary_action": "verify_capacity_before_assign", "focus_handle": "ada"},
        )
        self.assertIsNotNone(res_unconf["llm_advisory_note"])
        self.assertNotIn("职责匹配", res_unconf["llm_advisory_note"])

        # 2. Leading whitespace and Emoji prefix in original title -> exact codepoint AND UTF-16 spans!
        for raw_title, expected_cp, expected_u16 in (
            ("  GPU example 99", [2, 5], [2, 5]),
            ("😀 GPU example 99", [2, 5], [3, 6]),
        ):
            res_span = recommend_assignees(
                {
                    "work_item": {"repository": "example/demo", "kind": "issue", "number": 8, "title": raw_title, "body": "hangs"},
                    "known_modules": ["driver"],
                    "profiles": [{"handle": "bea", "role": "committer", "modules": ["driver"]}],
                    "llm_mode": "infer_only",
                },
                model_callback=lambda *_args: {
                    "inferred_modules": [{"module": "driver", "confidence": 0.9, "evidence_quote": "GPU"}]
                },
            )
            mod_rec = res_span["resolved_modules"][0]
            self.assertEqual(mod_rec["evidence_span"], expected_cp)
            self.assertEqual(mod_rec["evidence_span_utf16"], expected_u16)
            self.assertEqual(raw_title[expected_cp[0] : expected_cp[1]], "GPU")

    def test_r4_unmatched_module_angle_rejected_and_emergency_budget_preserves_quote_spans(self) -> None:
        from triage.hybrid import _enforce_output_byte_budget
        from triage.models import WorkItem
        from triage.scoring import utf16_code_unit_offset

        # 1. AC-10: Neutral `module_fit=60.0` from general repo history (`matched_modules=[]`, `matched_paths_count=0`)
        # MUST reject `candidate_angles: {"ada": ["module_match"]}` instead of claiming "职责匹配"!
        holder_payload = {
            "work_item": {"repository": "example/demo", "kind": "issue", "number": 7, "title": "General follow-up"},
            "profiles": [
                {
                    "handle": "ada",
                    "role": "committer",
                    "modules": ["prior-work"],
                    "open_issues_assigned": 0,
                    "open_prs_reviewing": 0,
                    "recent_2d_handled": 1,
                    "recent_7d_handled": 3,
                    "module_experience": {"prior-work": {"handled_count": 30}},
                }
            ],
            "llm_mode": "summary_only",
        }
        res_unmatched = recommend_assignees(
            holder_payload,
            model_callback=lambda *_args: {
                "primary_action": "assign_top_candidate",
                "focus_handle": "ada",
                "candidate_angles": {"ada": ["module_match"]},
            },
        )
        self.assertEqual(res_unmatched["recommended_list"][0]["matched_modules"], [])
        self.assertEqual(res_unmatched["recommended_list"][0]["score_breakdown"]["module_fit"], 60.0)
        self.assertEqual(res_unmatched["summary_source"], "deterministic_template")
        self.assertIsNone(res_unmatched["llm_advisory_note"])
        self.assertNotIn("summary_note", res_unmatched["recommended_list"][0])
        self.assertIn(
            "summarize_fallback:llm_summary_contradictory_angle:ada:module_match",
            res_unmatched["trace"]["llm_fallbacks"],
        )

        # 2. AC-09: Triggering the emergency budget-shortening branch on a 248-char quote after leading spaces + emoji
        # MUST slice a contiguous verbatim prefix (no "...") AND update BOTH `evidence_span` and `evidence_span_utf16`!
        long_quote = "Exact phrase " + ("x" * 230) + " end."
        self.assertEqual(len(long_quote), 248)
        raw_body = "  😀\r\n" + long_quote + "\n"
        req = {
            "work_item": {"repository": "example/demo", "kind": "issue", "number": 9, "title": "t", "body": raw_body},
            "known_modules": ["runtime"],
            "profiles": [
                {
                    "handle": "ada",
                    "role": "committer",
                    "modules": ["runtime"],
                    "open_issues_assigned": 0,
                    "open_prs_reviewing": 0,
                    "recent_2d_handled": 0,
                    "recent_7d_handled": 1,
                }
            ],
            "llm_mode": "infer_only",
        }
        normal_res = recommend_assignees(
            req,
            model_callback=lambda *_args: {
                "inferred_modules": [{"module": "runtime", "confidence": 0.9, "evidence_quote": long_quote}]
            },
        )
        mod_norm = normal_res["resolved_modules"][0]
        self.assertEqual(mod_norm["evidence_quote"], long_quote)
        self.assertEqual(raw_body[mod_norm["evidence_span"][0] : mod_norm["evidence_span"][1]], long_quote)

        wi = WorkItem.from_dict(req["work_item"])
        trimmed_res = _enforce_output_byte_budget(json.loads(json.dumps(normal_res)), max_bytes=1200, work_item=wi)
        mod_trim = trimmed_res["resolved_modules"][0]
        self.assertEqual(len(mod_trim["evidence_quote"]), 160)
        self.assertNotIn("...", mod_trim["evidence_quote"])
        self.assertTrue(mod_trim.get("evidence_quote_shortened"))
        cp_start, cp_end = mod_trim["evidence_span"]
        self.assertEqual(raw_body[cp_start:cp_end], mod_trim["evidence_quote"])
        self.assertEqual(
            mod_trim["evidence_span_utf16"],
            [utf16_code_unit_offset(raw_body, cp_start), utf16_code_unit_offset(raw_body, cp_end)],
        )

    def test_v061_stage3_co_review_requires_formal_primary_and_output_budget_hard_cap(self) -> None:
        # 1. P1-08: Stage 3 `co_review_with_backup` pointing to a `co_reviewer` MUST reject `historical_related` as primary!
        base_payload = {
            "work_item": {
                "repository": "cann/ops-nn",
                "kind": "pr",
                "number": 77,
                "author": "ext",
                "labels": ["conv"],
                "changed_files": ["src/ops/conv/a.cc"],
            },
            "scope": {
                "committers": ["FormalComm"],
                "related_contributors": ["HistHelper"],
            },
            "candidate_committers": [
                {
                    "gitcode_id": "NewCand",
                    "mentor": "FormalComm",
                    "paths": ["src/ops/conv/**"],
                    "expires_at": "2027-03-31",
                }
            ],
            "profiles": [
                {
                    "handle": "HistHelper",
                    "role": "historical_related",
                    "recent_touched_paths": ["src/ops/conv/a.cc"],
                    "modules": ["conv"],
                    "open_issues_assigned": 0,
                    "open_prs_reviewing": 0,
                    "recent_2d_handled": 0,
                    "recent_7d_handled": 1,
                    "module_experience": {"conv": {"handled_count": 30, "last_active_days_ago": 1}},
                },
                {
                    "handle": "FormalComm",
                    "role": "committer",
                    "owned_paths": ["src/ops/conv/**"],
                    "open_issues_assigned": 2,
                    "open_prs_reviewing": 2,
                    "recent_2d_handled": 4,
                    "recent_7d_handled": 9,
                },
            ],
            "evaluated_at": "2026-12-08T10:00:00+00:00",
            "llm_mode": "summary_only",
        }
        rejected = recommend_assignees(
            base_payload,
            model_callback=lambda *_args: {
                "primary_action": "co_review_with_backup",
                "focus_handle": "HistHelper",
                "secondary_handle": "NewCand",
            },
        )
        self.assertEqual([c["handle"] for c in rejected["co_reviewers"]], ["NewCand"])
        self.assertIsNone(rejected["llm_advisory_note"])
        self.assertEqual(rejected["summary_source"], "deterministic_template")
        self.assertIn(
            "summarize_fallback:llm_summary_co_review_non_formal_primary",
            rejected["trace"]["llm_fallbacks"],
        )

        accepted = recommend_assignees(
            base_payload,
            model_callback=lambda *_args: {
                "primary_action": "co_review_with_backup",
                "focus_handle": "FormalComm",
                "secondary_handle": "NewCand",
            },
        )
        self.assertEqual(accepted["summary_source"], "deterministic_plus_llm_advisory")
        self.assertIn("@FormalComm", accepted["llm_advisory_note"])
        self.assertIn("@NewCand", accepted["llm_advisory_note"])

        # 2. P2-07: Oversized display_name fields in local stores are trimmed so serialized UTF-8 output stays <= 1.39 MB
        huge_dn = "张" * 300_000
        bounded = recommend_assignees(
            {
                "work_item": {"repository": "cann/ops-nn", "kind": "issue", "number": 1, "title": "t", "body": "b"},
                "scope": {"committers": ["c1", "c2"]},
                "profiles": [
                    {"handle": "c1", "display_name": huge_dn, "role": "committer"},
                    {"handle": "c2", "display_name": huge_dn, "role": "committer"},
                ],
                "llm_mode": "deterministic",
            }
        )
        self.assertLessEqual(len(json.dumps(bounded, ensure_ascii=False).encode("utf-8")), 1_390_000)


if __name__ == "__main__":
    unittest.main()
