"""Validated domain models and policy configuration for contributor trust & anti-abuse admission gate (v0.3.0).

Aligned with `可信画像设计(4).md`:
- Four top-level dimensions: 身份清晰度 (T1-T2) · 参与态度 (T3-T5) · 交付质量 (T6) · 社区认可度 (T7-T8)
- Three-tier evaluation mechanism: 红线项 (redline) · 建议项 (advisory) · 优选项 (preferred)
- Issue + PR dual-track coverage, S1-S6 machine anti-abuse detectors, and high-potential talent cultivation nomination.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import math
import re
from typing import Any

from .errors import TrustGateError

HANDLE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.\-]{0,127}$")
REPO_RE = re.compile(r"^[A-Za-z0-9_.\-]+/[A-Za-z0-9_.\-]+$")
SURROGATE_RE = re.compile(r"[\ud800-\udfff]")

MAX_SAFE_COUNT = 1_000_000_000
MAX_SAFE_FLOAT = 1_000_000_000.0

VALID_LLM_MODES = frozenset({"hybrid", "deterministic", "classify_only", "advisory_only"})
VALID_KINDS = frozenset({"issue", "pr"})
VALID_STATIC_CHECK_STATUSES = frozenset(
    {
        "not_run",
        "passed_first_try",
        "remediated_pass",
        "failed_pending",
        "ignored_all_bot_findings",
    }
)
VALID_ROLES = frozenset(
    {
        "maintainer",
        "committer",
        "sig_member",
        "org_member",
        "other_repo_role",
        "external",
    }
)
VALID_AFFILIATION_TIERS = frozenset(
    {
        "lead_org",
        "partner_org",
        "unrelated_or_expired",
        "unverified",
    }
)
VALID_COMPLIANCE_STATUSES = frozenset(
    {
        "clean_or_unknown",
        "violation_resolved",
        "active_violation",
        "banned_or_revoked",
    }
)
VALID_PARTICIPATION_NATURES = frozenset({"duty_assigned", "voluntary"})


def _reject_lone_surrogates(text: str, field_name: str) -> str:
    if SURROGATE_RE.search(text):
        raise TrustGateError(f"{field_name} 包含非法孤立 UTF-16 代理项字符。", code="input_error")
    return text


def normalize_handle(raw: Any, *, field_name: str = "handle", required: bool = True) -> str:
    """Strip leading `@` and surrounding whitespace, validating platform handle syntax."""
    if raw is None:
        if required:
            raise TrustGateError(f"{field_name} 不能为空。", code="input_error")
        return ""
    if not isinstance(raw, str):
        raise TrustGateError(f"{field_name} 须为字符串。", code="input_error")
    _reject_lone_surrogates(raw, field_name)
    cleaned = re.sub(r"^@+\s*", "", raw.strip()).strip()
    if not cleaned:
        if required:
            raise TrustGateError(f"{field_name} 不能为空。", code="input_error")
        return ""
    if not HANDLE_RE.match(cleaned):
        raise TrustGateError(f"{field_name} 账号格式非法：{cleaned!r}", code="input_error")
    return cleaned


def _strict_bool(val: Any, name: str, *, default: bool | None = False) -> bool | None:
    if val is None:
        return default
    if not isinstance(val, bool):
        raise TrustGateError(f"{name} 须为布尔值（true/false）。", code="input_error")
    return val


def _opt_nonneg_int(val: Any, name: str) -> int | None:
    if val is None:
        return None
    if isinstance(val, bool) or not isinstance(val, int) or val < 0 or val > MAX_SAFE_COUNT:
        raise TrustGateError(f"{name} 须为 [0, {MAX_SAFE_COUNT}] 范围内的整数或 null。", code="input_error")
    return val


def _opt_nonneg_float(val: Any, name: str) -> float | None:
    if val is None:
        return None
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        raise TrustGateError(f"{name} 须为 [0, {MAX_SAFE_FLOAT:g}] 范围内的有限数值或 null。", code="input_error")
    if isinstance(val, int) and (val < 0 or val > MAX_SAFE_COUNT):
        raise TrustGateError(f"{name} 须为 [0, {MAX_SAFE_FLOAT:g}] 范围内的有限数值或 null。", code="input_error")
    fval = float(val)
    if not math.isfinite(fval) or fval < 0.0 or fval > MAX_SAFE_FLOAT:
        raise TrustGateError(f"{name} 须为 [0, {MAX_SAFE_FLOAT:g}] 范围内的有限数值或 null。", code="input_error")
    return fval


def _opt_ratio(val: Any, name: str) -> float | None:
    num = _opt_nonneg_float(val, name)
    if num is not None and num > 1.000001:
        raise TrustGateError(f"{name} 比例须在 [0.0, 1.0] 范围内。", code="input_error")
    return min(1.0, num) if num is not None else None


def _check_part_le_whole(part: int | None, whole: int | None, part_name: str, whole_name: str) -> None:
    if part is not None and whole is not None and part > whole:
        raise TrustGateError(f"{part_name} ({part}) 不能大于 {whole_name} ({whole})。", code="input_error")


@dataclass(frozen=True)
class StaticCheckContext:
    """Current submission's static check / Review Skill fulfillment state."""

    status: str = "not_run"
    findings_total: int | None = None
    findings_resolved: int | None = None
    findings_ignored: int | None = None
    skill_id: str | None = None

    def is_verified_remediation(self) -> bool:
        """Grant static-check remediation credit ONLY when >=1 real finding existed and ALL were resolved (0 ignored)."""
        if self.status != "remediated_pass":
            return False
        if self.findings_total is None or self.findings_resolved is None:
            return False
        if self.findings_total < 1:
            return False
        if self.findings_resolved != self.findings_total:
            return False
        if (self.findings_ignored or 0) != 0:
            return False
        return True

    @classmethod
    def from_dict(cls, raw: Any) -> StaticCheckContext:
        if raw is None:
            return cls()
        if not isinstance(raw, dict):
            raise TrustGateError("work_item.static_check 须为对象。", code="input_error")
        allowed = {"status", "findings_total", "findings_resolved", "findings_ignored", "skill_id"}
        unknown = set(raw) - allowed
        if unknown:
            raise TrustGateError(f"work_item.static_check 含未知字段：{sorted(unknown)}", code="input_error")
        status_raw = raw.get("status", "not_run")
        if not isinstance(status_raw, str):
            raise TrustGateError("work_item.static_check.status 须为字符串。", code="input_error")
        status = status_raw.strip()
        if status not in VALID_STATIC_CHECK_STATUSES:
            raise TrustGateError(
                f"work_item.static_check.status 须为 {sorted(VALID_STATIC_CHECK_STATUSES)} 之一。",
                code="input_error",
            )
        skill_id = raw.get("skill_id")
        if skill_id is not None and (not isinstance(skill_id, str) or len(skill_id) > 128):
            raise TrustGateError("work_item.static_check.skill_id 须为不超过 128 字符的字符串。", code="input_error")

        tot = _opt_nonneg_int(raw.get("findings_total"), "static_check.findings_total")
        res = _opt_nonneg_int(raw.get("findings_resolved"), "static_check.findings_resolved")
        ign = _opt_nonneg_int(raw.get("findings_ignored"), "static_check.findings_ignored")
        _check_part_le_whole(res, tot, "static_check.findings_resolved", "static_check.findings_total")
        _check_part_le_whole(ign, tot, "static_check.findings_ignored", "static_check.findings_total")
        if tot is not None and res is not None and ign is not None and (res + ign > tot):
            raise TrustGateError(
                "static_check.findings_resolved + findings_ignored 不能大于 findings_total。",
                code="input_error",
            )

        return cls(
            status=status,
            findings_total=tot,
            findings_resolved=res,
            findings_ignored=ign,
            skill_id=_reject_lone_surrogates(skill_id.strip(), "static_check.skill_id")
            if isinstance(skill_id, str) and skill_id.strip()
            else None,
        )


@dataclass(frozen=True)
class WorkItem:
    """Incoming Issue or PR waiting for admission or Compile queue gating."""

    platform: str
    repository: str
    kind: str
    number: int
    author: str
    title: str = ""
    body: str = ""
    raw_title: str = ""
    raw_body: str = ""
    created_at: str | None = None
    labels: tuple[str, ...] = ()
    changed_files: tuple[str, ...] = ()
    static_check: StaticCheckContext = field(default_factory=StaticCheckContext)

    @classmethod
    def from_dict(cls, raw: Any) -> WorkItem:
        if not isinstance(raw, dict):
            raise TrustGateError("work_item 须为对象。", code="input_error")
        allowed = {
            "platform",
            "repository",
            "kind",
            "number",
            "author",
            "title",
            "body",
            "created_at",
            "labels",
            "changed_files",
            "static_check",
        }
        unknown = set(raw) - allowed
        if unknown:
            raise TrustGateError(f"work_item 含未知字段：{sorted(unknown)}", code="input_error")

        platform = str(raw.get("platform") or "gitcode").strip().lower()
        if not platform or len(platform) > 64:
            raise TrustGateError("work_item.platform 非法。", code="input_error")

        repo = str(raw.get("repository") or "").strip()
        if not REPO_RE.match(repo):
            raise TrustGateError("work_item.repository 须符合 owner/repo 格式。", code="input_error")

        kind = str(raw.get("kind") or "").strip().lower()
        if kind not in VALID_KINDS:
            raise TrustGateError('work_item.kind 须为 "issue" 或 "pr"。', code="input_error")

        number = raw.get("number")
        if isinstance(number, bool) or not isinstance(number, int) or number < 1 or number > MAX_SAFE_COUNT:
            raise TrustGateError("work_item.number 须为有效正整数。", code="input_error")

        author = normalize_handle(raw.get("author"), field_name="work_item.author", required=True)

        raw_title = raw.get("title") if raw.get("title") is not None else ""
        raw_body = raw.get("body") if raw.get("body") is not None else ""
        if not isinstance(raw_title, str) or not isinstance(raw_body, str):
            raise TrustGateError("work_item.title 与 body 须为字符串。", code="input_error")
        _reject_lone_surrogates(raw_title, "work_item.title")
        _reject_lone_surrogates(raw_body, "work_item.body")

        created_at = raw.get("created_at")
        if created_at is not None and (not isinstance(created_at, str) or not created_at.strip()):
            raise TrustGateError("work_item.created_at 须为非空 ISO 时间字符串或 null。", code="input_error")

        labels_raw = raw.get("labels") or []
        if not isinstance(labels_raw, list) or any(not isinstance(x, str) for x in labels_raw):
            raise TrustGateError("work_item.labels 须为字符串数组。", code="input_error")
        files_raw = raw.get("changed_files") or []
        if not isinstance(files_raw, list) or any(not isinstance(x, str) for x in files_raw):
            raise TrustGateError("work_item.changed_files 须为字符串数组。", code="input_error")

        return cls(
            platform=platform,
            repository=repo,
            kind=kind,
            number=number,
            author=author,
            title=raw_title.strip(),
            body=raw_body.strip(),
            raw_title=raw_title,
            raw_body=raw_body,
            created_at=created_at.strip() if isinstance(created_at, str) else None,
            labels=tuple(_reject_lone_surrogates(x.strip(), "work_item.labels") for x in labels_raw if x.strip()),
            changed_files=tuple(
                _reject_lone_surrogates(x.strip(), "work_item.changed_files") for x in files_raw if x.strip()
            ),
            static_check=StaticCheckContext.from_dict(raw.get("static_check")),
        )


@dataclass(frozen=True)
class ContributorProfile:
    """Read-only contributor trust & behavioral profile (4-Dimension T1..T8 + S1..S6 anti-abuse evidence)."""

    handle: str
    display_name: str = ""
    account_created_at: str | None = None

    # Dimension 1 (身份清晰度: T1 个人身份 & T2 所属单位) + Dimension 4 (T7.1 社区席位)
    community_role: str = "external"  # maintainer | committer | sig_member | org_member | other_repo_role | external
    role_active: bool = True
    real_name_verified: bool | None = None  # T1.1 个人实名 (preferred)
    participation_nature: str | None = None  # T1.2 参与性质: duty_assigned | voluntary (preferred)
    personal_banned: bool = False  # T1.3 个人禁令 (redline)
    identity_falsified: bool = False  # T1.4 身份造假 (redline)
    affiliation_tier: str = "unverified"  # T2.1/T2.2: lead_org | partner_org | unrelated_or_expired | unverified
    affiliation_type: str | None = None  # enterprise | university | research_institute | individual
    org_banned: bool = False  # T2.3 单位禁令 (redline)
    verified_external_expert: bool = False
    role_authoritative_source: str | None = None

    # Dimension 3 (交付质量: T6 交付可靠性 — PR + Issue dual track) & Dimension 2 (T5.1 交付数量)
    total_prs_submitted: int | None = None
    open_prs_count: int | None = None
    closed_prs_total: int | None = None
    merged_prs_count: int | None = None
    closed_unmerged_prs_count: int | None = None
    pr_completion_rate_decayed: float | None = None
    first_pass_ci_rate: float | None = None  # T6.2 测试首次通过情况 (advisory)
    review_rework_rate: float | None = None  # T6.3 评审返工比例 (advisory)
    attributed_regressions_resolved: int = 0  # T6.4 交付后缺陷 (已修复)
    attributed_regressions_unresolved: int = 0  # T6.4 交付后缺陷 (未解决)

    total_issues_submitted: int | None = None
    open_issues_count: int | None = None
    closed_issues_total: int | None = None
    decided_issues_count: int | None = None
    valid_issues_count: int | None = None
    rejected_or_throttled_issues_count: int | None = None
    issue_validity_rate_decayed: float | None = None

    # Dimension 2 (参与态度: T3 响应跟进, T4 诚信守规, T5 社区投入)
    actionable_review_items_count: int | None = None
    median_response_workdays: float | None = None  # T3.1 响应及时性 (advisory)
    effective_responses_count: int | None = None  # T3.2 跟进落实 (advisory)
    followup_required_items_count: int | None = None
    followup_completed_items_count: int | None = None  # T3.2 跟进落实 (advisory)

    verifiable_declarations_count: int | None = None
    inconsistent_declarations_count: int | None = None  # T4.1 陈述真实性 (advisory)
    compliance_status: str = "clean_or_unknown"  # clean_or_unknown | violation_resolved | active_violation | banned_or_revoked
    cla_dco_signed: bool | None = None  # T4.3 社区文化遵守 (preferred)
    confirmed_malicious_behavior: bool = False  # T4.4 恶意行为 (redline)
    violation_notes: tuple[str, ...] = ()

    active_months_count: int | None = None  # T5.2 参与持续性 (preferred)
    activity_types_count: int | None = None  # T5.4 活动投入 (preferred)
    activity_highest_depth: str | None = None  # None | participated | produced_outcome | organized_or_mentored
    peer_help_comments_count: int | None = None  # T5.3 社区互助 & T8.2 互助评价
    peer_help_accepted_count: int | None = None
    peer_help_multi_thread_multi_week: bool | None = None

    # Dimension 4 (社区认可度: T7 正式评价 & T8 成员反馈)
    community_honors_count: int | None = None  # T7.2 社区荣誉 (preferred)
    formal_sanctions_count: int = 0  # T7.3 正式处分 (advisory)
    positive_delivery_feedback_count: int | None = None  # T8.1 交付评价 (advisory)
    negative_delivery_feedback_count: int | None = None  # T8.1 交付评价 (advisory)

    # S1..S6 Anti-Abuse / Machine Points-Farming Empirical Signals (feed T4.4 redline & queue hold)
    max_24h_submissions: int = 0
    sub_2min_intervals_count: int = 0
    paired_self_issue_pr_burst_count: int = 0
    quota_throttled_count: int = 0
    max_compile_cmds_single_pr_no_commit: int = 0
    fast_auto_compile_count: int = 0
    hourly_cron_compile_detected: bool = False
    largest_template_cluster_size: int = 0
    largest_template_cluster_reject_rate: float | None = None
    largest_template_pattern: str | None = None
    max_24h_forked_repos: int = 0
    cross_repo_farming_repos: tuple[str, ...] = ()
    evidence_samples: tuple[str, ...] = ()

    # Per-user window/detail completeness metadata
    history_truncated: bool = False
    details_sampled_only: bool = False
    decay_half_life_days_used: float | None = 180.0

    @classmethod
    def from_dict(cls, raw: Any) -> ContributorProfile:
        if not isinstance(raw, dict):
            raise TrustGateError("profile 条目须为对象。", code="input_error")
        handle = normalize_handle(raw.get("handle"), field_name="profile.handle", required=True)

        def _opt_clean_str(key: str, max_len: int, default: str | None = None) -> str | None:
            v = raw.get(key)
            if v is None:
                return default
            if not isinstance(v, str):
                raise TrustGateError(f"profile.{key} 须为字符串或 null。", code="input_error")
            _reject_lone_surrogates(v, f"profile.{key}")
            s = v.strip()[:max_len]
            return s if s else default

        role = (_opt_clean_str("community_role", 64, "external") or "external").lower()
        if role not in VALID_ROLES:
            raise TrustGateError(f"profile.community_role 非法：{role!r}", code="input_error")
        aff_tier = (_opt_clean_str("affiliation_tier", 64, "unverified") or "unverified").lower()
        if aff_tier not in VALID_AFFILIATION_TIERS:
            raise TrustGateError(f"profile.affiliation_tier 非法：{aff_tier!r}", code="input_error")
        comp_status = (_opt_clean_str("compliance_status", 64, "clean_or_unknown") or "clean_or_unknown").lower()
        if comp_status not in VALID_COMPLIANCE_STATUSES:
            raise TrustGateError(f"profile.compliance_status 非法：{comp_status!r}", code="input_error")

        part_nature = _opt_clean_str("participation_nature", 64, None)
        if part_nature is not None:
            part_nature = part_nature.lower()
            if part_nature not in VALID_PARTICIPATION_NATURES:
                raise TrustGateError(f"profile.participation_nature 非法：{part_nature!r}", code="input_error")

        depth = raw.get("activity_highest_depth")
        if depth is not None:
            if not isinstance(depth, str):
                raise TrustGateError("profile.activity_highest_depth 须为字符串或 null。", code="input_error")
            depth = depth.strip().lower()
            if depth not in {"participated", "produced_outcome", "organized_or_mentored"}:
                raise TrustGateError(f"profile.activity_highest_depth 非法：{depth!r}", code="input_error")

        def _str_tuple(key: str, cap: int = 32, max_len: int = 240) -> tuple[str, ...]:
            items = raw.get(key) or []
            if not isinstance(items, list) or any(not isinstance(x, str) for x in items):
                raise TrustGateError(f"profile.{key} 须为字符串数组。", code="input_error")
            return tuple(_reject_lone_surrogates(x.strip()[:max_len], f"profile.{key}") for x in items[:cap] if x.strip())

        closed_prs = _opt_nonneg_int(raw.get("closed_prs_total"), "closed_prs_total")
        merged_prs = _opt_nonneg_int(raw.get("merged_prs_count"), "merged_prs_count")
        unmerged_prs = _opt_nonneg_int(raw.get("closed_unmerged_prs_count"), "closed_unmerged_prs_count")
        _check_part_le_whole(merged_prs, closed_prs, "merged_prs_count", "closed_prs_total")
        _check_part_le_whole(unmerged_prs, closed_prs, "closed_unmerged_prs_count", "closed_prs_total")
        if closed_prs is not None and merged_prs is not None and unmerged_prs is not None:
            if merged_prs + unmerged_prs > closed_prs:
                raise TrustGateError(
                    "merged_prs_count + closed_unmerged_prs_count 不能大于 closed_prs_total。",
                    code="input_error",
                )

        closed_iss = _opt_nonneg_int(raw.get("closed_issues_total"), "closed_issues_total")
        decided_iss = _opt_nonneg_int(raw.get("decided_issues_count"), "decided_issues_count")
        valid_iss = _opt_nonneg_int(raw.get("valid_issues_count"), "valid_issues_count")
        rej_iss = _opt_nonneg_int(raw.get("rejected_or_throttled_issues_count"), "rejected_or_throttled_issues_count")
        _check_part_le_whole(decided_iss, closed_iss, "decided_issues_count", "closed_issues_total")
        _check_part_le_whole(valid_iss, decided_iss, "valid_issues_count", "decided_issues_count")
        _check_part_le_whole(rej_iss, decided_iss, "rejected_or_throttled_issues_count", "decided_issues_count")
        if decided_iss is not None and valid_iss is not None and rej_iss is not None:
            if valid_iss + rej_iss > decided_iss:
                raise TrustGateError(
                    "valid_issues_count + rejected_or_throttled_issues_count 不能大于 decided_issues_count。",
                    code="input_error",
                )

        act_rev = _opt_nonneg_int(raw.get("actionable_review_items_count"), "actionable_review_items_count")
        eff_resp = _opt_nonneg_int(raw.get("effective_responses_count"), "effective_responses_count")
        _check_part_le_whole(eff_resp, act_rev, "effective_responses_count", "actionable_review_items_count")

        foll_req = _opt_nonneg_int(raw.get("followup_required_items_count"), "followup_required_items_count")
        foll_comp = _opt_nonneg_int(raw.get("followup_completed_items_count"), "followup_completed_items_count")
        _check_part_le_whole(foll_comp, foll_req, "followup_completed_items_count", "followup_required_items_count")

        verif_decl = _opt_nonneg_int(raw.get("verifiable_declarations_count"), "verifiable_declarations_count")
        incons_decl = _opt_nonneg_int(raw.get("inconsistent_declarations_count"), "inconsistent_declarations_count")
        _check_part_le_whole(incons_decl, verif_decl, "inconsistent_declarations_count", "verifiable_declarations_count")

        help_cmts = _opt_nonneg_int(raw.get("peer_help_comments_count"), "peer_help_comments_count")
        help_acc = _opt_nonneg_int(raw.get("peer_help_accepted_count"), "peer_help_accepted_count")
        _check_part_le_whole(help_acc, help_cmts, "peer_help_accepted_count", "peer_help_comments_count")

        raw_hl = raw.get("decay_half_life_days_used", 180.0)
        hl_used = None if raw_hl is None else _opt_nonneg_float(raw_hl, "decay_half_life_days_used")

        return cls(
            handle=handle,
            display_name=_opt_clean_str("display_name", 128, handle) or handle,
            account_created_at=_opt_clean_str("account_created_at", 64, None),
            community_role=role,
            role_active=bool(_strict_bool(raw.get("role_active"), "role_active", default=True)),
            real_name_verified=_strict_bool(raw.get("real_name_verified"), "real_name_verified", default=None),
            participation_nature=part_nature,
            personal_banned=bool(_strict_bool(raw.get("personal_banned"), "personal_banned", default=False)),
            identity_falsified=bool(_strict_bool(raw.get("identity_falsified"), "identity_falsified", default=False)),
            affiliation_tier=aff_tier,
            affiliation_type=_opt_clean_str("affiliation_type", 64, None),
            org_banned=bool(_strict_bool(raw.get("org_banned"), "org_banned", default=False)),
            verified_external_expert=bool(
                _strict_bool(raw.get("verified_external_expert"), "verified_external_expert", default=False)
            ),
            role_authoritative_source=_opt_clean_str("role_authoritative_source", 128, None),
            total_prs_submitted=_opt_nonneg_int(raw.get("total_prs_submitted"), "total_prs_submitted"),
            open_prs_count=_opt_nonneg_int(raw.get("open_prs_count"), "open_prs_count"),
            closed_prs_total=closed_prs,
            merged_prs_count=merged_prs,
            closed_unmerged_prs_count=unmerged_prs,
            pr_completion_rate_decayed=_opt_ratio(raw.get("pr_completion_rate_decayed"), "pr_completion_rate_decayed"),
            first_pass_ci_rate=_opt_ratio(raw.get("first_pass_ci_rate"), "first_pass_ci_rate"),
            review_rework_rate=_opt_ratio(raw.get("review_rework_rate"), "review_rework_rate"),
            attributed_regressions_resolved=_opt_nonneg_int(
                raw.get("attributed_regressions_resolved", 0), "attributed_regressions_resolved"
            )
            or 0,
            attributed_regressions_unresolved=_opt_nonneg_int(
                raw.get("attributed_regressions_unresolved", 0), "attributed_regressions_unresolved"
            )
            or 0,
            total_issues_submitted=_opt_nonneg_int(raw.get("total_issues_submitted"), "total_issues_submitted"),
            open_issues_count=_opt_nonneg_int(raw.get("open_issues_count"), "open_issues_count"),
            closed_issues_total=closed_iss,
            decided_issues_count=decided_iss,
            valid_issues_count=valid_iss,
            rejected_or_throttled_issues_count=rej_iss,
            issue_validity_rate_decayed=_opt_ratio(raw.get("issue_validity_rate_decayed"), "issue_validity_rate_decayed"),
            actionable_review_items_count=act_rev,
            median_response_workdays=_opt_nonneg_float(
                raw.get("median_response_workdays"), "median_response_workdays"
            ),
            effective_responses_count=eff_resp,
            followup_required_items_count=foll_req,
            followup_completed_items_count=foll_comp,
            verifiable_declarations_count=verif_decl,
            inconsistent_declarations_count=incons_decl,
            compliance_status=comp_status,
            cla_dco_signed=_strict_bool(raw.get("cla_dco_signed"), "cla_dco_signed", default=None),
            confirmed_malicious_behavior=bool(
                _strict_bool(raw.get("confirmed_malicious_behavior"), "confirmed_malicious_behavior", default=False)
            ),
            violation_notes=_str_tuple("violation_notes", cap=16, max_len=240),
            active_months_count=_opt_nonneg_int(raw.get("active_months_count"), "active_months_count"),
            activity_types_count=_opt_nonneg_int(raw.get("activity_types_count"), "activity_types_count"),
            activity_highest_depth=depth,
            peer_help_comments_count=help_cmts,
            peer_help_accepted_count=help_acc,
            peer_help_multi_thread_multi_week=_strict_bool(
                raw.get("peer_help_multi_thread_multi_week"), "peer_help_multi_thread_multi_week", default=None
            ),
            community_honors_count=_opt_nonneg_int(raw.get("community_honors_count"), "community_honors_count"),
            formal_sanctions_count=_opt_nonneg_int(
                raw.get("formal_sanctions_count", 0), "formal_sanctions_count"
            )
            or 0,
            positive_delivery_feedback_count=_opt_nonneg_int(
                raw.get("positive_delivery_feedback_count"), "positive_delivery_feedback_count"
            ),
            negative_delivery_feedback_count=_opt_nonneg_int(
                raw.get("negative_delivery_feedback_count"), "negative_delivery_feedback_count"
            ),
            max_24h_submissions=_opt_nonneg_int(raw.get("max_24h_submissions", 0), "max_24h_submissions") or 0,
            sub_2min_intervals_count=_opt_nonneg_int(
                raw.get("sub_2min_intervals_count", 0), "sub_2min_intervals_count"
            )
            or 0,
            paired_self_issue_pr_burst_count=_opt_nonneg_int(
                raw.get("paired_self_issue_pr_burst_count", 0), "paired_self_issue_pr_burst_count"
            )
            or 0,
            quota_throttled_count=_opt_nonneg_int(raw.get("quota_throttled_count", 0), "quota_throttled_count") or 0,
            max_compile_cmds_single_pr_no_commit=_opt_nonneg_int(
                raw.get("max_compile_cmds_single_pr_no_commit", 0), "max_compile_cmds_single_pr_no_commit"
            )
            or 0,
            fast_auto_compile_count=_opt_nonneg_int(raw.get("fast_auto_compile_count", 0), "fast_auto_compile_count")
            or 0,
            hourly_cron_compile_detected=bool(
                _strict_bool(raw.get("hourly_cron_compile_detected"), "hourly_cron_compile_detected", default=False)
            ),
            largest_template_cluster_size=_opt_nonneg_int(
                raw.get("largest_template_cluster_size", 0), "largest_template_cluster_size"
            )
            or 0,
            largest_template_cluster_reject_rate=_opt_ratio(
                raw.get("largest_template_cluster_reject_rate"), "largest_template_cluster_reject_rate"
            ),
            largest_template_pattern=_opt_clean_str("largest_template_pattern", 160, None),
            max_24h_forked_repos=_opt_nonneg_int(raw.get("max_24h_forked_repos", 0), "max_24h_forked_repos") or 0,
            cross_repo_farming_repos=_str_tuple("cross_repo_farming_repos", cap=20, max_len=128),
            evidence_samples=_str_tuple("evidence_samples", cap=16, max_len=260),
            history_truncated=bool(_strict_bool(raw.get("history_truncated"), "history_truncated", default=False)),
            details_sampled_only=bool(
                _strict_bool(raw.get("details_sampled_only"), "details_sampled_only", default=False)
            ),
            decay_half_life_days_used=hl_used,
        )

    def to_canonical_dict(self) -> dict[str, Any]:
        return {
            "handle": self.handle,
            "display_name": self.display_name,
            "account_created_at": self.account_created_at,
            "community_role": self.community_role,
            "role_active": self.role_active,
            "real_name_verified": self.real_name_verified,
            "participation_nature": self.participation_nature,
            "personal_banned": self.personal_banned,
            "identity_falsified": self.identity_falsified,
            "affiliation_tier": self.affiliation_tier,
            "affiliation_type": self.affiliation_type,
            "org_banned": self.org_banned,
            "verified_external_expert": self.verified_external_expert,
            "role_authoritative_source": self.role_authoritative_source,
            "total_prs_submitted": self.total_prs_submitted,
            "open_prs_count": self.open_prs_count,
            "closed_prs_total": self.closed_prs_total,
            "merged_prs_count": self.merged_prs_count,
            "closed_unmerged_prs_count": self.closed_unmerged_prs_count,
            "pr_completion_rate_decayed": self.pr_completion_rate_decayed,
            "first_pass_ci_rate": self.first_pass_ci_rate,
            "review_rework_rate": self.review_rework_rate,
            "attributed_regressions_resolved": self.attributed_regressions_resolved,
            "attributed_regressions_unresolved": self.attributed_regressions_unresolved,
            "total_issues_submitted": self.total_issues_submitted,
            "open_issues_count": self.open_issues_count,
            "closed_issues_total": self.closed_issues_total,
            "decided_issues_count": self.decided_issues_count,
            "valid_issues_count": self.valid_issues_count,
            "rejected_or_throttled_issues_count": self.rejected_or_throttled_issues_count,
            "issue_validity_rate_decayed": self.issue_validity_rate_decayed,
            "actionable_review_items_count": self.actionable_review_items_count,
            "median_response_workdays": self.median_response_workdays,
            "effective_responses_count": self.effective_responses_count,
            "followup_required_items_count": self.followup_required_items_count,
            "followup_completed_items_count": self.followup_completed_items_count,
            "verifiable_declarations_count": self.verifiable_declarations_count,
            "inconsistent_declarations_count": self.inconsistent_declarations_count,
            "compliance_status": self.compliance_status,
            "cla_dco_signed": self.cla_dco_signed,
            "confirmed_malicious_behavior": self.confirmed_malicious_behavior,
            "violation_notes": list(self.violation_notes),
            "active_months_count": self.active_months_count,
            "activity_types_count": self.activity_types_count,
            "activity_highest_depth": self.activity_highest_depth,
            "peer_help_comments_count": self.peer_help_comments_count,
            "peer_help_accepted_count": self.peer_help_accepted_count,
            "peer_help_multi_thread_multi_week": self.peer_help_multi_thread_multi_week,
            "community_honors_count": self.community_honors_count,
            "formal_sanctions_count": self.formal_sanctions_count,
            "positive_delivery_feedback_count": self.positive_delivery_feedback_count,
            "negative_delivery_feedback_count": self.negative_delivery_feedback_count,
            "max_24h_submissions": self.max_24h_submissions,
            "sub_2min_intervals_count": self.sub_2min_intervals_count,
            "paired_self_issue_pr_burst_count": self.paired_self_issue_pr_burst_count,
            "quota_throttled_count": self.quota_throttled_count,
            "max_compile_cmds_single_pr_no_commit": self.max_compile_cmds_single_pr_no_commit,
            "fast_auto_compile_count": self.fast_auto_compile_count,
            "hourly_cron_compile_detected": self.hourly_cron_compile_detected,
            "largest_template_cluster_size": self.largest_template_cluster_size,
            "largest_template_cluster_reject_rate": self.largest_template_cluster_reject_rate,
            "largest_template_pattern": self.largest_template_pattern,
            "max_24h_forked_repos": self.max_24h_forked_repos,
            "cross_repo_farming_repos": list(self.cross_repo_farming_repos),
            "evidence_samples": list(self.evidence_samples),
            "history_truncated": self.history_truncated,
            "details_sampled_only": self.details_sampled_only,
            "decay_half_life_days_used": self.decay_half_life_days_used,
        }


@dataclass(frozen=True)
class TrustGatePolicy:
    """Deterministic 4-dimension (T1..T8) 3-tier trust policy & S1..S6 anti-abuse thresholds."""

    # 4 Top-Level Dimension weights (sum = 1.00)
    weight_d1_identity_clarity: float = 0.15
    weight_d2_participation_attitude: float = 0.35
    weight_d3_delivery_quality: float = 0.30
    weight_d4_community_recognition: float = 0.20
    max_preferred_bonus: float = 10.0

    min_sample_size: int = 3
    history_lookback_days: int = 365
    time_decay_half_life_days: float | None = 180.0
    snapshot_max_age_hours: float = 168.0

    # Queue / Admission thresholds
    trust_expedite_threshold: float = 80.0
    trust_static_credit_expedite_threshold: float = 60.0
    trust_defer_threshold: float = 40.0
    enable_static_check_credit_flywheel: bool = True
    cultivation_min_merged_prs: int = 10

    # SIG open-item quota caps (nn-sig charter: 15 open issues, 10 open PRs)
    sig_open_issues_cap: int = 15
    sig_open_prs_cap: int = 10

    # S1..S6 Anti-abuse thresholds
    burst_24h_warning: int = 20
    burst_24h_critical: int = 60
    sub_2min_warning: int = 8
    sub_2min_critical: int = 25
    quota_throttled_critical: int = 3

    graveyard_min_closed_prs_warning: int = 10
    graveyard_min_closed_prs_critical: int = 15
    graveyard_pr_unmerged_rate_warning: float = 0.60
    graveyard_pr_unmerged_rate_critical: float = 0.75

    graveyard_min_decided_issues_warning: int = 6
    graveyard_min_decided_issues_critical: int = 8
    graveyard_issue_reject_rate_warning: float = 0.50
    graveyard_issue_reject_rate_critical: float = 0.65

    compile_repeat_warning: int = 4
    compile_repeat_critical: int = 6
    fast_auto_compile_warning: int = 3

    template_cluster_warning: int = 5
    template_cluster_critical: int = 8
    template_cluster_reject_rate_critical: float = 0.60

    cross_repo_forks_24h_warning: int = 5
    cross_repo_forks_24h_critical: int = 8

    @classmethod
    def from_dict(cls, raw: Any) -> TrustGatePolicy:
        if raw is None:
            return cls()
        if not isinstance(raw, dict):
            raise TrustGateError("policy 须为对象。", code="input_error")
        defaults = cls()
        allowed = set(defaults.__dataclass_fields__.keys())
        unknown = set(raw) - allowed
        if unknown:
            raise TrustGateError(f"policy 含未知配置项：{sorted(unknown)}", code="input_error")

        kwargs: dict[str, Any] = {}
        for k, v in raw.items():
            default_val = getattr(defaults, k)
            if k == "time_decay_half_life_days":
                if v is None:
                    kwargs[k] = None
                else:
                    num = _opt_nonneg_float(v, f"policy.{k}")
                    if num is None or num <= 0:
                        raise TrustGateError("policy.time_decay_half_life_days 须为正数或 null。", code="input_error")
                    kwargs[k] = num
            elif isinstance(default_val, bool):
                if not isinstance(v, bool):
                    raise TrustGateError(f"policy.{k} 须为布尔值。", code="input_error")
                kwargs[k] = v
            elif isinstance(default_val, int):
                iv = _opt_nonneg_int(v, f"policy.{k}")
                if iv is None or iv < 1:
                    raise TrustGateError(f"policy.{k} 须为 >= 1 的整数。", code="input_error")
                kwargs[k] = iv
            elif isinstance(default_val, float):
                fv = _opt_nonneg_float(v, f"policy.{k}")
                if fv is None:
                    raise TrustGateError(f"policy.{k} 须为非负有限数值。", code="input_error")
                kwargs[k] = fv

        inst = cls(**kwargs)
        weight_sum = (
            inst.weight_d1_identity_clarity
            + inst.weight_d2_participation_attitude
            + inst.weight_d3_delivery_quality
            + inst.weight_d4_community_recognition
        )
        if weight_sum <= 0:
            raise TrustGateError("policy 中四大可信维度权重之和须大于 0。", code="input_error")
        return inst

    def to_dict(self) -> dict[str, Any]:
        return {k: getattr(self, k) for k in self.__dataclass_fields__}
