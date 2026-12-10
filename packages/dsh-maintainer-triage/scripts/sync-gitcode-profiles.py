#!/usr/bin/env python3
"""Sync real maintainer profiles for one CANN repo via GitCode API v5 into a read-only SQLite store.

Token must be supplied via the GITCODE_API_TOKEN environment variable (never hardcoded).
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

from triage.gitcode_sync import GitCodeClient, sync_repository, write_sqlite_store


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True, help="Target repository, e.g. cann/catlass")
    parser.add_argument(
        "--sig",
        default="",
        help="Optional SIG directory name(s) in cann/community/CANN/sigs; omit to auto-discover all matching SIGs",
    )
    parser.add_argument("--community-repo", default="cann/community")
    parser.add_argument("--community-branch", default="master")
    parser.add_argument("--days", type=int, default=30, help="Lookback window in days (default: 30)")
    parser.add_argument("--max-open-issues", type=int, default=100)
    parser.add_argument("--max-recent-issues", type=int, default=100)
    parser.add_argument("--max-issue-comments", type=int, default=200)
    parser.add_argument("--max-open-prs", type=int, default=60)
    parser.add_argument("--max-recent-prs", type=int, default=60)
    parser.add_argument("--max-pr-details", type=int, default=60, help="Max PRs to inspect for logs/comments/files")
    parser.add_argument("--max-pr-detail-pages", type=int, default=3, help="Max pages (50/page) per PR sub-endpoint")
    parser.add_argument("--workers", type=int, default=6)
    parser.add_argument(
        "--output",
        type=Path,
        default=None,
        help="Output SQLite path (default: .runtime/<repo>-profiles.sqlite)",
    )
    parser.add_argument(
        "--json-out",
        type=Path,
        default=None,
        help="Optional JSON snapshot path for inspection",
    )
    args = parser.parse_args()

    slug = args.repo.replace("/", "_")
    out_db = (args.output or (ROOT / ".runtime" / f"{slug}-profiles.sqlite")).resolve()
    out_json = args.json_out.resolve() if args.json_out else None

    # P2-06: Reject colliding SQLite and JSON output paths before touching disk or network.
    if out_json is not None and out_json == out_db:
        raise SystemExit("错误：--output 与 --json-out 不能指向同一个文件路径。")

    for flag_name, flag_val in (
        ("--days", args.days),
        ("--max-open-issues", args.max_open_issues),
        ("--max-recent-issues", args.max_recent_issues),
        ("--max-issue-comments", args.max_issue_comments),
        ("--max-open-prs", args.max_open_prs),
        ("--max-recent-prs", args.max_recent_prs),
        ("--max-pr-details", args.max_pr_details),
        ("--max-pr-detail-pages", args.max_pr_detail_pages),
    ):
        if flag_val < 1:
            raise SystemExit(f"错误：{flag_name} 必须为 >= 1 的正整数，禁止禁采核心负荷数据源。")

    token = os.environ.get("GITCODE_API_TOKEN", "").strip()
    if not token:
        raise SystemExit("错误：请先通过环境变量 GITCODE_API_TOKEN 提供只读鉴权 Token。")

    client = GitCodeClient(token)
    snapshot = sync_repository(
        client=client,
        repository=args.repo,
        sig_name=args.sig or None,
        community_repo=args.community_repo,
        community_branch=args.community_branch,
        days=args.days,
        max_open_issues=args.max_open_issues,
        max_recent_issues=args.max_recent_issues,
        max_issue_comments=args.max_issue_comments,
        max_open_prs=args.max_open_prs,
        max_recent_prs=args.max_recent_prs,
        max_pr_details=args.max_pr_details,
        max_pr_detail_pages=args.max_pr_detail_pages,
        workers=args.workers,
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
                "stats": snapshot["stats"],
            },
            ensure_ascii=False,
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
