"""Unit tests for deterministic scoring, monotone capacity proof, clock boundaries, dual roles, paths, and Top-K."""

from __future__ import annotations

import json
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from triage.errors import TriageError
from triage.hybrid import recommend_assignees
from triage.scoring import path_matches


def load_example(name: str) -> dict:
    return json.loads((ROOT / "examples" / name).read_text(encoding="utf-8"))


class TestDeterministicScoring(unittest.TestCase):
    def test_issue_burnout_avoidance_and_duty_balance(self) -> None:
        fixture = load_example("01-issue-burnout-avoidance.json")
        res = recommend_assignees(fixture["input"])

        self.assertEqual(res["platform_object"]["id"], "atomgit:cann/ops-nn:issue:1042")
        self.assertEqual(res["authority"], "Hypothesis")
        self.assertEqual(res["egress_mode_recommended"], "shadow")
        self.assertEqual(res["recommendation_status"], "recommended")

        rec = res["recommended_list"]
        self.assertEqual(rec[0]["handle"], "li_si")
        self.assertEqual(rec[0]["priority_tier"], "A")
        self.assertTrue(rec[0]["capacity_verified"])
        self.assertIn("duty_balance_boost", rec[0]["flags"])

        avoided_handles = [item["handle"] for item in res["avoided_overloaded"]]
        self.assertIn("zhang_san", avoided_handles)

        excluded_handles = {item["handle"]: item["code"] for item in res["excluded"]}
        self.assertEqual(excluded_handles.get("zhou_qi"), "maintainer_unavailable")

    def test_p1_01_unknown_partial_truncated_and_short_window_never_certified_idle(self) -> None:
        # 1. Cold-start vs complete inline profile
        payload = {
            "work_item": {
                "platform": "atomgit",
                "repository": "cann/catlass",
                "kind": "pr",
                "number": 500,
                "title": "fix(tools): path fix",
                "body": "fix",
                "author": "ext_user",
                "changed_files": ["tools/tuner/run.py"],
            },
            "scope": {"committers": ["cold_owner", "verified_owner"]},
            "profiles": [
                {
                    "handle": "cold_owner",
                    "role": "committer",
                    "modules": ["tools"],
                    "owned_paths": ["tools/**"],
                    "module_experience": {"tools": {"handled_count": 10, "last_active_days_ago": 5}},
                },
                {
                    "handle": "verified_owner",
                    "role": "committer",
                    "modules": ["tools"],
                    "owned_paths": ["tools/**"],
                    "open_issues_assigned": 2,
                    "open_prs_reviewing": 1,
                    "recent_2d_handled": 1,
                    "recent_7d_handled": 3,
                    "module_experience": {"tools": {"handled_count": 10, "last_active_days_ago": 5}},
                },
            ],
            "llm_mode": "deterministic",
        }
        res = recommend_assignees(payload)
        by_handle = {item["handle"]: item for item in res["recommended_list"]}
        self.assertEqual(res["recommended_list"][0]["handle"], "verified_owner")
        self.assertEqual(by_handle["verified_owner"]["priority_tier"], "A")
        self.assertEqual(by_handle["cold_owner"]["burnout_risk"], "unknown")
        self.assertEqual(by_handle["cold_owner"]["score_breakdown"]["load_headroom"], 45.0)
        self.assertEqual(by_handle["cold_owner"]["score_breakdown"]["duty_balance"], 50.0)
        self.assertEqual(by_handle["cold_owner"]["priority_tier"], "B")
        self.assertFalse(by_handle["cold_owner"]["capacity_verified"])

        # 2. R2-01: Both recent_2d and recent_7d missing with wip=0 MUST NOT get A74.5 or headroom 100!
        missing_windows = {
            **payload,
            "scope": {"committers": ["partial_owner"]},
            "profiles": [
                {
                    "handle": "partial_owner",
                    "role": "committer",
                    "modules": ["tools"],
                    "owned_paths": ["tools/**"],
                    "open_issues_assigned": 0,
                    "open_prs_reviewing": 0,
                }
            ],
        }
        mw_item = recommend_assignees(missing_windows)["recommended_list"][0]
        self.assertFalse(mw_item["capacity_verified"])
        self.assertEqual(mw_item["burnout_risk"], "unknown")
        self.assertNotEqual(mw_item["priority_tier"], "A")
        self.assertLessEqual(mw_item["score_breakdown"]["load_headroom"], 55.0)
        self.assertEqual(mw_item["score_breakdown"]["duty_balance"], 50.0)

        # 3. R2-01 positive lower-bound: missing open_issues_assigned with open_prs_reviewing=22 stays high/C/avoided!
        partial_overloaded = {
            **payload,
            "scope": {"committers": ["busy_partial"]},
            "profiles": [
                {
                    "handle": "busy_partial",
                    "role": "committer",
                    "modules": ["tools"],
                    "owned_paths": ["tools/**"],
                    "open_prs_reviewing": 22,
                }
            ],
        }
        po_res = recommend_assignees(partial_overloaded)
        self.assertEqual(po_res["recommended_list"][0]["burnout_risk"], "high")
        self.assertEqual(po_res["recommended_list"][0]["priority_tier"], "C")
        self.assertEqual(po_res["avoided_overloaded"][0]["handle"], "busy_partial")

        # 4. R2-01: Truncated snapshot + endpoint errors — changing recent activity 0 -> 1 MUST NOT jump B -> A!
        with tempfile.TemporaryDirectory() as tmp:
            for activity_count in (0, 1):
                trunc_path = Path(tmp) / f"trunc_{activity_count}.json"
                trunc_store = {
                    "synced_at": "2026-12-07T11:30:00+00:00",
                    "coverage": {
                        "truncated": True,
                        "truncated_collections": ["open_prs"],
                        "endpoint_errors": 3,
                        "lookback_days": 30,
                    },
                    "repositories": {
                        "cann/catlass": {
                            "scope": {"committers": ["tools_owner"]},
                            "profiles": [
                                {
                                    "handle": "tools_owner",
                                    "role": "committer",
                                    "modules": ["tools"],
                                    "owned_paths": ["tools/**"],
                                    "open_issues_assigned": 0,
                                    "open_prs_reviewing": 0,
                                    "recent_2d_handled": activity_count,
                                    "recent_7d_handled": activity_count,
                                    "recent_30d_handled": activity_count,
                                }
                            ],
                        }
                    },
                }
                trunc_path.write_text(json.dumps(trunc_store), encoding="utf-8")
                t_res = recommend_assignees(
                    {
                        "work_item": payload["work_item"],
                        "store_path": str(trunc_path),
                        "evaluated_at": "2026-12-07T12:00:00+00:00",
                        "llm_mode": "deterministic",
                    }
                )
                cand = t_res["recommended_list"][0]
                self.assertFalse(cand["capacity_verified"])
                self.assertEqual(cand["burnout_risk"], "unknown")
                self.assertEqual(cand["priority_tier"], "B")
                self.assertNotIn("duty_balance_boost", cand["flags"])

            # 5. R2-01: --days 1 short lookback window marks snapshot incomplete and prevents Tier A!
            short_path = Path(tmp) / "short_window.json"
            short_store = {
                "synced_at": "2026-12-07T11:30:00+00:00",
                "coverage": {"truncated": False, "truncated_collections": [], "endpoint_errors": 0, "lookback_days": 1},
                "repositories": trunc_store["repositories"],
            }
            short_path.write_text(json.dumps(short_store), encoding="utf-8")
            s_res = recommend_assignees(
                {
                    "work_item": payload["work_item"],
                    "store_path": str(short_path),
                    "evaluated_at": "2026-12-07T12:00:00+00:00",
                    "llm_mode": "deterministic",
                }
            )
            self.assertTrue(s_res["data_freshness"]["is_incomplete"])
            self.assertFalse(s_res["recommended_list"][0]["capacity_verified"])
            self.assertEqual(s_res["recommended_list"][0]["priority_tier"], "B")

    def test_r2_02_clock_validation_24h_raw_seconds_and_stale_never_elevates_overloaded(self) -> None:
        work_item = load_example("01-issue-burnout-avoidance.json")["input"]["work_item"]
        base_store = json.loads((ROOT / "data" / "mock-profile-store.json").read_text(encoding="utf-8"))

        with tempfile.TemporaryDirectory() as tmp:
            # 1. Missing, malformed, and future `synced_at` on file store MUST all be unverified & capped at B!
            for idx, bad_ts in enumerate((None, "not-a-timestamp", "2999-01-01T00:00:00+00:00", 12345)):
                p = Path(tmp) / f"bad_ts_{idx}.json"
                mutated = dict(base_store)
                if bad_ts is None:
                    mutated.pop("synced_at", None)
                else:
                    mutated["synced_at"] = bad_ts
                p.write_text(json.dumps(mutated), encoding="utf-8")
                res = recommend_assignees(
                    {
                        "work_item": work_item,
                        "store_path": str(p),
                        "evaluated_at": "2026-12-07T12:00:00+00:00",
                        "llm_mode": "deterministic",
                    }
                )
                self.assertTrue(res["data_freshness"]["time_unverified"])
                self.assertFalse(res["recommended_list"][0]["capacity_verified"])
                self.assertNotEqual(res["recommended_list"][0]["priority_tier"], "A")

            # 2. Exact 24h raw-second boundary: 24h+0s is fresh, 24h+0.001s and 24h+18s are stale!
            exact_store_path = Path(tmp) / "exact_clock.json"
            exact_store = {**base_store, "synced_at": "2026-12-06T12:00:00+00:00"}
            exact_store_path.write_text(json.dumps(exact_store), encoding="utf-8")

            at_24h = recommend_assignees(
                {
                    "work_item": work_item,
                    "store_path": str(exact_store_path),
                    "evaluated_at": "2026-12-07T12:00:00+00:00",
                    "llm_mode": "deterministic",
                }
            )
            self.assertFalse(at_24h["data_freshness"]["is_stale"])
            self.assertEqual(at_24h["recommended_list"][0]["priority_tier"], "A")

            for after_iso in ("2026-12-07T12:00:00.001000+00:00", "2026-12-07T12:00:18+00:00"):
                after_res = recommend_assignees(
                    {
                        "work_item": work_item,
                        "store_path": str(exact_store_path),
                        "evaluated_at": after_iso,
                        "llm_mode": "deterministic",
                    }
                )
                self.assertTrue(after_res["data_freshness"]["is_stale"])
                self.assertNotEqual(after_res["recommended_list"][0]["priority_tier"], "A")

            # 3. New P1 regression guard: candidate with 22 pending PRs MUST NOT jump from C/avoided to B/recommended when stale!
            overloaded_only_store = {
                "synced_at": "2026-12-07T11:00:00+00:00",
                "coverage": {"truncated": False, "truncated_collections": [], "endpoint_errors": 0, "lookback_days": 30},
                "repositories": {
                    "cann/ops-nn": {
                        "scope": {"committers": ["heavy_reviewer"]},
                        "profiles": [
                            {
                                "handle": "heavy_reviewer",
                                "role": "committer",
                                "modules": ["conv2d"],
                                "owned_paths": ["src/ops/conv/**"],
                                "open_issues_assigned": 0,
                                "open_prs_reviewing": 22,
                                "recent_2d_handled": 2,
                                "recent_7d_handled": 10,
                            }
                        ],
                    }
                },
            }
            ov_fresh_path = Path(tmp) / "ov_fresh.json"
            ov_stale_path = Path(tmp) / "ov_stale.json"
            ov_fresh_path.write_text(json.dumps(overloaded_only_store), encoding="utf-8")
            ov_stale_path.write_text(
                json.dumps({**overloaded_only_store, "synced_at": "2026-12-01T00:00:00+00:00"}),
                encoding="utf-8",
            )

            fresh_ov = recommend_assignees(
                {
                    "work_item": work_item,
                    "store_path": str(ov_fresh_path),
                    "evaluated_at": "2026-12-07T12:00:00+00:00",
                    "llm_mode": "deterministic",
                }
            )
            stale_ov = recommend_assignees(
                {
                    "work_item": work_item,
                    "store_path": str(ov_stale_path),
                    "evaluated_at": "2026-12-07T12:00:00+00:00",
                    "llm_mode": "deterministic",
                }
            )
            self.assertEqual(fresh_ov["recommendation_status"], "fallback_only")
            self.assertEqual(fresh_ov["recommended_list"][0]["priority_tier"], "C")
            # Stale MUST NOT promote heavy_reviewer to B or recommended!
            self.assertEqual(stale_ov["recommendation_status"], "fallback_only")
            self.assertEqual(stale_ov["recommended_list"][0]["priority_tier"], "C")
            self.assertEqual(stale_ov["recommended_list"][0]["burnout_risk"], "unknown")
            self.assertIn("stale_prior_overload", stale_ov["recommended_list"][0]["flags"])
            self.assertEqual(stale_ov["avoided_overloaded"][0]["handle"], "heavy_reviewer")

    def test_r2_04_dual_role_member_counted_in_committer_capacity_pool(self) -> None:
        payload = {
            "work_item": {
                "platform": "atomgit",
                "repository": "cann/catlass",
                "kind": "issue",
                "number": 901,
                "title": "gemm issue",
                "body": "gemm question",
                "labels": ["module:gemm"],
            },
            "scope": {
                "committers": ["dual_lead"],
                "maintainers": ["dual_lead"],
            },
            "candidate_committers": [
                {
                    "gitcode_id": "mentee_01",
                    "mentor": "dual_lead",
                    "paths": ["include/catlass/gemm/**"],
                    "expires_at": "2027-03-31",
                }
            ],
            "profiles": [
                {
                    "handle": "dual_lead",
                    "role": "maintainer",
                    "roles": ["maintainer", "committer"],
                    "modules": ["gemm"],
                    "open_issues_assigned": 1,
                    "open_prs_reviewing": 1,
                    "recent_2d_handled": 1,
                    "recent_7d_handled": 3,
                },
                {
                    "handle": "mentee_01",
                    "role": "candidate_committer",
                    "modules": ["gemm"],
                    "open_issues_assigned": 0,
                    "open_prs_reviewing": 0,
                    "recent_2d_handled": 0,
                    "recent_7d_handled": 1,
                },
            ],
            "evaluated_at": "2026-12-08T10:00:00+00:00",
            "llm_mode": "deterministic",
        }
        res = recommend_assignees(payload)
        self.assertFalse(res["trace"]["all_committers_saturated"])
        self.assertFalse(res["trace"]["relevant_committers_saturated"])
        by_h = {item["handle"]: item for item in res["recommended_list"]}
        self.assertNotIn("sig_escalation_backup", by_h["dual_lead"]["flags"])
        self.assertIn("mentor_co_review_paired", by_h["dual_lead"]["flags"])
        self.assertNotIn("mentee_01", by_h)
        self.assertEqual([c["handle"] for c in res["co_reviewers"]], ["mentee_01"])

    def test_p1_02_and_r2_05_wildcard_and_safe_path_normalization(self) -> None:
        self.assertTrue(path_matches("include/catlass/gemm/block/block_mmad.hpp", "include/*/gemm/**"))
        self.assertTrue(path_matches("include/catlass/gemm/kernel.hpp", "include/*/gemm/**"))
        self.assertTrue(path_matches("tools/tuner/run.py", "tools/**"))
        self.assertTrue(path_matches("./tools/tuner/run.py", "tools/**"))
        self.assertTrue(path_matches("src/gemm", "src/*/"))
        self.assertTrue(path_matches("src/gemm/a.hpp", "src/*/"))
        # R2-05: `.tools/...`, `../tools/...`, and `/tools/...` MUST NOT match `tools/**`!
        self.assertFalse(path_matches(".tools/x.py", "tools/**"))
        self.assertFalse(path_matches("../tools/x.py", "tools/**"))
        self.assertFalse(path_matches("/tools/x.py", "tools/**"))
        self.assertFalse(path_matches("src/ops/conv2d/conv2d.cc", "src/ops/conv/**"))
        self.assertFalse(path_matches("include/catlass/epilogue/a.hpp", "include/*/gemm/**"))

    def test_p1_03_pr_self_review_hard_constraint_rejects_missing_and_normalizes_at(self) -> None:
        base_fixture = load_example("03-pr-changed-files-self-review.json")["input"]
        at_input = {
            **base_fixture,
            "work_item": {**base_fixture["work_item"], "author": "  @WANG_WU  "},
        }
        res = recommend_assignees(at_input)
        excluded = {item["handle"]: item["code"] for item in res["excluded"]}
        self.assertEqual(excluded.get("wang_wu"), "self_review_forbidden")
        self.assertNotIn("wang_wu", [item["handle"] for item in res["recommended_list"]])

        for bad_author in (None, "", "   ", "@"):
            bad_item = dict(base_fixture["work_item"])
            if bad_author is None:
                bad_item.pop("author", None)
            else:
                bad_item["author"] = bad_author
            with self.assertRaises(TriageError) as ctx:
                recommend_assignees({**base_fixture, "work_item": bad_item})
            self.assertEqual(ctx.exception.code, "input_error")

    def test_p1_08_and_r2_06_top_k_and_accurate_fallback_summary_cause(self) -> None:
        payload = {
            "work_item": {
                "platform": "atomgit",
                "repository": "cann/ops-nn",
                "kind": "issue",
                "number": 701,
                "title": "conv2d bug",
                "body": "conv2d",
                "labels": ["module:conv2d"],
            },
            "scope": {"committers": ["good_a1", "good_a2", "overloaded_expert"]},
            "profiles": [
                {
                    "handle": "good_a1",
                    "role": "committer",
                    "modules": ["conv2d"],
                    "open_issues_assigned": 0,
                    "open_prs_reviewing": 0,
                    "recent_2d_handled": 0,
                    "recent_7d_handled": 1,
                    "module_experience": {"conv2d": {"handled_count": 20, "last_active_days_ago": 2}},
                },
                {
                    "handle": "good_a2",
                    "role": "committer",
                    "modules": ["conv2d"],
                    "open_issues_assigned": 0,
                    "open_prs_reviewing": 0,
                    "recent_2d_handled": 0,
                    "recent_7d_handled": 1,
                    "module_experience": {"conv2d": {"handled_count": 19, "last_active_days_ago": 2}},
                },
                {
                    "handle": "overloaded_expert",
                    "role": "committer",
                    "modules": ["conv2d"],
                    "open_issues_assigned": 6,
                    "open_prs_reviewing": 10,
                    "recent_2d_handled": 30,
                    "recent_7d_handled": 60,
                    "module_experience": {"conv2d": {"handled_count": 40, "last_active_days_ago": 1}},
                },
            ],
            "policy": {"max_recommendations": 2},
            "llm_mode": "deterministic",
        }
        res = recommend_assignees(payload)
        self.assertEqual([r["handle"] for r in res["recommended_list"]], ["good_a1", "good_a2"])
        self.assertEqual([r["priority_tier"] for r in res["recommended_list"]], ["A", "A"])
        self.assertEqual([a["handle"] for a in res["avoided_overloaded"]], ["overloaded_expert"])

        # R2-06: Module-matched unknown-capacity candidate dropping to C under high tier_b_min_score=80
        # must report capacity-unverified cause, NOT "高过载或无匹配模块"!
        unverified_fallback = {
            "work_item": {
                "platform": "atomgit",
                "repository": "cann/ops-nn",
                "kind": "pr",
                "number": 702,
                "title": "fix conv",
                "body": "fix",
                "author": "ext_user",
                "changed_files": ["src/ops/conv/a.cc"],
            },
            "scope": {"committers": ["cold_conv_owner"]},
            "profiles": [
                {
                    "handle": "cold_conv_owner",
                    "role": "committer",
                    "modules": ["conv2d"],
                    "owned_paths": ["src/ops/conv/**"],
                }
            ],
            "policy": {"tier_a_min_score": 85.0, "tier_b_min_score": 80.0},
            "llm_mode": "deterministic",
        }
        fb_res = recommend_assignees(unverified_fallback)
        self.assertEqual(fb_res["recommendation_status"], "fallback_only")
        self.assertIn("容量待核实", fb_res["executive_summary"])
        self.assertNotIn("无匹配模块", fb_res["executive_summary"])

    def test_all_committers_saturated_elevates_sig_maintainer_and_pairs_co_reviewer(self) -> None:
        fixture = load_example("04-high-potential-backup.json")
        res = recommend_assignees(fixture["input"])

        self.assertTrue(res["trace"]["all_committers_saturated"])
        self.assertTrue(res["trace"]["relevant_committers_saturated"])
        rec = res["recommended_list"]
        self.assertEqual(rec[0]["handle"], "chen_ming")
        self.assertIn("sig_escalation_backup", rec[0]["flags"])
        self.assertIn("mentor_co_review_paired", rec[0]["flags"])

        rec_handles = {item["handle"] for item in rec}
        # v0.6.0: Probationary candidate zhao_liu MUST NEVER enter binding recommended_list!
        self.assertNotIn("zhao_liu", rec_handles)
        self.assertEqual([c["handle"] for c in res["co_reviewers"]], ["zhao_liu"])
        self.assertTrue(res["co_reviewers"][0]["non_binding"])
        self.assertTrue(res["co_reviewers"][0]["mentor_recommended"])
        self.assertEqual([a["handle"] for a in res["avoided_overloaded"]], ["zhang_san"])

    def test_p2_03_and_r2_07_invalid_policy_huge_ints_and_corrupt_coverage_rejected(self) -> None:
        base = load_example("01-issue-burnout-avoidance.json")["input"]
        huge = 10**400
        bad_policies = [
            {"tier_a_min_score": None},
            {"tier_a_min_score": -10},
            {"tier_a_min_score": 40, "tier_b_min_score": 60},
            {"tier_a_min_score": huge},
            {"weights": {"module_fit": 1e308, "load_headroom": 1e308, "role_fit": 0, "duty_balance": 0}},
        ]
        for pol in bad_policies:
            with self.assertRaises(TriageError) as ctx:
                recommend_assignees({**base, "policy": pol})
            self.assertEqual(ctx.exception.code, "input_error")

        with self.assertRaises(TriageError) as ctx_num:
            recommend_assignees({**base, "work_item": {**base["work_item"], "number": huge}})
        self.assertEqual(ctx_num.exception.code, "input_error")

        with self.assertRaises(TriageError) as ctx_cnt:
            recommend_assignees(
                {
                    "work_item": base["work_item"],
                    "scope": {"committers": ["a"]},
                    "profiles": [{"handle": "a", "role": "committer", "open_issues_assigned": huge}],
                }
            )
        self.assertEqual(ctx_cnt.exception.code, "input_error")

        # Corrupt coverage metadata in a JSON store raises store_error (never raw ValueError).
        with tempfile.TemporaryDirectory() as tmp:
            bad_cov_path = Path(tmp) / "bad_cov.json"
            bad_store = json.loads((ROOT / "data" / "mock-profile-store.json").read_text(encoding="utf-8"))
            bad_store["coverage"] = {"endpoint_errors": "bad"}
            bad_cov_path.write_text(json.dumps(bad_store), encoding="utf-8")
            with self.assertRaises(TriageError) as ctx_cov:
                recommend_assignees({**base, "store_path": str(bad_cov_path)})
            self.assertEqual(ctx_cov.exception.code, "store_error")

    def test_r3_missing_or_inconsistent_file_coverage_estimate_lower_bound_and_weak_match_cause(self) -> None:
        pr_item = {
            "platform": "atomgit",
            "repository": "probe/repo",
            "kind": "pr",
            "number": 1,
            "title": "probe",
            "body": "probe",
            "author": "external",
            "changed_files": ["tools/a.py"],
        }
        base_prof = {
            "handle": "writer",
            "role": "committer",
            "open_issues_assigned": 0,
            "open_prs_reviewing": 0,
            "recent_2d_handled": 0,
            "recent_7d_handled": 0,
            "modules": ["tools"],
            "owned_paths": ["tools/**"],
        }
        complete_cov = {
            "truncated": False,
            "lookback_days": 30,
            "endpoint_errors": 0,
            "open_issues_scanned": 4,
            "recent_issues_scanned": 12,
            "issue_comments_scanned": 20,
            "open_prs_scanned": 7,
            "open_prs_in_detail_set": 7,
            "open_prs_with_details": 7,
            "open_prs_missing_details": 0,
            "recent_prs_scanned": 15,
            "pr_details_requested": 15,
            "pr_details_fetched": 15,
        }
        with tempfile.TemporaryDirectory() as tmp:
            # 1. File store omitting coverage -> missing -> B / unverified
            no_cov_path = Path(tmp) / "no_cov.json"
            no_cov_path.write_text(
                json.dumps(
                    {
                        "synced_at": "2026-12-07T09:00:00+00:00",
                        "repositories": {"probe/repo": {"scope": {"committers": ["writer"]}, "profiles": [base_prof]}},
                    }
                ),
                encoding="utf-8",
            )
            r_no_cov = recommend_assignees(
                {"work_item": pr_item, "store_path": str(no_cov_path), "evaluated_at": "2026-12-07T10:00:00+00:00", "llm_mode": "deterministic"}
            )
            self.assertEqual(r_no_cov["data_freshness"]["coverage_status"], "missing")
            self.assertFalse(r_no_cov["recommended_list"][0]["capacity_verified"])
            self.assertEqual(r_no_cov["recommended_list"][0]["priority_tier"], "B")

            # 2. Consistent complete coverage -> A 81.2 / verified
            ok_cov_path = Path(tmp) / "ok_cov.json"
            ok_cov_path.write_text(
                json.dumps(
                    {
                        "synced_at": "2026-12-07T09:00:00+00:00",
                        "coverage": complete_cov,
                        "repositories": {"probe/repo": {"scope": {"committers": ["writer"]}, "profiles": [base_prof]}},
                    }
                ),
                encoding="utf-8",
            )
            r_ok_cov = recommend_assignees(
                {"work_item": pr_item, "store_path": str(ok_cov_path), "evaluated_at": "2026-12-07T10:00:00+00:00", "llm_mode": "deterministic"}
            )
            self.assertEqual(r_ok_cov["data_freshness"]["coverage_status"], "complete")
            self.assertTrue(r_ok_cov["recommended_list"][0]["capacity_verified"])
            self.assertEqual(r_ok_cov["recommended_list"][0]["priority_tier"], "A")

            # 3. Contradictory PR counts (149 scanned, 60 with details, missing=0) -> inconsistent -> B / unverified!
            bad_cov_path = Path(tmp) / "inconsistent_cov.json"
            bad_cov_path.write_text(
                json.dumps(
                    {
                        "synced_at": "2026-12-07T09:00:00+00:00",
                        "coverage": {**complete_cov, "open_prs_scanned": 149, "open_prs_with_details": 60, "open_prs_missing_details": 0},
                        "repositories": {"probe/repo": {"scope": {"committers": ["writer"]}, "profiles": [base_prof]}},
                    }
                ),
                encoding="utf-8",
            )
            r_bad_cov = recommend_assignees(
                {"work_item": pr_item, "store_path": str(bad_cov_path), "evaluated_at": "2026-12-07T10:00:00+00:00", "llm_mode": "deterministic"}
            )
            self.assertEqual(r_bad_cov["data_freshness"]["coverage_status"], "inconsistent")
            self.assertFalse(r_bad_cov["recommended_list"][0]["capacity_verified"])
            self.assertEqual(r_bad_cov["recommended_list"][0]["priority_tier"], "B")

        # 4. R3-P2-F: Estimated 2d from 7d (4 / 3.5 = 1.1) MUST NOT trigger proven lower-bound high/C downgrade!
        issue_item = {"repository": "probe/repo", "kind": "issue", "number": 2, "labels": ["tools"]}
        r_est = recommend_assignees(
            {
                "work_item": issue_item,
                "known_modules": ["tools"],
                "profiles": [{**base_prof, "recent_2d_handled": None, "recent_7d_handled": 4}],
                "policy": {"burnout_recent_2d_threshold": 1},
                "llm_mode": "deterministic",
            }
        )
        self.assertEqual(r_est["recommended_list"][0]["burnout_risk"], "unknown")
        self.assertEqual(r_est["recommended_list"][0]["priority_tier"], "B")
        self.assertEqual(r_est["avoided_overloaded"], [])

        # 5. R3-P2-D: Weak historical match (`module_fit=7.4 < 20`) reports "相关度未达直派门槛", NOT "未命中"!
        r_weak = recommend_assignees(
            {
                "work_item": issue_item,
                "known_modules": ["tools"],
                "profiles": [
                    {
                        **base_prof,
                        "modules": [],
                        "owned_paths": [],
                        "module_experience": {"tools": {"handled_count": 1, "last_active_days_ago": 0}},
                    }
                ],
                "llm_mode": "deterministic",
            }
        )
        self.assertEqual(r_weak["recommendation_status"], "fallback_only")
        self.assertIn("相关度未达直派门槛", r_weak["executive_summary"])
        self.assertNotIn("未命中目标模块或路径", r_weak["executive_summary"])

    def test_r4_collection_completeness_detail_subset_chain_and_overload_lower_bound(self) -> None:
        from triage.gitcode_sync import write_sqlite_store

        pr_item = {
            "platform": "atomgit",
            "repository": "probe/repo",
            "kind": "pr",
            "number": 1,
            "title": "probe",
            "body": "probe",
            "author": "external",
            "changed_files": ["tools/a.py"],
        }
        idle_owner = {
            "handle": "owner",
            "role": "committer",
            "modules": ["tools"],
            "owned_paths": ["tools/**"],
            "open_issues_assigned": 0,
            "open_prs_reviewing": 0,
            "recent_2d_handled": 0,
            "recent_7d_handled": 0,
        }
        overloaded_peer = {
            **idle_owner,
            "handle": "busy_peer",
            "open_prs_reviewing": 22,
        }
        full_cov = {
            "truncated": False,
            "lookback_days": 30,
            "endpoint_errors": 0,
            "pr_details_failed": 0,
            "open_issues_total": 10,
            "open_issues_scanned": 10,
            "recent_issues_total": 20,
            "recent_issues_scanned": 20,
            "issue_comments_total": 30,
            "issue_comments_scanned": 30,
            "open_prs_total": 149,
            "open_prs_scanned": 149,
            "open_prs_in_detail_set": 149,
            "open_prs_with_details": 149,
            "open_prs_missing_details": 0,
            "recent_prs_total": 160,
            "recent_prs_scanned": 160,
            "pr_details_requested": 160,
            "pr_details_fetched": 160,
        }
        base_doc = {
            "synced_at": "2026-12-07T09:00:00+00:00",
            "coverage": full_cov,
            "repositories": {
                "probe/repo": {
                    "scope": {"committers": ["owner", "busy_peer"]},
                    "profiles": [idle_owner, overloaded_peer],
                }
            },
        }
        req_base = {
            "work_item": pr_item,
            "evaluated_at": "2026-12-07T10:00:00+00:00",
            "llm_mode": "deterministic",
        }

        with tempfile.TemporaryDirectory() as tmp:
            j_path = Path(tmp) / "store.json"
            s_path = Path(tmp) / "store.sqlite"

            # Positive control: complete fresh 12-key coverage -> idle `owner` gets A & verified; `busy_peer` stays C/avoided!
            j_path.write_text(json.dumps(base_doc), encoding="utf-8")
            write_sqlite_store(base_doc, s_path)
            for sp in (str(j_path), str(s_path)):
                ok = recommend_assignees({**req_base, "store_path": sp})
                self.assertEqual(ok["data_freshness"]["coverage_status"], "complete")
                self.assertEqual(ok["recommended_list"][0]["handle"], "owner")
                self.assertEqual(ok["recommended_list"][0]["priority_tier"], "A")
                self.assertTrue(ok["recommended_list"][0]["capacity_verified"])
                self.assertEqual([x["handle"] for x in ok["avoided_overloaded"]], ["busy_peer"])

            # AC-01 negative probes: 5-key thin coverage, total-without-scanned, in_detail_set < with_details,
            # fetched < with_details, scanned > total MUST ALL refuse capacity_verified across JSON & SQLite!
            thin_five = {
                "truncated": False,
                "lookback_days": 30,
                "endpoint_errors": 0,
                "open_prs_scanned": 149,
                "open_prs_with_details": 149,
            }
            bad_coverages = [
                ("thin_five", thin_five, "partial_metadata"),
                ("issue_total_no_scan", {**thin_five, "open_issues_total": 72}, "partial_metadata"),
                ("detail_set_lt_with_details", {**full_cov, "open_prs_in_detail_set": 60}, "inconsistent"),
                ("detail_fetched_lt_with_details", {**full_cov, "pr_details_fetched": 60, "pr_details_requested": 60}, "inconsistent"),
                ("scanned_gt_total", {**full_cov, "open_prs_total": 1}, "inconsistent"),
            ]
            for tag, cov_case, expected_status in bad_coverages:
                doc_case = {**base_doc, "coverage": cov_case}
                cj = Path(tmp) / f"{tag}.json"
                cs = Path(tmp) / f"{tag}.sqlite"
                cj.write_text(json.dumps(doc_case), encoding="utf-8")
                write_sqlite_store(doc_case, cs)
                for fmt_path in (str(cj), str(cs)):
                    res = recommend_assignees({**req_base, "store_path": fmt_path})
                    self.assertEqual(res["data_freshness"]["coverage_status"], expected_status, f"{tag} ({fmt_path})")
                    self.assertTrue(res["data_freshness"]["is_incomplete"], f"{tag} ({fmt_path})")
                    self.assertFalse(res["recommended_list"][0]["capacity_verified"], f"{tag} ({fmt_path})")
                    self.assertEqual(res["recommended_list"][0]["priority_tier"], "B", f"{tag} ({fmt_path})")
                    # Monotonic lower bound: `busy_peer` MUST remain C & avoided!
                    self.assertEqual([x["handle"] for x in res["avoided_overloaded"]], ["busy_peer"])

    def test_v060_candidate_committer_lifecycle_strict_case_and_no_solo_fallback(self) -> None:
        base_pr = {
            "platform": "atomgit",
            "repository": "cann/ops-nn",
            "kind": "pr",
            "number": 1200,
            "title": "fix(conv2d): border fix",
            "body": "fix",
            "author": "ext_contributor",
            "changed_files": ["src/ops/conv/conv2d_kernel.cc"],
        }
        base_profiles = [
            {
                "handle": "PeerA",
                "role": "committer",
                "modules": ["conv2d"],
                "owned_paths": ["src/ops/conv/**"],
                "open_issues_assigned": 0,
                "open_prs_reviewing": 0,
                "recent_2d_handled": 0,
                "recent_7d_handled": 1,
                "module_experience": {"conv2d": {"handled_count": 25, "last_active_days_ago": 1}},
            },
            {
                "handle": "MentorB",
                "role": "committer",
                "modules": ["conv2d"],
                "owned_paths": ["src/ops/conv/**"],
                "open_issues_assigned": 1,
                "open_prs_reviewing": 1,
                "recent_2d_handled": 1,
                "recent_7d_handled": 4,
                "module_experience": {"conv2d": {"handled_count": 10, "last_active_days_ago": 5}},
            },
            {
                "handle": "Alice_Cand",
                "role": "candidate_committer",
                "modules": ["conv2d"],
                "open_issues_assigned": 0,
                "open_prs_reviewing": 0,
                "recent_2d_handled": 0,
                "recent_7d_handled": 1,
            },
        ]
        cand_entry = {
            "gitcode_id": "Alice_Cand",
            "mentor": "MentorB",
            "paths": ["src/ops/conv/**"],
            "started_at": "2026-12-01",
            "expires_at": "2027-01-31",
            "source": "sig_roster",
        }

        # 1) Active probation window: MentorB is prioritized ahead of PeerA within Tier A, and Alice_Cand is paired!
        r_active = recommend_assignees(
            {
                "work_item": base_pr,
                "scope": {"committers": ["PeerA", "MentorB"]},
                "candidate_committers": [cand_entry],
                "strict_case_gitcode_id": True,
                "profiles": base_profiles,
                "evaluated_at": "2026-12-15T12:00:00+00:00",
                "llm_mode": "deterministic",
            }
        )
        self.assertEqual([r["handle"] for r in r_active["recommended_list"]], ["MentorB", "PeerA"])
        self.assertEqual([c["handle"] for c in r_active["co_reviewers"]], ["Alice_Cand"])
        self.assertTrue(r_active["co_reviewers"][0]["mentor_recommended"])

        # 2) Expired probation window: Alice_Cand auto-reverts without changing config; PeerA resumes #1!
        r_expired = recommend_assignees(
            {
                "work_item": base_pr,
                "scope": {"committers": ["PeerA", "MentorB"]},
                "candidate_committers": [cand_entry],
                "strict_case_gitcode_id": True,
                "profiles": base_profiles,
                "evaluated_at": "2027-02-01T00:00:01+00:00",
                "llm_mode": "deterministic",
            }
        )
        self.assertEqual([r["handle"] for r in r_expired["recommended_list"]], ["PeerA", "MentorB"])
        self.assertEqual(r_expired["co_reviewers"], [])
        self.assertIn(("Alice_Cand", "candidate_expired"), [(e["handle"], e["code"]) for e in r_expired["excluded"]])

        # 3) Promoted to formal committer: Alice_Cand's candidate constraint is dropped automatically!
        r_promoted = recommend_assignees(
            {
                "work_item": base_pr,
                "scope": {"committers": ["PeerA", "MentorB", "Alice_Cand"]},
                "candidate_committers": [cand_entry],
                "strict_case_gitcode_id": True,
                "profiles": base_profiles,
                "evaluated_at": "2026-12-15T12:00:00+00:00",
                "llm_mode": "deterministic",
            }
        )
        self.assertIn("Alice_Cand", [r["handle"] for r in r_promoted["recommended_list"]])
        self.assertEqual(r_promoted["co_reviewers"], [])

        # 4) All formal owners overloaded (`fallback_only`) + even with an active `historical_related` contributor:
        # Alice_Cand MUST NEVER enter `recommended_list` AND `co_reviewers` MUST be `[]`!
        overloaded_profiles = [
            {**base_profiles[0], "open_prs_reviewing": 20, "recent_2d_handled": 30},
            {**base_profiles[1], "open_prs_reviewing": 20, "recent_2d_handled": 30},
            base_profiles[2],
            {
                "handle": "ExtHelper",
                "role": "historical_related",
                "modules": ["conv2d"],
                "recent_touched_paths": ["src/ops/conv/conv2d_kernel.cc"],
                "open_issues_assigned": 0,
                "open_prs_reviewing": 0,
                "recent_2d_handled": 0,
                "recent_7d_handled": 1,
                "module_experience": {"conv2d": {"handled_count": 20, "last_active_days_ago": 2}},
            },
        ]
        r_all_busy = recommend_assignees(
            {
                "work_item": base_pr,
                "scope": {"committers": ["PeerA", "MentorB"], "related_contributors": ["ExtHelper"]},
                "candidate_committers": [cand_entry],
                "strict_case_gitcode_id": True,
                "profiles": overloaded_profiles,
                "evaluated_at": "2026-12-15T12:00:00+00:00",
                "llm_mode": "deterministic",
            }
        )
        self.assertNotIn("Alice_Cand", [r["handle"] for r in r_all_busy["recommended_list"]])
        self.assertEqual(r_all_busy["co_reviewers"], [])

        # 5) strict_case_gitcode_id=True: case-sensitive governance matching vs case-insensitive PR self-review!
        r_case_self = recommend_assignees(
            {
                "work_item": {**base_pr, "author": "alice_cand"},  # lowercase author vs `Alice_Cand`!
                "scope": {"committers": ["PeerA", "mentorb"]},  # `mentorb` != `MentorB` under strict_case!
                "candidate_committers": [cand_entry],
                "strict_case_gitcode_id": True,
                "profiles": base_profiles,
                "evaluated_at": "2026-12-15T12:00:00+00:00",
                "llm_mode": "deterministic",
            }
        )
        # PR self-review MUST still exclude Alice_Cand despite case difference `alice_cand` vs `Alice_Cand`!
        self.assertIn(("Alice_Cand", "self_review_forbidden"), [(e["handle"], e["code"]) for e in r_case_self["excluded"]])
        self.assertEqual(r_case_self["co_reviewers"], [])
        # And `mentorb` did NOT match `MentorB`'s profile under strict_case=True (`profile_missing` cold start)!
        by_h_case = {r["handle"]: r for r in r_case_self["recommended_list"]}
        self.assertIn("profile_missing", by_h_case["mentorb"]["data_gaps"])

        # 6) Legacy `scope.potential_candidates` and `policy.include_potential_candidates` rejected!
        with self.assertRaises(TriageError) as ctx_old_scope:
            recommend_assignees({
                "work_item": base_pr,
                "scope": {"committers": ["PeerA"], "potential_candidates": ["Alice_Cand"]},
            })
        self.assertEqual(ctx_old_scope.exception.code, "input_error")
        with self.assertRaises(TriageError) as ctx_old_pol:
            recommend_assignees({
                "work_item": base_pr,
                "scope": {"committers": ["PeerA"]},
                "policy": {"include_potential_candidates": False},
            })
        self.assertEqual(ctx_old_pol.exception.code, "input_error")

    def test_v061_candidate_never_solo_via_related_and_per_entry_probation_window(self) -> None:
        # 1. P1-01: Unpromoted `candidate_committers` overlapping `related_contributors` OR `profiles`-only
        # MUST NEVER enter `recommended_list` even when no formal committers exist!
        cand_spec = [
            {
                "gitcode_id": "SoloCand",
                "mentor": "AbsentMentor",
                "paths": ["src/ops/**"],
                "expires_at": "2027-03-31",
            }
        ]
        cand_profile = [
            {
                "handle": "SoloCand",
                "role": "historical_related",
                "modules": ["conv2d"],
                "recent_touched_paths": ["src/ops/conv.cc"],
                "open_issues_assigned": 0,
                "open_prs_reviewing": 0,
                "recent_2d_handled": 1,
                "recent_7d_handled": 3,
                "module_experience": {"conv2d": {"handled_count": 12, "last_active_days_ago": 2}},
            }
        ]
        pr_item = {
            "repository": "cann/ops-nn",
            "kind": "pr",
            "number": 1301,
            "author": "ext",
            "changed_files": ["src/ops/conv.cc"],
        }
        for payload in (
            {
                "work_item": pr_item,
                "scope": {"committers": [], "related_contributors": ["SoloCand"]},
                "candidate_committers": cand_spec,
                "profiles": cand_profile,
                "evaluated_at": "2026-12-08T10:00:00+00:00",
                "llm_mode": "deterministic",
            },
            {
                "work_item": pr_item,
                "candidate_committers": cand_spec,
                "profiles": cand_profile,
                "evaluated_at": "2026-12-08T10:00:00+00:00",
                "llm_mode": "deterministic",
            },
        ):
            res_solo = recommend_assignees(payload)
            self.assertEqual(res_solo["recommendation_status"], "no_eligible_candidate")
            self.assertEqual(res_solo["recommended_list"], [])
            self.assertEqual(res_solo["co_reviewers"], [])

        # 2. P1-02: Multiple entries for the same `gitcode_id` MUST evaluate window + path per entry (order-independent)
        alpha_expired = {
            "gitcode_id": "NewDev",
            "mentor": "Peer",
            "paths": ["src/alpha/**"],
            "expires_at": "2026-12-06",
        }
        beta_active = {
            "gitcode_id": "NewDev",
            "mentor": "Mentor",
            "paths": ["src/beta/**"],
            "expires_at": "2026-12-10",
        }
        multi_profiles = [
            {
                "handle": "Peer",
                "role": "committer",
                "owned_paths": ["src/alpha/**", "src/beta/**"],
                "open_issues_assigned": 0,
                "open_prs_reviewing": 0,
                "recent_2d_handled": 0,
                "recent_7d_handled": 1,
            },
            {
                "handle": "Mentor",
                "role": "committer",
                "owned_paths": ["src/alpha/**", "src/beta/**"],
                "open_issues_assigned": 1,
                "open_prs_reviewing": 1,
                "recent_2d_handled": 1,
                "recent_7d_handled": 4,
            },
        ]
        # On `src/alpha/op.cpp` at 2026-12-08, `alpha` is expired while `beta` does not match -> co_reviewers == []!
        r_alpha_first = recommend_assignees(
            {
                "work_item": {**pr_item, "changed_files": ["src/alpha/op.cpp"]},
                "scope": {"committers": ["Peer", "Mentor"]},
                "candidate_committers": [alpha_expired, beta_active],
                "profiles": multi_profiles,
                "evaluated_at": "2026-12-08T12:00:00+00:00",
                "llm_mode": "deterministic",
            }
        )
        r_alpha_second = recommend_assignees(
            {
                "work_item": {**pr_item, "changed_files": ["src/alpha/op.cpp"]},
                "scope": {"committers": ["Peer", "Mentor"]},
                "candidate_committers": [beta_active, alpha_expired],
                "profiles": multi_profiles,
                "evaluated_at": "2026-12-08T12:00:00+00:00",
                "llm_mode": "deterministic",
            }
        )
        self.assertEqual(r_alpha_first["co_reviewers"], [])
        self.assertEqual(r_alpha_second["co_reviewers"], [])
        self.assertEqual(r_alpha_first["recommended_list"], r_alpha_second["recommended_list"])
        self.assertEqual(r_alpha_first["excluded"], r_alpha_second["excluded"])
        self.assertEqual(r_alpha_second["recommended_list"][0]["handle"], "Peer")
        self.assertNotIn("mentor_co_review_paired", r_alpha_second["recommended_list"][1]["flags"])
        self.assertIn(("NewDev", "candidate_expired"), [(e["handle"], e["code"]) for e in r_alpha_second["excluded"]])

        # On `src/beta/op.cpp` at 2026-12-08, `beta` is active and matched -> only `src/beta/**` & `Mentor` paired!
        r_beta_a = recommend_assignees(
            {
                "work_item": {**pr_item, "changed_files": ["src/beta/op.cpp"]},
                "scope": {"committers": ["Peer", "Mentor"]},
                "candidate_committers": [alpha_expired, beta_active],
                "profiles": multi_profiles,
                "evaluated_at": "2026-12-08T12:00:00+00:00",
                "llm_mode": "deterministic",
            }
        )
        r_beta_b = recommend_assignees(
            {
                "work_item": {**pr_item, "changed_files": ["src/beta/op.cpp"]},
                "scope": {"committers": ["Peer", "Mentor"]},
                "candidate_committers": [beta_active, alpha_expired],
                "profiles": multi_profiles,
                "evaluated_at": "2026-12-08T12:00:00+00:00",
                "llm_mode": "deterministic",
            }
        )
        self.assertEqual(r_beta_a["co_reviewers"], r_beta_b["co_reviewers"])
        self.assertEqual([c["handle"] for c in r_beta_a["co_reviewers"]], ["NewDev"])
        self.assertEqual(r_beta_a["co_reviewers"][0]["paths"], ["src/beta/**"])
        self.assertEqual(r_beta_a["co_reviewers"][0]["mentor"], "Mentor")
        self.assertEqual(r_beta_a["recommended_list"][0]["handle"], "Mentor")

        # 3. P2-10: Verify `examples/04-high-potential-backup.json` matches actual execution!
        ex04 = load_example("04-high-potential-backup.json")
        res04 = recommend_assignees(ex04["input"])
        exp04 = ex04["expected"]
        self.assertEqual(res04["trace"]["all_committers_saturated"], exp04["all_committers_saturated"])
        self.assertEqual(
            [r["handle"] for r in res04["recommended_list"] if r["priority_tier"] in ("A", "B")],
            exp04["recommended_ab_handles"],
        )
        self.assertEqual([r["handle"] for r in res04["recommended_list"]], exp04["top_handles"])
        self.assertEqual([a["handle"] for a in res04["avoided_overloaded"]], exp04["burnout_downgraded_handles"])
        self.assertEqual([c["handle"] for c in res04["co_reviewers"]], exp04["co_reviewer_handles"])

    def test_deterministic_output_is_repeatable(self) -> None:
        fixture = load_example("01-issue-burnout-avoidance.json")["input"]
        first = recommend_assignees(fixture)
        second = recommend_assignees(fixture)
        self.assertEqual(first, second)


if __name__ == "__main__":
    unittest.main()
