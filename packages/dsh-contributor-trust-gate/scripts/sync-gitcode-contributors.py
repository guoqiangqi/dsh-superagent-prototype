#!/usr/bin/env python3
"""Sync real contributor trust & anti-abuse profiles for one CANN repo via GitCode API v5 into SQLite/JSON.

Token must be supplied via GITCODE_API_TOKEN (never hardcoded or written to disk).
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / "python"))

from trust_gate.gitcode_sync import GitCodeClient, sync_contributors_for_repo, write_sqlite_store


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, help="Target repository, e.g. cann/ops-nn")
    parser.add_argument("--sig", required=True, help="SIG directory name in cann/community/CANN/sigs, e.g. ops-nn")
    parser.add_argument(
        "--handles",
        required=True,
        help="Comma-separated contributor handles to profile, e.g. KaranocaVe,shiguangke,wangpengbo26",
    )
    parser.add_argument("--community-repo", default="cann/community")
    parser.add_argument("--lookback-days", type=int, default=365)
    parser.add_argument("--max-prs-per-user", type=int, default=200)
    parser.add_argument("--max-issues-per-user", type=int, default=200)
    parser.add_argument("--max-pr-details", type=int, default=30)
    parser.add_argument("--max-issue-details", type=int, default=30)
    parser.add_argument("--output", type=Path, default=None, help="Output SQLite path")
    parser.add_argument("--json-out", type=Path, default=None, help="Optional JSON snapshot path")
    args = parser.parse_args()

    for flag_name, flag_val in (
        ("--lookback-days", args.lookback_days),
        ("--max-prs-per-user", args.max_prs_per_user),
        ("--max-issues-per-user", args.max_issues_per_user),
        ("--max-pr-details", args.max_pr_details),
        ("--max-issue-details", args.max_issue_details),
    ):
        if flag_val < 1:
            raise SystemExit(f"错误：{flag_name} 必须为 >= 1 的正整数，禁止传入 0 或负数上限。")

    handles = [h.strip() for h in args.handles.split(",") if h.strip()]
    if not handles:
        raise SystemExit("错误：--handles 至少需指定一个贡献者账号。")

    slug = args.repo.replace("/", "_")
    out_db = (args.output or (ROOT / ".runtime" / f"{slug}-contributor-profiles.sqlite")).resolve()
    out_json = args.json_out.resolve() if args.json_out else None
    if out_json is not None and out_json == out_db:
        raise SystemExit("错误：--output 与 --json-out 不能指向同一个文件。")

    token = os.environ.get("GITCODE_API_TOKEN", "").strip()
    if not token:
        raise SystemExit("错误：请先通过环境变量 GITCODE_API_TOKEN 提供只读鉴权 Token。")

    client = GitCodeClient(token)
    snapshot = sync_contributors_for_repo(
        client=client,
        repository=args.repo,
        sig_name=args.sig,
        handles=handles,
        community_repo=args.community_repo,
        lookback_days=args.lookback_days,
        max_prs_per_user=args.max_prs_per_user,
        max_issues_per_user=args.max_issues_per_user,
        max_pr_details_per_user=args.max_pr_details,
        max_issue_details_per_user=args.max_issue_details,
    )
    write_sqlite_store(snapshot, out_db)
    if out_json is not None:
        out_json.parent.mkdir(parents=True, exist_ok=True)
        out_json.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print(
        json.dumps(
            {
                "sqlite_store": str(out_db),
                **({"json_snapshot": str(out_json)} if out_json is not None else {}),
                "contributors_synced": snapshot["coverage"]["contributors_synced"],
                "api_requests": snapshot["coverage"]["api_requests"],
            },
            ensure_ascii=False,
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
