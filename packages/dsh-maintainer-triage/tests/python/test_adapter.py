"""Unit tests for Plan A adapters, authoritative empty/partial revocation, YAML/README scoping, fingerprints, and SQLite."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

from triage.adapter import (
    parse_owners_yaml_rich,
    parse_owners_yaml_text,
    parse_sig_readme_text,
    resolve_repo_context,
)
from triage.errors import TriageError
from triage.hybrid import recommend_assignees


def _load_init_sqlite_module():
    spec = importlib.util.spec_from_file_location("init_mock_sqlite", ROOT / "scripts" / "init-mock-sqlite.py")
    mod = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(mod)
    return mod


class TestAdapters(unittest.TestCase):
    def test_owners_sig_yaml_cold_start(self) -> None:
        fixture = json.loads((ROOT / "examples" / "05-owners-yaml-cold-start.json").read_text(encoding="utf-8"))
        res = recommend_assignees(fixture["input"])
        handles = [item["handle"] for item in res["recommended_list"]]
        self.assertEqual(set(handles), {"repo_committer_01", "repo_committer_02", "sig_lead_01"})
        self.assertNotIn("other_repo_only", handles)
        self.assertTrue(all("profile_missing" in item["data_gaps"] for item in res["recommended_list"]))
        self.assertTrue(all(item["priority_tier"] != "A" for item in res["recommended_list"]))

    def test_p1_07_and_r2_03_yaml_comments_entry_metadata_cross_platform_and_nested_former(self) -> None:
        yaml_text = """
name: catlass
repositories:
- repo:
  - cann/catlass
  committers: # ask &reviewers before modifying
  - gitcode_id: alice # primary owner
    gitee_id: alice_old_gitee
    name: Alice
  - gitcode_id: bob
  - gitee_id: gitee_only_no_atomgit_proof
  entry_configs:
  - path:
    - tools
    committers:
    - gitcode_id: tool_owner
    metadata:
    - gitcode_id: metadata_outsider
  former_committers:
  - gitcode_id: retired_in_yaml
  metadata: |
    - injection_fake_committer
    - gitcode_id: also_fake
"""
        parsed = parse_owners_yaml_rich(yaml_text, "cann/catlass", platform="atomgit")
        self.assertEqual(parsed.scope.committers, ("alice", "bob", "tool_owner"))
        self.assertNotIn("alice_old_gitee", parsed.scope.committers)
        self.assertNotIn("gitee_only_no_atomgit_proof", parsed.scope.committers)
        self.assertNotIn("metadata_outsider", parsed.scope.committers)
        self.assertNotIn("retired_in_yaml", parsed.scope.committers)
        self.assertNotIn("injection_fake_committer", parsed.scope.committers)
        self.assertNotIn("also_fake", parsed.scope.committers)

        # Top-level sibling and person-nested `former_maintainers:` must exclude historical members;
        # malformed mixed sequence/mapping indentation at the same column must be rejected cleanly.
        nested_top_yaml = """
maintainers:
  - gitcode_id: active_lead
    former_maintainers:
      - gitcode_id: nested_past_lead
former_maintainers:
  - gitcode_id: past_lead
"""
        parsed_top = parse_owners_yaml_rich(nested_top_yaml, "cann/catlass")
        self.assertEqual(parsed_top.scope.maintainers, ("active_lead",))

        malformed_indent_yaml = """
maintainers:
  - gitcode_id: active_lead
  former_maintainers:
    - gitcode_id: past_lead
"""
        with self.assertRaises(TriageError):
            parse_owners_yaml_rich(malformed_indent_yaml, "cann/catlass")

        # Real YAML anchors (outside comments/quotes) and tags/flow arrays are still strictly rejected.
        with self.assertRaises(TriageError):
            parse_owners_yaml_rich("committers: &team\n  - alice\n", "cann/catlass")
        with self.assertRaises(TriageError):
            parse_owners_yaml_rich("committers: [a, b]\n", "cann/catlass")
        with self.assertRaises(TriageError):
            parse_owners_yaml_rich("committers: !!js/function 'x'\n", "cann/catlass")

        # Both sibling `## Former Maintainers` AND nested `### Former Maintainers` under `## Maintainers` must be excluded!
        readme = """
## Maintainer列表
- 周浩[@zhouhao176](https://gitcode.com/zhouhao176)

### Former Maintainers
- 子级卸任[@nested_retired](https://gitcode.com/nested_retired)

### Active Subteam
- 在任二号[@active_second](https://gitcode.com/active_second)

## 历任 Maintainer
- 同级卸任[@sibling_retired](https://gitcode.com/sibling_retired)
"""
        maintainers, _ = parse_sig_readme_text(readme)
        self.assertEqual(maintainers, ("zhouhao176", "active_second"))
        self.assertNotIn("nested_retired", maintainers)
        self.assertNotIn("sibling_retired", maintainers)

    def test_r2_03_authoritative_empty_roster_and_single_role_revocation_never_resurrect_from_cache(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            store_path = Path(tmp) / "cache.json"
            store_path.write_text(
                json.dumps(
                    {
                        "synced_at": "2026-12-07T10:00:00+00:00",
                        "repositories": {
                            "cann/catlass": {
                                "scope": {
                                    "committers": ["writer"],
                                    "maintainers": ["writer"],
                                },
                                "profiles": [
                                    {
                                        "handle": "writer",
                                        "role": "maintainer",
                                        "roles": ["maintainer", "committer"],
                                        "modules": ["tools"],
                                        "open_issues_assigned": 0,
                                        "open_prs_reviewing": 0,
                                        "recent_2d_handled": 0,
                                        "recent_7d_handled": 1,
                                    }
                                ],
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            work_item = {
                "platform": "atomgit",
                "repository": "cann/catlass",
                "kind": "issue",
                "number": 88,
                "title": "tools issue",
                "body": "help",
                "labels": ["tools"],
            }

            # 1. Explicit empty inline_scope -> 0 candidates (NO fallback to cached profiles!)
            res_inline_empty = recommend_assignees(
                {
                    "work_item": work_item,
                    "store_path": str(store_path),
                    "scope": {"committers": [], "maintainers": []},
                    "evaluated_at": "2026-12-07T12:00:00+00:00",
                    "llm_mode": "deterministic",
                }
            )
            self.assertEqual(res_inline_empty["recommendation_status"], "no_eligible_candidate")
            self.assertEqual(res_inline_empty["recommended_list"], [])

            # 2. Explicit empty OWNERS -> 0 candidates (NO resurrection from cache!)
            res_owners_empty = recommend_assignees(
                {
                    "work_item": work_item,
                    "store_path": str(store_path),
                    "owners_text": "committers: []\nmaintainers: []\n",
                    "evaluated_at": "2026-12-07T12:00:00+00:00",
                    "llm_mode": "deterministic",
                }
            )
            self.assertEqual(res_owners_empty["recommendation_status"], "no_eligible_candidate")
            self.assertEqual(res_owners_empty["recommended_list"], [])

            # 3. Keep Committer while explicitly revoking Maintainer -> cached `roles` MUST NOT restore `maintainer`!
            res_revoke_maint = recommend_assignees(
                {
                    "work_item": work_item,
                    "store_path": str(store_path),
                    "scope": {"committers": ["writer"], "maintainers": []},
                    "evaluated_at": "2026-12-07T12:00:00+00:00",
                    "llm_mode": "deterministic",
                }
            )
            cand = res_revoke_maint["recommended_list"][0]
            self.assertEqual(cand["handle"], "writer")
            self.assertEqual(cand["role"], "committer")
            self.assertEqual(cand["roles"], ["committer"])
            self.assertNotIn("sig_maintainer", cand["scope_sources"])

    def test_p1_07_authoritative_owners_removes_revoked_members_and_preserves_dual_roles(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            store_path = Path(tmp) / "cache.json"
            store_path.write_text(
                json.dumps(
                    {
                        "synced_at": "2026-12-07T10:00:00+00:00",
                        "repositories": {
                            "cann/catlass": {
                                "scope": {
                                    "committers": ["revoked_user", "kept_committer"],
                                    "maintainers": ["zjw666888"],
                                },
                                "profiles": [
                                    {"handle": "revoked_user", "role": "committer", "open_issues_assigned": 0},
                                    {"handle": "kept_committer", "role": "committer", "open_issues_assigned": 1},
                                    {"handle": "zjw666888", "role": "maintainer", "roles": ["maintainer"], "open_issues_assigned": 1},
                                ],
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            owners_yaml = """
maintainers:
- gitcode_id: zjw666888
repositories:
- repo:
  - cann/catlass
  committers:
  - gitcode_id: kept_committer
  - gitcode_id: zjw666888
"""
            ctx = resolve_repo_context(
                repository="cann/catlass",
                store_path=str(store_path),
                owners_text=owners_yaml,
            )
            self.assertNotIn("revoked_user", ctx.scope.committers)
            res = recommend_assignees(
                {
                    "work_item": {
                        "platform": "atomgit",
                        "repository": "cann/catlass",
                        "kind": "issue",
                        "number": 12,
                        "title": "question",
                        "body": "help",
                    },
                    "store_path": str(store_path),
                    "owners_text": owners_yaml,
                    "evaluated_at": "2026-12-07T12:00:00+00:00",
                    "llm_mode": "deterministic",
                }
            )
            handles = {item["handle"]: item for item in res["recommended_list"]}
            self.assertNotIn("revoked_user", handles)
            self.assertEqual(handles["zjw666888"]["role"], "maintainer")
            self.assertEqual(set(handles["zjw666888"]["roles"]), {"maintainer", "committer"})

    def test_p2_01_inline_profile_content_and_aliases_change_snapshot_sha256(self) -> None:
        base_payload = {
            "work_item": {
                "platform": "atomgit",
                "repository": "cann/ops-nn",
                "kind": "pr",
                "number": 55,
                "title": "conv2d fix",
                "body": "fix",
                "author": "ext_dev",
                "changed_files": ["src/ops/conv/a.cc"],
            },
            "scope": {"committers": ["ada"]},
            "profiles": [
                {
                    "handle": "ada",
                    "role": "committer",
                    "modules": ["conv2d"],
                    "owned_paths": ["src/ops/conv/**"],
                    "open_issues_assigned": 0,
                    "open_prs_reviewing": 0,
                    "recent_2d_handled": 0,
                    "recent_7d_handled": 1,
                }
            ],
            "llm_mode": "deterministic",
        }
        overloaded_payload = {
            **base_payload,
            "profiles": [{**base_payload["profiles"][0], "open_prs_reviewing": 22}],
        }
        r_idle = recommend_assignees(base_payload)
        r_busy = recommend_assignees(overloaded_payload)
        self.assertEqual(r_idle["recommended_list"][0]["priority_tier"], "A")
        self.assertEqual(r_busy["recommended_list"][0]["priority_tier"], "C")
        self.assertNotEqual(r_idle["trace"]["snapshot_sha256"], r_busy["trace"]["snapshot_sha256"])

    def test_flat_owners_yaml_parsing(self) -> None:
        text = """
maintainers:
  - alice
committers:
  - bob
approvers:
  - charlie
candidate_committers:
  - gitcode_id: dave
    mentor: bob
    paths:
      - src/ops/**
    started_at: 2026-11-01
    expires_at: 2027-03-31
"""
        parsed = parse_owners_yaml_rich(text, "cann/ops-nn")
        self.assertEqual(parsed.scope.maintainers, ("alice",))
        self.assertEqual(parsed.scope.committers, ("bob", "charlie"))
        self.assertEqual(len(parsed.candidate_committers), 1)
        self.assertEqual(parsed.candidate_committers[0].gitcode_id, "dave")
        self.assertEqual(parsed.candidate_committers[0].mentor, "bob")
        self.assertEqual(parsed.candidate_committers[0].paths, ("src/ops/**",))

        # v0.6.0: Legacy flat `potential_candidates` in OWNERS/sig-info.yaml is strictly rejected!
        with self.assertRaises(TriageError) as ctx_leg:
            parse_owners_yaml_text("potential_candidates:\n  - dave\n", "cann/ops-nn")
        self.assertEqual(ctx_leg.exception.code, "input_error")

    def test_sqlite_readonly_store_matches_json_and_blocks_init_same_path(self) -> None:
        init_mod = _load_init_sqlite_module()
        fixture = json.loads((ROOT / "examples" / "01-issue-burnout-avoidance.json").read_text(encoding="utf-8"))
        json_result = recommend_assignees(fixture["input"])

        with tempfile.TemporaryDirectory() as tmp:
            # P2-06: init-mock-sqlite.py must reject colliding --input and --output paths!
            src_copy = Path(tmp) / "store.json"
            original_text = (ROOT / "data" / "mock-profile-store.json").read_text(encoding="utf-8")
            src_copy.write_text(original_text, encoding="utf-8")
            proc = subprocess.run(
                [
                    sys.executable,
                    str(ROOT / "scripts" / "init-mock-sqlite.py"),
                    "--input",
                    str(src_copy),
                    "--output",
                    str(src_copy),
                ],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertEqual(src_copy.read_text(encoding="utf-8"), original_text)

            db_path = Path(tmp) / "profiles.sqlite"
            init_mod.build_sqlite(ROOT / "data" / "mock-profile-store.json", db_path)
            sqlite_input = {**fixture["input"], "store_path": str(db_path)}
            sqlite_result = recommend_assignees(sqlite_input)

            self.assertEqual(
                [(r["handle"], r["priority_tier"], r["total_score"]) for r in json_result["recommended_list"]],
                [(r["handle"], r["priority_tier"], r["total_score"]) for r in sqlite_result["recommended_list"]],
            )
            self.assertIn("sqlite_store:profiles.sqlite", sqlite_result["trace"]["data_sources"])

            conn = sqlite3.connect(db_path)
            conn.execute("UPDATE maintainer_profiles SET open_prs_reviewing = -40 WHERE handle = 'zhang_san'")
            conn.commit()
            conn.close()
            with self.assertRaises(TriageError) as ctx:
                recommend_assignees(sqlite_input)
            self.assertEqual(ctx.exception.code, "input_error")

    def test_r3_nested_metadata_name_first_path_reassignment_profile_only_sqlite_and_tmp_sidecar(self) -> None:
        init_mod = _load_init_sqlite_module()
        # 1. R3-P1-B1: Deep `metadata.committers` and `entry.metadata.reviewers` MUST NOT invent members;
        # `name`-first person record MUST still parse `gitcode_id`!
        yaml_deep = """
name: catlass
repositories:
- repo:
  - cann/catlass
  committers:
  - name: Alice Example
    gitcode_id: alice
  metadata:
    committers:
    - gitcode_id: fake_repo_committer
  entry_configs:
  - path:
    - tools
    committers:
    - name: Tool Lead
      gitcode_id: new_tools_owner
    metadata:
      reviewers:
      - fake_entry_reviewer
"""
        parsed = parse_owners_yaml_rich(yaml_deep, "cann/catlass")
        self.assertEqual(parsed.scope.committers, ("alice", "new_tools_owner"))
        self.assertNotIn("fake_repo_committer", parsed.scope.committers)
        self.assertNotIn("fake_entry_reviewer", parsed.scope.committers)
        self.assertEqual(parsed.owned_paths_by_handle.get("new_tools_owner"), ("tools/**",))
        self.assertNotIn("fake_entry_reviewer", parsed.owned_paths_by_handle)

        with tempfile.TemporaryDirectory() as tmp:
            cov = {
                "truncated": False,
                "lookback_days": 30,
                "endpoint_errors": 0,
                "open_issues_scanned": 2,
                "recent_issues_scanned": 5,
                "issue_comments_scanned": 8,
                "open_prs_scanned": 5,
                "open_prs_in_detail_set": 5,
                "open_prs_with_details": 5,
                "open_prs_missing_details": 0,
                "recent_prs_scanned": 10,
                "pr_details_requested": 10,
                "pr_details_fetched": 10,
            }
            # 2. R3-P1-B2: Reassigning `tools` from `writer` to `new_tools_owner` replaces `writer.owned_paths`!
            store_path = Path(tmp) / "reassign.json"
            store_path.write_text(
                json.dumps(
                    {
                        "synced_at": "2026-12-07T09:00:00+00:00",
                        "coverage": cov,
                        "repositories": {
                            "probe/repo": {
                                "scope": {"committers": ["writer", "new_tools_owner"]},
                                "profiles": [
                                    {
                                        "handle": "writer",
                                        "role": "committer",
                                        "modules": ["tools"],
                                        "owned_paths": ["tools/**"],
                                        "open_issues_assigned": 0,
                                        "open_prs_reviewing": 0,
                                        "recent_2d_handled": 0,
                                        "recent_7d_handled": 0,
                                    },
                                    {
                                        "handle": "new_tools_owner",
                                        "role": "committer",
                                        "modules": [],
                                        "owned_paths": [],
                                        "open_issues_assigned": 0,
                                        "open_prs_reviewing": 1,
                                        "recent_2d_handled": 0,
                                        "recent_7d_handled": 0,
                                    },
                                ],
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            fresh_owners = """
name: sig-tools
repositories:
- repo:
  - probe/repo
  committers:
  - atomgit_id: writer
  - atomgit_id: new_tools_owner
  entry_configs:
  - path:
    - tools
    committers:
    - atomgit_id: new_tools_owner
"""
            reassigned = recommend_assignees(
                {
                    "work_item": {
                        "repository": "probe/repo",
                        "kind": "pr",
                        "number": 1,
                        "author": "external",
                        "changed_files": ["tools/a.py"],
                    },
                    "store_path": str(store_path),
                    "owners_text": fresh_owners,
                    "module_paths": {"tools": ["tools/**"]},
                    "evaluated_at": "2026-12-07T10:00:00+00:00",
                    "llm_mode": "deterministic",
                }
            )
            self.assertEqual(reassigned["recommended_list"][0]["handle"], "new_tools_owner")
            self.assertEqual(reassigned["recommended_list"][0]["priority_tier"], "A")
            self.assertEqual(reassigned["recommended_list"][1]["handle"], "writer")
            self.assertEqual(reassigned["recommended_list"][1]["priority_tier"], "C")

            # 3. R3-P2-C & R3-P2-E: Profile-only JSON (`scope` omitted) converted via input named `alias.sqlite.tmp`
            # MUST NOT delete `alias.sqlite.tmp` AND SQLite must match JSON (`writer A81.2`, NOT `no_eligible_candidate`)!
            sidecar_input = Path(tmp) / "alias.sqlite.tmp"
            target_db = Path(tmp) / "alias.sqlite"
            no_scope_payload = {
                "synced_at": "2026-12-07T09:00:00+00:00",
                "coverage": cov,
                "repositories": {
                    "probe/repo": {
                        "profiles": [
                            {
                                "handle": "writer",
                                "role": "committer",
                                "modules": ["tools"],
                                "owned_paths": ["tools/**"],
                                "open_issues_assigned": 0,
                                "open_prs_reviewing": 0,
                                "recent_2d_handled": 0,
                                "recent_7d_handled": 0,
                            }
                        ]
                    }
                },
            }
            no_scope_json = Path(tmp) / "no_scope.json"
            no_scope_json.write_text(json.dumps(no_scope_payload), encoding="utf-8")
            sidecar_input.write_text(json.dumps(no_scope_payload), encoding="utf-8")
            init_mod.build_sqlite(sidecar_input, target_db)
            self.assertTrue(sidecar_input.exists(), "Input file named alias.sqlite.tmp must not be unlinked!")
            self.assertTrue(target_db.exists())

            pr_req = {
                "work_item": {
                    "repository": "probe/repo",
                    "kind": "pr",
                    "number": 1,
                    "author": "external",
                    "changed_files": ["tools/a.py"],
                },
                "evaluated_at": "2026-12-07T10:00:00+00:00",
                "llm_mode": "deterministic",
            }
            r_json = recommend_assignees({**pr_req, "store_path": str(no_scope_json)})
            r_sql = recommend_assignees({**pr_req, "store_path": str(target_db)})
            self.assertEqual(r_json["recommended_list"][0]["handle"], "writer")
            self.assertEqual(r_sql["recommended_list"][0]["handle"], "writer")
            self.assertEqual(r_json["recommended_list"][0]["priority_tier"], "A")
            self.assertEqual(r_sql["recommended_list"][0]["priority_tier"], "A")

    def test_r4_block_yaml_ast_metadata_isolation_person_shapes_and_mixed_inline_merge(self) -> None:
        # 1. AC-04: Valid zero-indent sequence under `metadata:` at repo level and `entry_configs` level
        # MUST NEVER leak `outsider` into `scope` or `docs/**` into `alice`'s `owned_paths`!
        repo_metadata_yaml = """
repositories:
- repo: cann/catlass
  metadata:
  - repo: cann/catlass
    committers:
    - outsider
  committers:
  - alice
"""
        p_repo_meta = parse_owners_yaml_rich(repo_metadata_yaml, "cann/catlass")
        self.assertEqual(p_repo_meta.scope.committers, ("alice",))
        self.assertNotIn("outsider", p_repo_meta.scope.committers)

        entry_metadata_yaml = """
repositories:
- repo: cann/catlass
  entry_configs:
  - path:
    - tools
    metadata:
    - path:
      - docs
      reviewers:
      - outsider
    committers:
    - alice
"""
        p_entry_meta = parse_owners_yaml_rich(entry_metadata_yaml, "cann/catlass")
        self.assertEqual(p_entry_meta.scope.committers, ("alice",))
        self.assertEqual(p_entry_meta.owned_paths_by_handle, {"alice": ("tools/**",)})

        # Person item with nested `contact:` sub-dict first or empty `name:` first MUST still pick `gitcode_id`!
        person_shapes_yaml = """
committers:
- contact:
    email: person@example.invalid
    gitcode_id: fake_nested_inside_contact
  gitcode_id: alice
- name:
  gitcode_id: bob
"""
        p_shapes = parse_owners_yaml_rich(person_shapes_yaml, "cann/catlass")
        self.assertEqual(p_shapes.scope.committers, ("alice", "bob"))

        # 2. AC-05: Mixed `store_path + owners_text + inline profiles` priority!
        # Reassigning `tools` from `owner` -> `current`:
        # - passing stale `profiles=[owner]` inline MUST NOT resurrect `owner.owned_paths`!
        # - passing live workload `profiles=[{handle: current, ...}]` without static fields MUST NOT erase `current.owned_paths`!
        full_cov = {
            "truncated": False,
            "lookback_days": 30,
            "endpoint_errors": 0,
            "open_issues_scanned": 3,
            "recent_issues_scanned": 10,
            "issue_comments_scanned": 15,
            "open_prs_scanned": 10,
            "open_prs_in_detail_set": 10,
            "open_prs_with_details": 10,
            "open_prs_missing_details": 0,
            "recent_prs_scanned": 20,
            "pr_details_requested": 20,
            "pr_details_fetched": 20,
        }
        old_owner_prof = {
            "handle": "owner",
            "role": "committer",
            "modules": ["tools"],
            "owned_paths": ["tools/**"],
            "open_issues_assigned": 0,
            "open_prs_reviewing": 0,
            "recent_2d_handled": 0,
            "recent_7d_handled": 0,
            "module_experience": {"tools": {"handled_count": 5, "last_active_days_ago": 4}},
        }
        current_prof = {
            "handle": "current",
            "role": "committer",
            "modules": [],
            "owned_paths": [],
            "open_issues_assigned": 0,
            "open_prs_reviewing": 1,
            "recent_2d_handled": 0,
            "recent_7d_handled": 0,
        }
        new_owners_yaml = """
name: sig-tools
repositories:
- repo:
  - probe/repo
  committers:
  - atomgit_id: owner
  - atomgit_id: current
  entry_configs:
  - path:
    - tools
    committers:
    - atomgit_id: current
"""
        base_req = {
            "work_item": {
                "repository": "probe/repo",
                "kind": "pr",
                "number": 1,
                "author": "external",
                "changed_files": ["tools/a.py"],
            },
            "evaluated_at": "2026-12-07T10:00:00+00:00",
            "llm_mode": "deterministic",
        }
        with tempfile.TemporaryDirectory() as tmp:
            sp = Path(tmp) / "store.json"
            sp.write_text(
                json.dumps(
                    {
                        "synced_at": "2026-12-07T09:00:00+00:00",
                        "coverage": full_cov,
                        "repositories": {
                            "probe/repo": {
                                "scope": {"committers": ["owner", "current"]},
                                "profiles": [old_owner_prof, current_prof],
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )

            r_ctrl = recommend_assignees({**base_req, "store_path": str(sp), "owners_text": new_owners_yaml})
            r_stale_inline = recommend_assignees(
                {**base_req, "store_path": str(sp), "owners_text": new_owners_yaml, "profiles": [old_owner_prof]}
            )
            r_live_dynamic = recommend_assignees(
                {
                    **base_req,
                    "store_path": str(sp),
                    "owners_text": new_owners_yaml,
                    "profiles": [
                        {
                            "handle": "current",
                            "role": "committer",
                            "open_issues_assigned": 0,
                            "open_prs_reviewing": 1,
                            "recent_2d_handled": 0,
                            "recent_7d_handled": 0,
                        }
                    ],
                }
            )
            for tag, res in (("control", r_ctrl), ("stale_inline_owner", r_stale_inline), ("live_dynamic_current", r_live_dynamic)):
                self.assertEqual(res["recommended_list"][0]["handle"], "current", tag)
                self.assertEqual(res["recommended_list"][0]["priority_tier"], "A", tag)
                self.assertEqual(res["recommended_list"][0]["matched_paths"], ["tools/a.py"], tag)
                by_h = {x["handle"]: x for x in res["recommended_list"]}
                self.assertEqual(by_h["owner"]["matched_paths"], [], tag)
                # Historical module_experience on `owner` is preserved while static path ownership is gone!
                self.assertIn("tools", by_h["owner"]["matched_modules"], tag)

            # 3. v0.5.1 P1-2: Equivalent handle spellings (`current`, `@current`, `@ current`) in partial inline patch
            # MUST ALL preserve omitted `availability="paused"` and exclude `current`!
            paused_store = Path(tmp) / "paused_store.json"
            paused_store.write_text(
                json.dumps(
                    {
                        "synced_at": "2026-12-07T09:00:00+00:00",
                        "coverage": full_cov,
                        "repositories": {
                            "probe/repo": {
                                "scope": {"committers": ["owner", "current"]},
                                "profiles": [
                                    old_owner_prof,
                                    {**current_prof, "availability": "paused"},
                                ],
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            for raw_handle in ("current", "@current", "  @ current  "):
                r_paused = recommend_assignees(
                    {
                        **base_req,
                        "store_path": str(paused_store),
                        "owners_text": new_owners_yaml,
                        "profiles": [{"handle": raw_handle, "open_prs_reviewing": 2}],
                    }
                )
                self.assertEqual([x["handle"] for x in r_paused["excluded"]], ["current"], raw_handle)
                self.assertEqual(r_paused["excluded"][0]["code"], "maintainer_unavailable", raw_handle)
                self.assertNotIn("current", [x["handle"] for x in r_paused["recommended_list"]], raw_handle)

    def test_v060_sig_roster_local_owners_merge_url_rejection_and_sha_binding(self) -> None:
        # 1. External URL in sig_roster.source_repo MUST be rejected (SA-COMP-04 / whitelist slug rule)
        with self.assertRaises(TriageError) as ctx_url:
            recommend_assignees(
                {
                    "work_item": {"repository": "cann/ops-nn", "kind": "issue", "number": 1, "title": "t", "body": "b"},
                    "sig_roster": {
                        "sourceRepo": "https://evil.example/cann/community",
                        "rosterCommitSha": "abcdef1234567890",
                        "maintainers": ["lead"],
                    },
                    "llm_mode": "deterministic",
                }
            )
        self.assertEqual(ctx_url.exception.code, "input_error")

        # 2. CamelCase `ResolvedRepoSigRoster` + local in-repo `OWNERS` merge precedence (`merge.ts` rule)
        sig_roster_a = {
            "sourceRepo": "cann/community",
            "sourceBranch": "master",
            "rosterCommitSha": "1111111111111111111111111111111111111111",
            "strictCaseGitcodeId": True,
            "matchedSigs": ["sig-ops"],
            "maintainers": ["SigMaintainer"],
            "committers": ["SigRootCommitter", "DirTransformerOwner"],
            "contributors": ["TrustedContribL2"],
            "candidateCommitters": [
                {
                    "gitcodeId": "Alice_Cand",
                    "mentor": "DirTransformerOwner",
                    "paths": ["ops/transformer/**"],
                    "startedAt": "2026-11-01",
                    "expiresAt": "2027-03-31",
                    "source": "sig_roster",
                }
            ],
            "pathOwners": {
                "": ["SigRootCommitter"],
                "ops/transformer": ["DirTransformerOwner"],
            },
        }
        local_root_owners = """
committers:
  - LocalRootCommitter
"""
        pr_item = {
            "platform": "atomgit",
            "repository": "cann/ops-transformer",
            "kind": "pr",
            "number": 88,
            "title": "feat: optimize flash attention",
            "body": "optimize",
            "author": "ext_author",
            "changed_files": ["ops/transformer/fa_kernel.cc"],
        }
        profiles = [
            {
                "handle": "LocalRootCommitter",
                "role": "committer",
                "open_issues_assigned": 0,
                "open_prs_reviewing": 0,
                "recent_2d_handled": 0,
                "recent_7d_handled": 1,
            },
            {
                "handle": "DirTransformerOwner",
                "role": "committer",
                "open_issues_assigned": 1,
                "open_prs_reviewing": 1,
                "recent_2d_handled": 1,
                "recent_7d_handled": 3,
            },
            {
                "handle": "SigMaintainer",
                "role": "maintainer",
                "open_issues_assigned": 0,
                "open_prs_reviewing": 0,
                "recent_2d_handled": 0,
                "recent_7d_handled": 1,
            },
        ]
        res_merged = recommend_assignees(
            {
                "work_item": pr_item,
                "sig_roster": sig_roster_a,
                "owners_text": local_root_owners,
                "profiles": profiles,
                "evaluated_at": "2026-12-08T10:00:00+00:00",
                "llm_mode": "deterministic",
            }
        )
        rec_handles = [r["handle"] for r in res_merged["recommended_list"]]
        # Root SigRootCommitter was overridden by LocalRootCommitter, while un-overridden `ops/transformer`
        # DirTransformerOwner AND undeclared SigMaintainer were preserved from sig_roster!
        self.assertIn("DirTransformerOwner", rec_handles)
        self.assertIn("LocalRootCommitter", rec_handles)
        self.assertIn("SigMaintainer", rec_handles)
        self.assertNotIn("SigRootCommitter", rec_handles)
        # TrustedContribL2 (contributors) MUST NOT enter formal assignable pool!
        self.assertNotIn("TrustedContribL2", rec_handles)
        # DirTransformerOwner owns `ops/transformer/**` AND is mentor of Alice_Cand -> #1!
        self.assertEqual(res_merged["recommended_list"][0]["handle"], "DirTransformerOwner")
        self.assertIn("mentor_co_review_paired", res_merged["recommended_list"][0]["flags"])
        self.assertEqual([c["handle"] for c in res_merged["co_reviewers"]], ["Alice_Cand"])
        self.assertTrue(res_merged["co_reviewers"][0]["non_binding"])
        self.assertEqual(res_merged["trace"]["roster_commit_sha"], "1111111111111111111111111111111111111111")

        # Changing rosterCommitSha MUST change snapshot_sha256!
        sig_roster_b = {**sig_roster_a, "rosterCommitSha": "2222222222222222222222222222222222222222"}
        res_b = recommend_assignees(
            {
                "work_item": pr_item,
                "sig_roster": sig_roster_b,
                "owners_text": local_root_owners,
                "profiles": profiles,
                "evaluated_at": "2026-12-08T10:00:00+00:00",
                "llm_mode": "deterministic",
            }
        )
        self.assertNotEqual(res_merged["trace"]["snapshot_sha256"], res_b["trace"]["snapshot_sha256"])

    def test_v061_sig_info_full_role_replacement_no_whole_repo_cand_fallback_and_input_guards(self) -> None:
        # 1. P1-03: sig-info.yaml repositories[*].candidate_committers without paths (and no repo paths) MUST fail
        bad_cand_sig_yaml = """
repositories:
  - repo: cann/ops-nn
    committers:
      - MentorA
    candidate_committers:
      - gitcode_id: NewCand
        mentor: MentorA
        expires_at: 2027-03-31
"""
        with self.assertRaises(TriageError) as ctx_no_paths:
            recommend_assignees(
                {
                    "work_item": {
                        "repository": "cann/ops-nn",
                        "kind": "pr",
                        "number": 1,
                        "author": "ext",
                        "changed_files": ["docs/readme.md"],
                    },
                    "owners_text": bad_cand_sig_yaml,
                    "llm_mode": "deterministic",
                }
            )
        self.assertEqual(ctx_no_paths.exception.code, "input_error")

        # 2. P1-05: Flat OWNERS (without `repositories:`) containing top-level `entry_configs` MUST fail explicitly
        with self.assertRaises(TriageError) as ctx_flat_entry:
            recommend_assignees(
                {
                    "work_item": {"repository": "cann/ops-nn", "kind": "issue", "number": 2, "title": "t", "body": "b"},
                    "owners_text": "committers:\n  - root_dev\nentry_configs:\n  - path: ops\n    committers:\n      - sub_dev\n",
                    "llm_mode": "deterministic",
                }
            )
        self.assertEqual(ctx_flat_entry.exception.code, "input_error")

        # 3. P2-01 & P2-07: Non-hex rosterCommitSha, dot-segment sourceRepo, and >128-char handles MUST fail
        for bad_roster in (
            {"sourceRepo": "cann/community", "rosterCommitSha": "master", "maintainers": ["lead"]},
            {"sourceRepo": "./community", "rosterCommitSha": "abcdef1234567", "maintainers": ["lead"]},
            {"sourceRepo": "cann..x/community", "rosterCommitSha": "abcdef1234567", "maintainers": ["lead"]},
            {"sourceRepo": "cann/community", "rosterCommitSha": "abcdef1234567", "maintainers": ["a" * 129]},
        ):
            with self.assertRaises(TriageError) as ctx_bad_sr:
                recommend_assignees(
                    {
                        "work_item": {"repository": "cann/ops-nn", "kind": "issue", "number": 3, "title": "t", "body": "b"},
                        "sig_roster": bad_roster,
                        "llm_mode": "deterministic",
                    }
                )
            self.assertEqual(ctx_bad_sr.exception.code, "input_error")

        # 4. P1-04: Complete `repositories:` sig-info.yaml without top-level `maintainers:` MUST clear cached OldLead
        # AND clear stale `roster_commit_sha` / `matched_sigs` from BOTH `trace` and `data_freshness`!
        with tempfile.TemporaryDirectory() as tmp:
            sp = Path(tmp) / "cached.json"
            sp.write_text(
                json.dumps(
                    {
                        "synced_at": "2026-12-08T09:00:00+00:00",
                        "coverage": {
                            "truncated": False,
                            "lookback_days": 30,
                            "endpoint_errors": 0,
                            "roster_commit_sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                            "matched_sigs": ["old-sig"],
                            "open_issues_scanned": 1,
                            "recent_issues_scanned": 1,
                            "issue_comments_scanned": 1,
                            "open_prs_scanned": 1,
                            "open_prs_in_detail_set": 1,
                            "open_prs_with_details": 1,
                            "open_prs_missing_details": 0,
                            "recent_prs_scanned": 1,
                            "pr_details_requested": 1,
                            "pr_details_fetched": 1,
                        },
                        "repositories": {
                            "cann/ops-nn": {
                                "roster_commit_sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                                "matched_sigs": ["old-sig"],
                                "scope": {"maintainers": ["OldLead"], "committers": ["OldComm"]},
                                "profiles": [
                                    {
                                        "handle": "OldLead",
                                        "role": "maintainer",
                                        "open_issues_assigned": 0,
                                        "open_prs_reviewing": 0,
                                        "recent_2d_handled": 0,
                                        "recent_7d_handled": 1,
                                    },
                                    {
                                        "handle": "NewComm",
                                        "role": "committer",
                                        "open_issues_assigned": 0,
                                        "open_prs_reviewing": 0,
                                        "recent_2d_handled": 0,
                                        "recent_7d_handled": 1,
                                    },
                                ],
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            replacement_sig_yaml = """
repositories:
  - repo: cann/ops-nn
    committers:
      - NewComm
"""
            res_rep = recommend_assignees(
                {
                    "work_item": {
                        "repository": "cann/ops-nn",
                        "kind": "pr",
                        "number": 9,
                        "author": "ext",
                        "changed_files": ["src/a.cc"],
                    },
                    "store_path": str(sp),
                    "owners_text": replacement_sig_yaml,
                    "evaluated_at": "2026-12-08T10:00:00+00:00",
                    "llm_mode": "deterministic",
                }
            )
            self.assertEqual([r["handle"] for r in res_rep["recommended_list"]], ["NewComm"])
            self.assertIsNone(res_rep["trace"]["roster_commit_sha"])
            self.assertIsNone(res_rep["data_freshness"]["roster_commit_sha"])
            self.assertEqual(res_rep["trace"]["matched_sigs"], [])
            self.assertEqual(res_rep["data_freshness"]["matched_sigs"], [])

        # 5. P2-02: Local flat `OWNERS` with explicit `candidate_committers: []` clears `sig_roster` candidates
        res_cleared_cands = recommend_assignees(
            {
                "work_item": {
                    "repository": "cann/ops-transformer",
                    "kind": "pr",
                    "number": 89,
                    "author": "ext",
                    "changed_files": ["ops/transformer/fa_kernel.cc"],
                },
                "sig_roster": {
                    "sourceRepo": "cann/community",
                    "rosterCommitSha": "1111111111111111111111111111111111111111",
                    "committers": ["DirOwner"],
                    "candidateCommitters": [
                        {
                            "gitcodeId": "Alice_Cand",
                            "mentor": "DirOwner",
                            "paths": ["ops/transformer/**"],
                            "expiresAt": "2027-03-31",
                        }
                    ],
                    "pathOwners": {"ops/transformer": ["DirOwner"]},
                },
                "owners_text": "candidate_committers: []\n",
                "evaluated_at": "2026-12-08T10:00:00+00:00",
                "llm_mode": "deterministic",
            }
        )
        self.assertEqual(res_cleared_cands["co_reviewers"], [])


if __name__ == "__main__":
    unittest.main()
