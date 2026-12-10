"""Step 2 (v0.6.0): 100% deterministic scoring, capacity guardrails, burnout avoidance, mentor priority, and co_reviewers."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from functools import lru_cache
import math
import re
from statistics import median
from typing import Any

from .adapter import _path_to_module_name, validate_coverage_metadata
from .models import (
    CandidateCommitter,
    MaintainerProfile,
    RepoContext,
    TriagePolicy,
    WorkItem,
    handle_key,
    normalize_repo_relpath,
)

ROLE_BASE_SCORE = {
    "committer": 100.0,
    "maintainer": 80.0,
    "historical_related": 45.0,
}
ROLE_LABELS_ZH = {
    "committer": "单仓 Committer",
    "maintainer": "SIG Maintainer",
    "candidate_committer": "候补观察期 Committer",
    "historical_related": "历史相关贡献者",
}
TIER_ORDER = {"A": 0, "B": 1, "C": 2}
MAX_MATCHED_PATHS_SAMPLE = 20


@dataclass(frozen=True)
class ModuleResolution:
    target_modules: dict[str, float]  # module -> confidence (0..1)
    sources: dict[str, str]  # module -> "label" | "hint" | "changed_files" | "llm_inferred" | "keyword"
    evidence_quotes: dict[str, str]
    evidence_fields: dict[str, str]
    evidence_spans: dict[str, tuple[int, int]] = None  # type: ignore[assignment]
    evidence_spans_utf16: dict[str, tuple[int, int]] = None  # type: ignore[assignment]
    has_strong_deterministic_signal: bool = False


def utf16_code_unit_offset(text: str, codepoint_index: int) -> int:
    """Convert a 0-based Python Unicode code-point index into a 0-based UTF-16 code-unit index (JS slice)."""
    return len(text[:codepoint_index].encode("utf-16-le")) // 2


def _normalize_path(path: str) -> str:
    return normalize_repo_relpath(path)


@lru_cache(maxsize=1024)
def _compile_glob_pattern(pattern: str) -> re.Pattern[str]:
    """Compile a segment-aware glob pattern supporting `*`, `?`, and `**` anywhere in the pattern."""
    has_trailing_slash = isinstance(pattern, str) and pattern.strip().replace("\\", "/").endswith("/")
    pat = _normalize_path(pattern)
    if has_trailing_slash and pat and not pat.endswith("/**"):
        pat = f"{pat}/**"
    segments = [seg for seg in pat.split("/") if seg]
    regex_parts: list[str] = ["^"]
    idx = 0
    while idx < len(segments):
        seg = segments[idx]
        if seg == "**":
            if idx == len(segments) - 1:
                if idx > 0:
                    regex_parts.append("(?:/.*)?")
                else:
                    regex_parts.append(".*")
            else:
                if idx > 0:
                    regex_parts.append("(?:/.*)?/")
                else:
                    regex_parts.append("(?:.*/)?")
            idx += 1
            continue
        if idx > 0 and segments[idx - 1] != "**":
            regex_parts.append("/")
        seg_re = "".join(
            "[^/]*" if ch == "*" else ("[^/]" if ch == "?" else re.escape(ch))
            for ch in seg
        )
        regex_parts.append(seg_re)
        idx += 1

    # A literal directory path without wildcards matches either the exact path or children beneath it.
    if "*" not in pat and "?" not in pat:
        regex_parts.append("(?:/.*)?")
    regex_parts.append("$")
    return re.compile("".join(regex_parts))


def path_matches(file_path: str, pattern: str) -> bool:
    """P1-02: Segment-aware glob matcher supporting interior `*`, `**`, and trailing `/` directory patterns."""
    fp = _normalize_path(file_path)
    if not fp or not _normalize_path(pattern):
        return False
    return bool(_compile_glob_pattern(pattern).match(fp))


def _pattern_literal_prefix(pattern: str) -> str:
    norm = _normalize_path(pattern)
    if not norm:
        return ""
    segs: list[str] = []
    for seg in norm.split("/"):
        if "*" in seg or "?" in seg:
            break
        segs.append(seg)
    return "/".join(segs)


def _candidate_paths_overlap_module(
    cand_paths: tuple[str, ...],
    module_name: str,
    module_paths: dict[str, tuple[str, ...]],
) -> bool:
    """Deterministically check whether a candidate_committer's `paths` globs cover `module_name`."""
    mod_low = module_name.strip().lower()
    if not mod_low:
        return False
    mod_pats = module_paths.get(mod_low, ())
    for pat in cand_paths:
        if pat == "**":
            return True
        derived = _path_to_module_name(pat)
        if derived == mod_low:
            return True
        pat_prefix = _pattern_literal_prefix(pat)
        if pat_prefix:
            probe = f"{pat_prefix}/_probe"
            if any(path_matches(probe, mp) or path_matches(pat_prefix, mp) for mp in mod_pats):
                return True
        for mp in mod_pats:
            mp_prefix = _pattern_literal_prefix(mp)
            if mp_prefix and (path_matches(f"{mp_prefix}/_probe", pat) or path_matches(mp_prefix, pat)):
                return True
    return False


def _match_candidate_work_item(
    cand: CandidateCommitter,
    work_item: WorkItem,
    resolution: ModuleResolution,
    context: RepoContext | None,
) -> tuple[bool, list[str], list[str]]:
    """Return `(is_matched, matched_files, matched_modules)` for a probationary candidate_committer."""
    mod_paths = context.module_paths if context is not None else {}
    matched_mods = [
        mod
        for mod in resolution.target_modules
        if _candidate_paths_overlap_module(cand.paths, mod, mod_paths)
    ]
    if work_item.changed_files:
        matched_files = [
            fp
            for fp in work_item.changed_files
            if any(path_matches(fp, pat) for pat in cand.paths)
        ]
        return len(matched_files) > 0, matched_files, matched_mods

    has_repo_wildcard = any(pat == "**" for pat in cand.paths)
    return (has_repo_wildcard or len(matched_mods) > 0), [], matched_mods


def parse_synced_at(value: str | None) -> datetime | None:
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


def assess_snapshot_freshness(
    context: RepoContext,
    policy: TriagePolicy,
    *,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Compute snapshot age, timestamp validity, truncation, window coverage, and roster SHA metadata."""
    ref_now = now or datetime.now(timezone.utc)
    has_file_store = any(
        src.startswith(("json_store:", "sqlite_store:")) for src in context.data_sources
    )
    cov = validate_coverage_metadata(
        context.coverage,
        error_code="store_error" if has_file_store else "input_error",
    )

    age_hours: float | None = None
    is_stale = False
    is_future = False
    synced_at_status = "inline_live"

    if context.synced_at_invalid_type:
        synced_at_status = "invalid"
    elif context.synced_at is not None:
        synced_dt = parse_synced_at(context.synced_at)
        if synced_dt is None:
            synced_at_status = "invalid"
        else:
            elapsed_seconds = (ref_now - synced_dt).total_seconds()
            age_hours = round(elapsed_seconds / 3600.0, 2)
            if elapsed_seconds < 0:
                is_future = True
                synced_at_status = "future"
            elif policy.snapshot_max_age_hours > 0 and elapsed_seconds > policy.snapshot_max_age_hours * 3600.0:
                is_stale = True
                synced_at_status = "stale"
            elif policy.snapshot_max_age_hours == 0 and elapsed_seconds > 0:
                is_stale = True
                synced_at_status = "stale"
            else:
                synced_at_status = "fresh"
    elif has_file_store or context.synced_at_present:
        synced_at_status = "missing"

    time_unverified = synced_at_status in ("stale", "missing", "invalid", "future")

    truncated_list = list(cov.get("truncated_collections") or [])
    is_truncated = bool(cov.get("truncated")) or len(truncated_list) > 0
    endpoint_errors = int(cov.get("endpoint_errors") or 0)
    pr_details_failed = int(cov.get("pr_details_failed") or 0)
    lookback_days = cov.get("lookback_days")
    short_lookback = isinstance(lookback_days, int) and lookback_days < 7
    unknown_author_prs_skipped = int(cov.get("unknown_author_prs_skipped") or 0)
    unknown_author_issue_comments_skipped = int(cov.get("unknown_author_issue_comments_skipped") or 0)
    collections_disabled = bool(cov.get("collections_disabled"))

    coverage_inconsistent = False
    open_prs_scanned = cov.get("open_prs_scanned")
    open_prs_in_detail_set = cov.get("open_prs_in_detail_set")
    open_prs_with_details = cov.get("open_prs_with_details")
    req_det = cov.get("pr_details_requested")
    fet_det = cov.get("pr_details_fetched")
    raw_missing_details = int(cov.get("open_prs_missing_details") or 0)

    if isinstance(open_prs_scanned, int) and isinstance(open_prs_with_details, int):
        if open_prs_with_details > open_prs_scanned:
            coverage_inconsistent = True
        if "open_prs_missing_details" in cov and (open_prs_scanned - open_prs_with_details) != raw_missing_details:
            coverage_inconsistent = True
        open_prs_missing_details = max(raw_missing_details, max(0, open_prs_scanned - open_prs_with_details))
    else:
        open_prs_missing_details = raw_missing_details

    if isinstance(open_prs_in_detail_set, int):
        if isinstance(open_prs_with_details, int) and open_prs_with_details > open_prs_in_detail_set:
            coverage_inconsistent = True
        if isinstance(open_prs_scanned, int):
            if open_prs_in_detail_set > open_prs_scanned:
                coverage_inconsistent = True
            elif open_prs_in_detail_set < open_prs_scanned:
                open_prs_missing_details = max(open_prs_missing_details, open_prs_scanned - open_prs_in_detail_set)
        if isinstance(fet_det, int) and open_prs_in_detail_set > fet_det:
            coverage_inconsistent = True

    if isinstance(open_prs_with_details, int) and isinstance(fet_det, int) and open_prs_with_details > fet_det:
        coverage_inconsistent = True

    missing_scanned_for_known_total = False
    for col_name, total_key, scanned_key in (
        ("open_issues", "open_issues_total", "open_issues_scanned"),
        ("recent_issues", "recent_issues_total", "recent_issues_scanned"),
        ("issue_comments", "issue_comments_total", "issue_comments_scanned"),
        ("open_prs", "open_prs_total", "open_prs_scanned"),
        ("recent_prs", "recent_prs_total", "recent_prs_scanned"),
    ):
        tot_v = cov.get(total_key)
        scan_v = cov.get(scanned_key)
        if isinstance(tot_v, int):
            if not isinstance(scan_v, int):
                missing_scanned_for_known_total = True
            elif scan_v > tot_v:
                coverage_inconsistent = True
            elif tot_v > scan_v:
                if col_name not in truncated_list:
                    truncated_list.append(col_name)
                if cov.get("truncated") is False:
                    coverage_inconsistent = True
                is_truncated = True

    if isinstance(req_det, int) and isinstance(fet_det, int):
        if fet_det > req_det:
            coverage_inconsistent = True
        elif fet_det < req_det and pr_details_failed == 0 and endpoint_errors == 0:
            coverage_inconsistent = True

    if short_lookback and "short_lookback_window" not in truncated_list:
        truncated_list.append("short_lookback_window")
    if open_prs_missing_details > 0 and "open_pr_details" not in truncated_list:
        truncated_list.append("open_pr_details")
        is_truncated = True
    if unknown_author_prs_skipped > 0 and "unknown_author_prs" not in truncated_list:
        truncated_list.append("unknown_author_prs")
    if unknown_author_issue_comments_skipped > 0 and "unknown_author_issue_comments" not in truncated_list:
        truncated_list.append("unknown_author_issue_comments")

    required_file_cov_keys = (
        "truncated",
        "lookback_days",
        "endpoint_errors",
        "open_issues_scanned",
        "recent_issues_scanned",
        "issue_comments_scanned",
        "open_prs_scanned",
        "recent_prs_scanned",
        "open_prs_in_detail_set",
        "open_prs_with_details",
        "pr_details_requested",
        "pr_details_fetched",
    )
    file_cov_missing = has_file_store and (not context.coverage_present or not cov)
    file_cov_partial = (
        (
            has_file_store
            and not file_cov_missing
            and any(cov.get(k) is None for k in required_file_cov_keys)
        )
        or missing_scanned_for_known_total
    )

    is_incomplete = (
        file_cov_missing
        or file_cov_partial
        or coverage_inconsistent
        or collections_disabled
        or is_truncated
        or endpoint_errors > 0
        or pr_details_failed > 0
        or short_lookback
        or open_prs_missing_details > 0
        or unknown_author_prs_skipped > 0
        or unknown_author_issue_comments_skipped > 0
    )

    if file_cov_missing:
        coverage_status = "missing"
    elif coverage_inconsistent:
        coverage_status = "inconsistent"
    elif file_cov_partial:
        coverage_status = "partial_metadata"
    elif is_incomplete:
        coverage_status = "incomplete"
    elif has_file_store or context.coverage_present:
        coverage_status = "complete"
    else:
        coverage_status = "inline_live"

    max_trunc_tags = 32
    max_trunc_tag_chars = 96
    raw_trunc_total = len(truncated_list)
    tags_trimmed = raw_trunc_total > max_trunc_tags or any(len(t) > max_trunc_tag_chars for t in truncated_list)
    bounded_truncated = [
        (t if len(t) <= max_trunc_tag_chars else t[: max_trunc_tag_chars - 3] + "...")
        for t in truncated_list[:max_trunc_tags]
    ]

    eff_roster_sha = context.roster_commit_sha
    eff_matched_sigs = list(context.matched_sigs)

    freshness_out: dict[str, Any] = {
        "synced_at": context.synced_at,
        "evaluated_at": ref_now.isoformat(),
        "synced_at_status": synced_at_status,
        "coverage_status": coverage_status,
        "roster_commit_sha": eff_roster_sha,
        "matched_sigs": eff_matched_sigs,
        "snapshot_age_hours": age_hours,
        "max_age_hours": policy.snapshot_max_age_hours,
        "is_stale": is_stale,
        "is_future": is_future,
        "time_unverified": time_unverified,
        "lookback_days": lookback_days,
        "short_lookback": short_lookback,
        "is_truncated": is_truncated,
        "truncated_collections": bounded_truncated,
        "endpoint_errors": endpoint_errors,
        "pr_details_failed": pr_details_failed,
        "open_prs_missing_details": open_prs_missing_details,
        "unknown_author_prs_skipped": unknown_author_prs_skipped,
        "unknown_author_issue_comments_skipped": unknown_author_issue_comments_skipped,
        "is_incomplete": is_incomplete,
    }
    if tags_trimmed:
        freshness_out["truncated_collections_total"] = raw_trunc_total
        freshness_out["truncated_collections_omitted"] = max(0, raw_trunc_total - len(bounded_truncated))
    return freshness_out


def resolve_deterministic_modules(work_item: WorkItem, context: RepoContext) -> ModuleResolution:
    """Extract target modules from explicit labels, hints, and PR changed_files."""
    known = set(context.known_modules)
    alias_to_module: dict[str, str] = {mod: mod for mod in known}
    for mod, aliases in context.module_aliases.items():
        if not known or mod in known:
            alias_to_module[mod] = mod
            for alias in aliases:
                alias_to_module[alias] = mod

    target_modules: dict[str, float] = {}
    sources: dict[str, str] = {}

    def _record(mod: str, conf: float, source: str) -> None:
        if conf > target_modules.get(mod, 0.0):
            target_modules[mod] = conf
            sources[mod] = source

    for hint in work_item.module_hints:
        h_low = hint.lower()
        mapped = alias_to_module.get(h_low, h_low)
        _record(mapped, 1.0, "hint")

    for label in work_item.labels:
        raw = label.lower()
        candidates = [raw]
        for sep in (":", "/"):
            if sep in raw:
                candidates.append(raw.split(sep, 1)[1].strip())
        for token in candidates:
            if token in alias_to_module:
                _record(alias_to_module[token], 1.0, "label")
                break

    matched_any_file_owner = False
    if work_item.changed_files:
        for file_path in work_item.changed_files:
            for mod, patterns in context.module_paths.items():
                if any(path_matches(file_path, pat) for pat in patterns):
                    _record(mod, 1.0, "changed_files")
            for profile in context.profiles.values():
                if any(path_matches(file_path, pat) for pat in (*profile.owned_paths, *profile.recent_touched_paths)):
                    matched_any_file_owner = True

    has_strong = bool(target_modules) or matched_any_file_owner
    return ModuleResolution(
        target_modules=target_modules,
        sources=sources,
        evidence_quotes={},
        evidence_fields={},
        evidence_spans={},
        evidence_spans_utf16={},
        has_strong_deterministic_signal=has_strong,
    )


def resolve_keyword_fallback_modules(
    work_item: WorkItem, context: RepoContext, base: ModuleResolution
) -> ModuleResolution:
    """Deterministic keyword fallback when no explicit labels/paths matched."""
    if base.target_modules or not context.known_modules:
        return base
    target_modules = dict(base.target_modules)
    sources = dict(base.sources)
    evidence_quotes = dict(base.evidence_quotes)
    evidence_fields = dict(base.evidence_fields)
    evidence_spans = dict(base.evidence_spans or {})
    evidence_spans_utf16 = dict(base.evidence_spans_utf16 or {})

    raw_title = work_item.raw_title if work_item.raw_title != "" else work_item.title
    raw_body = work_item.raw_body if work_item.raw_body != "" else work_item.body
    fields_to_search = (
        ("title", raw_title, raw_title.lower()),
        ("body", raw_body, raw_body.lower()),
    )
    for mod in context.known_modules:
        terms = [mod, *context.module_aliases.get(mod, ())]
        found = False
        for field_name, original_text, haystack in fields_to_search:
            if not haystack:
                continue
            for term in terms:
                if len(term) < 2:
                    continue
                if term.isascii():
                    match = re.search(rf"(?<![a-z0-9_]){re.escape(term)}(?![a-z0-9_])", haystack)
                else:
                    match = re.search(re.escape(term), haystack)
                if match:
                    target_modules[mod] = max(target_modules.get(mod, 0.0), 0.75)
                    sources[mod] = "keyword"
                    start, end = match.span()
                    evidence_quotes[mod] = original_text[start:end]
                    evidence_fields[mod] = field_name
                    evidence_spans[mod] = (start, end)
                    evidence_spans_utf16[mod] = (
                        utf16_code_unit_offset(original_text, start),
                        utf16_code_unit_offset(original_text, end),
                    )
                    found = True
                    break
            if found:
                break

    return ModuleResolution(
        target_modules=target_modules,
        sources=sources,
        evidence_quotes=evidence_quotes,
        evidence_fields=evidence_fields,
        evidence_spans=evidence_spans,
        evidence_spans_utf16=evidence_spans_utf16,
        has_strong_deterministic_signal=base.has_strong_deterministic_signal,
    )


def _workload_completeness(profile: MaintainerProfile) -> tuple[bool, bool, bool]:
    """Return `(all_workload_missing, wip_missing, has_all_core_workload)`."""
    if profile.profile_missing:
        return True, True, False
    all_missing = (
        profile.open_issues_assigned is None
        and profile.open_prs_reviewing is None
        and profile.recent_2d_handled is None
        and profile.recent_7d_handled is None
    )
    wip_missing = profile.open_issues_assigned is None or profile.open_prs_reviewing is None
    has_all_core = (
        not wip_missing
        and profile.recent_2d_handled is not None
        and profile.recent_7d_handled is not None
    )
    return all_missing, wip_missing, has_all_core


def _active_wip(profile: MaintainerProfile, kind: str) -> float | None:
    if profile.profile_missing:
        return None
    if profile.open_issues_assigned is None and profile.open_prs_reviewing is None:
        return None
    issues = profile.open_issues_assigned or 0
    prs = profile.open_prs_reviewing or 0
    if kind == "pr":
        return round(0.7 * issues + 1.5 * prs, 2)
    return round(1.0 * issues + 1.2 * prs, 2)


def _effective_recent_2d(profile: MaintainerProfile) -> tuple[float | None, bool]:
    if profile.recent_2d_handled is not None:
        return float(profile.recent_2d_handled), False
    if profile.recent_7d_handled is not None:
        return round(profile.recent_7d_handled / 3.5, 1), True
    return None, True


def _burnout_assessment(
    profile: MaintainerProfile,
    kind: str,
    policy: TriagePolicy,
    freshness: dict[str, Any],
) -> tuple[str, float, float | None, float, float | None, bool, bool]:
    """Return `(burnout_risk, load_headroom, active_wip, max_wip, pressure, capacity_unverified, prior_overload)`."""
    all_missing, _wip_missing, has_all_core = _workload_completeness(profile)
    max_wip = profile.max_active_wip or policy.default_max_active_wip
    wip = _active_wip(profile, kind)
    observed_2d = float(profile.recent_2d_handled) if profile.recent_2d_handled is not None else None
    recent_7d = float(profile.recent_7d_handled) if profile.recent_7d_handled is not None else None

    wip_ratio = (wip / max_wip) if (wip is not None and max_wip > 0) else 0.0
    burst_2d_ratio = (observed_2d / policy.burnout_recent_2d_threshold) if observed_2d is not None else 0.0
    burst_7d_ratio = (recent_7d / policy.burnout_recent_7d_threshold) if recent_7d is not None else 0.0
    observed_pressure = max(wip_ratio, burst_2d_ratio, burst_7d_ratio)

    time_unverified = bool(freshness.get("time_unverified") or freshness.get("is_stale"))
    is_incomplete = bool(freshness.get("is_incomplete"))

    if not all_missing and observed_pressure >= 1.0:
        headroom = round(max(0.0, 20.0 * max(0.0, 1.5 - observed_pressure)), 1)
        if time_unverified:
            return "unknown", headroom, wip, max_wip, round(observed_pressure, 2), True, True
        cap_unverified = (not has_all_core) or is_incomplete
        return "high", headroom, wip, max_wip, round(observed_pressure, 2), cap_unverified, False

    if all_missing or time_unverified:
        pressure_out = None if all_missing else round(observed_pressure, 2)
        return "unknown", 45.0, wip, max_wip, pressure_out, True, False

    if observed_pressure >= 0.6 or profile.availability == "busy":
        base_headroom = max(20.0, 100.0 * (1.0 - 0.78 * observed_pressure))
        if profile.availability == "busy":
            base_headroom = max(20.0, base_headroom - 10.0)
        cap_unverified = (not has_all_core) or is_incomplete
        if cap_unverified:
            base_headroom = min(base_headroom, 60.0)
        return "medium", round(base_headroom, 1), wip, max_wip, round(observed_pressure, 2), cap_unverified, False

    if not has_all_core or is_incomplete:
        cap_ceiling = 55.0 if not has_all_core else 65.0
        headroom = round(max(25.0, min(cap_ceiling, 100.0 * (1.0 - 0.78 * observed_pressure))), 1)
        return "unknown", headroom, wip, max_wip, round(observed_pressure, 2), True, False

    headroom = round(max(25.0, min(100.0, 100.0 * (1.0 - 0.78 * observed_pressure))), 1)
    return "low", headroom, wip, max_wip, round(observed_pressure, 2), False, False


def _recency_multiplier(days_ago: int | None) -> float:
    if days_ago is None:
        return 0.75
    if days_ago <= 30:
        return 1.0
    if days_ago <= 90:
        return 0.8
    if days_ago <= 180:
        return 0.55
    return 0.35


def _module_fit_score(
    profile: MaintainerProfile,
    work_item: WorkItem,
    resolution: ModuleResolution,
) -> tuple[float, list[str], list[str], int, list[str]]:
    """Return (module_fit_score, matched_modules, matched_paths_sample, matched_paths_count, evidence_lines)."""
    matched_modules: list[str] = []
    matched_paths_all: list[str] = []
    evidence: list[str] = []

    owned_path_hits = 0
    touched_path_hits = 0
    if work_item.changed_files:
        for file_path in work_item.changed_files:
            if any(path_matches(file_path, pat) for pat in profile.owned_paths):
                owned_path_hits += 1
                matched_paths_all.append(file_path)
            elif any(path_matches(file_path, pat) for pat in profile.recent_touched_paths):
                touched_path_hits += 1
                matched_paths_all.append(file_path)

    total_files = len(work_item.changed_files)
    path_score = 0.0
    if total_files > 0:
        if owned_path_hits > 0:
            path_score += 40.0 + 15.0 * (owned_path_hits / total_files)
            evidence.append(f"负责路径命中 {owned_path_hits}/{total_files} 个改动文件")
        if touched_path_hits > 0:
            path_score += 20.0 * (touched_path_hits / total_files)
            evidence.append(f"近 90 天触达 {touched_path_hits}/{total_files} 个改动文件")

    module_decl_score = 0.0
    exp_score = 0.0
    if resolution.target_modules:
        best_decl = 0.0
        best_exp = 0.0
        for mod, conf in resolution.target_modules.items():
            if mod in profile.modules:
                matched_modules.append(mod)
                best_decl = max(best_decl, 50.0 * conf)
            exp = profile.module_experience.get(mod)
            if exp and exp.handled_count > 0:
                if mod not in matched_modules:
                    matched_modules.append(mod)
                volume = min(1.0, math.log1p(exp.handled_count) / math.log1p(25))
                recency = _recency_multiplier(exp.last_active_days_ago)
                score = 35.0 * volume * recency * conf
                best_exp = max(best_exp, score)
                recency_note = (
                    f"{exp.last_active_days_ago} 天前活跃"
                    if exp.last_active_days_ago is not None
                    else "活跃时间缺省"
                )
                evidence.append(f"模块 {mod} 历史处理 {exp.handled_count} 次（{recency_note}）")
        module_decl_score = best_decl
        exp_score = best_exp
        if matched_modules and not any("模块" in line for line in evidence):
            evidence.append(f"分工覆盖模块：{', '.join(matched_modules)}")

    raw_score = path_score + module_decl_score + exp_score
    if not work_item.changed_files and not resolution.target_modules:
        total_exp = sum(exp.handled_count for exp in profile.module_experience.values())
        raw_score = 45.0 + min(15.0, 15.0 * (math.log1p(total_exp) / math.log1p(30)))
        evidence.append("未提供明确模块或路径信号，按通用仓内履历给中性相关性分")

    return (
        round(min(100.0, raw_score), 1),
        matched_modules,
        matched_paths_all[:MAX_MATCHED_PATHS_SAMPLE],
        len(matched_paths_all),
        evidence,
    )


def _has_role(profile: MaintainerProfile, role_name: str) -> bool:
    return profile.role == role_name or role_name in profile.roles


def _duty_balance_score(
    profile: MaintainerProfile,
    *,
    burnout_risk: str,
    prior_overload: bool,
    capacity_unverified: bool,
    module_fit: float,
    has_target_signal: bool,
    peer_median_7d: float,
    policy: TriagePolicy,
) -> tuple[float, bool]:
    """Return (duty_balance_score, balance_boosted)."""
    if burnout_risk == "high" or prior_overload:
        return 0.0, False
    if has_target_signal and module_fit < policy.min_module_fit_for_duty_bonus:
        return 15.0, False
    if capacity_unverified or burnout_risk == "unknown" or profile.recent_7d_handled is None:
        return 50.0, False

    recent_2d, _ = _effective_recent_2d(profile)
    recent_2d_val = recent_2d if recent_2d is not None else 0.0
    recent_7d = float(profile.recent_7d_handled)
    baseline = max(peer_median_7d, 4.0)
    relative = recent_7d / baseline

    if _has_role(profile, "committer") or _has_role(profile, "maintainer"):
        if recent_2d_val == 0 and relative <= 0.6:
            return 95.0, True
        if relative <= 1.0:
            return round(75.0 + 18.0 * (1.0 - relative), 1), recent_2d_val <= 1
        return round(max(30.0, 75.0 - 25.0 * (relative - 1.0)), 1), False

    return 50.0, False


def score_candidates(
    work_item: WorkItem,
    pool: list[MaintainerProfile],
    resolution: ModuleResolution,
    policy: TriagePolicy,
    context: RepoContext | None = None,
    *,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Run deterministic filtering, 4-dimension scoring, burnout avoidance, mentor priority, and co_reviewers."""
    ref_now = now or datetime.now(timezone.utc)
    strict_case = context.strict_case_gitcode_id if context is not None else False
    freshness = (
        assess_snapshot_freshness(context, policy, now=ref_now)
        if context is not None
        else {
            "synced_at": None,
            "evaluated_at": ref_now.isoformat(),
            "synced_at_status": "inline_live",
            "coverage_status": "inline_live",
            "roster_commit_sha": None,
            "matched_sigs": [],
            "snapshot_age_hours": None,
            "max_age_hours": policy.snapshot_max_age_hours,
            "is_stale": False,
            "is_future": False,
            "time_unverified": False,
            "lookback_days": None,
            "short_lookback": False,
            "is_truncated": False,
            "truncated_collections": [],
            "endpoint_errors": 0,
            "pr_details_failed": 0,
            "open_prs_missing_details": 0,
            "unknown_author_prs_skipped": 0,
            "unknown_author_issue_comments_skipped": 0,
            "is_incomplete": False,
        }
    )

    excluded: list[dict[str, Any]] = []
    eligible: list[MaintainerProfile] = []

    # Hard Safety Invariant: PR self-review check is ALWAYS case-insensitive regardless of strict_case_gitcode_id!
    author_lower = work_item.author.lower() if work_item.author else None
    for profile in pool:
        if work_item.kind == "pr" and author_lower and profile.handle.lower() == author_lower:
            excluded.append(
                {
                    "handle": profile.handle,
                    "role": profile.role,
                    "code": "self_review_forbidden",
                    "reason": "PR 派审硬规则：不能将 PR 分配给作者本人审阅。",
                }
            )
            continue
        if profile.availability in ("ooo", "paused"):
            excluded.append(
                {
                    "handle": profile.handle,
                    "role": profile.role,
                    "code": "maintainer_unavailable",
                    "reason": f"维护者当前状态为 {profile.availability}，暂停接单。",
                }
            )
            continue
        if profile.role == "historical_related" and not policy.include_historical_related:
            excluded.append(
                {
                    "handle": profile.handle,
                    "role": profile.role,
                    "code": "policy_role_disabled",
                    "reason": "当前仓库策略未开启非正式历史相关人参与分诊。",
                }
            )
            continue
        eligible.append(profile)

    # Evaluate probationary `candidate_committers` per (account, mentor, paths, window) entry (`P1-02`),
    # preventing an active window on directory B from activating an expired/not-started entry on directory A.
    preferred_mentor_keys: dict[str, list[str]] = {}
    active_matched_by_ck: dict[
        str,
        list[
            tuple[
                CandidateCommitter,
                MaintainerProfile,
                tuple[str, float, float | None, float, float | None, bool, bool],
                list[str],
                list[str],
            ]
        ],
    ] = {}
    candidate_overloaded_avoided: list[dict[str, Any]] = []

    cands_by_ck: dict[str, list[CandidateCommitter]] = {}
    for cand in context.candidate_committers if context is not None else ():
        ck = handle_key(cand.gitcode_id, strict_case=strict_case)
        cands_by_ck.setdefault(ck, []).append(cand)

    for ck, ck_entries in cands_by_ck.items():
        first_cand = ck_entries[0]
        if not policy.include_candidate_committers:
            excluded.append(
                {
                    "handle": first_cand.gitcode_id,
                    "role": "candidate_committer",
                    "code": "policy_role_disabled",
                    "reason": "当前仓库策略未开启候补观察期 Committer 陪审配对。",
                }
            )
            continue
        if work_item.kind == "pr" and author_lower and first_cand.gitcode_id.lower() == author_lower:
            excluded.append(
                {
                    "handle": first_cand.gitcode_id,
                    "role": "candidate_committer",
                    "code": "self_review_forbidden",
                    "reason": "PR 派审硬规则：不能将 PR 分配给作者本人参与陪审。",
                }
            )
            continue

        cand_prof = (
            context.profiles.get(ck)
            if context is not None
            else None
        ) or MaintainerProfile(
            handle=first_cand.gitcode_id,
            display_name=first_cand.gitcode_id,
            role="candidate_committer",
            roles=("candidate_committer",),
            profile_missing=True,
        )
        if cand_prof.availability in ("ooo", "paused"):
            excluded.append(
                {
                    "handle": first_cand.gitcode_id,
                    "role": "candidate_committer",
                    "code": "maintainer_unavailable",
                    "reason": f"候补观察期成员当前状态为 {cand_prof.availability}，暂停参与陪审。",
                }
            )
            continue

        active_matches: list[tuple[CandidateCommitter, list[str], list[str]]] = []
        matched_inactive: list[tuple[str, CandidateCommitter]] = []
        all_inactive: list[tuple[str, CandidateCommitter]] = []
        has_any_active = False

        for cand in ck_entries:
            win_status = cand.window_status(ref_now)
            is_matched, c_matched_files, c_matched_mods = _match_candidate_work_item(
                cand, work_item, resolution, context
            )
            if win_status == "active":
                has_any_active = True
                if is_matched:
                    active_matches.append((cand, c_matched_files, c_matched_mods))
            else:
                all_inactive.append((win_status, cand))
                if is_matched:
                    matched_inactive.append((win_status, cand))

        if not active_matches:
            inactive_pool = matched_inactive if matched_inactive else ([] if has_any_active else all_inactive)
            if inactive_pool:
                inactive_pool.sort(
                    key=lambda pair: (0 if pair[0] == "expired" else 1, pair[1].expires_at, pair[1].started_at or "")
                )
                chosen_status, chosen_cand = inactive_pool[0]
                if chosen_status == "expired":
                    excluded.append(
                        {
                            "handle": chosen_cand.gitcode_id,
                            "role": "candidate_committer",
                            "code": "candidate_expired",
                            "reason": f"候补观察期已于 {chosen_cand.expires_at} 到期，已自动解除陪审资格并回退为普通贡献者。",
                        }
                    )
                else:
                    excluded.append(
                        {
                            "handle": chosen_cand.gitcode_id,
                            "role": "candidate_committer",
                            "code": "candidate_not_started",
                            "reason": f"候补观察期尚未开始（生效起点：{chosen_cand.started_at}）。",
                        }
                    )
            continue

        c_burnout = _burnout_assessment(cand_prof, work_item.kind, policy, freshness)
        c_risk, _c_headroom, c_wip, c_max_wip, c_pressure, _c_cap_unv, c_prior_ov = c_burnout
        if c_risk == "high" or c_prior_ov:
            any_files = any(bool(files) for _, files, _ in active_matches)
            candidate_overloaded_avoided.append(
                {
                    "handle": first_cand.gitcode_id,
                    "display_name": cand_prof.display_name,
                    "role": "candidate_committer",
                    "role_label": ROLE_LABELS_ZH["candidate_committer"],
                    "module_fit": 100.0 if any_files else 80.0,
                    "raw_score_before_guardrail": 0.0,
                    "downgraded_score": 0.0,
                    "burnout_risk": c_risk,
                    "workload_snapshot": {
                        "open_issues_assigned": cand_prof.open_issues_assigned,
                        "open_prs_reviewing": cand_prof.open_prs_reviewing,
                        "open_prs_engaged": cand_prof.open_prs_engaged,
                        "active_wip_weighted": c_wip,
                        "max_active_wip": c_max_wip,
                        "recent_2d_handled": cand_prof.recent_2d_handled,
                        "recent_7d_handled": cand_prof.recent_7d_handled,
                        "recent_30d_handled": cand_prof.recent_30d_handled,
                        "median_response_hours": cand_prof.median_response_hours,
                        "availability": cand_prof.availability,
                        "load_pressure_ratio": c_pressure,
                    },
                    "reason": "候补观察期成员当前处于高负荷过载状态，已暂停同单陪审配对。",
                }
            )
            continue

        for cand, c_matched_files, c_matched_mods in active_matches:
            mk = handle_key(cand.mentor, strict_case=strict_case)
            preferred_mentor_keys.setdefault(mk, [])
            if cand.gitcode_id not in preferred_mentor_keys[mk]:
                preferred_mentor_keys[mk].append(cand.gitcode_id)
            active_matched_by_ck.setdefault(ck, []).append(
                (cand, cand_prof, c_burnout, c_matched_files, c_matched_mods)
            )

    has_target_signal = bool(resolution.target_modules) or bool(work_item.changed_files)

    burnout_map: dict[str, tuple[str, float, float | None, float, float | None, bool, bool]] = {}
    mod_fit_map: dict[str, tuple[float, list[str], list[str], int, list[str]]] = {}
    for profile in eligible:
        hk = handle_key(profile.handle, strict_case=strict_case)
        burnout_map[hk] = _burnout_assessment(profile, work_item.kind, policy, freshness)
        mod_fit_map[hk] = _module_fit_score(profile, work_item, resolution)

    def _is_saturated(p: MaintainerProfile) -> bool:
        b = burnout_map[handle_key(p.handle, strict_case=strict_case)]
        return b[0] == "high" or b[6]

    formal_committers = [p for p in eligible if _has_role(p, "committer")]
    all_committers_saturated = (
        not formal_committers
        or all(_is_saturated(p) for p in formal_committers)
    )
    relevant_committers = [
        p
        for p in formal_committers
        if not has_target_signal or mod_fit_map[handle_key(p.handle, strict_case=strict_case)][0] >= 30.0
    ]
    no_relevant_committers = len(relevant_committers) == 0
    relevant_committers_saturated = (
        no_relevant_committers
        or all(_is_saturated(p) for p in relevant_committers)
    )

    formal_non_overloaded_7d = [
        float(p.recent_7d_handled)
        for p in eligible
        if (_has_role(p, "committer") or _has_role(p, "maintainer"))
        and not _is_saturated(p)
        and burnout_map[handle_key(p.handle, strict_case=strict_case)][0] != "unknown"
        and p.recent_7d_handled is not None
    ]
    peer_median_7d = float(median(formal_non_overloaded_7d)) if formal_non_overloaded_7d else 6.0

    dynamic_path_sample_limit = max(2, min(MAX_MATCHED_PATHS_SAMPLE, 120 // max(1, policy.max_recommendations)))

    scored: list[dict[str, Any]] = []
    for profile in eligible:
        hk = handle_key(profile.handle, strict_case=strict_case)
        (
            burnout_risk,
            load_headroom,
            active_wip,
            max_wip,
            pressure,
            capacity_unverified,
            prior_overload,
        ) = burnout_map[hk]
        module_fit, matched_modules, matched_paths_sample, matched_paths_count, mod_evidence = mod_fit_map[hk]
        bounded_paths_sample = [
            (fp if len(fp) <= 240 else fp[:237] + "...") for fp in matched_paths_sample[:dynamic_path_sample_limit]
        ]

        role_fit = ROLE_BASE_SCORE[profile.role]
        flags: list[str] = []
        if profile.role == "maintainer" and relevant_committers_saturated and not _is_saturated(profile):
            role_fit = 90.0
            flags.append("sig_escalation_backup")
        if profile.role == "historical_related":
            flags.append("non_formal_owner")
        if len(profile.roles) > 1:
            flags.append("dual_governance_role")
        if freshness["is_stale"]:
            flags.append("snapshot_stale")
        elif freshness["time_unverified"]:
            flags.append(f"synced_at_{freshness['synced_at_status']}")
        if capacity_unverified:
            flags.append("capacity_unverified")

        duty_balance, balance_boosted = _duty_balance_score(
            profile,
            burnout_risk=burnout_risk,
            prior_overload=prior_overload,
            capacity_unverified=capacity_unverified,
            module_fit=module_fit,
            has_target_signal=has_target_signal,
            peer_median_7d=peer_median_7d,
            policy=policy,
        )
        if balance_boosted:
            flags.append("duty_balance_boost")

        raw_total = (
            policy.weight_module_fit * module_fit
            + policy.weight_load_headroom * load_headroom
            + policy.weight_role_fit * role_fit
            + policy.weight_duty_balance * duty_balance
        )

        if burnout_risk == "high":
            flags.extend(["burnout_risk_high", "burnout_downgraded"])
            total_score = round(min(raw_total * 0.65, 49.0), 1)
            priority_tier = "C"
        elif prior_overload:
            flags.extend(["stale_prior_overload", "burnout_downgraded"])
            total_score = round(min(raw_total * 0.65, 49.0), 1)
            priority_tier = "C"
        else:
            total_score = round(raw_total, 1)
            can_be_tier_a = (
                module_fit >= policy.tier_a_min_module_fit
                and total_score >= policy.tier_a_min_score
                and (_has_role(profile, "committer") or _has_role(profile, "maintainer"))
                and burnout_risk == "low"
                and not capacity_unverified
            )
            if can_be_tier_a:
                priority_tier = "A"
            elif (
                total_score >= policy.tier_b_min_score
                and (not has_target_signal or module_fit >= 20.0)
            ):
                priority_tier = "B"
            else:
                priority_tier = "C"

        mentees = preferred_mentor_keys.get(hk, [])
        if (
            mentees
            and (_has_role(profile, "committer") or _has_role(profile, "maintainer"))
            and priority_tier in ("A", "B")
            and (not has_target_signal or module_fit >= 30.0)
        ):
            flags.append("mentor_co_review_paired")

        data_gaps: list[str] = []
        if profile.profile_missing:
            data_gaps.append("profile_missing")
        else:
            if profile.open_issues_assigned is None:
                data_gaps.append("open_issues_assigned")
            if profile.open_prs_reviewing is None:
                data_gaps.append("open_prs_reviewing")
            if profile.recent_2d_handled is None:
                data_gaps.append("recent_2d_handled")
            if profile.recent_7d_handled is None:
                data_gaps.append("recent_7d_handled")
        if freshness["is_stale"]:
            data_gaps.append("snapshot_stale")
        elif freshness["time_unverified"]:
            data_gaps.append(f"synced_at_{freshness['synced_at_status']}")
        if freshness["is_incomplete"]:
            data_gaps.append("snapshot_incomplete")

        recent_2d_val, recent_2d_estimated = _effective_recent_2d(profile)
        reasons = _build_deterministic_reasons(
            profile=profile,
            burnout_risk=burnout_risk,
            prior_overload=prior_overload,
            capacity_unverified=capacity_unverified,
            freshness=freshness,
            active_wip=active_wip,
            max_wip=max_wip,
            recent_2d=recent_2d_val,
            recent_2d_estimated=recent_2d_estimated,
            mod_evidence=mod_evidence,
            flags=flags,
            paired_mentees=mentees,
            data_gaps=data_gaps,
            no_relevant_committers=no_relevant_committers,
            policy=policy,
        )

        scored.append(
            {
                "handle": profile.handle,
                "display_name": profile.display_name,
                "role": profile.role,
                "roles": list(profile.roles or (profile.role,)),
                "role_label": ROLE_LABELS_ZH[profile.role],
                "scope_sources": list(profile.scope_sources),
                "priority_tier": priority_tier,
                "total_score": total_score,
                "raw_score_before_guardrail": round(raw_total, 1),
                "burnout_risk": burnout_risk,
                "capacity_verified": not capacity_unverified and burnout_risk != "unknown",
                "score_breakdown": {
                    "module_fit": module_fit,
                    "load_headroom": load_headroom,
                    "role_fit": role_fit,
                    "duty_balance": duty_balance,
                },
                "workload_snapshot": {
                    "open_issues_assigned": profile.open_issues_assigned,
                    "open_prs_reviewing": profile.open_prs_reviewing,
                    "open_prs_engaged": profile.open_prs_engaged,
                    "active_wip_weighted": active_wip,
                    "max_active_wip": max_wip,
                    "recent_2d_handled": profile.recent_2d_handled,
                    "recent_7d_handled": profile.recent_7d_handled,
                    "recent_30d_handled": profile.recent_30d_handled,
                    "median_response_hours": profile.median_response_hours,
                    "availability": profile.availability,
                    "load_pressure_ratio": pressure,
                },
                "matched_modules": matched_modules,
                "matched_paths": bounded_paths_sample,
                "matched_paths_count": matched_paths_count,
                "flags": flags,
                "data_gaps": data_gaps,
                "reasons": reasons,
            }
        )

    scored.sort(
        key=lambda item: (
            TIER_ORDER[item["priority_tier"]],
            0 if "mentor_co_review_paired" in item["flags"] else 1,
            -item["total_score"],
            -item["score_breakdown"]["module_fit"],
            float("inf")
            if item["workload_snapshot"]["active_wip_weighted"] is None
            else item["workload_snapshot"]["active_wip_weighted"],
            item["handle"].lower(),
            item["handle"],
        )
    )

    top = scored[: policy.max_recommendations]
    for idx, item in enumerate(top, start=1):
        item["rank"] = idx

    avoided_overloaded = [
        {
            "handle": item["handle"],
            "display_name": item["display_name"],
            "role": item["role"],
            "role_label": item["role_label"],
            "module_fit": item["score_breakdown"]["module_fit"],
            "raw_score_before_guardrail": item["raw_score_before_guardrail"],
            "downgraded_score": item["total_score"],
            "burnout_risk": item["burnout_risk"],
            "workload_snapshot": item["workload_snapshot"],
            "reason": next(
                (r for r in item["reasons"] if "防过载避让" in r),
                "当前处于高负荷过载状态，已触发防过载避让。",
            ),
        }
        for item in scored
        if "burnout_downgraded" in item["flags"]
        and (not has_target_signal or item["score_breakdown"]["module_fit"] >= 30.0)
    ]
    avoided_overloaded.extend(candidate_overloaded_avoided)

    has_a_or_b = any(item["priority_tier"] in ("A", "B") for item in top)
    if not top:
        status = "no_eligible_candidate"
    elif has_a_or_b:
        status = "recommended"
    else:
        status = "fallback_only"

    # Hard v0.6.0 Co-Review Rule: Probationary `co_reviewers` are emitted ONLY when `status == "recommended"`
    # AND at least one formal `committer` or `maintainer` in Tier A/B is in `recommended_list`!
    has_binding_formal_ab = any(
        item["priority_tier"] in ("A", "B")
        and ("committer" in item["roles"] or "maintainer" in item["roles"])
        for item in top
    )
    top_formal_keys = {
        handle_key(item["handle"], strict_case=strict_case)
        for item in top
        if item["priority_tier"] in ("A", "B")
        and ("committer" in item["roles"] or "maintainer" in item["roles"])
    }

    co_reviewers: list[dict[str, Any]] = []
    if status == "recommended" and has_binding_formal_ab and active_matched_by_ck:
        aggregated_cands: list[
            tuple[
                CandidateCommitter,
                MaintainerProfile,
                tuple[str, float, float | None, float, float | None, bool, bool],
                list[str],
                list[str],
                list[str],
            ]
        ] = []
        for _ck, group in active_matched_by_ck.items():
            ordered_group = sorted(
                group,
                key=lambda tup: (
                    0 if handle_key(tup[0].mentor, strict_case=strict_case) in top_formal_keys else 1,
                    tup[0].expires_at,
                    tup[0].mentor.lower(),
                    tup[0].mentor,
                ),
            )
            rep_cand, cand_prof, c_burnout, _f0, _m0 = ordered_group[0]
            merged_paths = sorted(dict.fromkeys(p for g in ordered_group for p in g[0].paths))[:50]
            merged_files = list(dict.fromkeys(fp for g in ordered_group for fp in g[3]))
            merged_mods = sorted(dict.fromkeys(m for g in ordered_group for m in g[4]))
            aggregated_cands.append((rep_cand, cand_prof, c_burnout, merged_paths, merged_files, merged_mods))

        ordered_cands = sorted(
            aggregated_cands,
            key=lambda tup: (
                0 if handle_key(tup[0].mentor, strict_case=strict_case) in top_formal_keys else 1,
                tup[0].gitcode_id.lower(),
                tup[0].gitcode_id,
            ),
        )
        max_co_reviewers = max(1, min(5, policy.max_recommendations))
        for cand, cand_prof, c_burnout, merged_c_paths, c_matched_files, c_matched_mods in ordered_cands[:max_co_reviewers]:
            c_risk, _c_hr, c_wip, c_max_wip, c_pressure, c_cap_unv, _c_prior = c_burnout
            mentor_in_top = handle_key(cand.mentor, strict_case=strict_case) in top_formal_keys
            bounded_c_paths = [
                (fp if len(fp) <= 240 else fp[:237] + "...")
                for fp in c_matched_files[:dynamic_path_sample_limit]
            ]
            if mentor_in_top:
                co_reason = (
                    f"观察期有效（至 {cand.expires_at}），路径范围命中，已与主推正式导师 @{cand.mentor} 同单配对陪审（非独立放行计票）。"
                )
            else:
                co_reason = (
                    f"观察期有效（至 {cand.expires_at}，导师 @{cand.mentor}），路径范围命中，由本单正式审核人主责把关并配对陪审（非独立放行计票）。"
                )
            co_reviewers.append(
                {
                    "handle": cand.gitcode_id,
                    "display_name": cand_prof.display_name,
                    "role": "candidate_committer",
                    "role_label": ROLE_LABELS_ZH["candidate_committer"],
                    "non_binding": True,
                    "mentor": cand.mentor,
                    "mentor_recommended": mentor_in_top,
                    "paths": merged_c_paths,
                    "matched_paths": bounded_c_paths,
                    "matched_paths_count": len(c_matched_files),
                    "matched_modules": c_matched_mods,
                    "started_at": cand.started_at,
                    "expires_at": cand.expires_at,
                    "source": cand.source,
                    "burnout_risk": c_risk,
                    "capacity_verified": not c_cap_unv and c_risk != "unknown",
                    "workload_snapshot": {
                        "open_issues_assigned": cand_prof.open_issues_assigned,
                        "open_prs_reviewing": cand_prof.open_prs_reviewing,
                        "open_prs_engaged": cand_prof.open_prs_engaged,
                        "active_wip_weighted": c_wip,
                        "max_active_wip": c_max_wip,
                        "recent_2d_handled": cand_prof.recent_2d_handled,
                        "recent_7d_handled": cand_prof.recent_7d_handled,
                        "recent_30d_handled": cand_prof.recent_30d_handled,
                        "median_response_hours": cand_prof.median_response_hours,
                        "availability": cand_prof.availability,
                        "load_pressure_ratio": c_pressure,
                    },
                    "reason": co_reason,
                }
            )

    executive_summary = _build_deterministic_summary(
        work_item, status, top, co_reviewers, avoided_overloaded, excluded, resolution, freshness
    )
    return {
        "recommendation_status": status,
        "recommended_list": top,
        "co_reviewers": co_reviewers,
        "avoided_overloaded": avoided_overloaded,
        "excluded": excluded,
        "executive_summary": executive_summary,
        "peer_median_7d_handled": peer_median_7d,
        "all_committers_saturated": all_committers_saturated,
        "relevant_committers_saturated": relevant_committers_saturated,
        "no_relevant_committers": no_relevant_committers,
        "data_freshness": freshness,
    }


def _build_deterministic_reasons(
    *,
    profile: MaintainerProfile,
    burnout_risk: str,
    prior_overload: bool,
    capacity_unverified: bool,
    freshness: dict[str, Any],
    active_wip: float | None,
    max_wip: float,
    recent_2d: float | None,
    recent_2d_estimated: bool,
    mod_evidence: list[str],
    flags: list[str],
    paired_mentees: list[str],
    data_gaps: list[str],
    no_relevant_committers: bool,
    policy: TriagePolicy,
) -> list[str]:
    reasons: list[str] = []
    if mod_evidence:
        reasons.extend(mod_evidence[:2])
    else:
        reasons.append("与当前事项模块/路径无直接命中，仅作备选参考")

    issues_txt = str(profile.open_issues_assigned) if profile.open_issues_assigned is not None else "缺省"
    prs_txt = str(profile.open_prs_reviewing) if profile.open_prs_reviewing is not None else "缺省"
    wip_txt = f"{active_wip}/{max_wip}" if active_wip is not None else "未知"
    if recent_2d is None:
        r2_txt = "缺省"
    elif recent_2d_estimated:
        r2_txt = f"约 {recent_2d}"
    else:
        r2_txt = str(int(recent_2d))
    r7_txt = str(profile.recent_7d_handled) if profile.recent_7d_handled is not None else "缺省"

    if burnout_risk == "high":
        reasons.append(
            f"触发防过载避让（强制降为 C 档）：当前在途加权负荷 {wip_txt}"
            f"（Issue {issues_txt} / 待审 PR {prs_txt}），近 2 日处理 {r2_txt} 单"
            f"（阈值 {policy.burnout_recent_2d_threshold}）、近 7 日 {r7_txt} 单"
        )
    elif prior_overload:
        reasons.append(
            f"触发防过载避让（保留上次过载记录并降为 C 档，当前时间待核）：上次在途加权负荷 {wip_txt}"
            f"（Issue {issues_txt} / 待审 PR {prs_txt}），近 2 日 {r2_txt} 单 / 近 7 日 {r7_txt} 单"
        )
    elif burnout_risk == "unknown":
        cov_status = freshness.get("coverage_status")
        if freshness["is_stale"]:
            stale_note = f"快照已过期（{freshness['snapshot_age_hours']}h > {freshness['max_age_hours']}h）"
        elif freshness["time_unverified"]:
            stale_note = f"同步时间异常（状态：{freshness['synced_at_status']}）"
        elif cov_status in ("missing", "partial_metadata", "inconsistent"):
            stale_note = f"快照缺少完整自洽的覆盖证明（状态：{cov_status}）"
        elif freshness["is_incomplete"]:
            stale_note = "采集存在截断、未归属跳过或窗口不足，观察值不足以证明空闲"
        else:
            stale_note = "缺少完整实时负荷字段"
        reasons.append(f"职责或履历已纳入，但容量待核（{stale_note}），未给空闲或履职加分，上限 B 档")
    elif burnout_risk == "medium":
        cap_clause = "，且覆盖未完全核实" if capacity_unverified else ""
        reasons.append(
            f"当前负荷偏忙（在途加权 {wip_txt}，Issue {issues_txt} / 待审 PR {prs_txt}，"
            f"近 2 日 {r2_txt} 单 / 近 7 日 {r7_txt} 单{cap_clause}），建议作为次优备选"
        )
    else:
        balance_note = "，且近期处理偏少适合均衡履职" if "duty_balance_boost" in flags else ""
        reasons.append(
            f"当前负荷充裕（在途加权 {wip_txt}，Issue {issues_txt} / 待审 PR {prs_txt}，"
            f"近 2 日 {r2_txt} 单 / 近 7 日 {r7_txt} 单）{balance_note}"
        )

    committer_gap_reason = (
        "当前候选池内无相关模块单仓 Committer"
        if no_relevant_committers
        else "相关模块正式 Committer 当前均高负荷或不可用"
    )
    if "sig_escalation_backup" in flags:
        reasons.append(f"{committer_gap_reason}，由 SIG Maintainer 兜底升级承接")
    elif "non_formal_owner" in flags:
        reasons.append("非正式 OWNERS 成员，适合作为辅助分诊/联合评审参考对象")

    if "mentor_co_review_paired" in flags and paired_mentees:
        mentee_txt = "、".join(f"@{m}" for m in paired_mentees[:3])
        reasons.append(f"命中候补观察期 Committer（{mentee_txt}）带教导师，优先同单陪审把关")

    if data_gaps:
        reasons.append(f"数据质量提示：{', '.join(data_gaps)}")
    return reasons


def _build_deterministic_summary(
    work_item: WorkItem,
    status: str,
    top: list[dict[str, Any]],
    co_reviewers: list[dict[str, Any]],
    avoided_overloaded: list[dict[str, Any]],
    excluded: list[dict[str, Any]],
    resolution: ModuleResolution,
    freshness: dict[str, Any],
) -> str:
    kind_label = "PR 派审" if work_item.kind == "pr" else "Issue 分诊"
    mod_label = "、".join(sorted(resolution.target_modules)) if resolution.target_modules else "未指定模块"

    if status == "no_eligible_candidate":
        return f"{work_item.repository} #{work_item.number}（{kind_label}）暂无可用候选人（已排除 {len(excluded)} 人）。"

    parts: list[str] = []
    if status == "fallback_only":
        causes: list[str] = []
        if avoided_overloaded:
            causes.append("相关责任人处于过载/待复核避让")
        has_target = bool(resolution.target_modules) or bool(work_item.changed_files)
        if has_target and top:
            if all(
                item["score_breakdown"]["module_fit"] == 0.0
                and not item["matched_modules"]
                and item["matched_paths_count"] == 0
                for item in top
            ):
                causes.append("候选未命中目标模块或路径")
            elif all(item["score_breakdown"]["module_fit"] < 20.0 for item in top):
                causes.append("候选模块/路径相关度未达直派门槛")
        if any(not item["capacity_verified"] and "burnout_downgraded" not in item["flags"] for item in top):
            causes.append("候选容量待核实未达直派门槛")
        if not causes:
            causes.append("候选综合评分未达当前仓库直派阈值")
        parts.append(
            f"{work_item.repository} #{work_item.number}（{kind_label}，识别模块：{mod_label}）"
            f"暂无适合直接承接的 A/B 档维护者（{'；'.join(causes)}），请人工协调分派。"
        )
    else:
        best = top[0]
        cap_note = "，容量待核" if not best["capacity_verified"] else ""
        parts.append(
            f"{work_item.repository} #{work_item.number}（{kind_label}，识别模块：{mod_label}）"
            f"首选 {best['priority_tier']} 档 @{best['handle']}（{best['role_label']}，综合分 {best['total_score']}{cap_note}）。"
        )

    if co_reviewers:
        co_desc = "、".join(f"@{c['handle']}（导师 @{c['mentor']}）" for c in co_reviewers[:3])
        parts.append(f"同步配对候补观察期陪审（非独立放行计票）：{co_desc}。")
    if avoided_overloaded:
        avoided_handles = ", @".join(item["handle"] for item in avoided_overloaded[:3])
        parts.append(f"已对高负荷相关维护者 @{avoided_handles} 触发防过载避让（见 avoided_overloaded）。")
    if excluded:
        parts.append(f"另有 {len(excluded)} 人按硬规则排除（如 PR 作者自审、观察期届满或暂停接单）。")
    if freshness["is_stale"]:
        parts.append(f"注意：画像快照已过期（{freshness['snapshot_age_hours']} 小时前同步），未给空闲加分。")
    elif freshness["time_unverified"]:
        parts.append(f"注意：画像快照同步时间状态异常（{freshness['synced_at_status']}），未给空闲加分。")
    elif freshness["is_incomplete"]:
        parts.append("注意：画像快照存在采集截断、窗口不足或端点失败，所有低观察负荷均按容量待核处理。")
    return "".join(parts)
