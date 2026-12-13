"""Unit tests for YAML AST security, OWNERS anti-spoofing, GitCode false-completion trap, and v0.2.0 sync/adapter regressions."""

from __future__ import annotations

import base64
from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from trust_gate.adapter import parse_owners_yaml_identities, parse_sig_readme_maintainers
from trust_gate.errors import TrustGateError
from trust_gate.gitcode_sync import (
    GitCodeClient,
    SAME_REPO_ISSUE_REF_RE,
    aggregate_contributor_profile_from_raw,
    is_trivial_ack_reply,
    normalize_title_skeleton,
    strip_quotes_and_code_blocks,
    sync_contributors_for_repo,
    write_sqlite_store,
)
from trust_gate.hybrid import evaluate_contributor_trust_gate


class FakeShortPageGitCodeClient(GitCodeClient):
    """Offline mock client returning a short first page with total_count header to verify #17 pagination."""

    def __init__(self) -> None:
        super().__init__("dummy-token")
        self.calls: list[tuple[str, dict]] = []

    def get_json(self, path: str, params: dict | None = None) -> tuple[dict[str, str], object]:
        p = dict(params or {})
        self.calls.append((path, p))
        self.request_count += 1
        if "sig-info.yaml" in path:
            raw = (
                "name: ops-nn\n"
                "maintainers: []\n"
                "repositories:\n"
                "- repo:\n"
                "  - cann/ops-nn\n"
                "  committers:\n"
                "  - gitcode_id: active_committer\n"
            )
            return {}, {"content": base64.b64encode(raw.encode("utf-8")).decode("ascii")}
        if "README.md" in path:
            # Explicit `maintainers: []` in sig-info.yaml MUST NOT be overridden by README (#16)
            md = "## Maintainers\n- @should_not_backfill\n"
            return {}, {"content": base64.b64encode(md.encode("utf-8")).decode("ascii")}
        if path == "/users/dev_one":
            return {}, {"login": "dev_one", "name": "Dev One"}
        if path == "/repos/cann/ops-nn/pulls":
            page = p.get("page", 1)
            if page == 1:
                # Short page (2 < per_page 100) while total_count says 3 -> must fetch page 2!
                return {"total_count": "3"}, [
                    {"number": 1, "state": "merged", "merged_at": "2026-12-01T00:00:00Z", "created_at": "2026-11-30T00:00:00Z", "user": {"login": "dev_one"}},
                    {"number": 2, "state": "merged", "merged_at": "2026-12-02T00:00:00Z", "created_at": "2026-12-01T00:00:00Z", "user": {"login": "dev_one"}},
                ]
            if page == 2:
                return {"total_count": "3"}, [
                    {"number": 3, "state": "merged", "merged_at": "2026-12-03T00:00:00Z", "created_at": "2026-12-02T00:00:00Z", "user": {"login": "dev_one"}},
                ]
            return {"total_count": "3"}, []
        if path == "/repos/cann/ops-nn/issues":
            return {"total_count": "0"}, []
        if "/pulls/" in path:
            return {"total_count": "0"}, []
        if path == "/users/dev_one/repos":
            return {}, []
        if path == "/users/dev_one/events":
            return {}, {"events": {}}
        raise AssertionError(f"unexpected mock path: {path}")


class AdapterAndSyncTests(unittest.TestCase):
    def test_yaml_ast_rejects_unsafe_tags_anchors_flow_and_tabs(self) -> None:
        bad_yamls = [
            "maintainers:\n  - !!js/function 'function(){}'\n",
            "maintainers:\n  - &a alice\ncommitters:\n  - *a\n",
            "maintainers: [alice, bob]\n",
            "maintainers:\n\t- alice\n",
        ]
        for yml in bad_yamls:
            with self.assertRaises(TrustGateError):
                parse_owners_yaml_identities(yml, "cann/ops-nn")

    def test_owners_yaml_locks_authoritative_t1_and_blocks_inline_role_spoofing(self) -> None:
        sig_yaml = """
name: ops-nn
repositories:
- repo:
  - cann/ops-nn
  committers:
  - gitcode_id: real_committer
    email: real_committer@example.invalid
"""
        spoof_res = evaluate_contributor_trust_gate(
            {
                "work_item": {
                    "repository": "cann/ops-nn",
                    "kind": "pr",
                    "number": 100,
                    "author": "spoofer_account",
                },
                "profile": {
                    "handle": "spoofer_account",
                    "community_role": "maintainer",
                },
                "owners_text": sig_yaml,
                "llm_mode": "deterministic",
            }
        )
        self.assertIsNone(spoof_res["trust_profile"]["dimensions"]["D4_community_recognition"]["preferred_score"])
        self.assertEqual(spoof_res["queue_priority"], "normal")

        real_res = evaluate_contributor_trust_gate(
            {
                "work_item": {
                    "repository": "cann/ops-nn",
                    "kind": "pr",
                    "number": 101,
                    "author": "@ real_committer",
                },
                "owners_text": sig_yaml,
                "llm_mode": "deterministic",
            }
        )
        self.assertEqual(real_res["trust_profile"]["dimensions"]["D4_community_recognition"]["score"], 100.0)
        self.assertEqual(real_res["queue_priority"], "expedite")
        self.assertNotIn("@huawei.com", str(real_res))

        # Non-governance YAML (`foo: bar`) must NOT erase verified roles
        non_gov_res = evaluate_contributor_trust_gate(
            {
                "work_item": {"repository": "cann/ops-nn", "kind": "pr", "number": 102, "author": "east_yang"},
                "store_path": "data/cann_ops_nn-contributor-profiles.json",
                "owners_text": "foo: bar\n",
                "evaluated_at": "2026-12-08T03:00:00Z",
                "llm_mode": "deterministic",
            }
        )
        self.assertEqual(non_gov_res["trust_profile"]["dimensions"]["D4_community_recognition"]["preferred_score"], 100.0)

    def test_flat_json_repo_binding_inline_rate_invalidation_and_sig_readme_fences(self) -> None:
        # #14: Flat JSON store bound to `other/repo` or unbound cannot grant T1=100 on `cann/ops-nn`
        with tempfile.TemporaryDirectory() as tmp:
            wrong_repo_store = Path(tmp) / "other.json"
            wrong_repo_store.write_text(
                json.dumps(
                    {
                        "synced_at": "2026-12-08T02:00:00Z",
                        "coverage": {"repository": "cann/other-repo"},
                        "profiles": [{"handle": "other_maint", "community_role": "maintainer"}],
                    }
                ),
                encoding="utf-8",
            )
            res_wrong = evaluate_contributor_trust_gate(
                {
                    "work_item": {"repository": "cann/ops-nn", "kind": "pr", "number": 1, "author": "other_maint"},
                    "store_path": str(wrong_repo_store),
                    "evaluated_at": "2026-12-08T03:00:00Z",
                    "llm_mode": "deterministic",
                }
            )
            self.assertIsNone(res_wrong["trust_profile"]["dimensions"]["D4_community_recognition"]["preferred_score"])

            unbound_store = Path(tmp) / "unbound.json"
            unbound_store.write_text(
                json.dumps(
                    {
                        "synced_at": "2026-12-08T02:00:00Z",
                        "profiles": [{"handle": "unbound_maint", "community_role": "maintainer"}],
                    }
                ),
                encoding="utf-8",
            )
            res_unbound = evaluate_contributor_trust_gate(
                {
                    "work_item": {"repository": "cann/ops-nn", "kind": "pr", "number": 2, "author": "unbound_maint"},
                    "store_path": str(unbound_store),
                    "evaluated_at": "2026-12-08T03:00:00Z",
                    "llm_mode": "deterministic",
                }
            )
            self.assertIsNone(res_unbound["trust_profile"]["dimensions"]["D4_community_recognition"]["preferred_score"])

            # #15 & R2-03 & R2-14: Inline raw count patch (`merged_prs_count=0`) EVEN WITH explicit `pr_completion_rate_decayed: None`
            # MUST invalidate stale store `pr_completion_rate_decayed=1.0`, and malformed patch types must raise TrustGateError (`input_error`)
            stale_rate_store = Path(tmp) / "stale-rate.json"
            stale_rate_store.write_text(
                json.dumps(
                    {
                        "synced_at": "2026-12-08T02:00:00Z",
                        "coverage": {"repository": "cann/ops-nn"},
                        "repositories": {
                            "cann/ops-nn": {
                                "profiles": [
                                    {
                                        "handle": "drifted_dev",
                                        "closed_prs_total": 5,
                                        "merged_prs_count": 5,
                                        "closed_unmerged_prs_count": 0,
                                        "pr_completion_rate_decayed": 1.0,
                                    }
                                ]
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            res_patched = evaluate_contributor_trust_gate(
                {
                    "work_item": {"repository": "cann/ops-nn", "kind": "pr", "number": 3, "author": "drifted_dev"},
                    "store_path": str(stale_rate_store),
                    "profile": {"handle": "drifted_dev", "merged_prs_count": 0, "pr_completion_rate_decayed": None},
                    "evaluated_at": "2026-12-08T03:00:00Z",
                    "llm_mode": "deterministic",
                }
            )
            self.assertEqual(res_patched["trust_profile"]["trust_score"], 20.0)
            self.assertEqual(res_patched["verdict"], "defer")

            with self.assertRaises(TrustGateError):
                evaluate_contributor_trust_gate(
                    {
                        "work_item": {"repository": "cann/ops-nn", "kind": "pr", "number": 4, "author": "drifted_dev"},
                        "store_path": str(stale_rate_store),
                        "profile": {"handle": "drifted_dev", "merged_prs_count": "0"},
                        "evaluated_at": "2026-12-08T03:00:00Z",
                        "llm_mode": "deterministic",
                    }
                )

            # R2-13: Conflicting top-level `repository` vs `coverage.repository` in flat store MUST NOT import foreign roles
            conflict_store = Path(tmp) / "conflict.json"
            conflict_store.write_text(
                json.dumps(
                    {
                        "synced_at": "2026-12-08T02:00:00Z",
                        "repository": "cann/ops-nn",
                        "coverage": {"repository": "cann/other-repo"},
                        "profiles": [{"handle": "conflict_maint", "community_role": "maintainer"}],
                    }
                ),
                encoding="utf-8",
            )
            res_conflict = evaluate_contributor_trust_gate(
                {
                    "work_item": {"repository": "cann/ops-nn", "kind": "pr", "number": 5, "author": "conflict_maint"},
                    "store_path": str(conflict_store),
                    "evaluated_at": "2026-12-08T03:00:00Z",
                    "llm_mode": "deterministic",
                }
            )
            self.assertIsNone(res_conflict["trust_profile"]["dimensions"]["D4_community_recognition"]["preferred_score"])

        # #16 & R2-09: SIG README fenced code blocks AND nested subheadings under Emeritus MUST inherit inactive status
        readme_md = """
# SIG ops-nn

```markdown
## Maintainers
- @example_in_code_fence
```

## Maintainers
- @real_active_maint
### Emeritus
#### Historical Maintainers
- @nested_retired_maint
### Current Team
- @active_subteam_maint

## Emeritus Maintainers
- @retired_maint
"""
        self.assertEqual(parse_sig_readme_maintainers(readme_md), ["real_active_maint", "active_subteam_maint"])

    def test_sync_anti_false_positive_and_anti_bypass_regressions(self) -> None:
        now = datetime(2026, 12, 8, 3, 0, 0, tzinfo=timezone.utc)

        # #08 & R2-05: Cross-repo `other/project#1`, 3-backtick `#2`, and 4-tilde nested fence `~~~~ ... ~~~ ... ~~~~` must NOT match!
        cleaned_refs = strip_quotes_and_code_blocks(
            "关联 other/project#1\n```\nFixes #2\n```\n~~~~markdown\n~~~\nFixes #4\n~~~\n~~~~\n真正修复 Fixes #3"
        )
        self.assertEqual(
            {int(m.group(1)) for m in SAME_REPO_ISSUE_REF_RE.finditer(cleaned_refs)},
            {3},
        )
        self.assertTrue(is_trivial_ack_reply("收到"))
        self.assertTrue(is_trivial_ack_reply("收到，谢谢！"))
        self.assertTrue(is_trivial_ack_reply("👩‍💻"))
        self.assertTrue(is_trivial_ack_reply("🙏🙏"))
        self.assertFalse(is_trivial_ack_reply("已补充 Ascend910B 边界输入 UT 并修复空指针检查"))

        # Test #06, #07, #09, #10, #11, #12, #13, #26 in a comprehensive raw sync scenario:
        # - 1 open PR #500 where a random visitor leaves a troll "已经受限" comment + quoted throttle text + private email -> MUST NOT trigger quota_throttled_count (#07) and email redacted if any note exists (#26)!
        # - PR #501 has 6 consecutive `/compile` comments separated ONLY by `create_issue_link` containing word `"commit"` -> MUST NOT reset streak (streak == 6, #09)!
        # - PR #501 also has 2 actionable review questions answered by 1 trivial `"收到"` + 2 substantive technical replies -> effective_responses == 2 (#06)!
        # - 1 Issue + 5 rapid PRs within 90s -> paired_self_issue_pr_burst_count == 1 (NOT 5, #11)!
        # - 8 normal closed Issues without rejection comments + 2 rejected Issues in a different skeleton -> decided_issues_count == 2, unknown 8 NOT fabricated as rejected (#12)!
        # - 4 weekly `/compile` events at :45 across 4 separate weeks + 15 forks 60 days ago -> hourly_cron_compile_detected == False (#10) and max_24h_forked_repos == 0 (#13)!
        open_pr = {
            "number": 500,
            "state": "open",
            "title": "feat: legitimate operator work",
            "created_at": "2026-12-05T10:00:00Z",
            "user": {"login": "mixed_actor"},
        }
        pr_501 = {
            "number": 501,
            "state": "merged",
            "merged_at": "2026-12-06T12:00:00Z",
            "title": "fix(conv): shape check",
            "body": "关联 other/repo#999",
            "created_at": "2026-12-05T10:01:00Z",
            "user": {"login": "mixed_actor"},
        }
        extra_rapid_prs = [
            {
                "number": 502 + idx,
                "state": "merged",
                "merged_at": "2026-12-06T13:00:00Z",
                "title": f"fix(op{idx}): distinct check {idx}",
                "created_at": f"2026-12-05T10:01:{10 + idx * 5:02d}Z",
                "user": {"login": "mixed_actor"},
            }
            for idx in range(8)
        ]
        all_prs = [open_pr, pr_501] + extra_rapid_prs

        pr_details = {
            "500": {
                "head": open_pr,
                "comments": [
                    {"user": {"login": "random_troll"}, "body": "你的账号已经受限，保留最新的十个PR！", "created_at": "2026-12-05T11:00:00Z"},
                    {"user": {"login": "real_maint"}, "body": "> 保留最新的十个PR\n请补充 shape 为 0 时的退化分支说明？", "created_at": "2026-12-05T11:10:00Z"},
                    {"user": {"login": "mixed_actor"}, "body": "收到", "created_at": "2026-12-05T11:12:00Z"},
                ],
                "operate_logs": [],
                "commits": [],
            },
            "501": {
                "head": pr_501,
                "comments": [
                    {"user": {"login": "real_maint"}, "body": "[Major] 请修复 dtype 越界？", "created_at": "2026-12-05T11:00:00Z"},
                    {"user": {"login": "real_maint"}, "body": "[Minor] 请补充单测覆盖？", "created_at": "2026-12-05T11:05:00Z"},
                    {"user": {"login": "mixed_actor"}, "body": "收到", "created_at": "2026-12-05T11:06:00Z"},
                    {"user": {"login": "mixed_actor"}, "body": "已在 commit a1b2c3 中补充 float16/bfloat16 dtype 边界校验。", "created_at": "2026-12-05T11:20:00Z"},
                    {"user": {"login": "mixed_actor"}, "body": "已新增 test_conv_dtype_bounds 覆盖 4 组异常输入。", "created_at": "2026-12-05T11:25:00Z"},
                ]
                + [
                    {
                        "user": {"login": "mixed_actor"},
                        "body": "/compile",
                        "created_at": f"2026-12-05T12:0{c}:00Z",
                    }
                    for c in range(6)
                ],
                "operate_logs": [
                    {
                        "action_type": "create_issue_link",
                        "content": "Create mr issue link: related commit discussion",
                        "created_at": "2026-12-05T12:02:30Z",
                        "user": {"login": "mixed_actor"},
                    },
                    {
                        "action_type": "add_mr_issue_link",
                        "content": "关联了 #900",
                        "created_at": "2026-12-05T12:10:00Z",
                        "user": {"login": "mixed_actor"},
                    },
                ],
                "commits": [],
            },
        }

        # Issue #900 (paired 1-to-1 with PR #501, linked via add_mr_issue_link -> valid!)
        iss_900 = {
            "number": 900,
            "state": "closed",
            "issue_state": "已完成",
            "title": "Conv shape check issue",
            "created_at": "2026-12-05T10:00:40Z",
            "finished_at": "2026-12-06T12:00:00Z",
            "user": {"login": "mixed_actor"},
        }
        unknown_closed_issues = [
            {
                "number": 910 + k,
                "state": "closed",
                "issue_state": "已完成",
                "title": f"普通历史咨询问题 {k} 互不相同骨架 {k * 17}",
                "created_at": f"2026-11-{10 + k:02d}T09:00:00Z",
                "finished_at": f"2026-11-{11 + k:02d}T09:00:00Z",
                "user": {"login": "mixed_actor"},
            }
            for k in range(8)
        ]
        rejected_iss = {
            "number": 990,
            "state": "closed",
            "issue_state": "已完成",
            "title": "算子冗余修改请求",
            "created_at": "2026-11-25T08:00:00Z",
            "finished_at": "2026-11-25T10:00:00Z",
            "user": {"login": "mixed_actor"},
        }
        issue_details = {
            "900": {
                "head": iss_900,
                "comments": [
                    # Quoted rejection text on an Issue solved by merged PR #501 MUST NOT count as rejected (#07)!
                    {"user": {"login": "real_maint"}, "body": "> 此修改并不合理\n感谢反馈，已通过关联 PR 修复。", "created_at": "2026-12-06T12:00:00Z"}
                ],
                "operate_logs": [],
            },
            "990": {
                "head": rejected_iss,
                "comments": [
                    # Duplicate comments by maintainer + straddling contact email at ~100 chars -> counted ONCE (#07) & email prefix redacted (R2-18)!
                    {
                        "user": {"login": "real_maint"},
                        "body": "此修改并不合理，" + ("补" * 58) + " 如有疑问联系 synthetic_long_localpart@example.invalid，本issue和关联PR先行关闭。",
                        "created_at": "2026-11-25T09:50:00Z",
                    },
                    {"user": {"login": "real_maint"}, "body": "建议保持现状暂不进行修改。", "created_at": "2026-11-25T09:55:00Z"},
                ],
                "operate_logs": [
                    {"action_type": "change_title", "content": "Changed title to 'docs: explain closed handles'", "user": {"login": "random_troll"}, "created_at": "2026-11-25T09:00:00Z"},
                    {"action_type": "close", "content": "closed issue", "user": {"login": "real_maint"}, "created_at": "2026-11-25T10:00:00Z"},
                ],
            },
        }
        for u_iss in unknown_closed_issues:
            issue_details[str(u_iss["number"])] = {"head": u_iss, "comments": [], "operate_logs": []}

        old_forks = [{"fork": True, "created_at": "2026-10-01T08:00:00Z"} for _ in range(15)]
        weekly_compiles = {
            "events": {
                "2026-11": [
                    {
                        "action_name": "commented on",
                        "created_at": f"2026-11-{1 + w * 7:02d}T10:45:00Z",
                        "project": {"path_with_namespace": "cann/ops-cv"},
                        "note": {"body": "/compile"},
                    }
                    for w in range(4)
                ]
            }
        }

        prof = aggregate_contributor_profile_from_raw(
            handle="mixed_actor",
            repository="cann/ops-nn",
            now=now,
            user_obj={"login": "mixed_actor", "name": "Mixed Actor"},
            prs=all_prs,
            prs_total_header=len(all_prs),
            issues=[iss_900, rejected_iss] + unknown_closed_issues,
            issues_total_header=10,
            pr_details=pr_details,
            issue_details=issue_details,
            repos_list=old_forks,
            events_payload=weekly_compiles,
            trusted_governance_handles={"real_maint"},
        )
        self.assertEqual(prof.quota_throttled_count, 0)  # Open PR troll comment & blockquote ignored (#07)
        self.assertEqual(prof.max_compile_cmds_single_pr_no_commit, 6)  # create_issue_link did NOT reset streak (#09)
        self.assertEqual(prof.actionable_review_items_count, 3)  # 1 on PR#500 + 2 on PR#501
        self.assertEqual(prof.effective_responses_count, 2)  # "收到" ignored; 2 substantive replies on PR#501 counted (#06)
        self.assertEqual(prof.paired_self_issue_pr_burst_count, 1)  # 1 Issue pairs with at most 1 PR (#11)
        self.assertEqual(prof.valid_issues_count, 1)  # Issue #900 linked via add_mr_issue_link to merged PR #501 (#08)
        self.assertEqual(prof.rejected_or_throttled_issues_count, 1)  # Issue #990 counted once, unknown 8 NOT fabricated (#07, #12)
        self.assertEqual(prof.decided_issues_count, 2)
        self.assertFalse(prof.hourly_cron_compile_detected)  # Weekly /compile != 36h cron (#10)
        self.assertEqual(prof.max_24h_forked_repos, 0)  # 68d-old forks outside recent 30d window (#13)
        prof_json = json.dumps(prof.to_canonical_dict(), ensure_ascii=False)
        self.assertNotIn("huawei.com", prof_json)
        self.assertNotIn("synthetic_long_localpart", prof_json)  # R2-18: Redacted BEFORE 100-char slice!

    def test_short_page_pagination_explicit_empty_maintainers_and_cli_bounds(self) -> None:
        # #16 & #17: Short page 1 with total_count=3 fetches page 2; explicit `maintainers: []` blocks README backfill
        fake_client = FakeShortPageGitCodeClient()
        snap = sync_contributors_for_repo(
            client=fake_client,
            repository="cann/ops-nn",
            sig_name="ops-nn",
            handles=["dev_one"],
            max_prs_per_user=10,
            max_issues_per_user=10,
            max_pr_details_per_user=5,
            max_issue_details_per_user=5,
        )
        prof_dict = snap["repositories"]["cann/ops-nn"]["profiles"][0]
        self.assertEqual(prof_dict["merged_prs_count"], 3)

        # #25: Zero or negative limits rejected in both library and CLI
        with self.assertRaises(TrustGateError):
            sync_contributors_for_repo(
                client=fake_client,
                repository="cann/ops-nn",
                sig_name="ops-nn",
                handles=["dev_one"],
                max_prs_per_user=0,
            )
        cli_proc = subprocess.run(
            [
                sys.executable,
                str(ROOT / "scripts" / "sync-gitcode-contributors.py"),
                "--repo",
                "cann/ops-nn",
                "--sig",
                "ops-nn",
                "--handles",
                "KaranocaVe",
                "--max-prs-per-user",
                "0",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(cli_proc.returncode, 0)

    def test_gitcode_false_completed_issue_trap_and_hourly_cron_detection(self) -> None:
        now = datetime(2026, 12, 8, 3, 0, 0, tzinfo=timezone.utc)
        issues = []
        issue_details = {}
        for i in range(1, 11):
            num = 10700 + i
            head = {
                "number": num,
                "state": "closed",
                "issue_state": "已完成",
                "title": f"[Bug-Report|缺陷反馈]: ForeachOp{i} 比较脚本可能将错误结果判为通过",
                "created_at": f"2026-11-30T06:{i:02d}:10+08:00",
                "finished_at": f"2026-11-30T19:{i:02d}:00+08:00",
                "user": {"login": "farmer_bot"},
            }
            issues.append(head)
            cmt_body = (
                "保留最新的十五个issue，该issue若有需求可以重新打开。"
                if i <= 3
                else "感谢您的反馈，请不要引入冗余过度测试导致CI资源占用，建议保持现状暂不进行修改，本issue和关联PR先行关闭。"
            )
            issue_details[str(num)] = {
                "head": head,
                "comments": [{"user": {"login": "east_yang"}, "body": cmt_body, "created_at": "2026-11-30T19:00:00+08:00"}],
                "operate_logs": [],
            }

        events = {
            "events": {
                "2026-12-07": [
                    {
                        "action_name": "commented on",
                        "created_at": f"2026-12-07T{20 + h}:45:10Z",
                        "project": {"path_with_namespace": "cann/ops-cv"},
                        "note": {"body": "/compile"},
                    }
                    for h in range(4)
                ]
                + [
                    {
                        "action_name": "commented on",
                        "created_at": "2026-12-08T00:44:50Z",
                        "project": {"path_with_namespace": "cann/ops-transformer"},
                        "note": {"body": "/compile"},
                    }
                ]
            }
        }

        prof = aggregate_contributor_profile_from_raw(
            handle="farmer_bot",
            repository="cann/ops-nn",
            now=now,
            user_obj={"login": "farmer_bot", "name": "Farmer"},
            prs=[],
            prs_total_header=0,
            issues=issues,
            issues_total_header=10,
            pr_details={},
            issue_details=issue_details,
            events_payload=events,
            trusted_governance_handles={"east_yang"},
        )
        self.assertEqual(prof.decided_issues_count, 10)
        self.assertEqual(prof.valid_issues_count, 0)
        self.assertEqual(prof.rejected_or_throttled_issues_count, 10)
        self.assertEqual(prof.quota_throttled_count, 3)
        self.assertTrue(prof.hourly_cron_compile_detected)
        self.assertEqual(prof.largest_template_cluster_size, 10)

        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "store.sqlite"
            write_sqlite_store(
                {
                    "synced_at": "2026-12-08T02:00:00Z",
                    "coverage": {"repository": "cann/ops-nn"},
                    "repositories": {"cann/ops-nn": {"profiles": [prof.to_canonical_dict()]}},
                },
                db_path,
            )
            res = evaluate_contributor_trust_gate(
                {
                    "work_item": {
                        "repository": "cann/ops-nn",
                        "kind": "issue",
                        "number": 10800,
                        "author": "farmer_bot",
                        "title": "[Bug-Report|缺陷反馈]: ForeachNewOp 比较脚本可能将错误结果判为通过",
                    },
                    "store_path": str(db_path),
                    "evaluated_at": "2026-12-08T03:00:00Z",
                    "llm_mode": "deterministic",
                }
            )
            self.assertEqual(res["verdict"], "intercept")
            self.assertTrue(res["trust_profile"]["redline_triggered"])
            self.assertEqual(res["trust_profile"]["trust_tier"], "redline")

    def test_title_skeleton_collapses_operator_variants(self) -> None:
        s1 = normalize_title_skeleton("[Bug-Report|缺陷反馈]: ForeachMaximumList 比较脚本可能将错误结果判为通过")
        s2 = normalize_title_skeleton("[Bug-Report|缺陷反馈]: ForeachMinimumList 比较脚本可能将错误结果判为通过")
        self.assertEqual(s1, s2)


if __name__ == "__main__":
    unittest.main()
