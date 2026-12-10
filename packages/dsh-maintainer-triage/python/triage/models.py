"""Validated data models for maintainer-profile-based triage recommendation (v0.6.0)."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import json
import math
import re
from typing import Any

from .errors import TriageError

VALID_KINDS = ("issue", "pr")
VALID_ROLES = ("committer", "maintainer", "historical_related")
VALID_PROFILE_ROLES = ("committer", "maintainer", "candidate_committer", "historical_related")
ROLE_PRIORITY = {
    "committer": 1,
    "maintainer": 2,
    "historical_related": 3,
    "candidate_committer": 4,
}
VALID_AVAILABILITIES = ("available", "busy", "ooo", "paused")
VALID_LLM_MODES = ("hybrid", "deterministic", "infer_only", "summary_only")
VALID_CANDIDATE_SOURCES = ("repo_policy", "sig_roster", "owners_yaml", "inline_payload")
HANDLE_RE = re.compile(r"^[A-Za-z0-9_.\-]+$")
MAX_HANDLE_LEN = 128
REPO_SLUG_RE = re.compile(r"^[A-Za-z0-9_.\-]+/[A-Za-z0-9_.\-]+$")
COMMIT_SHA_RE = re.compile(r"^[0-9a-fA-F]{7,64}$")
ISO_DATE_ONLY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_WIN_DRIVE_RE = re.compile(r"^[A-Za-z]:[\\/]")
MAX_SAFE_COUNT = 1_000_000_000
MAX_WORK_ITEM_NUMBER = 2_147_483_647


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise TriageError(message, code="input_error", retryable=False)


def normalize_repo_relpath(path: Any) -> str:
    """Normalize a repository-relative path without mangling dot-directories or accepting '../' or '/...'."""
    if not isinstance(path, str):
        return ""
    cleaned = path.strip().replace("\\", "/")
    if not cleaned or cleaned.startswith("/") or _WIN_DRIVE_RE.match(cleaned):
        return ""
    while "//" in cleaned:
        cleaned = cleaned.replace("//", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    if cleaned in ("", "."):
        return ""
    segments: list[str] = []
    for seg in cleaned.split("/"):
        if not seg or seg == ".":
            continue
        if seg == "..":
            return ""
        segments.append(seg)
    return "/".join(segments)


def normalize_candidate_path_pattern(pattern: Any, name: str = "paths item") -> str:
    """Normalize and validate a candidate/governance path glob pattern."""
    _require(isinstance(pattern, str), f"{name} must be a string.")
    raw = pattern.strip().replace("\\", "/")
    _require(bool(raw), f"{name} must be a non-empty path pattern.")
    has_trailing_slash = raw.endswith("/") and raw != "/"
    norm = normalize_repo_relpath(raw)
    _require(bool(norm), f"{name} must be a safe repository-relative path or glob: {pattern!r}")
    if has_trailing_slash and "*" not in norm and "?" not in norm:
        return f"{norm}/**"
    return norm


def normalize_handle(value: Any, name: str = "handle", *, allow_empty: bool = False) -> str:
    """Normalize a platform handle by stripping whitespace and leading '@'."""
    _require(isinstance(value, str), f"{name} must be a string.")
    cleaned = value.strip()
    if cleaned.startswith("@"):
        cleaned = cleaned[1:].strip()
    if not cleaned:
        if allow_empty:
            return ""
        raise TriageError(f"{name} must be a non-empty platform handle.", code="input_error")
    _require(
        len(cleaned) <= MAX_HANDLE_LEN,
        f"{name} exceeds maximum length of {MAX_HANDLE_LEN} characters.",
    )
    _require(
        bool(HANDLE_RE.match(cleaned)),
        f"{name} contains invalid handle characters: {cleaned!r}",
    )
    return cleaned


def handle_key(handle: str, *, strict_case: bool = False) -> str:
    """Return canonical dictionary/membership key for an already-normalized handle."""
    return handle if strict_case else handle.lower()


def _clean_str(value: Any, name: str, *, allow_empty: bool = False) -> str:
    _require(isinstance(value, str), f"{name} must be a string.")
    text = value.strip()
    if not allow_empty:
        _require(bool(text), f"{name} must be a non-empty string.")
    return text


def _clean_str_tuple(value: Any, name: str) -> tuple[str, ...]:
    if value is None:
        return ()
    _require(isinstance(value, list), f"{name} must be an array of strings.")
    result: list[str] = []
    seen: set[str] = set()
    for item in value:
        _require(isinstance(item, str), f"{name} items must be strings.")
        cleaned = item.strip()
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            result.append(cleaned)
    return tuple(result)


def _clean_handle_tuple(value: Any, name: str, *, strict_case: bool = False) -> tuple[str, ...]:
    if value is None:
        return ()
    _require(isinstance(value, list), f"{name} must be an array of handles.")
    result: list[str] = []
    seen: set[str] = set()
    for item in value:
        handle = normalize_handle(item, f"{name} item")
        k = handle_key(handle, strict_case=strict_case)
        if k not in seen:
            seen.add(k)
            result.append(handle)
    return tuple(result)


def _clean_opt_nonneg_int(value: Any, name: str, *, max_val: int = MAX_SAFE_COUNT) -> int | None:
    if value is None:
        return None
    _require(
        type(value) is int and 0 <= value <= max_val,
        f"{name} must be a non-negative integer <= {max_val}.",
    )
    return value


def _clean_finite_float(
    value: Any,
    name: str,
    *,
    min_val: float | None = 0.0,
    max_val: float | None = None,
    allow_none: bool = False,
) -> float | None:
    if value is None:
        if allow_none:
            return None
        raise TriageError(f"{name} must be a finite number.", code="input_error")
    _require(
        isinstance(value, (int, float)) and not isinstance(value, bool),
        f"{name} must be a finite number.",
    )
    try:
        num = float(value)
    except (OverflowError, ValueError, TypeError) as exc:
        raise TriageError(f"{name} must be a finite number.", code="input_error") from exc
    _require(math.isfinite(num), f"{name} must be a finite number.")
    if min_val is not None:
        _require(num >= min_val, f"{name} must be >= {min_val}.")
    if max_val is not None:
        _require(num <= max_val, f"{name} must be <= {max_val}.")
    return num


def parse_candidate_window_bound(value: Any, name: str, *, is_end_of_day: bool) -> tuple[str, datetime]:
    """Parse a candidate probation window date (`YYYY-MM-DD` or ISO-8601 datetime) into `(clean_str, utc_dt)`."""
    text = _clean_str(value, name)
    if ISO_DATE_ONLY_RE.match(text):
        try:
            parsed_day = datetime.strptime(text, "%Y-%m-%d")
        except ValueError as exc:
            raise TriageError(f"{name} 日期无效：{text!r}（须为合法 YYYY-MM-DD 或 ISO-8601 时间）。", code="input_error") from exc
        if is_end_of_day:
            dt = datetime(
                parsed_day.year,
                parsed_day.month,
                parsed_day.day,
                23,
                59,
                59,
                999999,
                tzinfo=timezone.utc,
            )
        else:
            dt = datetime(
                parsed_day.year,
                parsed_day.month,
                parsed_day.day,
                0,
                0,
                0,
                tzinfo=timezone.utc,
            )
        return text, dt

    iso_text = text[:-1] + "+00:00" if text.endswith(("Z", "z")) else text
    if "T" not in iso_text and "t" not in iso_text and " " not in iso_text:
        raise TriageError(f"{name} 格式无效：{text!r}（须为 YYYY-MM-DD 或完整 ISO-8601 时间）。", code="input_error")
    try:
        dt = datetime.fromisoformat(iso_text)
    except ValueError as exc:
        raise TriageError(f"{name} 时间格式无效：{text!r}（须为 YYYY-MM-DD 或完整 ISO-8601 时间）。", code="input_error") from exc
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)
    return text, dt


@dataclass(frozen=True)
class CandidateCommitter:
    """Probationary candidate committer requiring mentor co-review within `[started_at, expires_at]`."""

    gitcode_id: str
    mentor: str
    paths: tuple[str, ...]
    expires_at: str
    started_at: str | None = None
    source: str = "repo_policy"

    def window_status(self, ref_now: datetime) -> str:
        """Return `'active'`, `'not_started'`, or `'expired'` at `ref_now` (UTC)."""
        now_utc = ref_now.astimezone(timezone.utc) if ref_now.tzinfo else ref_now.replace(tzinfo=timezone.utc)
        if self.started_at is not None:
            _, start_dt = parse_candidate_window_bound(self.started_at, "candidate_committers.started_at", is_end_of_day=False)
            if now_utc < start_dt:
                return "not_started"
        _, end_dt = parse_candidate_window_bound(self.expires_at, "candidate_committers.expires_at", is_end_of_day=True)
        if now_utc > end_dt:
            return "expired"
        return "active"

    def to_canonical_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "gitcode_id": self.gitcode_id,
            "mentor": self.mentor,
            "paths": list(self.paths),
            "expires_at": self.expires_at,
            "source": self.source,
        }
        if self.started_at is not None:
            out["started_at"] = self.started_at
        return out

    @classmethod
    def from_dict(
        cls,
        raw: Any,
        *,
        index: int = 0,
        default_source: str = "repo_policy",
        fallback_paths: list[str] | tuple[str, ...] | None = None,
    ) -> "CandidateCommitter":
        prefix = f"candidate_committers[{index}]"
        _require(isinstance(raw, dict), f"{prefix} must be an object.")
        allowed_keys = {
            "gitcode_id",
            "gitcodeId",
            "atomgit_id",
            "atomgitId",
            "mentor",
            "paths",
            "started_at",
            "startedAt",
            "expires_at",
            "expiresAt",
            "source",
        }
        unknown = [k for k in raw.keys() if k not in allowed_keys]
        _require(not unknown, f"{prefix} contains unrecognized field(s): {', '.join(map(str, unknown))}")

        raw_id = (
            raw.get("gitcode_id")
            if raw.get("gitcode_id") is not None
            else (
                raw.get("gitcodeId")
                if raw.get("gitcodeId") is not None
                else (raw.get("atomgit_id") if raw.get("atomgit_id") is not None else raw.get("atomgitId"))
            )
        )
        _require(raw_id is not None, f"{prefix}.gitcode_id is required.")
        gitcode_id = normalize_handle(raw_id, f"{prefix}.gitcode_id")

        raw_mentor = raw.get("mentor")
        _require(raw_mentor is not None, f"{prefix}.mentor is required.")
        mentor = normalize_handle(raw_mentor, f"{prefix}.mentor")
        _require(
            gitcode_id.lower() != mentor.lower(),
            f"{prefix}.mentor cannot be the same account as gitcode_id ({gitcode_id!r}).",
        )

        raw_paths = raw.get("paths")
        if raw_paths is None and fallback_paths is not None:
            raw_paths = list(fallback_paths)
        _require(
            isinstance(raw_paths, list) and 1 <= len(raw_paths) <= 50,
            f"{prefix}.paths must be a non-empty array of 1..50 path patterns.",
        )
        norm_paths: list[str] = []
        for p_idx, p_val in enumerate(raw_paths):
            pat = normalize_candidate_path_pattern(p_val, f"{prefix}.paths[{p_idx}]")
            if pat not in norm_paths:
                norm_paths.append(pat)
        _require(bool(norm_paths), f"{prefix}.paths must contain at least one valid path pattern.")

        raw_expires = raw.get("expires_at") if raw.get("expires_at") is not None else raw.get("expiresAt")
        _require(raw_expires is not None, f"{prefix}.expires_at is required.")
        expires_at, expires_dt = parse_candidate_window_bound(
            raw_expires, f"{prefix}.expires_at", is_end_of_day=True
        )

        raw_started = raw.get("started_at") if raw.get("started_at") is not None else raw.get("startedAt")
        started_at: str | None = None
        if raw_started is not None:
            started_at, started_dt = parse_candidate_window_bound(
                raw_started, f"{prefix}.started_at", is_end_of_day=False
            )
            _require(
                started_dt <= expires_dt,
                f"{prefix}.started_at ({started_at}) must not be after expires_at ({expires_at}).",
            )

        raw_source = raw.get("source", default_source)
        source = _clean_str(raw_source, f"{prefix}.source")
        _require(
            source in VALID_CANDIDATE_SOURCES,
            f"{prefix}.source must be one of {VALID_CANDIDATE_SOURCES}.",
        )

        return cls(
            gitcode_id=gitcode_id,
            mentor=mentor,
            paths=tuple(norm_paths),
            expires_at=expires_at,
            started_at=started_at,
            source=source,
        )


def parse_candidate_committers_list(
    raw: Any,
    *,
    name: str = "candidate_committers",
    default_source: str = "repo_policy",
    strict_case: bool = False,
) -> tuple[CandidateCommitter, ...]:
    if raw is None:
        return ()
    _require(
        isinstance(raw, list) and len(raw) <= 200,
        f"{name} must be an array of at most 200 candidate_committer objects.",
    )
    items: list[CandidateCommitter] = []
    seen_exact: set[tuple[str, str, tuple[str, ...], str | None, str, str]] = set()
    for idx, entry in enumerate(raw):
        cand = CandidateCommitter.from_dict(entry, index=idx, default_source=default_source)
        sig = (
            handle_key(cand.gitcode_id, strict_case=strict_case),
            handle_key(cand.mentor, strict_case=strict_case),
            cand.paths,
            cand.started_at,
            cand.expires_at,
            cand.source,
        )
        if sig not in seen_exact:
            seen_exact.add(sig)
            items.append(cand)
    return tuple(items)


@dataclass(frozen=True)
class SigRosterSpec:
    """Cross-repo SIG governance roster aligned with PolicyEngine `ResolvedRepoSigRoster`."""

    source_repo: str
    source_branch: str = "master"
    roster_commit_sha: str = ""
    strict_case_gitcode_id: bool = True
    matched_sigs: tuple[str, ...] = ()
    maintainers: tuple[str, ...] = ()
    committers: tuple[str, ...] = ()
    contributors: tuple[str, ...] = ()
    candidate_committers: tuple[CandidateCommitter, ...] = ()
    path_owners: dict[str, tuple[str, ...]] = field(default_factory=dict)

    def to_canonical_dict(self) -> dict[str, Any]:
        return {
            "source_repo": self.source_repo,
            "source_branch": self.source_branch,
            "roster_commit_sha": self.roster_commit_sha,
            "strict_case_gitcode_id": self.strict_case_gitcode_id,
            "matched_sigs": list(self.matched_sigs),
            "maintainers": list(self.maintainers),
            "committers": list(self.committers),
            "contributors": list(self.contributors),
            "candidate_committers": [c.to_canonical_dict() for c in self.candidate_committers],
            "path_owners": {k: list(v) for k, v in sorted(self.path_owners.items())},
        }

    @classmethod
    def from_dict(cls, raw: Any) -> "SigRosterSpec":
        _require(isinstance(raw, dict), "sig_roster must be an object.")
        allowed_keys = {
            "source_repo",
            "sourceRepo",
            "source_branch",
            "sourceBranch",
            "roster_commit_sha",
            "rosterCommitSha",
            "strict_case_gitcode_id",
            "strictCaseGitcodeId",
            "matched_sigs",
            "matchedSigs",
            "maintainers",
            "committers",
            "contributors",
            "candidate_committers",
            "candidateCommitters",
            "path_owners",
            "pathOwners",
        }
        unknown = [k for k in raw.keys() if k not in allowed_keys]
        _require(not unknown, f"sig_roster contains unrecognized field(s): {', '.join(map(str, unknown))}")

        raw_repo = raw.get("source_repo") if raw.get("source_repo") is not None else raw.get("sourceRepo")
        source_repo = _clean_str(raw_repo, "sig_roster.source_repo")
        slug_parts = source_repo.split("/")
        _require(
            "://" not in source_repo
            and bool(REPO_SLUG_RE.match(source_repo))
            and len(slug_parts) == 2
            and all(part not in (".", "..") and ".." not in part for part in slug_parts),
            f"sig_roster.source_repo must be a whitelisted owner/repo slug (not a URL): {source_repo!r}",
        )

        raw_branch = (
            raw.get("source_branch")
            if raw.get("source_branch") is not None
            else raw.get("sourceBranch", "master")
        )
        source_branch = _clean_str(raw_branch, "sig_roster.source_branch")

        raw_sha = (
            raw.get("roster_commit_sha")
            if raw.get("roster_commit_sha") is not None
            else raw.get("rosterCommitSha")
        )
        roster_commit_sha = _clean_str(raw_sha, "sig_roster.roster_commit_sha")
        _require(
            bool(COMMIT_SHA_RE.match(roster_commit_sha)),
            f"sig_roster.roster_commit_sha must be a 7..64 hex commit SHA: {roster_commit_sha!r}",
        )

        raw_strict = (
            raw.get("strict_case_gitcode_id")
            if "strict_case_gitcode_id" in raw
            else raw.get("strictCaseGitcodeId", True)
        )
        _require(isinstance(raw_strict, bool), "sig_roster.strict_case_gitcode_id must be a boolean.")

        raw_sigs = raw.get("matched_sigs") if "matched_sigs" in raw else raw.get("matchedSigs")
        matched_sigs = _clean_str_tuple(raw_sigs, "sig_roster.matched_sigs")

        maintainers = _clean_handle_tuple(
            raw.get("maintainers"), "sig_roster.maintainers", strict_case=raw_strict
        )
        committers = _clean_handle_tuple(
            raw.get("committers"), "sig_roster.committers", strict_case=raw_strict
        )
        contributors = _clean_handle_tuple(
            raw.get("contributors"), "sig_roster.contributors", strict_case=raw_strict
        )

        raw_cands = (
            raw.get("candidate_committers")
            if "candidate_committers" in raw
            else raw.get("candidateCommitters")
        )
        cands = parse_candidate_committers_list(
            raw_cands,
            name="sig_roster.candidate_committers",
            default_source="sig_roster",
            strict_case=raw_strict,
        )

        raw_po = raw.get("path_owners") if "path_owners" in raw else raw.get("pathOwners")
        path_owners: dict[str, tuple[str, ...]] = {}
        if raw_po is not None:
            _require(isinstance(raw_po, dict), "sig_roster.path_owners must be an object.")
            for raw_path_key, raw_owners_list in raw_po.items():
                _require(isinstance(raw_path_key, str), "sig_roster.path_owners keys must be strings.")
                stripped_key = raw_path_key.strip()
                if stripped_key in ("", "/", "**"):
                    norm_key = ""
                else:
                    norm_key = normalize_candidate_path_pattern(stripped_key, f"sig_roster.path_owners[{raw_path_key!r}]")
                owners_tup = _clean_handle_tuple(
                    raw_owners_list,
                    f"sig_roster.path_owners[{raw_path_key!r}]",
                    strict_case=raw_strict,
                )
                if owners_tup:
                    prev = path_owners.get(norm_key, ())
                    merged: list[str] = list(prev)
                    seen_k = {handle_key(h, strict_case=raw_strict) for h in merged}
                    for h in owners_tup:
                        hk = handle_key(h, strict_case=raw_strict)
                        if hk not in seen_k:
                            seen_k.add(hk)
                            merged.append(h)
                    path_owners[norm_key] = tuple(merged)

        return cls(
            source_repo=source_repo,
            source_branch=source_branch,
            roster_commit_sha=roster_commit_sha,
            strict_case_gitcode_id=raw_strict,
            matched_sigs=matched_sigs,
            maintainers=maintainers,
            committers=committers,
            contributors=contributors,
            candidate_committers=cands,
            path_owners=path_owners,
        )


@dataclass(frozen=True)
class WorkItem:
    platform: str
    repository: str
    kind: str
    number: int
    title: str
    body: str
    author: str | None = None
    labels: tuple[str, ...] = ()
    module_hints: tuple[str, ...] = ()
    changed_files: tuple[str, ...] = ()
    raw_title: str = ""
    raw_body: str = ""

    @property
    def platform_object_id(self) -> str:
        return f"{self.platform}:{self.repository}:{self.kind}:{self.number}"

    @classmethod
    def from_dict(cls, raw: Any) -> "WorkItem":
        _require(isinstance(raw, dict), "work_item must be an object.")
        platform = _clean_str(raw.get("platform", "atomgit"), "work_item.platform").lower()
        repository = _clean_str(raw.get("repository"), "work_item.repository")
        kind = _clean_str(raw.get("kind"), "work_item.kind").lower()
        _require(kind in VALID_KINDS, "work_item.kind must be 'issue' or 'pr'.")
        number = raw.get("number")
        _require(
            type(number) is int and 1 <= number <= MAX_WORK_ITEM_NUMBER,
            f"work_item.number must be a positive integer <= {MAX_WORK_ITEM_NUMBER}.",
        )
        raw_title_val = raw.get("title", "")
        raw_body_val = raw.get("body", "")
        _require(isinstance(raw_title_val, str), "work_item.title must be a string.")
        _require(isinstance(raw_body_val, str), "work_item.body must be a string.")
        title = raw_title_val.strip()
        body = raw_body_val.strip()

        author_raw = raw.get("author")
        if kind == "pr":
            # P1-03: PR self-review exclusion is a hard invariant; PR author must be verified & normalized.
            _require(
                author_raw is not None and isinstance(author_raw, str) and bool(author_raw.strip()),
                "PR 派审必须提供平台确认的 work_item.author 规范账号，以强制执行作者自审排除规则。",
            )
            author: str | None = normalize_handle(author_raw, "work_item.author")
        else:
            author = None
            if author_raw is not None:
                cleaned = normalize_handle(author_raw, "work_item.author", allow_empty=True)
                author = cleaned or None

        return cls(
            platform=platform,
            repository=repository,
            kind=kind,
            number=number,
            title=title,
            body=body,
            author=author,
            labels=_clean_str_tuple(raw.get("labels"), "work_item.labels"),
            module_hints=_clean_str_tuple(raw.get("module_hints"), "work_item.module_hints"),
            changed_files=_clean_str_tuple(raw.get("changed_files"), "work_item.changed_files"),
            raw_title=raw_title_val,
            raw_body=raw_body_val,
        )


@dataclass(frozen=True)
class ModuleExperience:
    handled_count: int
    last_active_days_ago: int | None = None

    @classmethod
    def from_raw(cls, raw: Any, name: str) -> "ModuleExperience":
        if type(raw) is int and raw >= 0:
            return cls(handled_count=raw, last_active_days_ago=None)
        _require(isinstance(raw, dict), f"{name} must be an object or non-negative integer.")
        count = _clean_opt_nonneg_int(raw.get("handled_count", 0), f"{name}.handled_count")
        days = _clean_opt_nonneg_int(raw.get("last_active_days_ago"), f"{name}.last_active_days_ago")
        return cls(handled_count=count or 0, last_active_days_ago=days)


@dataclass(frozen=True)
class MaintainerProfile:
    handle: str
    display_name: str = ""
    role: str = "historical_related"
    roles: tuple[str, ...] = ()
    scope_sources: tuple[str, ...] = ()
    modules: tuple[str, ...] = ()
    owned_paths: tuple[str, ...] = ()
    recent_touched_paths: tuple[str, ...] = ()
    open_issues_assigned: int | None = None
    open_prs_reviewing: int | None = None
    open_prs_engaged: int | None = None
    recent_2d_handled: int | None = None
    recent_7d_handled: int | None = None
    recent_30d_handled: int | None = None
    median_response_hours: float | None = None
    availability: str = "available"
    max_active_wip: float | None = None
    module_experience: dict[str, ModuleExperience] = field(default_factory=dict)
    tags: tuple[str, ...] = ()
    profile_missing: bool = False

    def to_canonical_dict(self) -> dict[str, Any]:
        return {
            "handle": self.handle,
            "display_name": self.display_name,
            "role": self.role,
            "roles": list(self.roles),
            "scope_sources": list(self.scope_sources),
            "modules": list(self.modules),
            "owned_paths": list(self.owned_paths),
            "recent_touched_paths": list(self.recent_touched_paths),
            "open_issues_assigned": self.open_issues_assigned,
            "open_prs_reviewing": self.open_prs_reviewing,
            "open_prs_engaged": self.open_prs_engaged,
            "recent_2d_handled": self.recent_2d_handled,
            "recent_7d_handled": self.recent_7d_handled,
            "recent_30d_handled": self.recent_30d_handled,
            "median_response_hours": self.median_response_hours,
            "availability": self.availability,
            "max_active_wip": self.max_active_wip,
            "module_experience": {
                k: {
                    "handled_count": v.handled_count,
                    "last_active_days_ago": v.last_active_days_ago,
                }
                for k, v in sorted(self.module_experience.items())
            },
            "tags": list(self.tags),
            "profile_missing": self.profile_missing,
        }

    @classmethod
    def from_dict(cls, raw: Any, *, index: int = 0) -> "MaintainerProfile":
        prefix = f"profiles[{index}]"
        _require(isinstance(raw, dict), f"{prefix} must be an object.")
        handle = normalize_handle(raw.get("handle"), f"{prefix}.handle")
        display_name = _clean_str(raw.get("display_name", handle), f"{prefix}.display_name", allow_empty=True) or handle
        role = _clean_str(raw.get("role", "historical_related"), f"{prefix}.role").lower()
        if role == "potential_candidate":
            raise TriageError(
                f"{prefix}.role 'potential_candidate' 已在 v0.6.0 下线，请改用结构化 candidate_committers（含 mentor、paths、expires_at）。",
                code="input_error",
            )
        _require(role in VALID_PROFILE_ROLES, f"{prefix}.role must be one of {VALID_PROFILE_ROLES}.")

        raw_roles = raw.get("roles")
        if raw_roles is not None:
            roles_list = [r.lower() for r in _clean_str_tuple(raw_roles, f"{prefix}.roles")]
            for r in roles_list:
                if r == "potential_candidate":
                    raise TriageError(
                        f"{prefix}.roles 中的 'potential_candidate' 已在 v0.6.0 下线，请改用 candidate_committers。",
                        code="input_error",
                    )
                _require(r in VALID_PROFILE_ROLES, f"{prefix}.roles contains invalid role {r!r}.")
            if role not in roles_list:
                roles_list.insert(0, role)
            roles = tuple(dict.fromkeys(roles_list))
        else:
            roles = (role,)

        availability = _clean_str(raw.get("availability", "available"), f"{prefix}.availability").lower()
        _require(
            availability in VALID_AVAILABILITIES,
            f"{prefix}.availability must be one of {VALID_AVAILABILITIES}.",
        )
        raw_exp = raw.get("module_experience") or {}
        _require(isinstance(raw_exp, dict), f"{prefix}.module_experience must be an object.")
        module_experience: dict[str, ModuleExperience] = {}
        for mod_key, mod_val in raw_exp.items():
            key = _clean_str(mod_key, f"{prefix}.module_experience key").lower()
            module_experience[key] = ModuleExperience.from_raw(mod_val, f"{prefix}.module_experience.{key}")

        max_wip = _clean_finite_float(
            raw.get("max_active_wip"), f"{prefix}.max_active_wip", min_val=0.1, max_val=1000.0, allow_none=True
        )
        med_resp = _clean_finite_float(
            raw.get("median_response_hours"), f"{prefix}.median_response_hours", min_val=0.0, max_val=10000.0, allow_none=True
        )
        return cls(
            handle=handle,
            display_name=display_name,
            role=role,
            roles=roles,
            scope_sources=_clean_str_tuple(raw.get("scope_sources"), f"{prefix}.scope_sources"),
            modules=tuple(item.lower() for item in _clean_str_tuple(raw.get("modules"), f"{prefix}.modules")),
            owned_paths=_clean_str_tuple(raw.get("owned_paths"), f"{prefix}.owned_paths"),
            recent_touched_paths=_clean_str_tuple(
                raw.get("recent_touched_paths"), f"{prefix}.recent_touched_paths"
            ),
            open_issues_assigned=_clean_opt_nonneg_int(
                raw.get("open_issues_assigned"), f"{prefix}.open_issues_assigned"
            ),
            open_prs_reviewing=_clean_opt_nonneg_int(
                raw.get("open_prs_reviewing"), f"{prefix}.open_prs_reviewing"
            ),
            open_prs_engaged=_clean_opt_nonneg_int(
                raw.get("open_prs_engaged"), f"{prefix}.open_prs_engaged"
            ),
            recent_2d_handled=_clean_opt_nonneg_int(
                raw.get("recent_2d_handled"), f"{prefix}.recent_2d_handled"
            ),
            recent_7d_handled=_clean_opt_nonneg_int(
                raw.get("recent_7d_handled"), f"{prefix}.recent_7d_handled"
            ),
            recent_30d_handled=_clean_opt_nonneg_int(
                raw.get("recent_30d_handled"), f"{prefix}.recent_30d_handled"
            ),
            median_response_hours=med_resp,
            availability=availability,
            max_active_wip=max_wip,
            module_experience=module_experience,
            tags=_clean_str_tuple(raw.get("tags"), f"{prefix}.tags"),
            profile_missing=bool(raw.get("profile_missing", False)),
        )


@dataclass(frozen=True)
class ScopeSpec:
    committers: tuple[str, ...] = ()
    maintainers: tuple[str, ...] = ()
    contributors: tuple[str, ...] = ()
    related_contributors: tuple[str, ...] = ()

    @classmethod
    def from_dict(cls, raw: Any, *, strict_case: bool = False) -> "ScopeSpec":
        if raw is None:
            return cls()
        _require(isinstance(raw, dict), "scope must be an object.")
        if "potential_candidates" in raw:
            raise TriageError(
                "scope.potential_candidates 已在 v0.6.0 下线，请改用带 gitcode_id、mentor、paths、expires_at 的 candidate_committers。",
                code="input_error",
            )
        allowed = {"committers", "maintainers", "contributors", "related_contributors"}
        unknown = [k for k in raw.keys() if k not in allowed]
        _require(not unknown, f"scope contains unrecognized field(s): {', '.join(map(str, unknown))}")
        return cls(
            committers=_clean_handle_tuple(raw.get("committers"), "scope.committers", strict_case=strict_case),
            maintainers=_clean_handle_tuple(raw.get("maintainers"), "scope.maintainers", strict_case=strict_case),
            contributors=_clean_handle_tuple(raw.get("contributors"), "scope.contributors", strict_case=strict_case),
            related_contributors=_clean_handle_tuple(
                raw.get("related_contributors"), "scope.related_contributors", strict_case=strict_case
            ),
        )

    def merge(self, other: "ScopeSpec", *, strict_case: bool = False) -> "ScopeSpec":
        def _combine(first: tuple[str, ...], second: tuple[str, ...]) -> tuple[str, ...]:
            seen: set[str] = set()
            merged: list[str] = []
            for item in (*first, *second):
                key = handle_key(item, strict_case=strict_case)
                if key not in seen:
                    seen.add(key)
                    merged.append(item)
            return tuple(merged)

        return ScopeSpec(
            committers=_combine(self.committers, other.committers),
            maintainers=_combine(self.maintainers, other.maintainers),
            contributors=_combine(self.contributors, other.contributors),
            related_contributors=_combine(self.related_contributors, other.related_contributors),
        )

    def replace_formal_from(
        self,
        authoritative: "ScopeSpec",
        declared_roles: frozenset[str] | None = None,
    ) -> "ScopeSpec":
        """Replace cached formal governance lists when an authoritative OWNERS/SIG document is supplied.

        P1-07: An explicitly empty authoritative list MUST clear the cached roster rather than
        resurrecting old members. If `declared_roles` is supplied and non-empty, only the role
        sections declared in the document are replaced; if `declared_roles` is empty (the repo has
        no active membership blocks in the authoritative document) or `None`, both formal lists
        are replaced directly by `authoritative` (even if empty).
        """
        if declared_roles is None or len(declared_roles) == 0:
            return ScopeSpec(
                committers=authoritative.committers,
                maintainers=authoritative.maintainers,
                contributors=authoritative.contributors or self.contributors,
                related_contributors=authoritative.related_contributors or self.related_contributors,
            )
        return ScopeSpec(
            committers=authoritative.committers if "committers" in declared_roles else self.committers,
            maintainers=authoritative.maintainers if "maintainers" in declared_roles else self.maintainers,
            contributors=authoritative.contributors if "contributors" in declared_roles else self.contributors,
            related_contributors=authoritative.related_contributors or self.related_contributors,
        )

    def to_canonical_dict(self) -> dict[str, list[str]]:
        out = {
            "committers": list(self.committers),
            "maintainers": list(self.maintainers),
            "related_contributors": list(self.related_contributors),
        }
        if self.contributors:
            out["contributors"] = list(self.contributors)
        return out

    def is_empty(self) -> bool:
        return not (
            self.committers
            or self.maintainers
            or self.contributors
            or self.related_contributors
        )


@dataclass(frozen=True)
class TriagePolicy:
    weight_module_fit: float = 0.40
    weight_load_headroom: float = 0.30
    weight_role_fit: float = 0.15
    weight_duty_balance: float = 0.15
    default_max_active_wip: float = 10.0
    burnout_recent_2d_threshold: int = 15
    burnout_recent_7d_threshold: int = 45
    tier_a_min_score: float = 72.0
    tier_a_min_module_fit: float = 55.0
    tier_b_min_score: float = 50.0
    min_module_fit_for_duty_bonus: float = 30.0
    max_recommendations: int = 5
    include_candidate_committers: bool = True
    include_historical_related: bool = True
    snapshot_max_age_hours: float = 24.0

    def to_canonical_dict(self) -> dict[str, Any]:
        return {
            "weights": {
                "module_fit": self.weight_module_fit,
                "load_headroom": self.weight_load_headroom,
                "role_fit": self.weight_role_fit,
                "duty_balance": self.weight_duty_balance,
            },
            "default_max_active_wip": self.default_max_active_wip,
            "burnout_recent_2d_threshold": self.burnout_recent_2d_threshold,
            "burnout_recent_7d_threshold": self.burnout_recent_7d_threshold,
            "tier_a_min_score": self.tier_a_min_score,
            "tier_a_min_module_fit": self.tier_a_min_module_fit,
            "tier_b_min_score": self.tier_b_min_score,
            "min_module_fit_for_duty_bonus": self.min_module_fit_for_duty_bonus,
            "max_recommendations": self.max_recommendations,
            "include_candidate_committers": self.include_candidate_committers,
            "include_historical_related": self.include_historical_related,
            "snapshot_max_age_hours": self.snapshot_max_age_hours,
        }

    def sha256(self) -> str:
        encoded = json.dumps(self.to_canonical_dict(), sort_keys=True, separators=(",", ":")).encode("utf-8")
        return hashlib.sha256(encoded).hexdigest()

    @classmethod
    def from_dict(cls, raw: Any) -> "TriagePolicy":
        if raw is None:
            return cls()
        _require(isinstance(raw, dict), "policy must be an object.")
        if "include_potential_candidates" in raw:
            raise TriageError(
                "policy.include_potential_candidates 已在 v0.6.0 下线，请改用 policy.include_candidate_committers。",
                code="input_error",
            )
        weights = raw.get("weights")
        w_mod, w_load, w_role, w_duty = 0.40, 0.30, 0.15, 0.15
        if weights is not None:
            _require(isinstance(weights, dict), "policy.weights must be an object.")
            w_mod = _clean_finite_float(weights.get("module_fit", w_mod), "policy.weights.module_fit", min_val=0.0, max_val=1e6) or 0.0
            w_load = _clean_finite_float(weights.get("load_headroom", w_load), "policy.weights.load_headroom", min_val=0.0, max_val=1e6) or 0.0
            w_role = _clean_finite_float(weights.get("role_fit", w_role), "policy.weights.role_fit", min_val=0.0, max_val=1e6) or 0.0
            w_duty = _clean_finite_float(weights.get("duty_balance", w_duty), "policy.weights.duty_balance", min_val=0.0, max_val=1e6) or 0.0
            total_w = w_mod + w_load + w_role + w_duty
            _require(math.isfinite(total_w) and total_w > 0, "policy.weights must have a finite positive sum.")
            w_mod, w_load, w_role, w_duty = (
                w_mod / total_w,
                w_load / total_w,
                w_role / total_w,
                w_duty / total_w,
            )

        max_wip = _clean_finite_float(
            raw.get("default_max_active_wip", 10.0), "policy.default_max_active_wip", min_val=0.5, max_val=1000.0
        )
        assert max_wip is not None

        b2d = _clean_opt_nonneg_int(
            raw.get("burnout_recent_2d_threshold", 15), "policy.burnout_recent_2d_threshold"
        )
        _require(b2d is not None and 1 <= b2d <= 10000, "policy.burnout_recent_2d_threshold must be 1..10000.")

        b7d = _clean_opt_nonneg_int(
            raw.get("burnout_recent_7d_threshold", 45), "policy.burnout_recent_7d_threshold"
        )
        _require(b7d is not None and 1 <= b7d <= 50000, "policy.burnout_recent_7d_threshold must be 1..50000.")

        tier_a_score = _clean_finite_float(
            raw.get("tier_a_min_score", 72.0), "policy.tier_a_min_score", min_val=0.0, max_val=100.0
        )
        tier_a_mod = _clean_finite_float(
            raw.get("tier_a_min_module_fit", 55.0), "policy.tier_a_min_module_fit", min_val=0.0, max_val=100.0
        )
        tier_b_score = _clean_finite_float(
            raw.get("tier_b_min_score", 50.0), "policy.tier_b_min_score", min_val=0.0, max_val=100.0
        )
        min_mod_duty = _clean_finite_float(
            raw.get("min_module_fit_for_duty_bonus", 30.0),
            "policy.min_module_fit_for_duty_bonus",
            min_val=0.0,
            max_val=100.0,
        )
        assert tier_a_score is not None and tier_a_mod is not None and tier_b_score is not None and min_mod_duty is not None
        _require(
            tier_a_score >= tier_b_score,
            "policy.tier_a_min_score must be >= policy.tier_b_min_score.",
        )

        max_rec = _clean_opt_nonneg_int(
            raw.get("max_recommendations", 5), "policy.max_recommendations"
        )
        _require(max_rec is not None and 1 <= max_rec <= 50, "policy.max_recommendations must be 1..50.")

        inc_cand = raw.get("include_candidate_committers", True)
        inc_rel = raw.get("include_historical_related", True)
        _require(isinstance(inc_cand, bool), "policy.include_candidate_committers must be a boolean.")
        _require(isinstance(inc_rel, bool), "policy.include_historical_related must be a boolean.")

        max_age = _clean_finite_float(
            raw.get("snapshot_max_age_hours", 24.0),
            "policy.snapshot_max_age_hours",
            min_val=0.0,
            max_val=87600.0,
        )
        assert max_age is not None

        return cls(
            weight_module_fit=round(w_mod, 4),
            weight_load_headroom=round(w_load, 4),
            weight_role_fit=round(w_role, 4),
            weight_duty_balance=round(w_duty, 4),
            default_max_active_wip=max_wip,
            burnout_recent_2d_threshold=b2d,
            burnout_recent_7d_threshold=b7d,
            tier_a_min_score=tier_a_score,
            tier_a_min_module_fit=tier_a_mod,
            tier_b_min_score=tier_b_score,
            min_module_fit_for_duty_bonus=min_mod_duty,
            max_recommendations=max_rec,
            include_candidate_committers=inc_cand,
            include_historical_related=inc_rel,
            snapshot_max_age_hours=max_age,
        )


@dataclass(frozen=True)
class RepoContext:
    repository: str
    scope: ScopeSpec
    profiles: dict[str, MaintainerProfile]
    known_modules: tuple[str, ...]
    module_aliases: dict[str, tuple[str, ...]]
    module_paths: dict[str, tuple[str, ...]]
    data_sources: tuple[str, ...]
    policy_defaults: dict[str, Any] = field(default_factory=dict)
    candidate_committers: tuple[CandidateCommitter, ...] = ()
    sig_roster: SigRosterSpec | None = None
    roster_commit_sha: str | None = None
    matched_sigs: tuple[str, ...] = ()
    strict_case_gitcode_id: bool = False
    synced_at: str | None = None
    synced_at_present: bool = False
    synced_at_invalid_type: bool = False
    scope_authoritative: bool = False
    coverage_present: bool = False
    coverage: dict[str, Any] = field(default_factory=dict)
    snapshot_sha256: str = ""
