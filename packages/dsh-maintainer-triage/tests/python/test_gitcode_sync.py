"""Unit tests for CANN sig-info parsing, role-separated PR pending state, unknown PR author, pagination, and redirects."""

from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from triage.adapter import parse_owners_yaml_rich
from triage.errors import TriageError
from triage.gitcode_sync import (
    GitCodeClient,
    _SameOriginHttpsRedirectHandler,
    aggregate_profiles,
    derive_module_from_file,
    parse_reviewer_assignments_from_logs,
    sync_repository,
    write_sqlite_store,
)
from triage.hybrid import recommend_assignees

SAMPLE_SIG_YAML = """
name: catlass
repositories:
- repo:
  - cann/catlass
  committers:
  - gitcode_id: zhouhao176
  - gitcode_id: triwooder
  - gitcode_id: yuantao_
  entry_configs:
  - path:
    - tools
    committers:
    - gitcode_id: gong-siwei
    - gitcode_id: yan_yw
- repo:
  - cann/catccos
  committers:
  - gitcode_id: other_repo_only
"""

SAMPLE_SIG_README = """
# CATLASS SIG

## Maintainer列表

- 周浩[@zhouhao176](https://gitcode.com/zhouhao176), *<a@example.com>*

## 仓库清单

#### Committer列表
- 张云淞[@triwooder](https://gitcode.com/triwooder), *<b@example.com>*
- 龚思维[@gong-siwei](https://gitcode.com/gong-siwei), *<c@example.com>*
"""


class TestGitCodeSync(unittest.TestCase):
    def test_parse_real_cann_sig_yaml_and_entry_configs(self) -> None:
        parsed = parse_owners_yaml_rich(SAMPLE_SIG_YAML, "cann/catlass")
        self.assertEqual(
            set(parsed.scope.committers),
            {"zhouhao176", "triwooder", "yuantao_", "gong-siwei", "yan_yw"},
        )
        self.assertNotIn("other_repo_only", parsed.scope.committers)
        self.assertEqual(parsed.owned_paths_by_handle["gong-siwei"], ("tools/**",))

    def test_p1_05_role_separation_accept_precedence_lgtm_cancel_future_and_admin_logs(self) -> None:
        now = datetime(2026, 12, 7, 12, 0, tzinfo=timezone.utc)
        # 1. Role separation: Add reviewer + Add approver + Remove reviewer MUST keep approver pending!
        # Also future Add (`2026-12-08`) MUST be ignored.
        logs = [
            {"id": 1, "created_at": "2026-12-06T10:00:00+08:00", "content": "Add reviewers: u1,u2,u3,u4,u5,u6,u7,u8,u9"},
            {"id": 2, "created_at": "2026-12-06T02:05:00+00:00", "content": "Add reviewers: Carol, Bob"},
            {"id": 3, "created_at": "2026-12-06T02:06:00+00:00", "content": "Add approvers: Bob"},
            {"id": 4, "created_at": "2026-12-06T10:10:00+08:00", "content": "Remove reviewers: bob"},
            {"id": 5, "created_at": "2026-12-08T10:00:00+00:00", "content": "Add reviewers: future_user"},
        ]
        parsed = parse_reviewer_assignments_from_logs(logs, now=now)
        self.assertIn(("carol", "reviewer"), parsed["targeted_by_role"])
        self.assertNotIn(("bob", "reviewer"), parsed["targeted_by_role"])
        self.assertIn(("bob", "approver"), parsed["targeted_by_role"])
        self.assertIn("bob", parsed["targeted"])
        self.assertNotIn("future_user", parsed["targeted"])

        # 2. Full PR state machine:
        # - `triwooder`: `action="add_reviewer"` AND empty `action=""` with `content="changed title"` -> 0 handled/engaged/exp!
        # - `yuantao_`: platform `assignees` currently says `accept: True`, while old log says `Add reviewers: yuantao_` -> 0 pending!
        # - `gong-siwei`: posted `/lgtm` then `/lgtm cancel` -> approval revoked, 1 pending!
        # - `yan_yw`: `Add reviewers: yan_yw` + `Add approvers: yan_yw`, then `Remove reviewers: yan_yw` -> approver still 1 pending!
        snap = aggregate_profiles(
            repository="cann/catlass",
            now=now,
            sig_info_text=SAMPLE_SIG_YAML,
            sig_readme_text=SAMPLE_SIG_README,
            open_issues=[],
            recent_issues=[],
            issue_comments=[],
            open_prs=[
                {
                    "number": 300,
                    "state": "open",
                    "user": {"login": "ext_author"},
                    "assignees": [{"login": "yuantao_", "accept": True}],
                    "testers": [],
                    "created_at": "2026-12-06T08:00:00+00:00",
                    "updated_at": "2026-12-07T08:00:00+00:00",
                }
            ],
            recent_prs=[],
            pr_details={
                300: {
                    "operate_logs": [
                        {"id": 1, "action": "", "user": {"login": "triwooder"}, "created_at": "2026-12-07T01:00:00+00:00", "content": "changed title to fix"},
                        {"id": 2, "action": "add_reviewer", "user": {"login": "triwooder"}, "created_at": "2026-12-07T01:05:00+00:00", "content": "Add reviewers: gong-siwei"},
                        {"id": 3, "action": "mr_change", "user": {"login": "cann-robot"}, "created_at": "2026-12-06T08:05:00+00:00", "content": "Add reviewers: yuantao_, gong-siwei, yan_yw"},
                        {"id": 4, "action": "mr_change", "user": {"login": "cann-robot"}, "created_at": "2026-12-06T08:06:00+00:00", "content": "Add approvers: yan_yw"},
                        {"id": 5, "action": "mr_change", "user": {"login": "cann-robot"}, "created_at": "2026-12-06T08:07:00+00:00", "content": "Remove reviewers: yan_yw"},
                    ],
                    "comments": [
                        {"id": 10, "user": {"login": "gong-siwei"}, "created_at": "2026-12-06T09:00:00+00:00", "body": "/lgtm"},
                        {"id": 11, "user": {"login": "gong-siwei"}, "created_at": "2026-12-06T09:30:00+00:00", "body": "/lgtm cancel"},
                    ],
                    "files": [{"filename": "tools/tuner/run.py"}],
                }
            },
        )
        by_h = {p["handle"]: p for p in snap["repositories"]["cann/catlass"]["profiles"]}
        self.assertEqual(by_h["triwooder"]["recent_2d_handled"], 0)
        self.assertEqual(by_h["triwooder"]["open_prs_engaged"], 0)
        self.assertEqual(by_h["triwooder"]["module_experience"], {})
        self.assertEqual(by_h["yuantao_"]["open_prs_reviewing"], 0)
        self.assertEqual(by_h["gong-siwei"]["open_prs_reviewing"], 1)
        self.assertEqual(by_h["yan_yw"]["open_prs_reviewing"], 1)

    def test_p1_06_unknown_issue_and_pr_authors_blocked_while_external_code_author_restored(self) -> None:
        now = datetime(2026, 12, 7, 12, 0, tzinfo=timezone.utc)
        snap = aggregate_profiles(
            repository="cann/catlass",
            now=now,
            sig_info_text=SAMPLE_SIG_YAML,
            sig_readme_text=SAMPLE_SIG_README,
            open_issues=[
                {
                    "number": "50",
                    "state": "open",
                    "user": {"login": "self_talker"},
                    "labels": [],
                    "created_at": "2026-12-06T08:00:00+00:00",
                    "updated_at": "2026-12-06T10:00:00+00:00",
                }
            ],
            recent_issues=[],
            issue_comments=[
                {"user": {"login": "self_talker"}, "created_at": "2026-12-06T09:00:00+00:00", "target": {"issue": {"number": "50"}}},
                {"user": {"login": "self_talker"}, "created_at": "2026-12-06T09:30:00+00:00", "target": {"issue": {"number": "50"}}},
                {"user": {"login": "unknown_issue_commenter"}, "created_at": "2026-12-06T09:00:00+00:00", "target": {"issue": {"number": "9999"}}},
                {"user": {"login": "unknown_issue_commenter"}, "created_at": "2026-12-06T09:05:00+00:00", "target": {"issue": {"number": "9998"}}},
            ],
            open_prs=[
                # Two PRs missing user.login -> comments MUST NOT qualify `unknown_pr_commenter` as historical_related!
                {"number": 601, "state": "open", "user": {}, "created_at": "2026-12-06T08:00:00+00:00"},
                {"number": 602, "state": "open", "created_at": "2026-12-06T08:00:00+00:00"},
            ],
            recent_prs=[
                {"number": 401, "state": "merged", "user": {"login": "ext_coder"}, "created_at": "2026-12-04T08:00:00+00:00", "merged_at": "2026-12-05T08:00:00+00:00"},
                {"number": 402, "state": "merged", "user": {"login": "ext_coder"}, "created_at": "2026-12-05T08:00:00+00:00", "merged_at": "2026-12-06T08:00:00+00:00"},
            ],
            pr_details={
                601: {
                    "operate_logs": [],
                    "comments": [{"user": {"login": "unknown_pr_commenter"}, "created_at": "2026-12-06T09:00:00+00:00", "body": "nice"}],
                    "files": [{"filename": "include/catlass/gemm/a.hpp"}],
                },
                602: {
                    "operate_logs": [],
                    "comments": [{"user": {"login": "unknown_pr_commenter"}, "created_at": "2026-12-06T09:10:00+00:00", "body": "nice 2"}],
                    "files": [{"filename": "include/catlass/gemm/b.hpp"}],
                },
                401: {"operate_logs": [], "comments": [], "files": [{"filename": "include/catlass/gemm/kernel.hpp"}]},
                402: {"operate_logs": [], "comments": [], "files": [{"filename": "include/catlass/gemm/tile.hpp"}]},
            },
        )
        related = snap["repositories"]["cann/catlass"]["scope"]["related_contributors"]
        self.assertNotIn("self_talker", related)
        self.assertNotIn("unknown_issue_commenter", related)
        self.assertNotIn("unknown_pr_commenter", related)
        self.assertIn("ext_coder", related)
        self.assertEqual(snap["coverage"]["unknown_author_prs_skipped"], 2)
        self.assertEqual(snap["coverage"]["unknown_author_pr_events_skipped"], 2)

    def test_p2_04_first_response_vs_second_reply_closed_by_and_dedup_assignees(self) -> None:
        now = datetime(2026, 12, 7, 12, 0, tzinfo=timezone.utc)
        snap = aggregate_profiles(
            repository="cann/catlass",
            now=now,
            sig_info_text=SAMPLE_SIG_YAML,
            sig_readme_text=SAMPLE_SIG_README,
            open_issues=[
                {
                    "number": "101",
                    "state": "open",
                    "user": {"login": "ext"},
                    # Same person in both `assignee` and `assignees` with different case/whitespace -> count 1, NOT 2!
                    "assignee": {"login": "Triwooder"},
                    "assignees": [{"login": " triwooder "}],
                    "created_at": "2026-10-08T12:00:00+00:00",  # 60 days ago
                },
                {
                    "number": "102",
                    "state": "open",
                    "user": {"login": "ext"},
                    "created_at": "2026-10-08T12:00:00+00:00",  # 60 days ago
                },
            ],
            recent_issues=[
                {
                    "number": "103",
                    "state": "closed",
                    "user": {"login": "ext"},
                    "assignee": {"login": "yan_yw"},  # passive assignee
                    "closed_by": {"login": "gong-siwei"},  # actual closer
                    "created_at": "2026-12-05T10:00:00+00:00",
                    "finished_at": "2026-12-06T12:00:00+00:00",
                }
            ],
            issue_comments=[
                # Issue 101: triwooder ALREADY replied 59 days ago (24h), and replies a 2nd time yesterday -> MUST NOT record 1416h!
                {"user": {"login": "triwooder"}, "created_at": "2026-10-09T12:00:00+00:00", "target": {"issue": {"number": "101"}}},
                {"user": {"login": "triwooder"}, "created_at": "2026-12-06T12:00:00+00:00", "target": {"issue": {"number": "101"}}},
                # Issue 102: yuantao_ makes the TRUE first reply yesterday -> MUST record 1416h!
                {"user": {"login": "yuantao_"}, "created_at": "2026-12-06T12:00:00+00:00", "target": {"issue": {"number": "102"}}},
            ],
            open_prs=[],
            recent_prs=[],
            pr_details={},
        )
        by_h = {p["handle"]: p for p in snap["repositories"]["cann/catlass"]["profiles"]}
        self.assertEqual(by_h["triwooder"]["open_issues_assigned"], 1)
        self.assertIsNone(by_h["triwooder"]["median_response_hours"])
        self.assertEqual(by_h["yuantao_"]["median_response_hours"], 1416.0)
        # Closer gong-siwei gets handled=1; passive assignee yan_yw gets 0!
        self.assertEqual(by_h["gong-siwei"]["recent_2d_handled"], 1)
        self.assertEqual(by_h["yan_yw"]["recent_2d_handled"], 0)

    def test_p1_01_partial_and_total_pr_endpoint_failures_accounting(self) -> None:
        class FakeClient:
            request_count = 0

            def get_file_text(self, _repo: str, path: str) -> str | None:
                return SAMPLE_SIG_YAML if path.endswith(".yaml") else SAMPLE_SIG_README

            def list_paginated(self, path: str, *, params: dict, max_items: int, per_page: int = 100):
                self.request_count += 1
                if "/pulls/502/" in path:
                    raise RuntimeError("all 3 sub-endpoints down for PR 502")
                if path.endswith("/pulls/501/files"):
                    raise RuntimeError("transient 502 on files")
                if path.endswith("/pulls/501/comments"):
                    return (
                        [{"user": {"login": "triwooder"}, "created_at": datetime.now(timezone.utc).isoformat(), "body": "looks good"}],
                        1,
                        False,
                    )
                if path.endswith("/pulls/501/operate_logs"):
                    return (
                        [{"id": 1, "created_at": datetime.now(timezone.utc).isoformat(), "content": "Add reviewers: gong-siwei"}],
                        1,
                        False,
                    )
                if path.endswith("/pulls") and params.get("state") == "open":
                    now_iso = datetime.now(timezone.utc).isoformat()
                    return (
                        [
                            {"number": 501, "state": "open", "user": {"login": "ext"}, "created_at": now_iso, "updated_at": now_iso},
                            {"number": 502, "state": "open", "user": {"login": "ext"}, "created_at": now_iso, "updated_at": now_iso},
                        ],
                        2,
                        False,
                    )
                return [], 0, False

        snap = sync_repository(client=FakeClient(), repository="cann/catlass", sig_name="catlass", workers=1)  # type: ignore[arg-type]
        by_h = {p["handle"]: p for p in snap["repositories"]["cann/catlass"]["profiles"]}
        self.assertEqual(by_h["triwooder"]["recent_2d_handled"], 1)
        self.assertEqual(by_h["gong-siwei"]["open_prs_reviewing"], 1)
        # PR 501 partially succeeded (fetched=1, in_detail_set=1, but incomplete so with_details=0);
        # PR 502 failed all 3 endpoints (failed=1, NOT double-counted in fetched!).
        self.assertEqual(snap["coverage"]["pr_details_fetched"], 1)
        self.assertEqual(snap["coverage"]["pr_details_failed"], 1)
        self.assertEqual(snap["coverage"]["open_prs_in_detail_set"], 1)
        self.assertEqual(snap["coverage"]["open_prs_with_details"], 0)
        self.assertEqual(snap["coverage"]["open_prs_missing_details"], 2)
        self.assertEqual(snap["coverage"]["endpoint_errors"], 4)

    def test_p2_04_pagination_sliced_short_final_page_and_error_dict_rejected(self) -> None:
        # 1. No `total_count`, per_page=100, final page returns 80 items, max_items=60 -> MUST report truncated=True!
        class ShortFinalPageClient(GitCodeClient):
            def __init__(self) -> None:
                self.request_count = 0

            def get_json(self, _path: str, params: dict | None = None):
                return {}, [{"id": i} for i in range(1, 81)]

        items, total, truncated = ShortFinalPageClient().list_paginated(
            "/repos/x/y/issues", params={}, max_items=60, per_page=100
        )
        self.assertEqual(len(items), 60)
        self.assertIsNone(total)
        self.assertTrue(truncated)

        # 2. Error JSON object `{"message": "rate limit"}` must raise TriageError(code="api_error"), NOT return empty complete list!
        class ErrorObjectClient(GitCodeClient):
            def __init__(self) -> None:
                self.request_count = 0

            def get_json(self, _path: str, params: dict | None = None):
                return {}, {"message": "API rate limit exceeded"}

        with self.assertRaises(TriageError) as ctx:
            ErrorObjectClient().list_paginated("/repos/x/y/issues", params={}, max_items=60, per_page=100)
        self.assertEqual(ctx.exception.code, "api_error")

    def test_p2_06_redirect_blocks_different_host_http_and_different_port(self) -> None:
        handler = _SameOriginHttpsRedirectHandler("api.gitcode.com", 443)
        req = urllib.request.Request("https://api.gitcode.com/api/v5/user", headers={"Authorization": "Bearer secret"})
        for bad_target in (
            "https://evil.example.com/steal",
            "http://api.gitcode.com/api/v5/user",
            "https://api.gitcode.com:444/api/v5/user",
            "https://api.gitcode.com:8443/api/v5/user",
        ):
            with self.assertRaises(TriageError) as ctx:
                handler.redirect_request(req, None, 302, "Found", {}, bad_target)
            self.assertEqual(ctx.exception.code, "redirect_blocked")

        with tempfile.TemporaryDirectory() as tmp:
            same = Path(tmp) / "same.sqlite"
            proc = subprocess.run(
                [
                    sys.executable,
                    str(ROOT / "scripts" / "sync-gitcode-profiles.py"),
                    "--repo",
                    "cann/catlass",
                    "--sig",
                    "catlass",
                    "--output",
                    str(same),
                    "--json-out",
                    str(same),
                ],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("不能指向同一个文件路径", proc.stderr)

    def test_derive_module_from_file(self) -> None:
        mod_paths = {"tools": ("tools/**",)}
        self.assertEqual(derive_module_from_file("tools/tuner/run.py", mod_paths), "tools")
        self.assertIsNone(derive_module_from_file(".tools/tuner/run.py", mod_paths))
        self.assertIsNone(derive_module_from_file("../tools/tuner/run.py", mod_paths))
        self.assertEqual(derive_module_from_file("include/catlass/gemm/kernel.hpp", mod_paths), "gemm")
        self.assertEqual(derive_module_from_file("include/catlass/layout.hpp", mod_paths), "catlass")
        self.assertEqual(derive_module_from_file("examples/00_basic_matmul/main.cpp", mod_paths), "examples")

    def test_r3_title_log_spoofing_code_fence_lgtm_unknown_pr_author_pending_zero_caps_and_since_first_reply(self) -> None:
        from datetime import timedelta
        import json

        now = datetime(2026, 12, 7, 12, 0, tzinfo=timezone.utc)
        # 1. R3-P1-C: `changed title to Add/Remove reviewers` and fenced/quoted/inline `/lgtm` MUST NOT alter pending!
        snap = aggregate_profiles(
            repository="cann/catlass",
            now=now,
            sig_info_text=SAMPLE_SIG_YAML,
            sig_readme_text=SAMPLE_SIG_README,
            open_issues=[],
            recent_issues=[],
            issue_comments=[],
            open_prs=[
                {"number": 701, "state": "open", "user": {"login": "ext"}, "created_at": "2026-12-06T08:00:00+00:00"},
                {"number": 702, "state": "open", "user": {"login": "ext"}, "created_at": "2026-12-06T08:00:00+00:00"},
            ],
            recent_prs=[],
            pr_details={
                701: {
                    "operate_logs": [
                        {"id": 1, "action": "title", "user": {"login": "ext"}, "created_at": "2026-12-06T09:00:00+00:00", "content": "changed title to Add reviewers: triwooder"},
                    ],
                    "comments": [],
                    "files": [],
                },
                702: {
                    "operate_logs": [
                        {"id": 1, "action": "mr_change", "user": {"login": "cann-robot"}, "created_at": "2026-12-06T08:05:00+00:00", "content": "Add reviewers: gong-siwei"},
                        {"id": 2, "action": "title", "user": {"login": "ext"}, "created_at": "2026-12-06T09:00:00+00:00", "content": "changed title to Remove reviewers: gong-siwei"},
                    ],
                    "comments": [
                        {"id": 1, "user": {"login": "gong-siwei"}, "created_at": "2026-12-06T10:00:00+00:00", "body": "Example:\n```\n/lgtm\n```\n> /lgtm\nPlease type `/lgtm` later."},
                    ],
                    "files": [],
                },
            },
        )
        by_h = {p["handle"]: p for p in snap["repositories"]["cann/catlass"]["profiles"]}
        self.assertEqual(by_h["triwooder"]["open_prs_reviewing"], 0)
        self.assertEqual(by_h["gong-siwei"]["open_prs_reviewing"], 1)

        # 2. R3-P1-A2: Unknown PR author MUST still count explicit `assignees` pending load AND block capacity_verified!
        snap_unknown = aggregate_profiles(
            repository="cann/catlass",
            now=now,
            sig_info_text=SAMPLE_SIG_YAML,
            sig_readme_text=SAMPLE_SIG_README,
            open_issues=[],
            recent_issues=[],
            issue_comments=[],
            open_prs=[
                {"number": 703, "state": "open", "user": {}, "assignees": [{"login": "triwooder"}], "created_at": "2026-12-06T08:00:00+00:00"}
            ],
            recent_prs=[],
            pr_details={703: {"operate_logs": [], "comments": [], "files": []}},
        )
        by_u = {p["handle"]: p for p in snap_unknown["repositories"]["cann/catlass"]["profiles"]}
        self.assertEqual(by_u["triwooder"]["open_prs_reviewing"], 1)
        self.assertTrue(snap_unknown["coverage"]["truncated"])
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "unk.json"
            p.write_text(json.dumps(snap_unknown), encoding="utf-8")
            rec = recommend_assignees(
                {
                    "work_item": {"repository": "cann/catlass", "kind": "issue", "number": 999, "title": "x", "body": "y"},
                    "store_path": str(p),
                    "evaluated_at": now.isoformat(),
                    "llm_mode": "deterministic",
                }
            )
            self.assertFalse(rec["recommended_list"][0]["capacity_verified"])

        # 3. R3-P1-A3: Zero/negative collection caps MUST be rejected!
        class DummyClient:
            request_count = 0
            def get_file_text(self, *_args): return SAMPLE_SIG_YAML
            def get_json(self, *_args): return {}, []
            def list_paginated(self, *_args, **_kw): return [], 0, False

        with self.assertRaises(TriageError) as ctx_cap:
            sync_repository(client=DummyClient(), repository="cann/catlass", sig_name="catlass", max_open_prs=0, max_recent_prs=0)  # type: ignore[arg-type]
        self.assertEqual(ctx_cap.exception.code, "input_error")

        # 4. R3-P2-B: Live `sync_repository` with `since`-filtered comments MUST NOT label 2nd reply on 60d-old Issue as 1416h first response!
        class SinceFilteredClient(GitCodeClient):
            def __init__(self) -> None:
                self.request_count = 0
                self.ref = datetime.now(timezone.utc)
                self.old_created = (self.ref - timedelta(days=60)).isoformat()
                self.old_first = (self.ref - timedelta(days=59)).isoformat()
                self.old_second = (self.ref - timedelta(days=1)).isoformat()

            def get_file_text(self, _repo: str, path: str, *, ref: str | None = None) -> str | None:
                if path.endswith("org-info.yaml"):
                    return None
                return SAMPLE_SIG_YAML if path.endswith(".yaml") else SAMPLE_SIG_README

            def get_json(self, path: str, params: dict | None = None):
                if "/branches/" in path:
                    return {}, {"commit": {"sha": "0000000000000000000000000000000000000001"}}
                p = params or {}
                if path.endswith("/issues"):
                    return {"total_count": "1"}, [{"number": "1", "user": {"login": "reporter"}, "created_at": self.old_created}]
                if path.endswith("/issues/comments"):
                    since_dt = datetime.fromisoformat(p["since"])
                    rows = [
                        {"user": {"login": "triwooder"}, "created_at": d, "target": {"issue": {"number": "1"}}}
                        for d in (self.old_first, self.old_second)
                        if datetime.fromisoformat(d) >= since_dt
                    ]
                    return {"total_count": str(len(rows))}, rows
                return {"total_count": "0"}, []

        synced_since = sync_repository(client=SinceFilteredClient(), repository="cann/catlass", sig_name="catlass", workers=1)
        by_s = {p["handle"]: p for p in synced_since["repositories"]["cann/catlass"]["profiles"]}
        self.assertIsNone(by_s["triwooder"]["median_response_hours"])

    def test_r4_nested_markdown_commands_malformed_api_rows_and_sqlite_replace_cleanup(self) -> None:
        from triage.gitcode_sync import write_sqlite_store

        now = datetime(2026, 12, 7, 12, 0, tzinfo=timezone.utc)
        assigned_logs = [
            {
                "id": 1,
                "action": "mr_change",
                "user": {"login": "cann-robot"},
                "created_at": "2026-12-06T08:05:00+00:00",
                "content": "Add reviewers: gong-siwei",
            }
        ]

        # 1. AC-06: List-nested code fences, multi-line inline backticks, unclosed backticks, HTML code, and bullet items
        # MUST NOT clear pending review (`open_prs_reviewing` stays 1)!
        non_command_bodies = (
            "- ```text\n  /lgtm\n  ```",
            "1. ~~~bash\n   /approve\n   ~~~",
            "Example: `command\n/lgtm\nend`",
            "Example: ``command\n/approve\nend``",
            "Broken backtick: `command\n/lgtm",
            "<code>\n/lgtm\n</code>",
            "- /lgtm",
        )
        for sample_body in non_command_bodies:
            snap = aggregate_profiles(
                repository="cann/catlass",
                now=now,
                sig_info_text=SAMPLE_SIG_YAML,
                sig_readme_text=SAMPLE_SIG_README,
                open_issues=[],
                recent_issues=[],
                issue_comments=[],
                open_prs=[{"number": 801, "state": "open", "user": {"login": "ext"}, "created_at": "2026-12-06T08:00:00+00:00"}],
                recent_prs=[],
                pr_details={
                    801: {
                        "operate_logs": assigned_logs,
                        "comments": [
                            {"id": 1, "user": {"login": "gong-siwei"}, "created_at": "2026-12-06T09:00:00+00:00", "body": sample_body}
                        ],
                        "files": [],
                    }
                },
            )
            by_h = {p["handle"]: p for p in snap["repositories"]["cann/catlass"]["profiles"]}
            self.assertEqual(by_h["gong-siwei"]["open_prs_reviewing"], 1, f"Failed on {sample_body!r}")

        # Code-fenced `/lgtm cancel` after real `/lgtm` MUST NOT undo the real approval!
        snap_real_ok = aggregate_profiles(
            repository="cann/catlass",
            now=now,
            sig_info_text=SAMPLE_SIG_YAML,
            sig_readme_text=SAMPLE_SIG_README,
            open_issues=[],
            recent_issues=[],
            issue_comments=[],
            open_prs=[{"number": 802, "state": "open", "user": {"login": "ext"}, "created_at": "2026-12-06T08:00:00+00:00"}],
            recent_prs=[],
            pr_details={
                802: {
                    "operate_logs": assigned_logs,
                    "comments": [
                        {"id": 1, "user": {"login": "gong-siwei"}, "created_at": "2026-12-06T09:00:00+00:00", "body": "/lgtm"},
                        {"id": 2, "user": {"login": "gong-siwei"}, "created_at": "2026-12-06T09:10:00+00:00", "body": "- ```\n  /lgtm cancel\n  ```"},
                    ],
                    "files": [],
                }
            },
        )
        by_ok = {p["handle"]: p for p in snap_real_ok["repositories"]["cann/catlass"]["profiles"]}
        self.assertEqual(by_ok["gong-siwei"]["open_prs_reviewing"], 0)

        # 2. AC-02: Non-object API rows (`['unexpected row', None]` or mixed `[{'id': 1}, 'bad']`) MUST raise `api_error`!
        for bad_rows in (["unexpected row", None], [{"number": 1}, "bad_string"]):
            class MalformedRowClient(GitCodeClient):
                def __init__(self, payload_rows):
                    self.request_count = 0
                    self._rows = payload_rows

                def get_file_text(self, *_args):
                    return SAMPLE_SIG_YAML

                def get_json(self, path: str, params: dict | None = None):
                    if path.endswith("/pulls"):
                        return {}, self._rows
                    return {}, []

            with self.assertRaises(TriageError) as ctx_bad:
                sync_repository(client=MalformedRowClient(bad_rows), repository="cann/catlass", sig_name="catlass", workers=1)
            self.assertEqual(ctx_bad.exception.code, "api_error")

        # 3. AC-11: `write_sqlite_store` failure during final `replace` (e.g. target is an existing directory)
        # MUST clean up the unique `.tmp` SQLite file in `finally` without leaving leftovers!
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            obstructed_dir = work / "cannot_replace.sqlite"
            obstructed_dir.mkdir()
            with self.assertRaises(OSError):
                write_sqlite_store(snap_real_ok, obstructed_dir)
            leftovers = list(work.glob("*.tmp")) + list(work.glob(".*.tmp"))
            self.assertEqual(leftovers, [])
            self.assertTrue(obstructed_dir.is_dir())

    def test_r5_raw_line_command_matching_list_continuations_and_8pr_sync_overload_guard(self) -> None:
        from datetime import timedelta
        import json
        from triage.hybrid import recommend_assignees

        now = datetime(2026, 12, 7, 12, 0, tzinfo=timezone.utc)
        assigned_logs = [
            {
                "id": 1,
                "action": "mr_change",
                "user": {"login": "cann-robot"},
                "created_at": "2026-12-06T08:05:00+00:00",
                "content": "Add reviewers: gong-siwei",
            }
        ]

        # 1. List/blockquote paragraph continuations and lines mixing `/lgtm` with inline code or HTML
        # MUST NOT be rewritten into synthetic standalone commands!
        non_standalone_samples = (
            "- Example:\n  /lgtm",
            "1. Example:\n   /approve",
            "> Quote text\n/lgtm",
            "`x`/lgtm",
            "/lgtm `example`",
            "/lgtm `unclosed",
            "/lgtm <code>example</code>",
            "/lgtm explanation",
        )
        for body in non_standalone_samples:
            snap = aggregate_profiles(
                repository="cann/catlass",
                now=now,
                sig_info_text=SAMPLE_SIG_YAML,
                sig_readme_text=SAMPLE_SIG_README,
                open_issues=[],
                recent_issues=[],
                issue_comments=[],
                open_prs=[{"number": 901, "state": "open", "user": {"login": "ext"}, "created_at": "2026-12-06T08:00:00+00:00"}],
                recent_prs=[],
                pr_details={
                    901: {
                        "operate_logs": assigned_logs,
                        "comments": [
                            {"id": 1, "user": {"login": "gong-siwei"}, "created_at": "2026-12-06T09:00:00+00:00", "body": body}
                        ],
                        "files": [],
                    }
                },
            )
            by_h = {p["handle"]: p for p in snap["repositories"]["cann/catlass"]["profiles"]}
            self.assertEqual(by_h["gong-siwei"]["open_prs_reviewing"], 1, f"Should keep pending=1 for {body!r}")

        # `/lgtm cancel `example`` MUST NOT revoke a prior genuine `/lgtm`!
        snap_fake_cancel = aggregate_profiles(
            repository="cann/catlass",
            now=now,
            sig_info_text=SAMPLE_SIG_YAML,
            sig_readme_text=SAMPLE_SIG_README,
            open_issues=[],
            recent_issues=[],
            issue_comments=[],
            open_prs=[{"number": 902, "state": "open", "user": {"login": "ext"}, "created_at": "2026-12-06T08:00:00+00:00"}],
            recent_prs=[],
            pr_details={
                902: {
                    "operate_logs": assigned_logs,
                    "comments": [
                        {"id": 1, "user": {"login": "gong-siwei"}, "created_at": "2026-12-06T09:00:00+00:00", "body": "/lgtm"},
                        {"id": 2, "user": {"login": "gong-siwei"}, "created_at": "2026-12-06T09:10:00+00:00", "body": "/lgtm cancel `example`"},
                    ],
                    "files": [],
                }
            },
        )
        by_fc = {p["handle"]: p for p in snap_fake_cancel["repositories"]["cann/catlass"]["profiles"]}
        self.assertEqual(by_fc["gong-siwei"]["open_prs_reviewing"], 0)

        # Positive controls: blank line after list/quote resets container paragraph so subsequent standalone `/lgtm` works!
        for ok_body in ("Looks good to me.\n/lgtm", "- Checked unit tests\n\n/lgtm", "> Prior note\n\n/lgtm"):
            snap_ok = aggregate_profiles(
                repository="cann/catlass",
                now=now,
                sig_info_text=SAMPLE_SIG_YAML,
                sig_readme_text=SAMPLE_SIG_README,
                open_issues=[],
                recent_issues=[],
                issue_comments=[],
                open_prs=[{"number": 903, "state": "open", "user": {"login": "ext"}, "created_at": "2026-12-06T08:00:00+00:00"}],
                recent_prs=[],
                pr_details={
                    903: {
                        "operate_logs": assigned_logs,
                        "comments": [
                            {"id": 1, "user": {"login": "gong-siwei"}, "created_at": "2026-12-06T09:00:00+00:00", "body": ok_body}
                        ],
                        "files": [],
                    }
                },
            )
            by_ok = {p["handle"]: p for p in snap_ok["repositories"]["cann/catlass"]["profiles"]}
            self.assertEqual(by_ok["gong-siwei"]["open_prs_reviewing"], 0, f"Should accept {ok_body!r}")

        # 2. Full 8-PR end-to-end `sync_repository -> JSON snapshot -> recommend_assignees` pipeline:
        # 8 open PRs with `- Example:\n  /lgtm` MUST keep `open_prs_reviewing == 8` and `alice` at Tier C / `avoided_overloaded`!
        owners_single = (
            "repositories:\n- repo:\n  - cann/catlass\n  entry_configs:\n  - path:\n    - tools\n    committers:\n    - alice\n"
        )

        class EightPrClient(GitCodeClient):
            def __init__(self, comment_body: str) -> None:
                self.request_count = 0
                self._comment_body = comment_body
                self._ref = datetime.now(timezone.utc)

            def get_file_text(self, _repo: str, path: str, *, ref: str | None = None) -> str | None:
                if path.endswith("org-info.yaml"):
                    return None
                return owners_single if path.endswith(".yaml") else None

            def get_json(self, path: str, params: dict | None = None):
                if "/branches/" in path:
                    return {}, {"commit": {"sha": "0000000000000000000000000000000000000002"}}
                if path.endswith("/pulls"):
                    return {}, [
                        {
                            "number": n,
                            "user": {"login": "writer"},
                            "state": "open",
                            "created_at": (self._ref - timedelta(days=40)).isoformat(),
                            "updated_at": (self._ref - timedelta(days=1)).isoformat(),
                        }
                        for n in range(1, 9)
                    ]
                if path.endswith("/operate_logs"):
                    return {}, [
                        {
                            "id": 1,
                            "action": "mr_change",
                            "user": {"login": "cann-robot"},
                            "created_at": (self._ref - timedelta(days=5)).isoformat(),
                            "content": "Add reviewers: alice",
                        }
                    ]
                if path.endswith("/comments") and "/pulls/" in path:
                    return {}, [
                        {
                            "id": 2,
                            "user": {"login": "alice"},
                            "created_at": (self._ref - timedelta(days=2)).isoformat(),
                            "body": self._comment_body,
                        }
                    ]
                return {}, []

        with tempfile.TemporaryDirectory() as tmp:
            for tag, c_body, exp_pending, exp_tier, exp_avoided in (
                ("list_example_not_approval", "- Example:\n  /lgtm", 8, "C", ["alice"]),
                ("genuine_standalone_lgtm", "/lgtm", 0, "A", []),
            ):
                synced = sync_repository(client=EightPrClient(c_body), repository="cann/catlass", sig_name="catlass", workers=1)
                self.assertEqual(synced["repositories"]["cann/catlass"]["profiles"][0]["open_prs_reviewing"], exp_pending, tag)
                sp = Path(tmp) / f"{tag}.json"
                sp.write_text(json.dumps(synced), encoding="utf-8")
                rec = recommend_assignees(
                    {
                        "work_item": {
                            "repository": "cann/catlass",
                            "kind": "pr",
                            "number": 99,
                            "author": "writer",
                            "changed_files": ["tools/run.py"],
                        },
                        "store_path": str(sp),
                        "llm_mode": "deterministic",
                    }
                )
                self.assertEqual(rec["recommended_list"][0]["priority_tier"], exp_tier, tag)
                self.assertEqual([x["handle"] for x in rec["avoided_overloaded"]], exp_avoided, tag)

    def test_v060_auto_sig_discovery_binds_master_sha_and_persists_sqlite_parity(self) -> None:
        from triage.hybrid import recommend_assignees

        class AutoSigClient:
            request_count = 10

            def get_branch_commit_sha(self, repo: str, branch: str = "master") -> str:
                assert repo == "cann/community" and branch == "master"
                return "37b7ca3937f4d5fb0f4ddc7a9a3f2dd9e9169399"

            def list_directory(self, repo: str, dir_path: str, *, ref: str | None = None):
                assert repo == "cann/community" and dir_path == "CANN/sigs"
                assert ref == "37b7ca3937f4d5fb0f4ddc7a9a3f2dd9e9169399"
                return [
                    {"name": "hccl", "type": "dir"},
                    {"name": "catlass", "type": "dir"},
                ]

            def get_file_text(self, repo: str, path: str, *, ref: str | None = None) -> str | None:
                assert ref == "37b7ca3937f4d5fb0f4ddc7a9a3f2dd9e9169399"
                if path == "CANN/org-info.yaml":
                    return "maintainers:\n- gitcode_id: OrgFallbackLead\nsigs:\n- hccl\n- catlass\n"
                if path == "CANN/sigs/hccl/sig-info.yaml":
                    return "name: sig-hccl\nmaintainers:\n- gitcode_id: HcclOnlyLead\nrepositories:\n- repo: cann/hccl\n  committers:\n  - gitcode_id: HcclComm\n"
                if path == "CANN/sigs/catlass/sig-info.yaml":
                    return (
                        "name: sig-catlass\n"
                        "repositories:\n"
                        "- repo:\n"
                        "  - cann/catlass\n"
                        "  committers:\n"
                        "  - gitcode_id: CatlassComm\n"
                        "  entry_configs:\n"
                        "  - path:\n"
                        "    - include/catlass/gemm\n"
                        "    committers:\n"
                        "    - gitcode_id: GemmOwner\n"
                        "  candidate_committers:\n"
                        "  - gitcode_id: GemmCand\n"
                        "    mentor: GemmOwner\n"
                        "    paths:\n"
                        "    - include/catlass/gemm/**\n"
                        "    expires_at: 2027-06-30\n"
                    )
                if path == "CANN/sigs/catlass/README.md":
                    return "## Maintainer列表\n- 张三[@CatlassLead](https://gitcode.com/CatlassLead)\n"
                return None

            def list_paginated(self, path: str, *, params: dict, max_items: int, per_page: int = 100):
                return [], 0, False

        snapshot = sync_repository(
            client=AutoSigClient(),
            repository="cann/catlass",
            sig_name=None,
            workers=2,
        )
        repo_blk = snapshot["repositories"]["cann/catlass"]
        self.assertEqual(repo_blk["roster_commit_sha"], "37b7ca3937f4d5fb0f4ddc7a9a3f2dd9e9169399")
        self.assertEqual(repo_blk["matched_sigs"], ["catlass"])
        self.assertEqual(repo_blk["scope"]["maintainers"], ["CatlassLead"])
        self.assertNotIn("HcclOnlyLead", repo_blk["scope"]["maintainers"])
        self.assertNotIn("OrgFallbackLead", repo_blk["scope"]["maintainers"])
        self.assertEqual(repo_blk["scope"]["committers"], ["CatlassComm", "GemmOwner"])
        self.assertEqual([c["gitcode_id"] for c in repo_blk["candidate_committers"]], ["GemmCand"])

        with tempfile.TemporaryDirectory() as tmp:
            jp = Path(tmp) / "catlass.json"
            sp = Path(tmp) / "catlass.sqlite"
            jp.write_text(json.dumps(snapshot, ensure_ascii=False), encoding="utf-8")
            write_sqlite_store(snapshot, sp)

            req = {
                "work_item": {
                    "repository": "cann/catlass",
                    "kind": "pr",
                    "number": 10,
                    "author": "ext_user",
                    "changed_files": ["include/catlass/gemm/kernel.hpp"],
                },
                "evaluated_at": snapshot["synced_at"],
                "llm_mode": "deterministic",
            }
            r_j = recommend_assignees({**req, "store_path": str(jp)})
            r_s = recommend_assignees({**req, "store_path": str(sp)})
            self.assertEqual(r_j["recommended_list"], r_s["recommended_list"])
            self.assertEqual(r_j["co_reviewers"], r_s["co_reviewers"])
            self.assertEqual(r_j["recommended_list"][0]["handle"], "GemmOwner")
            self.assertEqual([c["handle"] for c in r_j["co_reviewers"]], ["GemmCand"])
            self.assertEqual(r_s["trace"]["roster_commit_sha"], "37b7ca3937f4d5fb0f4ddc7a9a3f2dd9e9169399")

    def test_v061_auto_sig_skips_repo_less_yaml_html_comment_lgtm_and_sqlite_sig_roster_only(self) -> None:
        from triage.gitcode_sync import extract_review_commands, write_sqlite_store
        from triage.hybrid import recommend_assignees

        # 1. HTML comment `/lgtm` masking (`P1-09` pragmatic subset)
        self.assertEqual(extract_review_commands("<!--\n/lgtm\n-->"), [])
        self.assertEqual(extract_review_commands("<!-- /approve -->\nLooks good\n/lgtm"), [("lgtm", False)])

        # 2. P1-07: Auto-SIG scan MUST skip a `sig-info.yaml` that omits `repositories:`!
        class OrphanSigClient:
            request_count = 5

            def get_branch_commit_sha(self, repo: str, branch: str = "master") -> str:
                return "37b7ca3937f4d5fb0f4ddc7a9a3f2dd9e9169399"

            def list_directory(self, repo: str, dir_path: str, *, ref: str | None = None):
                return [
                    {"name": "orphan", "type": "dir"},
                    {"name": "catlass", "type": "dir"},
                ]

            def get_file_text(self, repo: str, path: str, *, ref: str | None = None) -> str | None:
                if path == "CANN/sigs/orphan/sig-info.yaml":
                    # No `repositories:` key! Must NOT match `cann/catlass`!
                    return "name: sig-orphan\nmaintainers:\n- gitcode_id: OrphanLead\ncommitters:\n- gitcode_id: OrphanComm\n"
                if path == "CANN/sigs/catlass/sig-info.yaml":
                    return "name: sig-catlass\nrepositories:\n- repo: cann/catlass\n  committers:\n  - gitcode_id: RealCatlassComm\n"
                return None

            def list_paginated(self, path: str, *, params: dict, max_items: int, per_page: int = 100):
                return [], 0, False

        snap = sync_repository(client=OrphanSigClient(), repository="cann/catlass", sig_name=None, workers=2)
        blk = snap["repositories"]["cann/catlass"]
        self.assertEqual(blk["matched_sigs"], ["catlass"])
        self.assertEqual(blk["scope"]["committers"], ["RealCatlassComm"])
        self.assertNotIn("OrphanLead", blk["scope"]["maintainers"])
        self.assertNotIn("OrphanComm", blk["scope"]["committers"])

        # 3. P2-11: `write_sqlite_store` on a camelCase `sig_roster`-only JSON store (no `scope` key, `strictCaseGitcodeId: false`)
        # MUST preserve parity between JSON and SQLite!
        camel_doc = {
            "synced_at": "2026-12-08T09:00:00+00:00",
            "repositories": {
                "cann/ops-nn": {
                    "sig_roster": {
                        "sourceRepo": "cann/community",
                        "rosterCommitSha": "abcdef1234567890abcdef1234567890abcdef12",
                        "strictCaseGitcodeId": False,
                        "matchedSigs": ["ops"],
                        "committers": ["Alice"],
                        "candidateCommitters": [
                            {
                                "gitcodeId": "BobCand",
                                "mentor": "alice",
                                "paths": ["src/**"],
                                "expiresAt": "2027-03-31",
                            }
                        ],
                    },
                    "profiles": [
                        {
                            "handle": "alice",
                            "role": "committer",
                            "owned_paths": ["src/**"],
                            "open_issues_assigned": 0,
                            "open_prs_reviewing": 0,
                            "recent_2d_handled": 0,
                            "recent_7d_handled": 1,
                        }
                    ],
                }
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            jp = Path(tmp) / "camel.json"
            sp = Path(tmp) / "camel.sqlite"
            jp.write_text(json.dumps(camel_doc), encoding="utf-8")
            write_sqlite_store(camel_doc, sp)
            req = {
                "work_item": {
                    "repository": "cann/ops-nn",
                    "kind": "pr",
                    "number": 5,
                    "author": "ext",
                    "changed_files": ["src/op.cc"],
                },
                "evaluated_at": "2026-12-08T10:00:00+00:00",
                "llm_mode": "deterministic",
            }
            rj = recommend_assignees({**req, "store_path": str(jp)})
            rs = recommend_assignees({**req, "store_path": str(sp)})
            self.assertEqual(rj["recommended_list"], rs["recommended_list"])
            self.assertEqual(rj["co_reviewers"], rs["co_reviewers"])
            self.assertEqual(rj["trace"]["strict_case_gitcode_id"], False)
            self.assertEqual(rs["trace"]["strict_case_gitcode_id"], False)
            self.assertEqual([r["handle"] for r in rs["recommended_list"]], ["Alice"])
            self.assertEqual([c["handle"] for c in rs["co_reviewers"]], ["BobCand"])


if __name__ == "__main__":
    unittest.main()
