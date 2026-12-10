"""Read-only GitCode (AtomGit) API v5 collector and maintainer profile aggregator.

Fixes P1-01, P1-05, P1-06, P2-04, and P2-06:
- Per-endpoint fault tolerance: failure on `files` does not discard `operate_logs` or `comments`.
- Explicit coverage, truncation, endpoint error count, and `synced_at` watermark in JSON & SQLite.
- Per-event broadcast vs targeted reviewer parsing sorted by UTC timestamp (case-insensitive).
- Separates pending review load (`open_prs_reviewing`) from open PR interaction proxy
  (`open_prs_engaged`), filters non-review log noise (`title`, `description`, etc.), and clears
  pending review after post-commit `/lgtm` or `/approve`.
- Prevents self-replied Issues from qualifying `historical_related` while restoring external code
  authors' module experience from merged PRs.
- Constant `per_page` pagination, strict time windows, and same-origin HTTPS redirect guard.
"""

from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import sqlite3
from statistics import median
import tempfile
import time
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlparse
import urllib.request

from .adapter import (
    ParsedOwners,
    parse_org_info_yaml,
    parse_owners_yaml_rich,
    parse_sig_readme_text,
)
from .errors import TriageError
from .models import (
    COMMIT_SHA_RE,
    CandidateCommitter,
    HANDLE_RE,
    SigRosterSpec,
    handle_key,
    normalize_handle,
    normalize_repo_relpath,
)
from .scoring import path_matches

API_BASE = "https://api.gitcode.com/api/v5"
API_HOST = "api.gitcode.com"
API_PORT = 443
DEFAULT_BOTS = frozenset(
    {
        "cann-robot",
        "atomgit-bot",
        "gitcode-bot",
        "ci-bot",
        "openeuler-ci-bot",
        "mindspore-ci-bot",
        "ascend-bot",
    }
)
# P1-05: Positive allowlist of genuine review/closure actions (prevents `add_reviewer`, `assign`,
# `label`, or empty-action `changed title` logs from inflating review handling or module experience).
GENUINE_REVIEW_PR_LOG_ACTIONS = frozenset(
    {
        "reviewed",
        "review",
        "approved",
        "approve",
        "lgtm",
        "merged",
        "merge",
        "closed",
        "close",
        "comment",
        "resolved",
    }
)
ADMIN_LOG_CONTENT_RE = re.compile(
    r"^\s*(?:changed\s+(?:title|description|branch|milestone|labels?|assignees?)"
    r"|(?:add|remove)\s+(?:reviewers?|approvers?|testers?|assignees?|labels?)\s*:)",
    re.I,
)
NON_ASSIGNMENT_LOG_ACTIONS = frozenset(
    {
        "title",
        "description",
        "commit",
        "branch",
        "milestone",
        "add_mr_issue_link",
        "delete_mr_issue_link",
        "issue_link",
        "draft",
        "wip",
        "comment",
        "add_label",
        "remove_label",
        "label",
    }
)
ASSIGN_CLAUSE_RE = re.compile(
    r"(?:^|[;\n])[ \t]*(Add|Remove)\s+(reviewers?|approvers?|testers?)\s*:\s*([A-Za-z0-9_.\-@,\s]+?)[ \t]*(?=$|[;\n])",
    re.I,
)
REVIEW_CMD_LINE_RE = re.compile(r"^ {0,3}/(lgtm|approve)(?:[ \t]+(cancel))?[ \t]*$", re.I)
LIST_ITEM_LINE_RE = re.compile(r"^[ \t]*(?:[-*+]|\d+[.)])(?:[ \t]+|$)")
CONTAINER_PREFIX_RE = re.compile(r"^(?:[ \t]*(?:>[ \t]*|(?:[-*+]|\d+[.)])[ \t]+))+")
QUOTE_PREFIX_RE = re.compile(r"^(?:[ \t]*>[ \t]*)+")
FENCE_OPEN_RE = re.compile(r"^[ \t]*(`{3,}|~{3,})(.*)$")
MULTILINE_INLINE_CODE_RE = re.compile(r"(`+)([\s\S]*?)\1")
HTML_CODE_BLOCK_RE = re.compile(r"<(pre|code)\b[^>]*>[\s\S]*?</\1>", re.I)
HTML_COMMENT_RE = re.compile(r"<!--[\s\S]*?-->")

SCHEMA_SQL = """
CREATE TABLE repositories (
    repository TEXT PRIMARY KEY,
    known_modules_json TEXT NOT NULL,
    module_aliases_json TEXT NOT NULL,
    module_paths_json TEXT NOT NULL,
    policy_defaults_json TEXT NOT NULL,
    scope_authoritative INTEGER NOT NULL DEFAULT 1,
    sig_roster_json TEXT,
    candidate_committers_json TEXT,
    strict_case_gitcode_id INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE repo_scope (
    repository TEXT NOT NULL,
    handle TEXT NOT NULL,
    role TEXT NOT NULL,
    PRIMARY KEY (repository, handle, role)
);

CREATE TABLE maintainer_profiles (
    repository TEXT NOT NULL,
    handle TEXT NOT NULL,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL,
    roles_json TEXT NOT NULL,
    modules_json TEXT NOT NULL,
    owned_paths_json TEXT NOT NULL,
    recent_touched_paths_json TEXT NOT NULL,
    open_issues_assigned INTEGER,
    open_prs_reviewing INTEGER,
    open_prs_engaged INTEGER,
    recent_2d_handled INTEGER,
    recent_7d_handled INTEGER,
    recent_30d_handled INTEGER,
    median_response_hours REAL,
    availability TEXT NOT NULL,
    max_active_wip REAL,
    tags_json TEXT NOT NULL,
    PRIMARY KEY (repository, handle)
);

CREATE TABLE maintainer_module_experience (
    repository TEXT NOT NULL,
    handle TEXT NOT NULL,
    module TEXT NOT NULL,
    handled_count INTEGER NOT NULL,
    last_active_days_ago INTEGER,
    PRIMARY KEY (repository, handle, module)
);

CREATE TABLE sync_metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""


def is_bot_handle(handle: str | None, bots: frozenset[str] = DEFAULT_BOTS) -> bool:
    if not handle:
        return True
    low = handle.strip().lower()
    if not low or low in bots:
        return True
    return low.endswith("-bot") or low.endswith("-robot") or low.endswith("[bot]")


def parse_iso_dt(value: str | None) -> datetime | None:
    if not value or not isinstance(value, str):
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def extract_review_commands(body: str) -> list[tuple[str, bool]]:
    """Return `(cmd_name, is_cancel)` pairs ONLY from unmodified standalone top-level `/lgtm` & `/approve` lines.

    Guarantees (v0.5.1):
    - Never mutates/deletes inline code or HTML on a line before matching, so `/lgtm `example`` or
      `/lgtm <code>example</code>` can NEVER be rewritten into a synthetic standalone command.
    - Tracks fenced code blocks (including inside list/quote containers), multi-line inline backticks,
      unclosed backticks, HTML `<pre>/<code>` spans, 4-space/tab indented code, and list/blockquote
      paragraph continuations (`- Example:\\n  /lgtm` or `> Quote\\n/lgtm` without a blank line).
    """
    raw_lines_with_ends = body.splitlines(keepends=True)
    if not raw_lines_with_ends:
        return []

    # Pass 1: Identify line-level fenced blocks and container/continuation lines while building a length-preserving
    # shadow buffer (fenced/quoted/indented lines masked with spaces) to locate multi-line backtick & HTML code spans.
    line_records: list[tuple[str, int, bool]] = []  # (raw_line_no_eol, start_offset, eligible_top_level)
    shadow_chunks: list[str] = []
    offset = 0
    fence_char: str | None = None
    fence_len = 0
    in_container_paragraph = False

    for chunk in raw_lines_with_ends:
        raw_line = chunk.rstrip("\r\n")
        eol = chunk[len(raw_line) :]
        start_off = offset
        offset += len(chunk)

        if fence_char is not None:
            unquoted = QUOTE_PREFIX_RE.sub("", raw_line)
            after_container = CONTAINER_PREFIX_RE.sub("", raw_line)
            for candidate in (unquoted.strip(), after_container.strip()):
                if len(candidate) >= fence_len and all(ch == fence_char for ch in candidate):
                    fence_char = None
                    fence_len = 0
                    break
            line_records.append((raw_line, start_off, False))
            shadow_chunks.append((" " * len(raw_line)) + eol)
            continue

        after_containers = CONTAINER_PREFIX_RE.sub("", raw_line)
        m_fence = FENCE_OPEN_RE.match(after_containers)
        if m_fence:
            marker, rest = m_fence.group(1), m_fence.group(2)
            if not (marker[0] == "`" and "`" in rest):
                fence_char = marker[0]
                fence_len = len(marker)
                line_records.append((raw_line, start_off, False))
                shadow_chunks.append((" " * len(raw_line)) + eol)
                continue

        if not raw_line.strip():
            in_container_paragraph = False
            line_records.append((raw_line, start_off, False))
            shadow_chunks.append(chunk)
            continue

        if raw_line.lstrip().startswith(">") or LIST_ITEM_LINE_RE.match(raw_line):
            in_container_paragraph = True
            line_records.append((raw_line, start_off, False))
            if raw_line.lstrip().startswith(">"):
                shadow_chunks.append((" " * len(raw_line)) + eol)
            else:
                shadow_chunks.append(chunk)
            continue

        if raw_line.startswith(("    ", "\t")):
            line_records.append((raw_line, start_off, False))
            shadow_chunks.append((" " * len(raw_line)) + eol)
            continue

        eligible = not in_container_paragraph
        line_records.append((raw_line, start_off, eligible))
        shadow_chunks.append(chunk)

    shadow_text = "".join(shadow_chunks)
    protected_spans: list[tuple[int, int]] = []
    for m_html in HTML_CODE_BLOCK_RE.finditer(shadow_text):
        protected_spans.append((m_html.start(), m_html.end()))
    for m_cmt in HTML_COMMENT_RE.finditer(shadow_text):
        protected_spans.append((m_cmt.start(), m_cmt.end()))

    # Mask HTML code spans before scanning paired & unclosed backticks so `<code>` backticks don't mispair.
    html_masked = list(shadow_text)
    for s_idx, e_idx in protected_spans:
        for pos in range(s_idx, e_idx):
            if html_masked[pos] not in ("\r", "\n"):
                html_masked[pos] = " "
    backtick_scan_text = "".join(html_masked)

    consumed_until = 0
    for m_bt in MULTILINE_INLINE_CODE_RE.finditer(backtick_scan_text):
        protected_spans.append((m_bt.start(), m_bt.end()))
        consumed_until = m_bt.end()

    # Check if any unclosed backtick remains outside paired backtick spans.
    bt_masked = list(backtick_scan_text)
    for s_idx, e_idx in protected_spans:
        for pos in range(s_idx, e_idx):
            if bt_masked[pos] == "`":
                bt_masked[pos] = " "
    rem_text = "".join(bt_masked)
    if "`" in rem_text:
        protected_spans.append((rem_text.index("`"), len(shadow_text)))

    def _in_protected_span(line_start: int, line_end: int) -> bool:
        return any(s_idx < line_end and line_start < e_idx for s_idx, e_idx in protected_spans)

    # Pass 2: Match ONLY against the UNMODIFIED `raw_line` when eligible and outside all protected spans!
    commands: list[tuple[str, bool]] = []
    for raw_line, start_off, eligible in line_records:
        if not eligible:
            continue
        end_off = start_off + len(raw_line)
        if _in_protected_span(start_off, end_off):
            continue
        m = REVIEW_CMD_LINE_RE.match(raw_line)
        if m:
            commands.append((m.group(1).lower(), bool(m.group(2))))
    return commands


def strip_markdown_code_and_quotes(body: str) -> str:
    """Compatibility helper returning only lines accepted as top-level command candidates."""
    cmds = extract_review_commands(body)
    return "\n".join(f"/{name}{' cancel' if is_cancel else ''}" for name, is_cancel in cmds)


def _normalize_review_role_token(raw_role: str) -> str:
    low = raw_role.strip().lower()
    if low.startswith("approver"):
        return "approver"
    if low.startswith("tester"):
        return "tester"
    return "reviewer"


def parse_reviewer_assignments_from_logs(
    logs: list[dict[str, Any]],
    *,
    broadcast_threshold: int = 8,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Parse targeted pending reviewers/approvers/testers vs broadcast lists per role in UTC order.

    Fixes P1-05 & P2-04:
    - Sorts chronologically by parsed UTC datetime (not raw timezone strings).
    - Ignores future events (`event_ts > now`) when `now` is supplied.
    - Tracks `(handle_low, role_kind)` independently so `Remove reviewers: alice` does NOT delete
      an active `Add approvers: alice` request!
    - Evaluates `broadcast_threshold` on EACH Add event independently.
    """
    epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
    ordered = sorted(
        logs,
        key=lambda item: (parse_iso_dt(item.get("created_at")) or epoch, int(item.get("id") or 0)),
    )
    targeted_by_role: dict[tuple[str, str], datetime | None] = {}
    broadcast_by_role: dict[tuple[str, str], datetime | None] = {}

    for entry in ordered:
        action = (entry.get("action") or "").strip().lower()
        if action in NON_ASSIGNMENT_LOG_ACTIONS:
            continue
        content = entry.get("content")
        if not isinstance(content, str) or not content:
            continue
        if re.match(r"^\s*changed\s+(?:title|description|branch|milestone)\b", content, re.I):
            continue
        event_ts = parse_iso_dt(entry.get("created_at"))
        if now is not None and event_ts is not None and event_ts > now:
            continue
        for match in ASSIGN_CLAUSE_RE.finditer(content):
            verb = match.group(1).lower()
            role_kind = _normalize_review_role_token(match.group(2))
            raw_names = match.group(3)
            handles: list[str] = []
            for tok in re.split(r"[,\s]+", raw_names):
                cleaned = tok.strip().lstrip("@")
                if cleaned and HANDLE_RE.match(cleaned):
                    low = cleaned.lower()
                    if low not in handles:
                        handles.append(low)
            if not handles:
                continue
            if verb == "add":
                dest = broadcast_by_role if len(handles) > broadcast_threshold else targeted_by_role
                for h_low in handles:
                    key = (h_low, role_kind)
                    dest[key] = event_ts
                    if dest is targeted_by_role:
                        broadcast_by_role.pop(key, None)
            else:
                for h_low in handles:
                    key = (h_low, role_kind)
                    targeted_by_role.pop(key, None)
                    broadcast_by_role.pop(key, None)

    targeted_handles: dict[str, datetime | None] = {}
    for (h_low, _rk), ts in targeted_by_role.items():
        prev = targeted_handles.get(h_low)
        if h_low not in targeted_handles or (ts is not None and (prev is None or ts > prev)):
            targeted_handles[h_low] = ts
    broadcast_handles: dict[str, datetime | None] = {}
    for (h_low, _rk), ts in broadcast_by_role.items():
        prev = broadcast_handles.get(h_low)
        if h_low not in broadcast_handles or (ts is not None and (prev is None or ts > prev)):
            broadcast_handles[h_low] = ts

    return {
        "targeted": targeted_handles,
        "broadcast": broadcast_handles,
        "targeted_by_role": targeted_by_role,
        "broadcast_by_role": broadcast_by_role,
    }


def derive_module_from_file(
    file_path: str,
    module_paths: dict[str, tuple[str, ...]],
) -> str | None:
    """Map a changed file path to a module name via explicit patterns or directory layout."""
    cleaned = normalize_repo_relpath(file_path)
    if not cleaned:
        return None
    for mod, patterns in module_paths.items():
        if any(path_matches(cleaned, pat) for pat in patterns):
            return mod

    parts = [p for p in cleaned.split("/") if p]
    if not parts:
        return None
    top = parts[0].lower()
    if top.startswith(".") or len(parts) == 1:
        if top in ("cmakelists.txt", "makefile") or top.endswith(".sh"):
            return "build"
        if top.endswith(".md"):
            return "docs"
        return None
    if top == "include":
        if len(parts) >= 4 and "." not in parts[2]:
            return parts[2].lower()
        if len(parts) >= 3 and "." not in parts[1]:
            return parts[1].lower()
        return "include"
    if top == "src" and len(parts) >= 4 and parts[1].lower() in ("ops", "op_host", "op_kernel") and "." not in parts[2]:
        return parts[2].lower()
    return top


class _SameOriginHttpsRedirectHandler(urllib.request.HTTPRedirectHandler):
    """P2-06: Block cross-origin (scheme, host, OR port) redirects so Authorization headers never leak."""

    def __init__(self, allowed_host: str = API_HOST, allowed_port: int = API_PORT) -> None:
        self._allowed_host = allowed_host.lower()
        self._allowed_port = allowed_port

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        parsed = urlparse(newurl)
        scheme = parsed.scheme.lower()
        host = (parsed.hostname or "").lower()
        try:
            eff_port = parsed.port or (443 if scheme == "https" else 80)
        except ValueError:
            eff_port = -1
        if scheme != "https" or host != self._allowed_host or eff_port != self._allowed_port:
            raise TriageError(
                f"已拦截跨源或非 HTTPS 重定向，防止鉴权头泄露：{scheme}://{host}:{eff_port}",
                code="redirect_blocked",
                retryable=False,
            )
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class GitCodeClient:
    """Minimal stdlib-only read-only client for GitCode API v5."""

    def __init__(self, token: str, *, timeout: float = 15.0, max_retries: int = 2) -> None:
        if not token or not token.strip():
            raise TriageError("缺少 GITCODE_API_TOKEN，无法读取 GitCode API。", code="auth_missing")
        self._headers = {
            "Authorization": f"Bearer {token.strip()}",
            "Accept": "application/json",
            "User-Agent": "dsh-maintainer-triage-sync/0.2",
        }
        self._timeout = timeout
        self._max_retries = max_retries
        self._opener = urllib.request.build_opener(_SameOriginHttpsRedirectHandler(API_HOST))
        self.request_count = 0

    def get_json(self, path: str, params: dict[str, Any] | None = None) -> tuple[dict[str, str], Any]:
        query = f"?{urlencode(params)}" if params else ""
        url = f"{API_BASE}{path}{query}"
        last_err: Exception | None = None
        for attempt in range(self._max_retries + 1):
            req = urllib.request.Request(url, headers=self._headers, method="GET")
            try:
                self.request_count += 1
                with self._opener.open(req, timeout=self._timeout) as resp:
                    headers = {k.lower(): v for k, v in resp.headers.items()}
                    body = resp.read().decode("utf-8")
                    return headers, json.loads(body) if body.strip() else []
            except HTTPError as exc:
                if exc.code in (429, 500, 502, 503, 504) and attempt < self._max_retries:
                    time.sleep(0.8 * (attempt + 1))
                    last_err = exc
                    continue
                raise
            except (URLError, TimeoutError) as exc:
                if attempt < self._max_retries:
                    time.sleep(0.6 * (attempt + 1))
                    last_err = exc
                    continue
                raise
        raise TriageError(f"GitCode API 请求失败：{last_err}", code="api_error", retryable=True)

    def get_branch_commit_sha(self, repo: str, branch: str = "master") -> str:
        """Resolve the current HEAD commit SHA of a protected governance branch."""
        enc_branch = quote(branch.strip(), safe="")
        candidates: list[tuple[str, dict[str, Any] | None]] = [
            (f"/repos/{repo}/branches/{enc_branch}", None),
            (f"/repos/{repo}/commits/{enc_branch}", None),
            (f"/repos/{repo}/commits", {"sha": branch.strip(), "per_page": 1}),
        ]
        for ep, params in candidates:
            try:
                _, data = self.get_json(ep, params=params)
            except HTTPError as exc:
                if exc.code == 404:
                    continue
                raise
            if isinstance(data, dict):
                commit_obj = data.get("commit") if isinstance(data.get("commit"), dict) else {}
                raw_sha = commit_obj.get("sha") or commit_obj.get("id") or data.get("sha") or data.get("id")
                if isinstance(raw_sha, str) and COMMIT_SHA_RE.match(raw_sha.strip()):
                    return raw_sha.strip()
            elif isinstance(data, list) and data and isinstance(data[0], dict):
                raw_sha = data[0].get("sha") or data[0].get("id")
                if isinstance(raw_sha, str) and COMMIT_SHA_RE.match(raw_sha.strip()):
                    return raw_sha.strip()
        raise TriageError(
            f"无法从 {repo} 分支 {branch!r} 解析有效的名册提交 SHA。",
            code="api_error",
            retryable=True,
        )

    def list_directory(self, repo: str, dir_path: str, *, ref: str | None = None) -> list[dict[str, Any]]:
        """List directory entries at an optional pinned commit ref."""
        encoded = "/".join(quote(seg, safe="") for seg in dir_path.strip("/").split("/"))
        params = {"ref": ref} if ref else None
        try:
            _, data = self.get_json(f"/repos/{repo}/contents/{encoded}", params=params)
        except HTTPError as exc:
            if exc.code == 404:
                return []
            raise
        if data is None:
            return []
        if not isinstance(data, list):
            raise TriageError(
                f"GitCode 目录接口返回非数组响应：/repos/{repo}/contents/{dir_path}",
                code="api_error",
                retryable=False,
            )
        return [row for row in data if isinstance(row, dict)]

    def get_file_text(self, repo: str, file_path: str, *, ref: str | None = None) -> str | None:
        encoded = "/".join(quote(seg, safe="") for seg in file_path.strip("/").split("/"))
        params = {"ref": ref} if ref else None
        try:
            _, data = self.get_json(f"/repos/{repo}/contents/{encoded}", params=params)
        except HTTPError as exc:
            if exc.code == 404:
                return None
            raise
        if not isinstance(data, dict) or not data.get("content"):
            return None
        return base64.b64decode(data["content"]).decode("utf-8", errors="ignore")

    def list_paginated(
        self,
        path: str,
        *,
        params: dict[str, Any],
        max_items: int,
        per_page: int = 100,
    ) -> tuple[list[dict[str, Any]], int | None, bool]:
        """Paginate with a CONSTANT `per_page` and strict truncation accounting (fixes P1-01 & P2-04).

        Returns `(items, total_count_header, truncated)`.
        - Rejects non-list JSON error objects instead of pretending the list is empty & complete.
        - Sets `truncated=True` whenever fetched items are locally sliced (`len(collected) > max_items`,
          e.g. final page returned 80 items when `max_items=60`), OR when stopping on a full page without
          a confirming `total_count <= max_items`.
        """
        collected: list[dict[str, Any]] = []
        total_count: int | None = None
        truncated = False
        page = 1
        while len(collected) < max_items:
            headers, rows = self.get_json(path, {**params, "page": page, "per_page": per_page})
            if total_count is None and headers.get("total_count"):
                try:
                    total_count = int(headers["total_count"])
                except ValueError:
                    pass
            if not isinstance(rows, list):
                raise TriageError(
                    f"GitCode API 列表接口返回非数组响应：{path}",
                    code="api_error",
                    retryable=True,
                )
            if not rows:
                break
            if any(not isinstance(row, dict) for row in rows):
                raise TriageError(
                    f"GitCode API 列表接口包含非对象元素：{path}",
                    code="api_error",
                    retryable=False,
                )
            collected.extend(rows)
            if len(collected) > max_items:
                truncated = True
                break
            if len(rows) < per_page:
                break
            if len(collected) == max_items:
                truncated = total_count is None or total_count > max_items
                break
            page += 1
        if total_count is not None and total_count > len(collected[:max_items]):
            truncated = True
        return collected[:max_items], total_count, truncated


def _client_get_file_text(client: Any, repo: str, file_path: str, *, ref: str | None = None) -> str | None:
    if ref is not None:
        try:
            return client.get_file_text(repo, file_path, ref=ref)
        except TypeError:
            return client.get_file_text(repo, file_path)
    return client.get_file_text(repo, file_path)


def resolve_community_sig_roster(
    *,
    client: Any,
    repository: str,
    community_repo: str = "cann/community",
    community_branch: str = "master",
    sig_name: str | None = None,
    platform: str = "atomgit",
    workers: int = 6,
) -> dict[str, Any]:
    """Resolve cross-repo community SIG roster from `cann/community` pinned to branch commit SHA."""
    if hasattr(client, "get_branch_commit_sha"):
        roster_commit_sha = client.get_branch_commit_sha(community_repo, community_branch)
    else:
        roster_commit_sha = "0000000000000000000000000000000000000000"

    org_info_text = _client_get_file_text(client, community_repo, "CANN/org-info.yaml", ref=roster_commit_sha)
    org_maintainers, org_sigs = parse_org_info_yaml(org_info_text or "", platform=platform, strict_case=True)

    explicit_sigs = [s.strip() for s in (sig_name or "").split(",") if s.strip()]
    if explicit_sigs:
        sig_dirs = list(dict.fromkeys(explicit_sigs))
    else:
        discovered: list[str] = list(org_sigs)
        if hasattr(client, "list_directory"):
            entries = client.list_directory(community_repo, "CANN/sigs", ref=roster_commit_sha)
            for entry in entries:
                ename = entry.get("name")
                etype = (entry.get("type") or "dir").lower()
                if (
                    isinstance(ename, str)
                    and ename.strip()
                    and not ename.startswith(".")
                    and etype in ("dir", "tree", "directory")
                    and HANDLE_RE.match(ename.strip())
                    and ename.strip() not in discovered
                ):
                    discovered.append(ename.strip())
        if not discovered:
            repo_base = repository.strip().split("/")[-1]
            if repo_base:
                discovered.append(repo_base)
        sig_dirs = sorted(dict.fromkeys(discovered))

    def _load_sig_yaml(sname: str) -> tuple[str, str | None]:
        txt = _client_get_file_text(client, community_repo, f"CANN/sigs/{sname}/sig-info.yaml", ref=roster_commit_sha)
        return sname, txt

    sig_yaml_by_name: dict[str, str | None] = {}
    if len(sig_dirs) <= 1:
        for sname in sig_dirs:
            _, txt = _load_sig_yaml(sname)
            sig_yaml_by_name[sname] = txt
    else:
        with ThreadPoolExecutor(max_workers=max(1, min(workers, len(sig_dirs)))) as executor:
            futs = [executor.submit(_load_sig_yaml, sname) for sname in sig_dirs]
            for fut in as_completed(futs):
                sname, txt = fut.result()
                sig_yaml_by_name[sname] = txt

    target_basename = repository.strip().lower().split("/")[-1]
    matched_sigs: list[str] = []
    maintainers: list[str] = []
    committers: list[str] = []
    contributors: list[str] = []
    candidates: list[CandidateCommitter] = []
    path_owners: dict[str, list[str]] = {}
    owned_paths_by_low: dict[str, list[str]] = {}
    modules_by_low: dict[str, list[str]] = {}
    module_paths: dict[str, list[str]] = {}
    known_modules: list[str] = []
    display_names: dict[str, str] = {}

    def _add_strict(bucket: list[str], handle: str) -> None:
        if handle and handle not in bucket:
            bucket.append(handle)

    for sname in sig_dirs:
        raw_yaml = sig_yaml_by_name.get(sname)
        if not raw_yaml or not raw_yaml.strip():
            # Explicit single SIG fallback: still check README if sig-info.yaml was absent
            if explicit_sigs and sname in explicit_sigs:
                readme_txt = _client_get_file_text(
                    client, community_repo, f"CANN/sigs/{sname}/README.md", ref=roster_commit_sha
                )
                if readme_txt:
                    rm_maint, rm_names = parse_sig_readme_text(readme_txt, strict_case=True)
                    for h in rm_maint:
                        _add_strict(maintainers, h)
                    for k, v in rm_names.items():
                        display_names.setdefault(k.lower(), v)
                        display_names.setdefault(k, v)
                    matched_sigs.append(sname)
            continue

        try:
            parsed: ParsedOwners = parse_owners_yaml_rich(
                raw_yaml,
                repository,
                platform=platform,
                strict_case=True,
            )
        except TriageError:
            if explicit_sigs or target_basename in raw_yaml.lower():
                raise
            continue

        # P1-07: Require `parsed.is_sig_info` so a `sig-info.yaml` lacking `repositories:` never matches all repos.
        if not parsed.is_sig_info or not parsed.repo_matched:
            continue

        matched_sigs.append(sname)
        readme_txt = _client_get_file_text(
            client, community_repo, f"CANN/sigs/{sname}/README.md", ref=roster_commit_sha
        )
        rm_maint, rm_names = parse_sig_readme_text(readme_txt or "", strict_case=True)
        for k, v in rm_names.items():
            display_names.setdefault(k.lower(), v)
            display_names.setdefault(k, v)

        for h in (*parsed.scope.maintainers, *rm_maint):
            _add_strict(maintainers, h)
        for h in parsed.scope.committers:
            _add_strict(committers, h)
        for h in parsed.scope.contributors:
            _add_strict(contributors, h)
        for cand in parsed.candidate_committers:
            sig = (cand.gitcode_id, cand.mentor, cand.paths, cand.started_at, cand.expires_at, cand.source)
            if not any(
                (c.gitcode_id, c.mentor, c.paths, c.started_at, c.expires_at, c.source) == sig
                for c in candidates
            ):
                candidates.append(cand)
        for pk, owners_tup in parsed.path_owners.items():
            bucket = path_owners.setdefault(pk, [])
            for h in owners_tup:
                _add_strict(bucket, h)
        for hk, p_tup in parsed.owned_paths_by_handle.items():
            low_k = hk.lower()
            owned_paths_by_low.setdefault(low_k, [])
            for p in p_tup:
                if p not in owned_paths_by_low[low_k]:
                    owned_paths_by_low[low_k].append(p)
        for hk, m_tup in parsed.modules_by_handle.items():
            low_k = hk.lower()
            modules_by_low.setdefault(low_k, [])
            for m in m_tup:
                if m not in modules_by_low[low_k]:
                    modules_by_low[low_k].append(m)
        for mod, mp_tup in parsed.module_paths.items():
            module_paths.setdefault(mod, [])
            for mp in mp_tup:
                if mp not in module_paths[mod]:
                    module_paths[mod].append(mp)
        for mod in parsed.known_modules:
            if mod not in known_modules:
                known_modules.append(mod)

    # Use org-info maintainers ONLY as fallback when matched SIGs define no SIG maintainers.
    if not maintainers and org_maintainers:
        for h in org_maintainers:
            _add_strict(maintainers, h)

    # Formal governance supersedes probationary candidate_committers (`merge.ts:578-582`).
    formal_strict_set = set(maintainers) | set(committers)
    filtered_candidates = [c for c in candidates if c.gitcode_id not in formal_strict_set]

    sig_roster_spec = SigRosterSpec(
        source_repo=community_repo,
        source_branch=community_branch,
        roster_commit_sha=roster_commit_sha,
        strict_case_gitcode_id=True,
        matched_sigs=tuple(matched_sigs),
        maintainers=tuple(maintainers),
        committers=tuple(committers),
        contributors=tuple(contributors),
        candidate_committers=tuple(filtered_candidates),
        path_owners={k: tuple(v) for k, v in path_owners.items()},
    )
    return {
        "sig_roster": sig_roster_spec,
        "sigs_scanned": len(sig_dirs),
        "matched_sigs": matched_sigs,
        "roster_commit_sha": roster_commit_sha,
        "display_names": display_names,
        "owned_paths_by_low": {k: tuple(v) for k, v in owned_paths_by_low.items()},
        "modules_by_low": {k: tuple(v) for k, v in modules_by_low.items()},
        "module_paths": module_paths,
        "known_modules": tuple(known_modules),
    }


def aggregate_profiles(
    *,
    repository: str,
    now: datetime,
    sig_info_text: str | None = None,
    sig_readme_text: str | None = None,
    open_issues: list[dict[str, Any]],
    recent_issues: list[dict[str, Any]],
    issue_comments: list[dict[str, Any]],
    open_prs: list[dict[str, Any]],
    recent_prs: list[dict[str, Any]],
    pr_details: dict[int, dict[str, Any]],
    platform: str = "atomgit",
    bots: frozenset[str] = DEFAULT_BOTS,
    coverage_extra: dict[str, Any] | None = None,
    comments_since: datetime | None = None,
    issue_comments_truncated: bool = False,
    resolved_roster: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Pure aggregation from raw GitCode v5 payloads to the triage store snapshot (v0.6.0)."""
    sig_roster_spec: SigRosterSpec | None = None
    if resolved_roster is not None:
        sig_roster_spec = resolved_roster["sig_roster"]
        assert sig_roster_spec is not None
        raw_maintainers = sig_roster_spec.maintainers
        raw_committers = sig_roster_spec.committers
        raw_contributors = sig_roster_spec.contributors
        raw_candidates = sig_roster_spec.candidate_committers
        display_names = dict(resolved_roster.get("display_names") or {})
        owned_paths_by_low = dict(resolved_roster.get("owned_paths_by_low") or {})
        modules_by_low = dict(resolved_roster.get("modules_by_low") or {})
        module_paths: dict[str, list[str]] = {
            k: list(v) for k, v in (resolved_roster.get("module_paths") or {}).items()
        }
        known_modules: set[str] = set(resolved_roster.get("known_modules") or ())
        strict_case_flag = sig_roster_spec.strict_case_gitcode_id
    else:
        parsed_owners = parse_owners_yaml_rich(sig_info_text or "", repository, platform=platform, strict_case=True)
        readme_maintainers, display_names = parse_sig_readme_text(sig_readme_text or "", strict_case=True)
        raw_maintainers = tuple(dict.fromkeys((*parsed_owners.scope.maintainers, *readme_maintainers)))
        raw_committers = parsed_owners.scope.committers
        raw_contributors = parsed_owners.scope.contributors
        formal_strict = set(raw_maintainers) | set(raw_committers)
        raw_candidates = tuple(c for c in parsed_owners.candidate_committers if c.gitcode_id not in formal_strict)
        owned_paths_by_low = {k.lower(): v for k, v in parsed_owners.owned_paths_by_handle.items()}
        modules_by_low = {k.lower(): v for k, v in parsed_owners.modules_by_handle.items()}
        module_paths = {k: list(v) for k, v in parsed_owners.module_paths.items()}
        known_modules = set(parsed_owners.known_modules)
        strict_case_flag = False

    maintainers_map: dict[str, str] = {}
    for h in raw_maintainers:
        maintainers_map.setdefault(h.lower(), h)

    # Track dual-hat members (in both SIG Maintainers AND repo Committers) explicitly!
    all_repo_committers_keys = {h.lower() for h in raw_committers}
    committers_map: dict[str, str] = {}
    for h in raw_committers:
        if h.lower() not in maintainers_map:
            committers_map.setdefault(h.lower(), h)

    contributors_list = list(raw_contributors)
    candidates_records: list[CandidateCommitter] = []
    candidates_map: dict[str, CandidateCommitter] = {}
    for cand in raw_candidates:
        if cand.gitcode_id.lower() not in maintainers_map and cand.gitcode_id.lower() not in committers_map:
            candidates_records.append(cand)
            candidates_map.setdefault(cand.gitcode_id.lower(), cand)

    formal_keys = set(committers_map) | set(maintainers_map) | set(candidates_map)

    canonical_handle: dict[str, str] = {}
    for m in (committers_map, maintainers_map):
        canonical_handle.update(m)
    for low_k, cand in candidates_map.items():
        canonical_handle.setdefault(low_k, cand.gitcode_id)
    for h in contributors_list:
        canonical_handle.setdefault(h.lower(), h)

    open_issues_count: dict[str, int] = {}
    open_prs_reviewing_count: dict[str, int] = {}
    open_prs_engaged_count: dict[str, int] = {}
    handled_2d: dict[str, set[tuple[str, str]]] = {}
    handled_7d: dict[str, set[tuple[str, str]]] = {}
    handled_30d: dict[str, set[tuple[str, str]]] = {}
    mod_exp_items: dict[str, dict[str, set[tuple[str, str]]]] = {}
    mod_last_active: dict[str, dict[str, datetime]] = {}
    touched_paths: dict[str, list[tuple[datetime, str]]] = {}
    response_hours: dict[str, list[float]] = {}
    # Track unique non-self items triaged/reviewed AND merged PRs authored by external contributors.
    related_reviewed_items: dict[str, set[tuple[str, str]]] = {}
    related_authored_prs: dict[str, set[str]] = {}
    unknown_author_issue_comments = 0
    unknown_author_prs_skipped = 0
    unknown_author_pr_events_skipped = 0

    cutoff_2d = now - timedelta(days=2)
    cutoff_7d = now - timedelta(days=7)
    cutoff_30d = now - timedelta(days=30)
    cutoff_90d = now - timedelta(days=90)

    def _register_handle(raw: str | None) -> str | None:
        if not raw or is_bot_handle(raw, bots):
            return None
        cleaned = raw.strip().lstrip("@")
        if not cleaned or not HANDLE_RE.match(cleaned):
            return None
        key = cleaned.lower()
        canonical_handle.setdefault(key, cleaned)
        return key

    def _record_handled(h_key: str, item_key: tuple[str, str], ts: datetime | None) -> None:
        # P2-04: ignore future timestamps (`ts > now`) and timestamps outside each window.
        if ts is None or ts > now:
            return
        if ts >= cutoff_30d:
            handled_30d.setdefault(h_key, set()).add(item_key)
        if ts >= cutoff_7d:
            handled_7d.setdefault(h_key, set()).add(item_key)
        if ts >= cutoff_2d:
            handled_2d.setdefault(h_key, set()).add(item_key)

    def _record_module_exp(h_key: str, mod: str, item_key: tuple[str, str], ts: datetime | None) -> None:
        if ts is not None and ts > now:
            return
        known_modules.add(mod)
        mod_exp_items.setdefault(h_key, {}).setdefault(mod, set()).add(item_key)
        if ts is not None:
            prev = mod_last_active.setdefault(h_key, {}).get(mod)
            if prev is None or ts > prev:
                mod_last_active[h_key][mod] = ts

    # 1. Open & recent Issues -> open_issues_assigned + issue metadata map
    issue_meta: dict[str, tuple[datetime | None, str | None, list[str]]] = {}
    for issue in open_issues:
        num = str(issue.get("number") or "")
        assignees_raw: list[str] = []
        if isinstance(issue.get("assignee"), dict) and issue["assignee"].get("login"):
            assignees_raw.append(issue["assignee"]["login"])
        for a in issue.get("assignees") or []:
            if isinstance(a, dict) and a.get("login"):
                assignees_raw.append(a["login"])
        seen_open_assignees: set[str] = set()
        for h in assignees_raw:
            h_key = _register_handle(h)
            if h_key and h_key not in seen_open_assignees:
                seen_open_assignees.add(h_key)
                open_issues_count[h_key] = open_issues_count.get(h_key, 0) + 1
        if num:
            labels = [
                lbl["name"].strip().lower()
                for lbl in (issue.get("labels") or [])
                if isinstance(lbl, dict) and lbl.get("name")
            ]
            author = (issue.get("user") or {}).get("login") if isinstance(issue.get("user"), dict) else None
            author_low = author.strip().lstrip("@").lower() if isinstance(author, str) and author.strip().lstrip("@") else None
            issue_meta[num] = (parse_iso_dt(issue.get("created_at")), author_low, labels)

    for issue in recent_issues:
        num = str(issue.get("number") or "")
        if not num:
            continue
        created = parse_iso_dt(issue.get("created_at"))
        author = (issue.get("user") or {}).get("login") if isinstance(issue.get("user"), dict) else None
        author_low = author.strip().lstrip("@").lower() if isinstance(author, str) and author.strip().lstrip("@") else None
        labels = [
            lbl["name"].strip().lower()
            for lbl in (issue.get("labels") or [])
            if isinstance(lbl, dict) and lbl.get("name")
        ]
        issue_meta.setdefault(num, (created, author_low, labels))
        # P2-04: Attribute closed Issue handling ONLY to the verified closer (`closed_by` / `closer` / `finished_by`),
        # NOT passively to whoever happens to remain in `assignee` when someone else closed it!
        if (issue.get("state") or "").lower() == "closed":
            closed_ts = parse_iso_dt(issue.get("finished_at") or issue.get("closed_at"))
            if closed_ts and cutoff_30d <= closed_ts <= now:
                closer_raw: str | None = None
                for closer_field in ("closed_by", "closer", "finished_by"):
                    c_obj = issue.get(closer_field)
                    if isinstance(c_obj, dict) and isinstance(c_obj.get("login"), str):
                        closer_raw = c_obj["login"]
                        break
                    if isinstance(c_obj, str) and c_obj.strip():
                        closer_raw = c_obj
                        break
                closer_key = _register_handle(closer_raw)
                if closer_key and closer_key != author_low:
                    _record_handled(closer_key, ("issue", num), closed_ts)

    # 2. Issue comments -> P1-06: exclude Issue author's own replies and unknown-author comments!
    first_issue_responder: dict[tuple[str, str], datetime] = {}
    for cmt in issue_comments:
        user = (cmt.get("user") or {}).get("login") if isinstance(cmt.get("user"), dict) else None
        h_key = _register_handle(user)
        if not h_key:
            continue
        ts = parse_iso_dt(cmt.get("created_at"))
        if ts is None or ts > now:
            continue
        target = cmt.get("target") if isinstance(cmt.get("target"), dict) else {}
        issue_obj = target.get("issue") if isinstance(target.get("issue"), dict) else {}
        inum = str(issue_obj.get("number") or target.get("number") or "")
        if not inum:
            continue

        meta = issue_meta.get(inum)
        inline_author = (
            (issue_obj.get("user") or {}).get("login")
            if isinstance(issue_obj.get("user"), dict)
            else None
        )
        inline_author_low = (
            inline_author.strip().lstrip("@").lower()
            if isinstance(inline_author, str) and inline_author.strip().lstrip("@")
            else None
        )
        issue_author_low = (meta[1] if meta else None) or inline_author_low
        if issue_author_low is None:
            # P1-06: Author unknown due to truncated issue list -> do NOT count as external triage eligibility.
            unknown_author_issue_comments += 1
            continue
        if h_key == issue_author_low:
            # P1-06: Replying on one's own Issue never counts as triaging others or qualifying `historical_related`.
            continue

        _record_handled(h_key, ("issue", inum), ts)
        if h_key not in formal_keys:
            related_reviewed_items.setdefault(h_key, set()).add(("issue", inum))

        if meta:
            created_at, _, labels = meta
            # R3-P2-B: Only compute first-response latency when pre-window comments cannot be hidden by `since`!
            can_prove_true_first = comments_since is None or (
                created_at is not None and created_at >= comments_since and not issue_comments_truncated
            )
            if can_prove_true_first and created_at and created_at <= ts <= now:
                pair = (inum, h_key)
                if pair not in first_issue_responder or ts < first_issue_responder[pair]:
                    first_issue_responder[pair] = ts
            for lbl in labels:
                token = lbl.split(":", 1)[1].strip() if ":" in lbl else lbl
                if token in known_modules:
                    _record_module_exp(h_key, token, ("issue", inum), ts)

    for (inum, h_key), first_ts in first_issue_responder.items():
        created_at = issue_meta[inum][0]
        if created_at and cutoff_30d <= first_ts <= now:
            hours = round((first_ts - created_at).total_seconds() / 3600.0, 2)
            if hours >= 0.0:
                response_hours.setdefault(h_key, []).append(hours)

    # 3. PRs (open + recent) -> P1-05 & P1-06 clean separation of pending review, engagement, handling, code authorship
    pr_by_num: dict[int, dict[str, Any]] = {}
    open_pr_nums: set[int] = set()
    for pr in open_prs:
        num = pr.get("number")
        if isinstance(num, int):
            pr_by_num[num] = pr
            open_pr_nums.add(num)
    for pr in recent_prs:
        num = pr.get("number")
        if isinstance(num, int):
            pr_by_num.setdefault(num, pr)

    mod_paths_tuples = {k: tuple(v) for k, v in module_paths.items()}

    epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
    for pnum, pr in pr_by_num.items():
        detail = pr_details.get(pnum) or {}
        logs = detail.get("operate_logs") or []
        comments = detail.get("comments") or []
        files = detail.get("files") or []

        pr_created = parse_iso_dt(pr.get("created_at"))
        pr_author_raw = (pr.get("user") or {}).get("login") if isinstance(pr.get("user"), dict) else None
        pr_author_clean = (
            pr_author_raw.strip().lstrip("@")
            if isinstance(pr_author_raw, str) and pr_author_raw.strip().lstrip("@")
            else None
        )
        pr_author_key = pr_author_clean.lower() if (pr_author_clean and HANDLE_RE.match(pr_author_clean)) else None
        item_key = ("pr", str(pnum))

        filenames = [f.get("filename") for f in files if isinstance(f, dict) and isinstance(f.get("filename"), str)]
        pr_modules: set[str] = set()
        for fp in filenames:
            mod = derive_module_from_file(fp, mod_paths_tuples)
            if mod:
                pr_modules.add(mod)
                known_modules.add(mod)

        # R3-P1-A2 & P1-06: Separate external eligibility filtering from current pending review workload!
        # When `pr_author_key is None`, we DO NOT award review handling counts, module experience, or
        # `historical_related` eligibility (since comments might be self-comments), BUT we STILL count
        # explicit open-PR pending assignments (`assignees` / `testers` / targeted `Add` logs) as a
        # lower bound on `open_prs_reviewing`, and mark coverage incomplete so idle capacity isn't certified!
        author_verified = pr_author_key is not None
        if not author_verified:
            unknown_author_prs_skipped += 1
            unknown_author_pr_events_skipped += len(comments) + len(logs)

        # Latest commit timestamp on this PR (used to check whether a prior /lgtm or /approve is still current).
        latest_commit_ts: datetime | None = pr_created
        for lg in logs:
            if (lg.get("action") or "").lower() == "commit":
                cts = parse_iso_dt(lg.get("created_at"))
                if cts and cts <= now and (latest_commit_ts is None or cts > latest_commit_ts):
                    latest_commit_ts = cts

        first_pr_responder: dict[str, datetime] = {}
        active_reviewers_on_pr: dict[str, datetime] = {}
        lgtm_at_by_reviewer: dict[str, datetime] = {}
        approve_at_by_reviewer: dict[str, datetime] = {}
        comments_incomplete = bool(detail.get("_comments_incomplete"))

        if author_verified:
            # Sort comments chronologically so `/lgtm` followed by `/lgtm cancel` revokes approval accurately!
            ordered_comments = sorted(
                comments,
                key=lambda item: (parse_iso_dt(item.get("created_at")) or epoch, int(item.get("id") or 0)),
            )
            for cmt in ordered_comments:
                user = (cmt.get("user") or {}).get("login") if isinstance(cmt.get("user"), dict) else None
                h_key = _register_handle(user)
                if not h_key or h_key == pr_author_key:
                    continue
                ts = parse_iso_dt(cmt.get("created_at"))
                if ts is None or ts > now:
                    continue
                _record_handled(h_key, item_key, ts)
                if h_key not in active_reviewers_on_pr or ts > active_reviewers_on_pr[h_key]:
                    active_reviewers_on_pr[h_key] = ts
                raw_body = cmt.get("body") if isinstance(cmt.get("body"), str) else ""
                for cmd_name, is_cancel in extract_review_commands(raw_body):
                    if cmd_name == "lgtm":
                        if is_cancel:
                            lgtm_at_by_reviewer.pop(h_key, None)
                        else:
                            lgtm_at_by_reviewer[h_key] = ts
                    elif cmd_name == "approve":
                        if is_cancel:
                            approve_at_by_reviewer.pop(h_key, None)
                        else:
                            approve_at_by_reviewer[h_key] = ts
                if not comments_incomplete and pr_created and pr_created <= ts <= now:
                    if h_key not in first_pr_responder or ts < first_pr_responder[h_key]:
                        first_pr_responder[h_key] = ts

            # P1-05: Only genuine review/merge/close PR log actions count (strict allowlist + admin content guard).
            for lg in logs:
                action = (lg.get("action") or "").strip().lower()
                content = lg.get("content") if isinstance(lg.get("content"), str) else ""
                if action not in GENUINE_REVIEW_PR_LOG_ACTIONS or ADMIN_LOG_CONTENT_RE.search(content):
                    continue
                user = (lg.get("user") or {}).get("login") if isinstance(lg.get("user"), dict) else None
                h_key = _register_handle(user)
                if not h_key or h_key == pr_author_key:
                    continue
                ts = parse_iso_dt(lg.get("created_at"))
                if ts is None or ts > now:
                    continue
                _record_handled(h_key, item_key, ts)
                if h_key not in active_reviewers_on_pr or ts > active_reviewers_on_pr[h_key]:
                    active_reviewers_on_pr[h_key] = ts

        # P1-05 & R3-P1-A2: Compute role-aware pending review workload EVEN when PR author is unknown!
        if pnum in open_pr_nums:
            pending_roles: dict[tuple[str, str], datetime | None] = {}
            platform_accepted_roles: set[tuple[str, str]] = set()
            for field_name, mapped_roles in (("assignees", ("reviewer", "approver")), ("testers", ("tester",))):
                for entry in pr.get(field_name) or []:
                    if isinstance(entry, dict) and entry.get("login"):
                        hk = _register_handle(entry["login"])
                        if hk and (pr_author_key is None or hk != pr_author_key):
                            if entry.get("accept") is True:
                                for mr in mapped_roles:
                                    platform_accepted_roles.add((hk, mr))
                                continue
                            pending_roles.setdefault((hk, mapped_roles[0]), pr_created)

            parsed_logs = parse_reviewer_assignments_from_logs(logs, now=now)
            for (h_low, role_kind), req_ts in parsed_logs["targeted_by_role"].items():
                hk = _register_handle(h_low)
                if hk and (pr_author_key is None or hk != pr_author_key):
                    if (hk, role_kind) in platform_accepted_roles:
                        continue
                    pending_roles[(hk, role_kind)] = req_ts

            if author_verified:
                # Only clear pending roles via comment commands when PR author is verified (preventing self-/lgtm spoofing).
                for (hk, role_kind), req_ts in list(pending_roles.items()):
                    candidate_times: list[datetime] = []
                    if role_kind == "reviewer":
                        if hk in lgtm_at_by_reviewer:
                            candidate_times.append(lgtm_at_by_reviewer[hk])
                        if hk in approve_at_by_reviewer:
                            candidate_times.append(approve_at_by_reviewer[hk])
                    elif role_kind == "approver":
                        if hk in approve_at_by_reviewer:
                            candidate_times.append(approve_at_by_reviewer[hk])
                    if candidate_times:
                        app_ts = max(candidate_times)
                        after_commit = latest_commit_ts is None or app_ts >= latest_commit_ts
                        after_request = req_ts is None or app_ts >= req_ts
                        if after_commit and after_request:
                            pending_roles.pop((hk, role_kind), None)

            pending_handles = {hk for (hk, _rk) in pending_roles}
            for hk in pending_handles:
                open_prs_reviewing_count[hk] = open_prs_reviewing_count.get(hk, 0) + 1

            for hk in active_reviewers_on_pr:
                done_times = [t for t in (lgtm_at_by_reviewer.get(hk), approve_at_by_reviewer.get(hk)) if t is not None]
                app_ts = max(done_times) if done_times else None
                already_done = (
                    (hk not in pending_handles)
                    and app_ts is not None
                    and (latest_commit_ts is None or app_ts >= latest_commit_ts)
                )
                if not already_done:
                    open_prs_engaged_count[hk] = open_prs_engaged_count.get(hk, 0) + 1

        if not author_verified:
            continue

        # Record module experience and touched paths for reviewers on this PR.
        for h_key, ts in active_reviewers_on_pr.items():
            if h_key not in formal_keys:
                related_reviewed_items.setdefault(h_key, set()).add(item_key)
            for mod in pr_modules:
                _record_module_exp(h_key, mod, item_key, ts)
            if cutoff_90d <= ts <= now:
                for fp in filenames[:10]:
                    touched_paths.setdefault(h_key, []).append((ts, fp))

        # P1-06: Restore module experience & touched paths for ALL merged PR authors (formal AND external!),
        # keeping code authorship separate from review/handling counts so external authors don't fake 0-load maintainer status.
        if (pr.get("state") or "").lower() == "merged" and pr_author_clean and not is_bot_handle(pr_author_clean, bots):
            ak = _register_handle(pr_author_clean)
            merged_ts = parse_iso_dt(pr.get("merged_at")) or parse_iso_dt(pr.get("updated_at"))
            if ak and merged_ts and merged_ts <= now:
                if ak not in formal_keys:
                    related_authored_prs.setdefault(ak, set()).add(str(pnum))
                for mod in pr_modules:
                    _record_module_exp(ak, mod, ("pr_authored", str(pnum)), merged_ts)
                if cutoff_90d <= merged_ts <= now:
                    for fp in filenames[:10]:
                        touched_paths.setdefault(ak, []).append((merged_ts, fp))

        for h_key, first_ts in first_pr_responder.items():
            if pr_created and cutoff_30d <= first_ts <= now:
                hours = round((first_ts - pr_created).total_seconds() / 3600.0, 2)
                if hours >= 0.0:
                    response_hours.setdefault(h_key, []).append(hours)

    # Historical related eligibility: >= 2 distinct others' items reviewed/triaged OR >= 2 merged code PRs.
    related_score_map: dict[str, int] = {}
    for h_key in set(related_reviewed_items) | set(related_authored_prs):
        if h_key in formal_keys:
            continue
        reviewed_n = len(related_reviewed_items.get(h_key, ()))
        authored_n = len(related_authored_prs.get(h_key, ()))
        if reviewed_n >= 2 or authored_n >= 2:
            related_score_map[h_key] = reviewed_n * 2 + authored_n

    related_sorted = sorted(related_score_map, key=lambda k: (-related_score_map[k], k))[:10]
    related_handles = [canonical_handle[k] for k in related_sorted]

    all_scope_keys = list(
        dict.fromkeys([*committers_map.keys(), *maintainers_map.keys(), *candidates_map.keys(), *related_sorted])
    )
    profiles_out: list[dict[str, Any]] = []
    for h_key in all_scope_keys:
        handle = canonical_handle[h_key]
        if h_key in committers_map:
            role = "committer"
            roles = ["committer"]
        elif h_key in maintainers_map:
            role = "maintainer"
            roles = ["maintainer", "committer"] if h_key in all_repo_committers_keys else ["maintainer"]
        elif h_key in candidates_map:
            role = "candidate_committer"
            roles = ["candidate_committer"]
        else:
            role = "historical_related"
            roles = ["historical_related"]

        exp_out: dict[str, dict[str, Any]] = {}
        derived_mods: list[str] = list(modules_by_low.get(h_key, ()))
        for mod, items in sorted((mod_exp_items.get(h_key) or {}).items()):
            last_ts = (mod_last_active.get(h_key) or {}).get(mod)
            days_ago = max(0, int((now - last_ts).total_seconds() // 86400)) if last_ts else None
            exp_out[mod] = {"handled_count": len(items), "last_active_days_ago": days_ago}
            if len(items) >= 2 and mod not in derived_mods:
                derived_mods.append(mod)

        recent_files = [
            fp
            for _, fp in sorted(touched_paths.get(h_key) or [], key=lambda pair: pair[0], reverse=True)
        ]
        dedup_files = list(dict.fromkeys(recent_files))[:30]
        resp_list = response_hours.get(h_key) or []
        med_resp = round(float(median(resp_list)), 2) if resp_list else None

        tags = ["gitcode-synced"]
        if role == "historical_related" and len(related_authored_prs.get(h_key, ())) >= 2:
            tags.append("code-author-related")
        elif role == "candidate_committer":
            tags.append("probationary-candidate")

        profiles_out.append(
            {
                "handle": handle,
                "display_name": display_names.get(handle) or display_names.get(h_key, handle),
                "role": role,
                "roles": roles,
                "modules": sorted(dict.fromkeys(derived_mods)),
                "owned_paths": list(owned_paths_by_low.get(h_key, ())),
                "recent_touched_paths": dedup_files,
                "open_issues_assigned": open_issues_count.get(h_key, 0),
                "open_prs_reviewing": open_prs_reviewing_count.get(h_key, 0),
                "open_prs_engaged": open_prs_engaged_count.get(h_key, 0),
                "recent_2d_handled": len(handled_2d.get(h_key, ())),
                "recent_7d_handled": len(handled_7d.get(h_key, ())),
                "recent_30d_handled": len(handled_30d.get(h_key, ())),
                "median_response_hours": med_resp,
                "availability": "available",
                "tags": tags,
                "module_experience": exp_out,
            }
        )

    for mod in sorted(known_modules):
        module_paths.setdefault(mod, [f"{mod}/**", f"include/*/{mod}/**", f"src/*/{mod}/**"])

    # R3-P1-A1: `open_prs_with_details` counts ONLY open PRs whose review detail endpoints succeeded
    # without sub-page truncation or endpoint errors; `open_prs_in_detail_set` records dictionary membership.
    open_prs_in_detail_set = sum(
        1 for pr in open_prs if isinstance(pr.get("number"), int) and pr["number"] in pr_details
    )
    open_prs_with_details = sum(
        1
        for pr in open_prs
        if isinstance(pr.get("number"), int)
        and pr["number"] in pr_details
        and not bool((pr_details[pr["number"]] or {}).get("_incomplete"))
    )
    open_prs_missing_details = max(0, len(open_prs) - open_prs_with_details)

    base_truncated_cols: list[str] = list((coverage_extra or {}).get("truncated_collections") or [])
    if open_prs_missing_details > 0 and "open_pr_details" not in base_truncated_cols:
        base_truncated_cols.append("open_pr_details")
    if unknown_author_prs_skipped > 0 and "unknown_author_prs" not in base_truncated_cols:
        base_truncated_cols.append("unknown_author_prs")
    if unknown_author_issue_comments > 0 and "unknown_author_issue_comments" not in base_truncated_cols:
        base_truncated_cols.append("unknown_author_issue_comments")

    merged_extra = dict(coverage_extra or {})
    merged_extra.pop("truncated", None)
    merged_extra.pop("truncated_collections", None)

    coverage = {
        "repository": repository,
        "synced_at": now.isoformat(),
        "lookback_days": int(merged_extra.get("lookback_days") or 30),
        "open_issues_scanned": len(open_issues),
        "recent_issues_scanned": len(recent_issues),
        "issue_comments_scanned": len(issue_comments),
        "unknown_author_issue_comments_skipped": unknown_author_issue_comments,
        "unknown_author_prs_skipped": unknown_author_prs_skipped,
        "unknown_author_pr_events_skipped": unknown_author_pr_events_skipped,
        "open_prs_scanned": len(open_prs),
        "open_prs_in_detail_set": open_prs_in_detail_set,
        "open_prs_with_details": open_prs_with_details,
        "open_prs_missing_details": open_prs_missing_details,
        "recent_prs_scanned": len(recent_prs),
        "pr_details_requested": len(pr_details),
        "pr_details_fetched": len(pr_details),
        "pr_details_failed": 0,
        "endpoint_errors": 0,
        **merged_extra,
        "truncated": bool(base_truncated_cols) or bool((coverage_extra or {}).get("truncated")),
        "truncated_collections": base_truncated_cols,
    }

    scope_block: dict[str, Any] = {
        "committers": list(raw_committers),
        "maintainers": list(maintainers_map.values()),
        "related_contributors": related_handles,
    }
    if contributors_list:
        scope_block["contributors"] = contributors_list

    repo_entry: dict[str, Any] = {
        "known_modules": sorted(known_modules),
        "module_aliases": {},
        "module_paths": module_paths,
        "strict_case_gitcode_id": strict_case_flag,
        "scope": scope_block,
        "candidate_committers": [c.to_canonical_dict() for c in candidates_records],
        "profiles": profiles_out,
    }
    if sig_roster_spec is not None:
        repo_entry["sig_roster"] = sig_roster_spec.to_canonical_dict()
        repo_entry["roster_commit_sha"] = sig_roster_spec.roster_commit_sha
        repo_entry["matched_sigs"] = list(sig_roster_spec.matched_sigs)

    return {
        "schema_version": "0.6",
        "synced_at": now.isoformat(),
        "source": "gitcode_api_v5",
        "coverage": coverage,
        "repositories": {
            repository: repo_entry,
        },
        "stats": {
            **coverage,
            "committers_count": len(raw_committers),
            "maintainers_count": len(maintainers_map),
            "contributors_count": len(contributors_list),
            "candidate_committers_count": len(candidates_map),
            "related_contributors_count": len(related_handles),
            "profiles_built": len(profiles_out),
            "known_modules": sorted(known_modules),
        },
    }


def write_sqlite_store(snapshot: dict[str, Any], db_path: Path) -> None:
    """Write snapshot into SQLite atomically via a unique mkstemp file (R3-P2-C & R3-P2-E & v0.6.0)."""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_str = tempfile.mkstemp(
        prefix=f".{db_path.name}.",
        suffix=".tmp",
        dir=str(db_path.parent),
    )
    os.close(fd)
    tmp_path = Path(tmp_str)

    conn: sqlite3.Connection | None = None
    try:
        conn = sqlite3.connect(tmp_path)
        conn.executescript(SCHEMA_SQL)
        for repo, block in (snapshot.get("repositories") or {}).items():
            raw_sr = block.get("sig_roster")
            sr_obj = SigRosterSpec.from_dict(raw_sr) if raw_sr is not None else None
            sig_roster_val = sr_obj.to_canonical_dict() if sr_obj is not None else None
            scope_declared = 1 if (
                isinstance(block, dict)
                and (("scope" in block and block.get("scope") is not None) or sr_obj is not None)
            ) else 0
            cands_val = block.get("candidate_committers")
            if cands_val is None and sr_obj is not None and sr_obj.candidate_committers:
                cands_val = [c.to_canonical_dict() for c in sr_obj.candidate_committers]
            strict_flag_int = 1 if (
                block.get("strict_case_gitcode_id") is True
                or (
                    block.get("strict_case_gitcode_id") is None
                    and sr_obj is not None
                    and sr_obj.strict_case_gitcode_id
                )
            ) else 0
            conn.execute(
                "INSERT INTO repositories VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    repo,
                    json.dumps(block.get("known_modules") or [], ensure_ascii=False),
                    json.dumps(block.get("module_aliases") or {}, ensure_ascii=False),
                    json.dumps(block.get("module_paths") or {}, ensure_ascii=False),
                    json.dumps(block.get("policy_defaults") or {}, ensure_ascii=False),
                    scope_declared,
                    json.dumps(sig_roster_val, ensure_ascii=False) if sig_roster_val is not None else None,
                    json.dumps(cands_val, ensure_ascii=False) if cands_val is not None else None,
                    strict_flag_int,
                ),
            )
            raw_scope = block.get("scope")
            if raw_scope is not None:
                scope = raw_scope
                if "potential_candidates" in scope:
                    raise TriageError(
                        "快照包含已下线的 scope.potential_candidates 字段，请改用 candidate_committers。",
                        code="input_error",
                    )
            elif sr_obj is not None:
                scope = {
                    "committers": list(sr_obj.committers),
                    "maintainers": list(sr_obj.maintainers),
                    "contributors": list(sr_obj.contributors),
                }
            else:
                scope = {}
            for key, role in (
                ("committers", "committer"),
                ("maintainers", "maintainer"),
                ("contributors", "contributor"),
                ("related_contributors", "historical_related"),
            ):
                for handle in scope.get(key) or []:
                    conn.execute(
                        "INSERT OR IGNORE INTO repo_scope VALUES (?, ?, ?)",
                        (repo, handle, role),
                    )
            for prof in block.get("profiles") or []:
                conn.execute(
                    "INSERT INTO maintainer_profiles VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        repo,
                        prof["handle"],
                        prof.get("display_name") or prof["handle"],
                        prof.get("role") or "historical_related",
                        json.dumps(prof.get("roles") or [prof.get("role") or "historical_related"], ensure_ascii=False),
                        json.dumps(prof.get("modules") or [], ensure_ascii=False),
                        json.dumps(prof.get("owned_paths") or [], ensure_ascii=False),
                        json.dumps(prof.get("recent_touched_paths") or [], ensure_ascii=False),
                        prof.get("open_issues_assigned"),
                        prof.get("open_prs_reviewing"),
                        prof.get("open_prs_engaged"),
                        prof.get("recent_2d_handled"),
                        prof.get("recent_7d_handled"),
                        prof.get("recent_30d_handled"),
                        prof.get("median_response_hours"),
                        prof.get("availability") or "available",
                        prof.get("max_active_wip"),
                        json.dumps(prof.get("tags") or [], ensure_ascii=False),
                    ),
                )
                for mod, exp in (prof.get("module_experience") or {}).items():
                    conn.execute(
                        "INSERT INTO maintainer_module_experience VALUES (?, ?, ?, ?, ?)",
                        (
                            repo,
                            prof["handle"],
                            mod,
                            int(exp.get("handled_count", 0)),
                            exp.get("last_active_days_ago"),
                        ),
                    )
        meta = {
            "synced_at": str(snapshot.get("synced_at") or ""),
            "source": str(snapshot.get("source") or "gitcode_api_v5"),
            "coverage_json": json.dumps(snapshot.get("coverage") or {}, ensure_ascii=False),
            "stats_json": json.dumps(snapshot.get("stats") or {}, ensure_ascii=False),
        }
        for k, v in meta.items():
            conn.execute("INSERT INTO sync_metadata VALUES (?, ?)", (k, v))
        conn.commit()
        conn.close()
        conn = None
        tmp_path.replace(db_path)
    finally:
        if conn is not None:
            conn.close()
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)


def sync_repository(
    *,
    client: GitCodeClient,
    repository: str,
    sig_name: str | None = None,
    community_repo: str = "cann/community",
    community_branch: str = "master",
    days: int = 30,
    max_open_issues: int = 100,
    max_recent_issues: int = 100,
    max_issue_comments: int = 200,
    max_open_prs: int = 60,
    max_recent_prs: int = 60,
    max_pr_details: int = 60,
    max_pr_detail_pages: int = 3,
    workers: int = 6,
) -> dict[str, Any]:
    """Fetch read-only cross-repo SIG roster and activity data from GitCode v5 with explicit coverage tracking."""
    for cap_name, cap_val in (
        ("days", days),
        ("max_open_issues", max_open_issues),
        ("max_recent_issues", max_recent_issues),
        ("max_issue_comments", max_issue_comments),
        ("max_open_prs", max_open_prs),
        ("max_recent_prs", max_recent_prs),
        ("max_pr_details", max_pr_details),
        ("max_pr_detail_pages", max_pr_detail_pages),
    ):
        if type(cap_val) is not int or cap_val < 1:
            raise TriageError(
                f"采集参数 {cap_name} 必须为正整数（>= 1），禁止通过 0 上限跳过核心负荷采集。",
                code="input_error",
            )

    now = datetime.now(timezone.utc)
    since_dt = now - timedelta(days=days)
    since_iso = since_dt.strftime("%Y-%m-%dT%H:%M:%S+00:00")

    resolved_roster = resolve_community_sig_roster(
        client=client,
        repository=repository,
        community_repo=community_repo,
        community_branch=community_branch,
        sig_name=sig_name,
        workers=workers,
    )

    truncated_collections: list[str] = []

    open_issues, open_issues_total, trunc_oi = client.list_paginated(
        f"/repos/{repository}/issues",
        params={"state": "open", "sort": "updated", "direction": "desc"},
        max_items=max_open_issues,
    )
    if trunc_oi:
        truncated_collections.append("open_issues")

    recent_issues, recent_issues_total, trunc_ri = client.list_paginated(
        f"/repos/{repository}/issues",
        params={"state": "all", "since": since_iso, "sort": "updated", "direction": "desc"},
        max_items=max_recent_issues,
    )
    if trunc_ri:
        truncated_collections.append("recent_issues")

    issue_comments, issue_comments_total, trunc_ic = client.list_paginated(
        f"/repos/{repository}/issues/comments",
        params={"since": since_iso, "order": "desc"},
        max_items=max_issue_comments,
    )
    if trunc_ic:
        truncated_collections.append("issue_comments")

    open_prs, open_prs_total, trunc_op = client.list_paginated(
        f"/repos/{repository}/pulls",
        params={"state": "open", "sort": "updated", "direction": "desc"},
        max_items=max_open_prs,
    )
    if trunc_op:
        truncated_collections.append("open_prs")

    recent_prs, recent_prs_total, trunc_rp = client.list_paginated(
        f"/repos/{repository}/pulls",
        params={"state": "all", "since": since_iso, "sort": "updated", "direction": "desc"},
        max_items=max_recent_prs,
    )
    if trunc_rp:
        truncated_collections.append("recent_prs")

    epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
    open_pr_num_set = {pr["number"] for pr in open_prs if isinstance(pr.get("number"), int)}
    pr_candidates: list[dict[str, Any]] = []
    seen_nums: set[int] = set()
    for pr in (*open_prs, *recent_prs):
        num = pr.get("number")
        if isinstance(num, int) and num not in seen_nums:
            seen_nums.add(num)
            pr_candidates.append(pr)
    # P2-04: Prioritize open PRs (so current pending review queue gets details first) and sort by parsed UTC datetime!
    pr_candidates.sort(
        key=lambda item: (
            1 if item.get("number") in open_pr_num_set else 0,
            parse_iso_dt(item.get("updated_at")) or epoch,
            int(item.get("number") or 0),
        ),
        reverse=True,
    )
    if len(pr_candidates) > max_pr_details:
        truncated_collections.append("pr_details")
    selected_nums = [pr["number"] for pr in pr_candidates[:max_pr_details]]

    def _fetch_endpoint_pages(ep_path: str) -> tuple[list[dict[str, Any]], bool, str | None]:
        """Paginate sub-endpoint while preserving earlier pages if a later page errors (P1-01)."""
        per_page = 50
        max_items = per_page * max(1, max_pr_detail_pages)
        # Use client.list_paginated when client doesn't expose raw `get_json` (e.g. unit-test FakeClient).
        if not hasattr(client, "get_json"):
            rows, _, trunc = client.list_paginated(ep_path, params={}, max_items=max_items, per_page=per_page)
            return rows, trunc, None
        collected: list[dict[str, Any]] = []
        total_count: int | None = None
        truncated = False
        page = 1
        while len(collected) < max_items:
            try:
                headers, rows = client.get_json(ep_path, {"page": page, "per_page": per_page})
            except Exception:
                if page == 1:
                    raise
                return collected[:max_items], True, f"{ep_path}?page={page}"
            if total_count is None and headers.get("total_count"):
                try:
                    total_count = int(headers["total_count"])
                except ValueError:
                    pass
            if not isinstance(rows, list):
                if page == 1:
                    raise TriageError(f"非数组响应：{ep_path}", code="api_error", retryable=True)
                return collected[:max_items], True, f"{ep_path}?page={page}"
            if not rows:
                break
            if any(not isinstance(row, dict) for row in rows):
                if page == 1:
                    raise TriageError(f"列表包含非对象元素：{ep_path}", code="api_error", retryable=False)
                return collected[:max_items], True, f"{ep_path}?page={page}"
            collected.extend(rows)
            if len(collected) > max_items:
                truncated = True
                break
            if len(rows) < per_page:
                break
            if len(collected) == max_items:
                truncated = total_count is None or total_count > max_items
                break
            page += 1
        if total_count is not None and total_count > len(collected[:max_items]):
            truncated = True
        return collected[:max_items], truncated, None

    def _fetch_one_pr(pnum: int) -> tuple[int, dict[str, Any], list[str], bool, int]:
        """P1-01: Fetch each PR endpoint independently so partial failure keeps successful data."""
        detail: dict[str, Any] = {"operate_logs": [], "comments": [], "files": []}
        errors: list[str] = []
        any_trunc = False
        comments_incomplete = False
        succeeded_endpoints = 0
        for key in ("operate_logs", "comments", "files"):
            ep_path = f"/repos/{repository}/pulls/{pnum}/{key}"
            try:
                rows, trunc, partial_err = _fetch_endpoint_pages(ep_path)
                detail[key] = rows
                succeeded_endpoints += 1
                any_trunc = any_trunc or trunc
                if key == "comments" and (trunc or partial_err):
                    comments_incomplete = True
                if partial_err:
                    errors.append(f"pr/{pnum}/{key}:partial")
            except Exception:
                errors.append(f"pr/{pnum}/{key}")
                if key == "comments":
                    comments_incomplete = True
        if errors or any_trunc:
            detail["_incomplete"] = True
        if comments_incomplete:
            detail["_comments_incomplete"] = True
        return pnum, detail, errors, any_trunc, succeeded_endpoints

    pr_details: dict[int, dict[str, Any]] = {}
    endpoint_errors_list: list[str] = []
    pr_details_failed = 0
    pr_sub_truncated = False

    with ThreadPoolExecutor(max_workers=max(1, workers)) as executor:
        futures = [executor.submit(_fetch_one_pr, pnum) for pnum in selected_nums]
        for fut in as_completed(futures):
            try:
                pnum, detail, errs, sub_trunc, ok_eps = fut.result()
                if errs:
                    endpoint_errors_list.extend(errs)
                if ok_eps == 0:
                    # All 3 sub-endpoints failed -> count as failed PR detail, NOT fetched!
                    pr_details_failed += 1
                else:
                    pr_details[pnum] = detail
                if sub_trunc:
                    pr_sub_truncated = True
            except Exception:
                pr_details_failed += 1

    if pr_sub_truncated and "pr_detail_pages" not in truncated_collections:
        truncated_collections.append("pr_detail_pages")
    if days < 7 and "short_lookback_window" not in truncated_collections:
        truncated_collections.append("short_lookback_window")

    sync_finished_at = datetime.now(timezone.utc)
    coverage_extra = {
        "open_issues_total": open_issues_total,
        "recent_issues_total": recent_issues_total,
        "issue_comments_total": issue_comments_total,
        "open_prs_total": open_prs_total,
        "recent_prs_total": recent_prs_total,
        "pr_details_requested": len(selected_nums),
        "pr_details_fetched": len(pr_details),
        "pr_details_failed": pr_details_failed,
        "endpoint_errors": len(endpoint_errors_list),
        "failed_endpoints_sample": endpoint_errors_list[:20],
        "truncated": bool(truncated_collections),
        "truncated_collections": truncated_collections,
        "api_requests": client.request_count,
        "community_repo": community_repo,
        "community_branch": community_branch,
        "roster_commit_sha": resolved_roster["roster_commit_sha"],
        "sigs_scanned": resolved_roster["sigs_scanned"],
        "matched_sigs": resolved_roster["matched_sigs"],
        "sig_name": ",".join(resolved_roster["matched_sigs"]) if resolved_roster["matched_sigs"] else (sig_name or ""),
        "lookback_days": days,
    }

    return aggregate_profiles(
        repository=repository,
        now=sync_finished_at,
        open_issues=open_issues,
        recent_issues=recent_issues,
        issue_comments=issue_comments,
        open_prs=open_prs,
        recent_prs=recent_prs,
        pr_details=pr_details,
        coverage_extra=coverage_extra,
        comments_since=since_dt,
        issue_comments_truncated=trunc_ic,
        resolved_roster=resolved_roster,
    )
