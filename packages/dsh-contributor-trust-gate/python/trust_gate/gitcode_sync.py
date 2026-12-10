"""Read-only GitCode (AtomGit) API v5 contributor trust & anti-abuse profile collector and SQLite builder (v0.2.1)."""

from __future__ import annotations

import base64
from collections import Counter
from datetime import date, datetime, timedelta, timezone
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

from .adapter import parse_iso_utc, parse_owners_yaml_roster, parse_sig_readme_maintainers, sanitize_coverage
from .errors import TrustGateError
from .models import ContributorProfile, normalize_handle
from .scoring import exponential_time_decay_weight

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
        "yolic",
        "mirror-center",
    }
)

COMPILE_CMD_RE = re.compile(r"^\s*/?compile\s*$", re.I)

HTML_CODE_BLOCK_RE = re.compile(r"(?:<pre\b[^>]*>[\s\S]*?</pre>|<code\b[^>]*>[\s\S]*?</code>)", re.I)
FENCE_LINE_RE = re.compile(r"^[ \t]*(`{3,}|~{3,})(.*)$")
INLINE_CODE_RE = re.compile(r"`[^`\n]+`")
EMAIL_REDACT_RE = re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}")
SAME_REPO_ISSUE_REF_RE = re.compile(
    r"(?:^|[\s(,:;])(?:fixes|closes|resolves|fix|close|resolve)?\s*(?<![A-Za-z0-9_.\-/])#(\d+)\b",
    re.I,
)
STRUCTURED_LINK_ISSUE_RE = re.compile(r"#(\d+)\b")

TRIVIAL_EMOJI_OR_PUNCT_RE = re.compile(
    r"[\s!！?？.。,，;；:：~～、·…—\-_()（）【】\[\]\"'“”‘’/\\+"
    r"\u200b-\u200f\u2028-\u202f\ufe00-\ufe0f\U0001f3fb-\U0001f3ff"
    r"\U0001f000-\U0001faff\u2600-\u27bf\u2300-\u23ff\u2b00-\u2bff]+"
)
TRIVIAL_ACK_WORDS = frozenset(
    {
        "收到",
        "好的",
        "好",
        "明白",
        "了解",
        "已阅",
        "谢谢",
        "感谢",
        "多谢",
        "辛苦",
        "辛苦了",
        "好的收到",
        "收到谢谢",
        "好的谢谢",
        "谢谢收到",
        "ok",
        "okay",
        "ack",
        "roger",
        "thanks",
        "thank",
        "you",
        "thankyou",
        "thx",
        "ty",
        "lgtm",
        "1",
        "11",
        "111",
    }
)

QUOTA_THROTTLE_PATTERNS = re.compile(
    r"(只保留(?:最新的)?\s*(?:15|十五|10|十)\s*个"
    r"|保留最新的(?:15|十五|10|十)个"
    r"|先处理合入后再提交新的\s*(?:issue|pr)"
    r"|已经受限|受限状态)",
    re.I,
)

SUBSTANTIVE_REJECT_PATTERNS = re.compile(
    r"(此修改并不合理|依据并不对应实际情况"
    r"|请不要引入冗余过度测试导致\s*CI\s*资源占用"
    r"|建议保持现状暂不(?:进行)?修改"
    r"|可能会影响现网兼容性，暂不修改"
    r"|你的\s*issue\s*和\s*PR\s*我先行关闭"
    r"|本\s*issue\s*和关联\s*PR\s*先行关闭)",
    re.I,
)

REJECT_LABELS = frozenset({"invalid", "rejected", "wontfix", "duplicate", "spam", "已拒绝", "无效"})

ACTIONABLE_REVIEW_RE = re.compile(
    r"(\[(?:Major|Minor|Critical)\]|修改建议|请补充|请提供|请修复|并不合理|冲突|遗漏|不一致|\?$|？$)",
    re.I,
)

GENUINE_PUSH_LOG_ACTIONS = frozenset(
    {"commit", "push", "force_push", "force-push", "push_code", "update_code", "sync_code", "add_commit"}
)
NON_PUSH_LOG_ACTIONS = frozenset(
    {
        "create_issue_link",
        "add_mr_issue_link",
        "delete_mr_issue_link",
        "remove_mr_issue_link",
        "change_title",
        "update_title",
        "change_description",
        "update_description",
        "close",
        "closed",
        "reopen",
        "reopened",
        "add_label",
        "remove_label",
        "assign",
    }
)
STANDARD_PUSH_CONTENT_RE = re.compile(
    r"^(?:pushed\s+\d+\s+commits?\b|force[\s\-]pushed\b|added\s+\d+\s+commits?\b|推送了\s*\d*\s*个?提交|强制推送)",
    re.I,
)
CLOSE_LOG_ACTIONS = frozenset(
    {
        "close",
        "closed",
        "close_issue",
        "close_pr",
        "close_mr",
        "update_state",
        "change_state",
        "state_change",
        "reject",
        "rejected",
    }
)

SCHEMA_SQL = """
CREATE TABLE contributor_profiles (
    repository TEXT NOT NULL,
    handle TEXT NOT NULL,
    profile_json TEXT NOT NULL,
    PRIMARY KEY (repository, handle)
);

CREATE TABLE sync_metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""


def redact_emails(text: str) -> str:
    """Redact any email addresses from free-text evidence snippets before storing (#26)."""
    return EMAIL_REDACT_RE.sub("[email-redacted]", text)


def strip_quotes_and_code_blocks(body: str) -> str:
    """Strip length-matched fenced code (`R2-05`), HTML code, inline backticks, and `>` blockquote lines (#07)."""
    if not body:
        return ""
    cleaned = HTML_CODE_BLOCK_RE.sub(" ", body)
    lines: list[str] = []
    fence_char: str | None = None
    fence_len = 0
    for raw_line in cleaned.splitlines():
        m_fence = FENCE_LINE_RE.match(raw_line)
        if fence_char is not None:
            if m_fence and m_fence.group(1)[0] == fence_char and len(m_fence.group(1)) >= fence_len and not m_fence.group(2).strip():
                fence_char = None
                fence_len = 0
            continue
        if m_fence:
            fence_char = m_fence.group(1)[0]
            fence_len = len(m_fence.group(1))
            continue
        if raw_line.lstrip().startswith(">"):
            continue
        lines.append(INLINE_CODE_RE.sub(" ", raw_line))
    return "\n".join(lines).strip()


def is_trivial_ack_reply(body: str) -> bool:
    """Return True if a reply is only bare/combined acknowledgements ('收到，谢谢！') or emojis incl. ZWJ ('👩‍💻') (#06, R2-11)."""
    stripped = strip_quotes_and_code_blocks(body)
    if not stripped:
        return True
    tokens = [tok.strip().lower() for tok in TRIVIAL_EMOJI_OR_PUNCT_RE.split(stripped) if tok.strip()]
    if not tokens:
        return True
    return all(tok in TRIVIAL_ACK_WORDS for tok in tokens)


def is_bot_handle(handle: str | None) -> bool:
    if not handle:
        return True
    low = handle.strip().lower()
    if not low or low in DEFAULT_BOTS:
        return True
    return low.endswith("-bot") or low.endswith("-robot") or low.endswith("[bot]")


def extract_login(row: dict[str, Any]) -> str:
    for key in ("user", "author", "creator"):
        obj = row.get(key)
        if isinstance(obj, dict):
            for field_name in ("login", "username", "name"):
                val = obj.get(field_name)
                if isinstance(val, str) and val.strip():
                    return val.strip()
    return ""


def count_workdays_between(start_dt: datetime, end_dt: datetime) -> float:
    """UTC+8 Mon-Fri natural whole-workday difference (0 on same calendar day, integer whole workdays across dates)."""
    if end_dt <= start_dt:
        return 0.0
    tz_cn = timezone(timedelta(hours=8))
    s_loc = start_dt.astimezone(tz_cn).date()
    e_loc = end_dt.astimezone(tz_cn).date()
    if s_loc >= e_loc:
        return 0.0
    cur: date = s_loc
    workdays = 0
    while cur < e_loc:
        cur += timedelta(days=1)
        if cur.weekday() < 5:
            workdays += 1
    return float(workdays)


def normalize_title_skeleton(title: str) -> str:
    """Normalize an Issue/PR title into a structural template skeleton."""
    text = title.strip()
    if not text:
        return ""
    text = re.sub(r"[A-Za-z0-9_.\-]+(?:/[A-Za-z0-9_.\-]+)+", "<PATH>", text)
    text = re.sub(r"\b[A-Za-z0-9_.\-]+\.(?:sh|py|cpp|cc|h|hpp|md|json|yaml|yml)\b", "<FILE>", text)
    text = re.sub(r"`[^`]{1,60}`", "<ID>", text)
    keep_tokens = {
        "bug-report",
        "documentation",
        "readme",
        "fix",
        "docs",
        "ut",
        "st",
        "ci",
        "aclnn",
        "ascend",
        "atlas",
        "fp16",
        "fp32",
        "bf16",
    }

    def _mask_ascii(m: re.Match[str]) -> str:
        tok = m.group(0)
        return tok.lower() if tok.lower() in keep_tokens else "<OP>"

    text = re.sub(r"\b[A-Za-z][A-Za-z0-9_]{2,}\b", _mask_ascii, text)
    text = re.sub(r"\d+", "<N>", text)
    text = re.sub(r"(?:<OP>[\s_/\-]*){2,}", "<OP> ", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:140]


class _SameOriginHttpsRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        parsed = urlparse(newurl)
        port = parsed.port or (443 if parsed.scheme == "https" else None)
        if parsed.scheme != "https" or parsed.hostname != API_HOST or port != API_PORT:
            raise TrustGateError(f"拦截跨源或非 HTTPS 重定向：{newurl}", code="redirect_blocked")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class GitCodeClient:
    """Minimal stdlib-only read-only client for GitCode API v5."""

    def __init__(self, token: str, *, timeout: float = 20.0, max_retries: int = 2) -> None:
        if not token or not token.strip():
            raise TrustGateError("缺少 GITCODE_API_TOKEN，无法读取 GitCode API。", code="auth_missing")
        self._headers = {
            "Authorization": f"Bearer {token.strip()}",
            "Accept": "application/json",
            "User-Agent": "dsh-contributor-trust-gate-sync/0.2",
        }
        self._timeout = timeout
        self._max_retries = max_retries
        self._opener = urllib.request.build_opener(_SameOriginHttpsRedirectHandler())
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
                    body = resp.read().decode("utf-8", errors="replace")
                    return headers, (json.loads(body) if body.strip() else [])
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
        raise TrustGateError(f"GitCode API 请求失败：{last_err}", code="api_error", retryable=True)

    def get_file_text(self, repo: str, file_path: str) -> str | None:
        encoded = "/".join(quote(seg, safe="") for seg in file_path.strip("/").split("/"))
        try:
            _, data = self.get_json(f"/repos/{repo}/contents/{encoded}")
        except HTTPError as exc:
            if exc.code == 404:
                return None
            raise
        if not isinstance(data, dict) or not data.get("content"):
            return None
        return base64.b64decode(data["content"]).decode("utf-8", errors="replace")

    def list_paginated(
        self,
        path: str,
        *,
        params: dict[str, Any],
        max_items: int,
        per_page: int = 100,
    ) -> tuple[list[dict[str, Any]], int | None, bool]:
        if isinstance(max_items, bool) or not isinstance(max_items, int) or max_items < 1:
            raise TrustGateError("max_items 须为 >= 1 的正整数。", code="input_error")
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
                raise TrustGateError(f"GitCode API 列表接口返回非数组：{path}", code="api_error", retryable=True)
            if not rows:
                break
            if any(not isinstance(r, dict) for r in rows):
                raise TrustGateError(f"GitCode API 列表包含非对象元素：{path}", code="api_error")
            collected.extend(rows)
            if len(collected) > max_items:
                truncated = True
                break
            # Continue if total_count indicates more pages remain even on a short page (#17)
            if len(rows) < per_page and (total_count is None or len(collected) >= total_count):
                break
            if len(collected) == max_items:
                truncated = total_count is None or total_count > max_items
                break
            page += 1
        if total_count is not None and total_count > len(collected[:max_items]):
            truncated = True
        return collected[:max_items], total_count, truncated


def _is_genuine_push_log(lg: dict[str, Any]) -> bool:
    """Return True ONLY for actual code push / force-push / MR commit logs, ignoring link/title logs mentioning 'commit' (#09, R2-06)."""
    act = str(lg.get("action_type") or lg.get("icon") or "").strip().lower()
    content_raw = str(lg.get("content") or "").strip()
    content_low = content_raw.lower()
    if act in NON_PUSH_LOG_ACTIONS:
        return False
    if content_low.startswith(("create mr issue link", "delete mr issue link", "changed title", "changed description")):
        return False
    if act in GENUINE_PUSH_LOG_ACTIONS:
        return True
    if not act and STANDARD_PUSH_CONTENT_RE.match(content_raw):
        return True
    return False


def _extract_closers_from_logs(
    logs: list[dict[str, Any]],
    *,
    now: datetime,
    author_low: str,
) -> set[str]:
    """Extract genuine state-transition closers (`<= now`, non-author, non-bot), ignoring title/link edits (`R2-04`)."""
    closers: set[str] = set()
    for lg in logs:
        if not isinstance(lg, dict):
            continue
        lg_dt = parse_iso_utc(lg.get("created_at"))
        if lg_dt is not None and lg_dt > now:
            continue
        act = str(lg.get("action_type") or lg.get("icon") or "").strip().lower()
        content_low = str(lg.get("content") or "").strip().lower()
        is_close_act = act in CLOSE_LOG_ACTIONS or (
            not act and content_low.startswith(("closed ", "关闭了", "拒绝了"))
        )
        if not is_close_act:
            continue
        u = extract_login(lg).lower()
        if u and u != author_low and not is_bot_handle(u):
            closers.add(u)
    return closers


def _resolve_active_structured_links(logs: list[dict[str, Any]], *, now: datetime) -> set[int]:
    """Chronologically fold add/delete link operate_logs (`<= now`) to determine currently active linked numbers (`R2-05`)."""
    indexed: list[tuple[datetime, int, str, str]] = []
    for idx, lg in enumerate(logs):
        if not isinstance(lg, dict):
            continue
        act = str(lg.get("action_type") or "").strip().lower()
        if "link" not in act:
            continue
        lg_dt = parse_iso_utc(lg.get("created_at"))
        if lg_dt is not None and lg_dt > now:
            continue
        sort_dt = lg_dt or datetime.fromtimestamp(0, tz=timezone.utc)
        indexed.append((sort_dt, idx, act, str(lg.get("content") or "")))
    indexed.sort(key=lambda item: (item[0], item[1]))
    active: set[int] = set()
    for _dt, _idx, act, content in indexed:
        nums = {int(m.group(1)) for m in STRUCTURED_LINK_ISSUE_RE.finditer(content)}
        if "delete" in act or "remove" in act:
            active.difference_update(nums)
        elif "add" in act or "create" in act:
            active.update(nums)
    return active


def aggregate_contributor_profile_from_raw(
    *,
    handle: str,
    repository: str,
    now: datetime,
    user_obj: dict[str, Any] | None,
    prs: list[dict[str, Any]],
    prs_total_header: int | None,
    issues: list[dict[str, Any]],
    issues_total_header: int | None,
    pr_details: dict[str, dict[str, Any]],
    issue_details: dict[str, dict[str, Any]],
    repos_list: list[dict[str, Any]] | None = None,
    events_payload: dict[str, Any] | None = None,
    governance_role: str = "external",
    role_source: str | None = None,
    affiliation_tier: str = "unverified",
    affiliation_type: str | None = None,
    trusted_governance_handles: set[str] | None = None,
    lookback_days: int = 365,
    half_life_days: float | None = 180.0,
    prs_list_truncated: bool = False,
    issues_list_truncated: bool = False,
    details_sampled_only: bool = False,
) -> ContributorProfile:
    """Aggregate one ContributorProfile deterministically from raw GitCode v5 API objects."""
    norm_handle = normalize_handle(handle)
    handle_low = norm_handle.lower()
    display_name = norm_handle
    created_at_str: str | None = None
    if isinstance(user_obj, dict):
        if isinstance(user_obj.get("name"), str) and user_obj["name"].strip():
            display_name = user_obj["name"].strip()[:128]
        if isinstance(user_obj.get("created_at"), str):
            created_at_str = user_obj["created_at"].strip()

    trusted_gov_low = {h.lower() for h in (trusted_governance_handles or set()) if h}
    window_start = now - timedelta(days=lookback_days)

    def _in_t_window(dt: datetime | None) -> bool:
        """Strictly bind VIT-T historical score to [now - lookback_days, now] (#05)."""
        if dt is None:
            return True
        return window_start <= dt <= now

    own_prs = [r for r in prs if not extract_login(r) or extract_login(r).lower() == handle_low]
    own_issues = [r for r in issues if not extract_login(r) or extract_login(r).lower() == handle_low]

    open_prs = [
        r for r in own_prs
        if r.get("state") == "open" and (parse_iso_utc(r.get("created_at")) or now) <= now
    ]
    # Filter closed PRs for T2 strictly to the 365-day window prior to `now` (#05)
    window_merged_prs: list[dict[str, Any]] = []
    window_unmerged_prs: list[dict[str, Any]] = []
    all_recent_closed_unmerged_prs: list[dict[str, Any]] = []
    all_recent_merged_prs: list[dict[str, Any]] = []

    for r in own_prs:
        if r.get("state") == "open":
            continue
        ev_dt = parse_iso_utc(r.get("merged_at") or r.get("closed_at") or r.get("updated_at") or r.get("created_at"))
        created_dt = parse_iso_utc(r.get("created_at"))
        if (created_dt and created_dt > now) or (ev_dt and ev_dt > now):
            continue
        is_merged = bool(r.get("merged_at") or r.get("state") == "merged")
        if is_merged:
            all_recent_merged_prs.append(r)
        else:
            all_recent_closed_unmerged_prs.append(r)
        if _in_t_window(ev_dt or created_dt):
            if is_merged:
                window_merged_prs.append(r)
            else:
                window_unmerged_prs.append(r)

    closed_prs_n = len(window_merged_prs) + len(window_unmerged_prs)

    pr_weight_total = 0.0
    pr_weight_merged = 0.0
    for r in window_merged_prs + window_unmerged_prs:
        dt = parse_iso_utc(r.get("merged_at") or r.get("closed_at") or r.get("updated_at") or r.get("created_at"))
        age_d = max(0.0, (now - dt).total_seconds() / 86400.0) if dt else 30.0
        w = exponential_time_decay_weight(age_d, half_life_days)
        pr_weight_total += w
        if r.get("merged_at") or r.get("state") == "merged":
            pr_weight_merged += w
    pr_rate_decayed = (
        round(pr_weight_merged / pr_weight_total, 4)
        if (pr_weight_total > 0 and half_life_days is not None)
        else None
    )

    open_issues = [
        r for r in own_issues
        if r.get("state") == "open" and (parse_iso_utc(r.get("created_at")) or now) <= now
    ]
    closed_issues = [
        r for r in own_issues
        if r.get("state") != "open"
        and _in_t_window(parse_iso_utc(r.get("finished_at") or r.get("closed_at") or r.get("updated_at") or r.get("created_at")))
    ]

    # S1: Machine burst submission cadence (within lookback window <= now)
    pr_created_dts: list[tuple[datetime, int]] = []
    iss_created_dts: list[tuple[datetime, int]] = []
    day_counter: Counter[str] = Counter()
    day_same_kind_dts: dict[tuple[str, str], list[datetime]] = {}

    for r in own_prs:
        dt = parse_iso_utc(r.get("created_at"))
        if dt and dt <= now:
            day_str = dt.astimezone(timezone(timedelta(hours=8))).strftime("%Y-%m-%d")
            if isinstance(r.get("number"), int):
                pr_created_dts.append((dt, r["number"]))
            day_counter[day_str] += 1
            day_same_kind_dts.setdefault((day_str, "pr"), []).append(dt)

    for r in own_issues:
        dt = parse_iso_utc(r.get("created_at"))
        if dt and dt <= now:
            day_str = dt.astimezone(timezone(timedelta(hours=8))).strftime("%Y-%m-%d")
            if isinstance(r.get("number"), int):
                iss_created_dts.append((dt, r["number"]))
            day_counter[day_str] += 1
            day_same_kind_dts.setdefault((day_str, "issue"), []).append(dt)

    sub_2min_by_day: Counter[str] = Counter()
    for (day_str, _kind), dts in day_same_kind_dts.items():
        dts.sort()
        sub_2min_by_day[day_str] += sum(
            1 for i in range(1, len(dts)) if (dts[i] - dts[i - 1]).total_seconds() < 120.0
        )
    sub_2min_count = sub_2min_by_day.most_common(1)[0][1] if sub_2min_by_day else 0
    max_24h_subs = day_counter.most_common(1)[0][1] if day_counter else 0

    # #11: Strict ONE-TO-ONE greedy matching for paired self Issue -> immediate PR within 3 minutes on burst days!
    paired_burst = 0
    burst_days = {d for d, cnt in day_counter.items() if cnt >= 10}
    iss_times = sorted(
        dt for dt, _ in iss_created_dts if dt.astimezone(timezone(timedelta(hours=8))).strftime("%Y-%m-%d") in burst_days
    )
    pr_times_burst = sorted(
        dt for dt, _ in pr_created_dts if dt.astimezone(timezone(timedelta(hours=8))).strftime("%Y-%m-%d") in burst_days
    )
    used_iss_idx: set[int] = set()
    for pdt in pr_times_burst:
        for idx, idt in enumerate(iss_times):
            if idx in used_iss_idx:
                continue
            gap_s = (pdt - idt).total_seconds()
            if 0.0 <= gap_s <= 180.0:
                used_iss_idx.add(idx)
                paired_burst += 1
                break

    # #08: Same-repo linked merged PR extraction (strip code fences/inline code & reject `other/repo#123`!)
    merged_pr_nums = {int(r["number"]) for r in window_merged_prs if isinstance(r.get("number"), int)}
    merged_issue_links: set[int] = set()
    for r in window_merged_prs:
        clean_body = strip_quotes_and_code_blocks(str(r.get("body") or ""))
        for m_iss in SAME_REPO_ISSUE_REF_RE.finditer(clean_body):
            merged_issue_links.add(int(m_iss.group(1)))

    for num_str, det in pr_details.items():
        try:
            pnum = int(num_str)
        except ValueError:
            continue
        if pnum not in merged_pr_nums:
            continue
        merged_issue_links.update(_resolve_active_structured_links(det.get("operate_logs") or [], now=now))

    # Template cloning cluster detection (S5 — only items with known outcome enter rejection ratio #12!)
    skeleton_items: dict[str, list[tuple[str, bool]]] = {}
    for r in window_merged_prs + window_unmerged_prs:
        sk = normalize_title_skeleton(str(r.get("title") or ""))
        if len(sk) >= 10:
            is_unmerged_closed = not bool(r.get("merged_at") or r.get("state") == "merged")
            skeleton_items.setdefault(sk, []).append((f"PR#{r.get('number')}", is_unmerged_closed))

    quota_throttled_count = 0
    max_compile_single_pr = 0
    fast_auto_compile_count = 0
    violation_notes: list[str] = []
    evidence_samples: list[str] = []

    actionable_items = 0
    response_workdays_samples: list[float] = []
    effective_responses = 0
    followup_required = 0
    followup_completed = 0

    single_repo_compile_events: list[tuple[str, datetime]] = []  # (target_id, dt)

    # Analyze PR details
    for num_str, det in pr_details.items():
        head = det.get("head") if isinstance(det.get("head"), dict) else next(
            (r for r in own_prs if str(r.get("number")) == str(num_str)), {}
        )
        if not isinstance(head, dict):
            continue
        pr_created = parse_iso_utc(head.get("created_at"))
        if pr_created and pr_created > now:
            continue
        is_pr_closed_unmerged = (head.get("state") == "closed" and not head.get("merged_at"))
        is_pr_merged = bool(head.get("merged_at") or head.get("state") == "merged")

        pr_close_dt = parse_iso_utc(head.get("closed_at") or head.get("updated_at") or head.get("created_at"))
        is_pr_in_window = _in_t_window(pr_close_dt)

        cmts = det.get("comments") if isinstance(det.get("comments"), list) else []
        logs = det.get("operate_logs") if isinstance(det.get("operate_logs"), list) else []
        commits = det.get("commits") if isinstance(det.get("commits"), list) else []

        closers_low = _extract_closers_from_logs(logs, now=now, author_low=handle_low)
        allowed_gov_actors = trusted_gov_low | closers_low

        # #09: Only genuine push/commit logs reset `/compile` streak, deduplicated by second!
        log_commit_times = {
            dt.replace(microsecond=0)
            for dt in (
                parse_iso_utc(lg.get("created_at"))
                for lg in logs
                if isinstance(lg, dict) and _is_genuine_push_log(lg)
            )
            if dt is not None and dt <= now
        }
        commit_times = sorted(
            log_commit_times
            | {
                dt.replace(microsecond=0)
                for dt in (
                    parse_iso_utc(((cm.get("commit") or {}).get("committer") or {}).get("date") or cm.get("created_at"))
                    for cm in commits
                    if isinstance(cm, dict)
                )
                if dt is not None and dt <= now
            }
        )

        sorted_cmts = sorted(
            [c for c in cmts if isinstance(c, dict)],
            key=lambda x: parse_iso_utc(x.get("created_at")) or datetime.fromtimestamp(0, tz=timezone.utc),
        )

        timeline: list[tuple[datetime, str, dict[str, Any]]] = []
        for cdt in commit_times:
            timeline.append((cdt, "commit_push", {}))
        for c in sorted_cmts:
            cdt = parse_iso_utc(c.get("created_at")) or datetime.fromtimestamp(0, tz=timezone.utc)
            if cdt <= now:
                timeline.append((cdt, "comment", c))
        timeline.sort(key=lambda item: (item[0], 0 if item[1] == "commit_push" else 1))

        compile_streak = 0
        throttled_this_pr = False
        rejected_logged_this_pr = False
        open_review_requests: list[datetime] = []

        for ev_dt, ev_kind, c in timeline:
            if ev_kind == "commit_push":
                compile_streak = 0
                # A code push after pending in-window review comments counts as addressing pending requests (R2-10)
                if open_review_requests:
                    for req_dt in open_review_requests:
                        if ev_dt > req_dt:
                            response_workdays_samples.append(count_workdays_between(req_dt, ev_dt))
                            effective_responses += 1
                            if not is_pr_merged:
                                followup_completed += 1
                    open_review_requests.clear()
                continue

            c_author = extract_login(c)
            c_low = c_author.lower()
            raw_c_body = str(c.get("body") or "").strip()

            if c_low == handle_low:
                if COMPILE_CMD_RE.match(raw_c_body):
                    compile_streak += 1
                    max_compile_single_pr = max(max_compile_single_pr, compile_streak)
                    single_repo_compile_events.append((f"PR#{num_str}", ev_dt))
                    if pr_created and 0.0 <= (ev_dt - pr_created).total_seconds() <= 10.0:
                        fast_auto_compile_count += 1
                elif not is_trivial_ack_reply(raw_c_body):
                    # Substantive non-trivial author reply (#06, R2-10, R2-11)
                    if open_review_requests:
                        for req_dt in open_review_requests:
                            if ev_dt > req_dt:
                                response_workdays_samples.append(count_workdays_between(req_dt, ev_dt))
                                effective_responses += 1
                                if not is_pr_merged:
                                    followup_completed += 1
                        open_review_requests.clear()
                continue

            if is_bot_handle(c_author):
                continue

            stripped_body = strip_quotes_and_code_blocks(raw_c_body)
            if not stripped_body:
                continue

            # #07, R2-04, R2-10, R2-18: Quota throttle / substantive rejection ONLY on in-window closed-unmerged PRs,
            # by verified authoritative actor (never empty-set visitor fallback!), redact emails BEFORE slicing!
            actor_authorized = c_low in allowed_gov_actors
            if is_pr_closed_unmerged and is_pr_in_window and _in_t_window(ev_dt) and actor_authorized:
                redacted_body = redact_emails(stripped_body)
                if not throttled_this_pr and QUOTA_THROTTLE_PATTERNS.search(stripped_body):
                    throttled_this_pr = True
                    quota_throttled_count += 1
                    note = redact_emails(f"PR#{num_str} 触发 SIG 在途配额限流关单（@{c_author}）")
                    if note not in violation_notes:
                        violation_notes.append(note)
                    evidence_samples.append(f"PR#{num_str}: {redacted_body[:100]}")
                if not rejected_logged_this_pr and SUBSTANTIVE_REJECT_PATTERNS.search(stripped_body):
                    rejected_logged_this_pr = True
                    evidence_samples.append(f"PR#{num_str} 被驳回（@{c_author}）: {redacted_body[:100]}")

            # #06 & R2-10: Count each distinct actionable review comment whose own timestamp is in T-window
            if _in_t_window(ev_dt) and ACTIONABLE_REVIEW_RE.search(stripped_body):
                actionable_items += 1
                followup_required += 1
                open_review_requests.append(ev_dt)
                if is_pr_merged:
                    followup_completed += 1

        for _unanswered_dt in open_review_requests:
            response_workdays_samples.append(15.0)

    # Analyze Issue details (#06 Issue T3 + #07 authoritative quote-stripped dedup + #08 structured merged link)
    decided_issues_n = 0
    valid_issues_n = 0
    rejected_issues_n = 0
    iss_weight_total = 0.0
    iss_weight_valid = 0.0

    in_window_closed_issue_nums = {int(r["number"]) for r in closed_issues if isinstance(r.get("number"), int)}
    detailed_issue_nums: set[int] = set()

    for num_str, det in issue_details.items():
        head = det.get("head") if isinstance(det.get("head"), dict) else next(
            (r for r in own_issues if str(r.get("number")) == str(num_str)), {}
        )
        if not isinstance(head, dict):
            continue
        inum = head.get("number")
        iss_created = parse_iso_utc(head.get("created_at"))
        if iss_created and iss_created > now:
            continue

        cmts = det.get("comments") if isinstance(det.get("comments"), list) else []
        logs = det.get("operate_logs") if isinstance(det.get("operate_logs"), list) else []
        sorted_cmts = sorted(
            [c for c in cmts if isinstance(c, dict)],
            key=lambda x: parse_iso_utc(x.get("created_at")) or datetime.fromtimestamp(0, tz=timezone.utc),
        )

        # #06 & R2-10: Track Issue evidence/clarification follow-up requests whose comment timestamp is in T-window
        pending_iss_questions: list[datetime] = []
        for c in sorted_cmts:
            c_dt = parse_iso_utc(c.get("created_at"))
            if not c_dt or c_dt > now:
                continue
            c_author = extract_login(c)
            c_low = c_author.lower()
            raw_c_body = str(c.get("body") or "").strip()
            if c_low == handle_low:
                if not is_trivial_ack_reply(raw_c_body) and pending_iss_questions:
                    for q_dt in pending_iss_questions:
                        if c_dt > q_dt:
                            response_workdays_samples.append(count_workdays_between(q_dt, c_dt))
                            effective_responses += 1
                            followup_completed += 1
                    pending_iss_questions.clear()
                continue
            if is_bot_handle(c_author):
                continue
            stripped_q = strip_quotes_and_code_blocks(raw_c_body)
            if _in_t_window(c_dt) and stripped_q and re.search(r"(请补充|请提供|复现步骤|环境信息|\?$|？$)", stripped_q):
                actionable_items += 1
                followup_required += 1
                pending_iss_questions.append(c_dt)
        for _unans in pending_iss_questions:
            response_workdays_samples.append(15.0)

        if head.get("state") == "open" or (isinstance(inum, int) and inum not in in_window_closed_issue_nums):
            continue
        if isinstance(inum, int):
            detailed_issue_nums.add(inum)

        # Check chronologically active structured issue->MR link in Issue operate_logs (#08, R2-05)
        has_merged_pr = isinstance(inum, int) and inum in merged_issue_links
        if not has_merged_pr:
            active_mr_nums = _resolve_active_structured_links(logs, now=now)
            if active_mr_nums & merged_pr_nums:
                has_merged_pr = True

        labels_low = {
            str(lb.get("name") if isinstance(lb, dict) else lb).strip().lower()
            for lb in (head.get("labels") or [])
        }
        issue_state_str = str(head.get("issue_state") or "").strip()
        closers_low = _extract_closers_from_logs(logs, now=now, author_low=handle_low)
        allowed_gov_actors = trusted_gov_low | closers_low

        is_rejected = (not has_merged_pr) and (issue_state_str == "已拒绝" or bool(labels_low & REJECT_LABELS))
        is_throttled = False
        reject_snippet = ""

        if not has_merged_pr:
            for lg in logs:
                if not isinstance(lg, dict):
                    continue
                lg_dt = parse_iso_utc(lg.get("created_at"))
                if lg_dt is not None and lg_dt > now:
                    continue
                act = str(lg.get("action_type") or lg.get("icon") or "").strip().lower()
                if act in CLOSE_LOG_ACTIONS and "已拒绝" in str(lg.get("content") or ""):
                    is_rejected = True

            # #07, R2-04, R2-18: Only non-bot authoritative actors (`<= now`) on closed issues without a merged fix PR
            # can mark rejected/throttled, deduped 1x per issue, email-redacted BEFORE slicing!
            for c in sorted_cmts:
                c_dt = parse_iso_utc(c.get("created_at"))
                if c_dt is not None and (c_dt > now or not _in_t_window(c_dt)):
                    continue
                c_author = extract_login(c)
                c_low = c_author.lower()
                if c_low == handle_low or is_bot_handle(c_author):
                    continue
                if c_low not in allowed_gov_actors:
                    continue
                stripped_body = strip_quotes_and_code_blocks(str(c.get("body") or ""))
                if not stripped_body:
                    continue
                redacted_body = redact_emails(stripped_body)
                if not is_throttled and QUOTA_THROTTLE_PATTERNS.search(stripped_body):
                    is_throttled = True
                    is_rejected = True
                    quota_throttled_count += 1
                    reject_snippet = redacted_body[:100]
                elif not is_rejected and SUBSTANTIVE_REJECT_PATTERNS.search(stripped_body):
                    is_rejected = True
                    reject_snippet = redacted_body[:100]

        dt = parse_iso_utc(head.get("finished_at") or head.get("closed_at") or head.get("updated_at") or head.get("created_at"))
        age_d = max(0.0, (now - dt).total_seconds() / 86400.0) if dt else 30.0
        w = exponential_time_decay_weight(age_d, half_life_days)
        sk = normalize_title_skeleton(str(head.get("title") or ""))

        if has_merged_pr:
            decided_issues_n += 1
            valid_issues_n += 1
            iss_weight_total += w
            iss_weight_valid += w
            if len(sk) >= 10:
                skeleton_items.setdefault(sk, []).append((f"ISS#{num_str}", False))
        elif is_rejected or is_throttled:
            decided_issues_n += 1
            rejected_issues_n += 1
            iss_weight_total += w
            if len(sk) >= 10:
                skeleton_items.setdefault(sk, []).append((f"ISS#{num_str}", True))
            if reject_snippet:
                evidence_samples.append(f"Issue#{num_str} 关闭实证: {reject_snippet}")
            if is_throttled:
                note = f"Issue#{num_str} 触发 SIG 在途 15 单上限被清理"
                if note not in violation_notes:
                    violation_notes.append(note)

    # Remaining closed issues without fetched detail: ONLY classify when explicit platform `已拒绝`/reject-label OR confirmed merged PR link (#12)!
    for r in closed_issues:
        inum = r.get("number")
        if isinstance(inum, int) and inum in detailed_issue_nums:
            continue
        sk = normalize_title_skeleton(str(r.get("title") or ""))
        issue_state_str = str(r.get("issue_state") or "").strip()
        labels_low = {
            str(lb.get("name") if isinstance(lb, dict) else lb).strip().lower()
            for lb in (r.get("labels") or [])
        }
        dt = parse_iso_utc(r.get("finished_at") or r.get("closed_at") or r.get("updated_at") or r.get("created_at"))
        age_d = max(0.0, (now - dt).total_seconds() / 86400.0) if dt else 30.0
        w = exponential_time_decay_weight(age_d, half_life_days)

        if isinstance(inum, int) and inum in merged_issue_links:
            decided_issues_n += 1
            valid_issues_n += 1
            iss_weight_total += w
            iss_weight_valid += w
            if len(sk) >= 10:
                skeleton_items.setdefault(sk, []).append((f"ISS#{inum}", False))
        elif issue_state_str == "已拒绝" or (labels_low & REJECT_LABELS):
            decided_issues_n += 1
            rejected_issues_n += 1
            iss_weight_total += w
            if len(sk) >= 10:
                skeleton_items.setdefault(sk, []).append((f"ISS#{inum}", True))
        # Unknown-outcome closed issues are NEVER fabricated as rejected (#12)!

    iss_rate_decayed = (
        round(iss_weight_valid / iss_weight_total, 4)
        if (iss_weight_total > 0 and half_life_days is not None)
        else None
    )

    # Largest template cluster (S5)
    largest_tpl_size = 0
    largest_tpl_rej_rate: float | None = None
    largest_tpl_pat: str | None = None
    for sk, rows in skeleton_items.items():
        if len(rows) > largest_tpl_size:
            largest_tpl_size = len(rows)
            rej_cnt = sum(1 for _, is_bad in rows if is_bad)
            largest_tpl_rej_rate = round(rej_cnt / len(rows), 4)
            largest_tpl_pat = sk

    # #13: Cross-repo activity restricted to recent 30 days & genuine rapid/repeated abuse (no false hits on normal 1x /compile or 40d-old forks!)
    recent_30d_start = now - timedelta(days=30)
    max_24h_forks = 0
    if isinstance(repos_list, list):
        fork_days: Counter[str] = Counter()
        for repo_obj in repos_list:
            if isinstance(repo_obj, dict) and repo_obj.get("fork"):
                fdt = parse_iso_utc(repo_obj.get("created_at"))
                if fdt and recent_30d_start <= fdt <= now:
                    fork_days[fdt.astimezone(timezone(timedelta(hours=8))).strftime("%Y-%m-%d")] += 1
        if fork_days:
            max_24h_forks = fork_days.most_common(1)[0][1]

    hourly_cron_detected = False
    compile_events_all: list[tuple[str, datetime]] = list(single_repo_compile_events)
    recent_mr_opens: dict[str, datetime] = {}
    ext_target_compile_counts: Counter[tuple[str, str]] = Counter()
    ext_repo_fast_compiles: Counter[str] = Counter()

    if isinstance(events_payload, dict) and isinstance(events_payload.get("events"), dict):
        flat_events: list[dict[str, Any]] = []
        for day_items in events_payload["events"].values():
            if isinstance(day_items, list):
                flat_events.extend(x for x in day_items if isinstance(x, dict))
        flat_events.sort(
            key=lambda e: parse_iso_utc(e.get("created_at")) or datetime.fromtimestamp(0, tz=timezone.utc)
        )
        for ev in flat_events:
            edt = parse_iso_utc(ev.get("created_at"))
            if not edt or edt > now:
                continue
            proj = ev.get("project") if isinstance(ev.get("project"), dict) else {}
            repo_ns = str(proj.get("path_with_namespace") or ev.get("project_name") or "").strip()
            target_type = str(ev.get("target_type") or "")
            action_name = str(ev.get("action_name") or "")
            title_txt = str(ev.get("target_title") or "")
            note = ev.get("note") if isinstance(ev.get("note"), dict) else {}
            underlying_id = note.get("noteable_id") if note.get("noteable_id") is not None else ev.get("target_id")
            item_ident = str(underlying_id if underlying_id is not None else title_txt)
            target_key = f"{repo_ns}:{item_ident}"
            is_ext_repo = bool(repo_ns and repo_ns.lower() != repository.lower())

            if action_name == "opened" and target_type in ("MergeRequest", "Issue") and repo_ns:
                recent_mr_opens[target_key] = edt

            nbody = str(note.get("body") or "").strip()
            if COMPILE_CMD_RE.match(nbody):
                compile_events_all.append((target_key, edt))
                if is_ext_repo and edt >= recent_30d_start:
                    ext_target_compile_counts[(repo_ns, target_key)] += 1
                open_dt = recent_mr_opens.get(target_key)
                if open_dt is not None:
                    delta_s = (edt - open_dt).total_seconds()
                    if is_ext_repo:
                        # R2-08: External fast `/compile` (<= 120s) feeds S6 ONLY — never double-counted into target-repo S4!
                        if edt >= recent_30d_start and 0.0 <= delta_s <= 120.0:
                            ext_repo_fast_compiles[repo_ns] += 1
                    elif 0.0 <= delta_s <= 10.0:
                        fast_auto_compile_count += 1

    cross_farming_repos: set[str] = set()
    for r_ns, cnt in ext_repo_fast_compiles.items():
        if cnt >= 1:
            cross_farming_repos.add(r_ns)
    for (r_ns, _t_key), cnt in ext_target_compile_counts.items():
        if cnt >= 3:
            cross_farming_repos.add(r_ns)

    # #10 & R2-07: Dense hourly cron `/compile` check — keep ALL minutes per hour so extra early comments never mask a cron!
    compile_events_all.sort(key=lambda x: x[1])
    for i, (_t_start, dt_start) in enumerate(compile_events_all):
        win_end = dt_start + timedelta(hours=36)
        in_36h = [(t, dt) for t, dt in compile_events_all[i:] if dt <= win_end]
        hour_to_mins: dict[str, set[int]] = {}
        distinct_targets: set[str] = set()
        for t_id, dt_val in in_36h:
            hour_to_mins.setdefault(dt_val.strftime("%Y-%m-%d-%H"), set()).add(dt_val.minute)
            if t_id:
                distinct_targets.add(t_id)
        if len(hour_to_mins) >= 4:
            for anchor in range(60):
                in_band_hours = sum(
                    1
                    for mset in hour_to_mins.values()
                    if any(min((m - anchor) % 60, (anchor - m) % 60) <= 3 for m in mset)
                )
                if in_band_hours >= 4:
                    hourly_cron_detected = True
                    scope_word = "跨事项" if len(distinct_targets) >= 2 else "同事项连续时段"
                    evidence_samples.append(
                        f"36h 内检出{scope_word}整点定时刷 /compile 特征（{in_band_hours} 个不同小时集中在 :{anchor:02d} 分附近触发）"
                    )
                    break
        if hourly_cron_detected:
            break

    open_iss_n = len(open_issues)
    open_pr_n = len(open_prs)
    if quota_throttled_count >= 2 and (open_iss_n >= 10 or open_pr_n >= 8 or max_24h_subs >= 25):
        compliance_status = "active_violation"
    elif quota_throttled_count >= 1:
        compliance_status = "violation_resolved"
    else:
        compliance_status = "clean_or_unknown"

    med_resp_wd = round(float(median(response_workdays_samples)), 2) if response_workdays_samples else None

    # Per-user VIT evaluation window truncation (#01 & Shengbao Sec 3: 20 closed MRs cap)
    vit_pr_window_truncated = prs_list_truncated and closed_prs_n < 20
    vit_iss_window_truncated = issues_list_truncated and len(closed_issues) < 20
    user_history_truncated = bool(vit_pr_window_truncated or vit_iss_window_truncated)

    effective_role_source = role_source if governance_role != "external" else None

    return ContributorProfile(
        handle=norm_handle,
        display_name=display_name,
        account_created_at=created_at_str,
        community_role=governance_role,
        role_active=True,
        affiliation_tier=affiliation_tier,
        affiliation_type=affiliation_type,
        verified_external_expert=False,
        role_authoritative_source=effective_role_source,
        total_prs_submitted=prs_total_header if prs_total_header is not None else len(own_prs),
        open_prs_count=open_pr_n,
        closed_prs_total=closed_prs_n,
        merged_prs_count=len(window_merged_prs),
        closed_unmerged_prs_count=len(window_unmerged_prs),
        pr_completion_rate_decayed=pr_rate_decayed,
        total_issues_submitted=issues_total_header if issues_total_header is not None else len(own_issues),
        open_issues_count=open_iss_n,
        closed_issues_total=len(closed_issues),
        decided_issues_count=decided_issues_n,
        valid_issues_count=valid_issues_n,
        rejected_or_throttled_issues_count=rejected_issues_n,
        issue_validity_rate_decayed=iss_rate_decayed,
        actionable_review_items_count=actionable_items,
        median_response_workdays=med_resp_wd,
        effective_responses_count=effective_responses if actionable_items > 0 else None,
        followup_required_items_count=followup_required,
        followup_completed_items_count=followup_completed if followup_required > 0 else None,
        verifiable_declarations_count=None,
        inconsistent_declarations_count=None,
        compliance_status=compliance_status,
        violation_notes=tuple(redact_emails(n) for n in violation_notes[:12]),
        max_24h_submissions=max_24h_subs,
        sub_2min_intervals_count=sub_2min_count,
        paired_self_issue_pr_burst_count=paired_burst,
        quota_throttled_count=quota_throttled_count,
        max_compile_cmds_single_pr_no_commit=max_compile_single_pr,
        fast_auto_compile_count=fast_auto_compile_count,
        hourly_cron_compile_detected=hourly_cron_detected,
        largest_template_cluster_size=largest_tpl_size,
        largest_template_cluster_reject_rate=largest_tpl_rej_rate,
        largest_template_pattern=largest_tpl_pat,
        max_24h_forked_repos=max_24h_forks,
        cross_repo_farming_repos=tuple(sorted(cross_farming_repos)[:16]),
        evidence_samples=tuple(redact_emails(s) for s in evidence_samples[:12]),
        history_truncated=user_history_truncated,
        details_sampled_only=details_sampled_only,
        decay_half_life_days_used=half_life_days,
    )


def write_sqlite_store(snapshot: dict[str, Any], out_path: Path) -> None:
    """Atomically write a contributor trust SQLite snapshot with guaranteed temp-file cleanup."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{out_path.name}.", suffix=".tmp", dir=str(out_path.parent))
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        conn = sqlite3.connect(str(tmp_path))
        try:
            conn.executescript(SCHEMA_SQL)
            conn.execute(
                "INSERT INTO sync_metadata (key, value) VALUES (?, ?)",
                ("synced_at", str(snapshot.get("synced_at") or "")),
            )
            conn.execute(
                "INSERT INTO sync_metadata (key, value) VALUES (?, ?)",
                (
                    "coverage_json",
                    json.dumps(sanitize_coverage(snapshot.get("coverage"), max_list_items=50_000), ensure_ascii=False),
                ),
            )
            repos_map = snapshot.get("repositories") or {}
            for repo_name, block in repos_map.items():
                for prof in block.get("profiles") or []:
                    conn.execute(
                        "INSERT INTO contributor_profiles (repository, handle, profile_json) VALUES (?, ?, ?)",
                        (repo_name, prof["handle"], json.dumps(prof, ensure_ascii=False)),
                    )
            conn.commit()
        finally:
            conn.close()
        os.replace(tmp_path, out_path)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def sync_contributors_for_repo(
    *,
    client: GitCodeClient,
    repository: str,
    sig_name: str,
    handles: list[str],
    community_repo: str = "cann/community",
    lookback_days: int = 365,
    max_prs_per_user: int = 200,
    max_issues_per_user: int = 200,
    max_pr_details_per_user: int = 30,
    max_issue_details_per_user: int = 30,
) -> dict[str, Any]:
    """Read-only sync of target contributors in `repository` + public cross-repo summary (#16, #17, #25)."""
    for param_name, param_val in (
        ("lookback_days", lookback_days),
        ("max_prs_per_user", max_prs_per_user),
        ("max_issues_per_user", max_issues_per_user),
        ("max_pr_details_per_user", max_pr_details_per_user),
        ("max_issue_details_per_user", max_issue_details_per_user),
    ):
        if isinstance(param_val, bool) or not isinstance(param_val, int) or param_val < 1:
            raise TrustGateError(f"{param_name} 须为 >= 1 的正整数。", code="input_error")

    now = datetime.now(timezone.utc)
    synced_at = now.strftime("%Y-%m-%dT%H:%M:%SZ")

    sig_yaml = client.get_file_text(community_repo, f"CANN/sigs/{sig_name}/sig-info.yaml") or ""
    sig_readme = client.get_file_text(community_repo, f"CANN/sigs/{sig_name}/README.md") or ""
    roster = parse_owners_yaml_roster(sig_yaml, repository, platform="gitcode")
    gov_map = roster.identities
    # #16: Only supplement maintainers from SIG README when sig-info.yaml did NOT explicitly declare `maintainers:`
    readme_maintainers = (
        set()
        if roster.declares_maintainers_key
        else {h.lower() for h in parse_sig_readme_maintainers(sig_readme)}
    )
    trusted_gov_handles = set(gov_map.keys()) | readme_maintainers

    profiles_out: list[dict[str, Any]] = []
    truncated_users: list[str] = []
    details_sampled_users: list[str] = []
    endpoint_error_users: list[str] = []
    cross_repo_ok_all = True

    for raw_h in handles:
        h = normalize_handle(raw_h)
        hk = h.lower()
        user_had_error = False
        user_details_sampled = False

        _, u_obj = client.get_json(f"/users/{h}")
        if not isinstance(u_obj, dict):
            user_had_error = True
            u_obj = None

        prs, pr_tot, trunc_p = client.list_paginated(
            f"/repos/{repository}/pulls",
            params={"state": "all", "author": h},
            max_items=max_prs_per_user,
        )
        issues, iss_tot, trunc_i = client.list_paginated(
            f"/repos/{repository}/issues",
            params={"state": "all", "creator": h},
            max_items=max_issues_per_user,
        )

        if len(prs) > max_pr_details_per_user or len(issues) > max_issue_details_per_user:
            user_details_sampled = True

        pr_details: dict[str, dict[str, Any]] = {}
        for pr in prs[:max_pr_details_per_user]:
            num = pr.get("number")
            if isinstance(num, int):
                cmts, _, cmts_trunc = client.list_paginated(
                    f"/repos/{repository}/pulls/{num}/comments",
                    params={},
                    max_items=200,
                )
                logs, _, logs_trunc = client.list_paginated(
                    f"/repos/{repository}/pulls/{num}/operate_logs",
                    params={},
                    max_items=200,
                )
                commits, _, commits_trunc = client.list_paginated(
                    f"/repos/{repository}/pulls/{num}/commits",
                    params={},
                    max_items=100,
                )
                if cmts_trunc or logs_trunc or commits_trunc:
                    user_details_sampled = True
                pr_details[str(num)] = {
                    "head": pr,
                    "comments": cmts,
                    "operate_logs": logs,
                    "commits": commits,
                }

        issue_details: dict[str, dict[str, Any]] = {}
        for iss in issues[:max_issue_details_per_user]:
            num = iss.get("number")
            if isinstance(num, int):
                cmts, _, cmts_trunc = client.list_paginated(
                    f"/repos/{repository}/issues/{num}/comments",
                    params={},
                    max_items=200,
                )
                logs, _, logs_trunc = client.list_paginated(
                    f"/repos/{repository}/issues/{num}/operate_logs",
                    params={},
                    max_items=200,
                )
                if cmts_trunc or logs_trunc:
                    user_details_sampled = True
                issue_details[str(num)] = {
                    "head": iss,
                    "comments": cmts,
                    "operate_logs": logs,
                }

        repos_list, _, repos_trunc = client.list_paginated(
            f"/users/{h}/repos",
            params={},
            max_items=200,
            per_page=50,
        )
        if repos_trunc:
            cross_repo_ok_all = False
            user_details_sampled = True

        _, events_payload = client.get_json(f"/users/{h}/events", {"per_page": 100, "page": 1})
        events_dict = events_payload.get("events") if isinstance(events_payload, dict) else None
        events_valid = isinstance(events_dict, dict) and all(
            isinstance(day_rows, list) and all(isinstance(ev, dict) for ev in day_rows)
            for day_rows in events_dict.values()
        )
        if not events_valid:
            cross_repo_ok_all = False
            user_had_error = True
            events_payload = None

        gov = gov_map.get(hk)
        if gov:
            role = gov.community_role
            role_src: str | None = "cann_sig_yaml"
            if hk in readme_maintainers and role == "committer":
                role = "maintainer"
                role_src = "cann_sig_yaml_plus_readme"
            aff_tier = gov.affiliation_tier
            aff_type = gov.affiliation_type
        elif hk in readme_maintainers:
            role = "maintainer"
            role_src = "cann_sig_readme"
            aff_tier = "unverified"
            aff_type = None
        else:
            role = "external"
            role_src = None
            aff_tier = "unverified"
            aff_type = None

        prof = aggregate_contributor_profile_from_raw(
            handle=h,
            repository=repository,
            now=now,
            user_obj=u_obj,
            prs=prs,
            prs_total_header=pr_tot,
            issues=issues,
            issues_total_header=iss_tot,
            pr_details=pr_details,
            issue_details=issue_details,
            repos_list=repos_list,
            events_payload=events_payload,
            governance_role=role,
            role_source=role_src,
            affiliation_tier=aff_tier,
            affiliation_type=aff_type,
            trusted_governance_handles=trusted_gov_handles,
            lookback_days=lookback_days,
            prs_list_truncated=trunc_p,
            issues_list_truncated=trunc_i,
            details_sampled_only=user_details_sampled,
        )
        if prof.history_truncated:
            truncated_users.append(h)
        if user_details_sampled:
            details_sampled_users.append(h)
        if user_had_error:
            endpoint_error_users.append(h)
        profiles_out.append(prof.to_canonical_dict())

    return {
        "schema_version": "1.1",
        "synced_at": synced_at,
        "coverage": {
            "repository": repository,
            "sig_name": sig_name,
            "contributors_synced": len(profiles_out),
            "history_lookback_days": lookback_days,
            "max_prs_per_user": max_prs_per_user,
            "max_issues_per_user": max_issues_per_user,
            "max_pr_details_per_user": max_pr_details_per_user,
            "max_issue_details_per_user": max_issue_details_per_user,
            "history_window_truncated_users": truncated_users,
            "details_sampled_users": details_sampled_users,
            "endpoint_error_users": endpoint_error_users,
            "cross_repo_public_summary_included": cross_repo_ok_all,
            "private_emails_redacted": True,
            "api_requests": client.request_count,
        },
        "repositories": {
            repository: {
                "profiles": profiles_out,
            }
        },
    }
