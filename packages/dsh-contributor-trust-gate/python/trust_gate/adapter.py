"""Read-only contributor profile adapters (inline JSON, JSON store, read-only SQLite, and OWNERS/sig-info.yaml) v0.2.1."""

from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import datetime, timezone
import hashlib
import json
import math
from pathlib import Path
import re
import sqlite3
from typing import Any
from urllib.parse import quote

from .errors import TrustGateError
from .models import ContributorProfile, MAX_SAFE_FLOAT, SURROGATE_RE, TrustGatePolicy, WorkItem, normalize_handle

PLUGIN_ROOT = Path(__file__).resolve().parents[2]
UNSUPPORTED_YAML_RE = re.compile(r"(^|\s)(!![A-Za-z0-9_:/.\-]+|&[A-Za-z0-9_.\-]+|\*[A-Za-z0-9_.\-]+)")
BLOCK_SCALAR_VAL_RE = re.compile(r"^[|>][+-]?\d*$")
YAML_KEY_VAL_RE = re.compile(r'^(?:"([^"]+)"|\'([^\']+)\'|([A-Za-z0-9_.\-/]+))[ \t]*:(?:[ \t]+(.*))?$')
YAML_DASH_RE = re.compile(r"^-(?:([ \t]+)(.*))?$")
FENCE_OPEN_RE = re.compile(r"^[ \t]*(`{3,}|~{3,})")
HEADING_RE = re.compile(r"^(#{1,6})\s+(.*)$")

INACTIVE_HEADING_TOKENS = (
    "former",
    "emeritus",
    "retired",
    "alumni",
    "past",
    "inactive",
    "历史",
    "历任",
    "卸任",
    "往届",
    "荣休",
)

GOVERNANCE_SECTION_KEYS = frozenset(
    {"maintainers", "approvers", "committers", "reviewers", "entry_configs", "repositories"}
)

ALLOWED_COVERAGE_KEYS = frozenset(
    {
        "repository",
        "sig_name",
        "contributors_synced",
        "source_mode",
        "max_prs_per_user",
        "max_issues_per_user",
        "max_pr_details_per_user",
        "max_issue_details_per_user",
        "history_lookback_days",
        "history_window_truncated_users",
        "details_sampled_users",
        "endpoint_error_users",
        "cross_repo_public_summary_included",
        "private_emails_redacted",
        "api_requests",
    }
)

PLATFORM_ID_PREFERENCE = {
    "atomgit": ("gitcode_id", "atomgit_id", "handle", "id"),
    "gitcode": ("gitcode_id", "atomgit_id", "handle", "id"),
    "github": ("github_id", "handle", "id"),
    "gitee": ("gitee_id", "handle", "id"),
}

LEAD_ORG_EMAIL_DOMAINS = frozenset({"huawei.com", "hisilicon.com"})
PARTNER_ORG_EMAIL_DOMAINS = frozenset({"h-partners.com", "osinfra.cn"})

_YAML_EMPTY = object()


@dataclass(frozen=True)
class GovernanceIdentity:
    handle: str
    community_role: str  # maintainer | committer | other_repo_role
    affiliation_tier: str  # lead_org | partner_org | unverified
    affiliation_type: str | None


@dataclass(frozen=True)
class ParsedGovernanceRoster:
    identities: dict[str, GovernanceIdentity]
    has_governance_sections: bool
    declares_maintainers_key: bool


@dataclass(frozen=True)
class ResolvedContributorContext:
    profile: ContributorProfile | None
    profile_source: str
    owners_authoritative: bool
    synced_at: str | None
    snapshot_fresh: bool | None
    snapshot_age_hours: float | None
    author_evidence_complete: bool
    coverage: dict[str, Any]
    snapshot_sha256: str


def parse_iso_utc(value: str | None) -> datetime | None:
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


def _assert_store_no_surrogates(obj: Any, path: str = "store") -> None:
    if isinstance(obj, str):
        if SURROGATE_RE.search(obj):
            raise TrustGateError(f"{path} 包含非法孤立 UTF-16 代理项字符。", code="store_invalid")
        return
    if isinstance(obj, list):
        for item in obj:
            _assert_store_no_surrogates(item, path)
        return
    if isinstance(obj, dict):
        for k, v in obj.items():
            if isinstance(k, str) and SURROGATE_RE.search(k):
                raise TrustGateError(f"{path} 键名包含非法孤立 UTF-16 代理项字符。", code="store_invalid")
            _assert_store_no_surrogates(v, path)


def _extract_raw_coverage_user_sets(raw: Any) -> dict[str, set[str]]:
    """Extract full untruncated per-user coverage sets BEFORE outbound 64-item diagnostic slicing (R2-02)."""
    keys = ("history_window_truncated_users", "details_sampled_users", "endpoint_error_users")
    if not isinstance(raw, dict):
        return {k: set() for k in keys}
    out: dict[str, set[str]] = {}
    for k in keys:
        vals = raw.get(k)
        if isinstance(vals, list):
            out[k] = {str(u).strip().lower() for u in vals if isinstance(u, str) and u.strip()}
        else:
            out[k] = set()
    return out


def sanitize_coverage(raw: Any, *, max_list_items: int = 64) -> dict[str, Any]:
    """Whitelist-project coverage metadata so arbitrary external blobs never leak into outbound results (#18/#19)."""
    if not isinstance(raw, dict):
        return {}
    out: dict[str, Any] = {}
    for k in ALLOWED_COVERAGE_KEYS:
        if k not in raw:
            continue
        v = raw[k]
        if isinstance(v, bool):
            out[k] = v
        elif isinstance(v, int) and -1_000_000_000 <= v <= 1_000_000_000:
            out[k] = v
        elif isinstance(v, float) and math.isfinite(v) and abs(v) <= MAX_SAFE_FLOAT:
            out[k] = round(v, 4)
        elif isinstance(v, str):
            _assert_store_no_surrogates(v, f"coverage.{k}")
            out[k] = v.strip()[:256]
        elif isinstance(v, list):
            cleaned_list: list[str] = []
            for item in v[:max_list_items]:
                if isinstance(item, (str, int)) and not isinstance(item, bool):
                    s = str(item).strip()[:128]
                    _assert_store_no_surrogates(s, f"coverage.{k}")
                    cleaned_list.append(s)
            out[k] = cleaned_list
    return out


def _strip_inline_comment(value: str) -> str:
    in_single = False
    in_double = False
    for idx, ch in enumerate(value):
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double and (idx == 0 or value[idx - 1].isspace()):
            return value[:idx].strip()
    return value.strip()


def _mask_quoted_literals(value: str) -> str:
    out: list[str] = []
    in_single = False
    in_double = False
    for ch in value:
        if ch == "'" and not in_double:
            in_single = not in_single
            out.append(ch)
        elif ch == '"' and not in_single:
            in_double = not in_double
            out.append(ch)
        elif in_single or in_double:
            out.append(" ")
        else:
            out.append(ch)
    return "".join(out)


def _unquote(value: str) -> str:
    cleaned = _strip_inline_comment(value)
    if len(cleaned) >= 2 and cleaned[0] == cleaned[-1] and cleaned[0] in ("'", '"'):
        return cleaned[1:-1].strip()
    return cleaned


def _split_yaml_kv(text: str) -> tuple[str, str | None] | None:
    m = YAML_KEY_VAL_RE.match(text)
    if not m:
        return None
    key = (m.group(1) or m.group(2) or m.group(3) or "").strip()
    raw_val = m.group(4)
    return key, (raw_val.strip() if raw_val is not None else None)


def _parse_yaml_scalar(raw_val: str | None, line_no: int) -> Any:
    if raw_val is None or raw_val == "":
        return _YAML_EMPTY
    if raw_val == "[]":
        return []
    if raw_val == "{}":
        return {}
    if raw_val[0] in ("[", "{"):
        raise TrustGateError(
            f"OWNERS/sig-info.yaml 第 {line_no} 行不支持流式集合语法，请使用标准缩进结构。",
            code="input_error",
        )
    return _unquote(raw_val)


def _tokenize_block_yaml(text: str) -> list[tuple[int, int, str]]:
    tokens: list[tuple[int, int, str]] = []
    block_scalar_min_indent: int | None = None

    for line_no, raw_line in enumerate(text.splitlines(), start=1):
        line = raw_line.rstrip("\r\n")
        stripped_ws = line.lstrip(" ")
        leading_spaces = len(line) - len(stripped_ws)

        if block_scalar_min_indent is not None:
            if not stripped_ws.strip() or leading_spaces >= block_scalar_min_indent:
                continue
            block_scalar_min_indent = None

        leading_prefix = line[: len(line) - len(line.lstrip())]
        if "\t" in leading_prefix:
            raise TrustGateError(f"OWNERS/sig-info.yaml 第 {line_no} 行缩进不能使用 Tab 字符。", code="input_error")

        raw_stripped = line.strip()
        if not raw_stripped or raw_stripped.startswith("#"):
            continue
        stripped = _strip_inline_comment(raw_stripped)
        if not stripped:
            continue

        if UNSUPPORTED_YAML_RE.search(_mask_quoted_literals(stripped)):
            raise TrustGateError(
                f"OWNERS/sig-info.yaml 第 {line_no} 行包含不受支持的 YAML 标签或锚点语法，已拒绝解析。",
                code="input_error",
            )

        indent = leading_spaces
        m_dash = YAML_DASH_RE.match(stripped)
        if m_dash:
            gap = m_dash.group(1) or ""
            after_dash = (m_dash.group(2) or "").strip()
            if after_dash and BLOCK_SCALAR_VAL_RE.match(after_dash):
                tokens.append((line_no, indent, "- ''"))
                block_scalar_min_indent = indent + 1
                continue
            if after_dash:
                kv = _split_yaml_kv(after_dash)
                if kv and kv[1] is not None and BLOCK_SCALAR_VAL_RE.match(kv[1]):
                    key_col = indent + 1 + len(gap)
                    prefix_colon = stripped[: stripped.rfind(":") + 1]
                    tokens.append((line_no, indent, f"{prefix_colon} ''"))
                    block_scalar_min_indent = key_col + 1
                    continue
        else:
            kv = _split_yaml_kv(stripped)
            if kv and kv[1] is not None and BLOCK_SCALAR_VAL_RE.match(kv[1]):
                prefix_colon = stripped[: stripped.rfind(":") + 1]
                tokens.append((line_no, indent, f"{prefix_colon} ''"))
                block_scalar_min_indent = indent + 1
                continue

        tokens.append((line_no, indent, stripped))
    return tokens


def _parse_block_yaml_ast(text: str) -> dict[str, Any]:
    tokens = _tokenize_block_yaml(text)
    if not tokens:
        return {}

    def _is_seq_token(txt: str) -> bool:
        return txt == "-" or txt.startswith("- ") or txt.startswith("-\t")

    def _parse_child_of_key(idx: int, key_indent: int) -> tuple[Any, int]:
        if idx >= len(tokens):
            return None, idx
        _, ind, txt = tokens[idx]
        if ind > key_indent:
            if _is_seq_token(txt):
                return _parse_sequence(idx, ind)
            return _parse_mapping(idx, ind)
        if ind == key_indent and _is_seq_token(txt):
            return _parse_sequence(idx, ind)
        return None, idx

    def _parse_mapping(idx: int, map_indent: int, initial: dict[str, Any] | None = None) -> tuple[dict[str, Any], int]:
        out: dict[str, Any] = dict(initial) if initial else {}
        while idx < len(tokens):
            ln, ind, txt = tokens[idx]
            if ind < map_indent:
                break
            if ind > map_indent:
                raise TrustGateError(f"OWNERS/sig-info.yaml 第 {ln} 行映射缩进不一致。", code="input_error")
            if _is_seq_token(txt):
                break
            kv = _split_yaml_kv(txt)
            if not kv:
                raise TrustGateError(f"OWNERS/sig-info.yaml 第 {ln} 行格式无效。", code="input_error")
            key_raw, val_raw = kv
            key_low = key_raw.lower()
            if key_low in out:
                raise TrustGateError(f"OWNERS/sig-info.yaml 第 {ln} 行存在重复键 {key_raw!r}。", code="input_error")
            parsed_val = _parse_yaml_scalar(val_raw, ln)
            if parsed_val is _YAML_EMPTY:
                child_val, idx = _parse_child_of_key(idx + 1, map_indent)
                out[key_low] = child_val
            else:
                idx += 1
                if idx < len(tokens) and tokens[idx][1] > map_indent:
                    raise TrustGateError(
                        f"OWNERS/sig-info.yaml 第 {tokens[idx][0]} 行在标量键值下出现意外缩进。",
                        code="input_error",
                    )
                out[key_low] = parsed_val
        return out, idx

    def _parse_sequence(idx: int, seq_indent: int) -> tuple[list[Any], int]:
        items: list[Any] = []
        while idx < len(tokens):
            ln, ind, txt = tokens[idx]
            if ind < seq_indent:
                break
            if ind > seq_indent:
                raise TrustGateError(f"OWNERS/sig-info.yaml 第 {ln} 行列表缩进不一致。", code="input_error")
            if not _is_seq_token(txt):
                break
            m_dash = YAML_DASH_RE.match(txt)
            if not m_dash:
                raise TrustGateError(f"OWNERS/sig-info.yaml 第 {ln} 行列表项格式无效。", code="input_error")
            gap = m_dash.group(1) or ""
            after_dash = (m_dash.group(2) or "").strip()
            if not after_dash:
                if idx + 1 < len(tokens) and tokens[idx + 1][1] > seq_indent:
                    _, nxt_ind, nxt_txt = tokens[idx + 1]
                    if _is_seq_token(nxt_txt):
                        sub_item, idx = _parse_sequence(idx + 1, nxt_ind)
                    else:
                        sub_item, idx = _parse_mapping(idx + 1, nxt_ind)
                    items.append(sub_item)
                else:
                    items.append(None)
                    idx += 1
                continue

            item_map_indent = seq_indent + 1 + len(gap)
            kv = _split_yaml_kv(after_dash)
            if kv:
                k_raw, v_raw = kv
                k_low = k_raw.lower()
                p_val = _parse_yaml_scalar(v_raw, ln)
                if p_val is _YAML_EMPTY:
                    first_val, idx = _parse_child_of_key(idx + 1, item_map_indent)
                else:
                    first_val = p_val
                    idx += 1
                    if idx < len(tokens) and tokens[idx][1] > item_map_indent:
                        raise TrustGateError(
                            f"OWNERS/sig-info.yaml 第 {tokens[idx][0]} 行在列表项标量键值下出现意外缩进。",
                            code="input_error",
                        )
                if idx < len(tokens) and tokens[idx][1] == item_map_indent and not _is_seq_token(tokens[idx][2]):
                    item_map, idx = _parse_mapping(idx, item_map_indent, initial={k_low: first_val})
                    items.append(item_map)
                else:
                    items.append({k_low: first_val})
            else:
                scalar_item = _parse_yaml_scalar(after_dash, ln)
                idx += 1
                if idx < len(tokens) and tokens[idx][1] > seq_indent:
                    raise TrustGateError(
                        f"OWNERS/sig-info.yaml 第 {tokens[idx][0]} 行在纯标量列表项下出现意外缩进。",
                        code="input_error",
                    )
                items.append(scalar_item)
        return items, idx

    top_ln, top_ind, top_txt = tokens[0]
    if _is_seq_token(top_txt):
        raise TrustGateError(f"OWNERS/sig-info.yaml 第 {top_ln} 行顶层须为键值映射。", code="input_error")
    root, next_idx = _parse_mapping(0, top_ind)
    if next_idx < len(tokens):
        raise TrustGateError(f"OWNERS/sig-info.yaml 第 {tokens[next_idx][0]} 行顶层缩进不一致。", code="input_error")
    return root


def _classify_affiliation_from_email(raw_email: str | None) -> tuple[str, str | None]:
    if not raw_email or "@" not in raw_email:
        return "unverified", None
    domain = raw_email.strip().rsplit("@", 1)[-1].lower().strip("> ")
    if any(domain == d or domain.endswith("." + d) for d in LEAD_ORG_EMAIL_DOMAINS):
        return "lead_org", "enterprise"
    if any(domain == d or domain.endswith("." + d) for d in PARTNER_ORG_EMAIL_DOMAINS):
        return "partner_org", "enterprise"
    if domain.endswith(".edu.cn") or domain.endswith(".edu") or domain.endswith(".ac.cn"):
        return "partner_org", "university"
    return "unverified", None


def parse_owners_yaml_roster(
    owners_text: str,
    target_repository: str,
    *,
    platform: str = "gitcode",
) -> ParsedGovernanceRoster:
    """Parse OWNERS / CANN sig-info.yaml returning identities + whether authoritative governance keys exist."""
    if not owners_text or not owners_text.strip():
        return ParsedGovernanceRoster({}, False, False)
    ast = _parse_block_yaml_ast(owners_text)
    if not isinstance(ast, dict):
        return ParsedGovernanceRoster({}, False, False)

    has_gov = bool(set(ast.keys()) & GOVERNANCE_SECTION_KEYS)
    declares_maintainers = "maintainers" in ast or "approvers" in ast

    pref_keys = PLATFORM_ID_PREFERENCE.get(platform.lower(), PLATFORM_ID_PREFERENCE["gitcode"])
    role_rank = {"maintainer": 3, "committer": 2, "other_repo_role": 1}
    aff_rank = {"lead_org": 2, "partner_org": 1, "unverified": 0}
    target_low = target_repository.strip().lower()
    target_org = target_low.split("/", 1)[0] if "/" in target_low else ""

    identities: dict[str, GovernanceIdentity] = {}

    def _upsert(raw_person: Any, role: str) -> None:
        handle: str | None = None
        aff_tier = "unverified"
        aff_type: str | None = None
        if isinstance(raw_person, str):
            handle = normalize_handle(raw_person, field_name="owners.person", required=False) or None
        elif isinstance(raw_person, dict):
            for k in pref_keys:
                val = raw_person.get(k)
                if isinstance(val, str) and val.strip():
                    handle = normalize_handle(val, field_name=f"owners.{k}", required=False) or None
                    if handle:
                        break
            email_val = raw_person.get("email")
            if isinstance(email_val, str):
                aff_tier, aff_type = _classify_affiliation_from_email(email_val)
        if not handle:
            return
        key = handle.lower()
        prev = identities.get(key)
        if prev is None:
            identities[key] = GovernanceIdentity(
                handle=handle,
                community_role=role,
                affiliation_tier=aff_tier,
                affiliation_type=aff_type,
            )
            return
        best_role = role if role_rank[role] >= role_rank[prev.community_role] else prev.community_role
        if aff_rank[aff_tier] >= aff_rank[prev.affiliation_tier]:
            best_aff_tier, best_aff_type = aff_tier, (aff_type or prev.affiliation_type)
        else:
            best_aff_tier, best_aff_type = prev.affiliation_tier, prev.affiliation_type
        identities[key] = GovernanceIdentity(
            handle=prev.handle,
            community_role=best_role,
            affiliation_tier=best_aff_tier,
            affiliation_type=best_aff_type,
        )

    def _ingest_list(items: Any, role: str) -> None:
        if isinstance(items, list):
            for entry in items:
                _upsert(entry, role)

    _ingest_list(ast.get("maintainers"), "maintainer")
    _ingest_list(ast.get("approvers"), "maintainer")
    _ingest_list(ast.get("committers"), "committer")
    _ingest_list(ast.get("reviewers"), "committer")

    top_entries = ast.get("entry_configs")
    if isinstance(top_entries, list):
        for ec in top_entries:
            if isinstance(ec, dict):
                _ingest_list(ec.get("maintainers"), "maintainer")
                _ingest_list(ec.get("committers"), "committer")

    repos_node = ast.get("repositories")
    if isinstance(repos_node, list):
        for block in repos_node:
            if not isinstance(block, dict):
                continue
            repo_field = block.get("repo")
            repo_names: list[str] = []
            if isinstance(repo_field, str):
                repo_names = [repo_field.strip().lower()]
            elif isinstance(repo_field, list):
                repo_names = [str(r).strip().lower() for r in repo_field if isinstance(r, str)]
            matched_target = any(
                r == target_low or (r and "/" not in r and target_low.endswith("/" + r))
                for r in repo_names
            )
            same_org_other_repo = (not matched_target) and any(
                ("/" not in r) or (target_org and r.startswith(target_org + "/"))
                for r in repo_names
            )
            if not matched_target and not same_org_other_repo:
                continue
            role_for_committer = "committer" if matched_target else "other_repo_role"
            role_for_maintainer = "maintainer" if matched_target else "other_repo_role"
            _ingest_list(block.get("maintainers"), role_for_maintainer)
            _ingest_list(block.get("committers"), role_for_committer)
            sub_entries = block.get("entry_configs")
            if isinstance(sub_entries, list):
                for ec in sub_entries:
                    if isinstance(ec, dict):
                        _ingest_list(ec.get("maintainers"), role_for_maintainer)
                        _ingest_list(ec.get("committers"), role_for_committer)

    return ParsedGovernanceRoster(identities, has_gov, declares_maintainers)


def parse_owners_yaml_identities(
    owners_text: str,
    target_repository: str,
    *,
    platform: str = "gitcode",
) -> dict[str, GovernanceIdentity]:
    return parse_owners_yaml_roster(owners_text, target_repository, platform=platform).identities


def parse_sig_readme_maintainers(readme_text: str) -> list[str]:
    """Extract active SIG maintainer handles from Markdown, skipping fenced code blocks and Emeritus/Former sections (#16)."""
    if not readme_text or not readme_text.strip():
        return []
    handles: list[str] = []
    fence_char: str | None = None
    fence_len = 0
    maintainer_level: int | None = None
    inactive_level: int | None = None

    for raw_line in readme_text.splitlines():
        stripped = raw_line.strip()
        m_fence = FENCE_OPEN_RE.match(raw_line)
        if fence_char is not None:
            if m_fence and m_fence.group(1)[0] == fence_char and len(m_fence.group(1)) >= fence_len:
                fence_char = None
                fence_len = 0
            continue
        if m_fence:
            fence_char = m_fence.group(1)[0]
            fence_len = len(m_fence.group(1))
            continue

        m_head = HEADING_RE.match(stripped)
        if m_head:
            lvl = len(m_head.group(1))
            title_low = m_head.group(2).strip().lower()
            is_inactive = any(tok in title_low for tok in INACTIVE_HEADING_TOKENS)
            if inactive_level is not None and lvl <= inactive_level:
                inactive_level = None
            if maintainer_level is not None and lvl <= maintainer_level:
                maintainer_level = None
                inactive_level = None
            if maintainer_level is None:
                if "maintainer" in title_low and not is_inactive:
                    maintainer_level = lvl
                    inactive_level = None
            else:
                # Inside an active Maintainers section: inherit inactive state across nested subheadings (R2-09)
                if inactive_level is None and is_inactive:
                    inactive_level = lvl
            continue

        if maintainer_level is not None and inactive_level is None:
            line_no_inline = re.sub(r"`[^`\n]+`", " ", stripped)
            candidates = [
                m.group(1)
                for m in re.finditer(r"https?://(?:www\.)?(?:gitcode|atomgit)\.com/([A-Za-z0-9_.\-]+)", line_no_inline)
            ] + [
                m.group(1)
                for m in re.finditer(r"(?<![A-Za-z0-9._%+\-/])@([A-Za-z0-9][A-Za-z0-9_.\-]{0,127})", line_no_inline)
            ]
            for raw_cand in candidates:
                h = normalize_handle(raw_cand, required=False)
                if h and h.lower() not in {x.lower() for x in handles}:
                    handles.append(h)
    return handles


def _load_json_store(
    path: Path,
    repository: str,
    require_repository_match: bool = False,
) -> tuple[dict[str, ContributorProfile], str | None, dict[str, Any], dict[str, set[str]]]:
    if not path.is_file():
        raise TrustGateError(f"未找到贡献者画像库文件：{path}", code="store_not_found")
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise TrustGateError(f"JSON 画像库解析失败：{exc}", code="store_invalid") from exc
    if not isinstance(payload, dict):
        raise TrustGateError("JSON 画像库根节点须为对象。", code="store_invalid")

    raw_synced_at = payload.get("synced_at")
    if raw_synced_at is not None and not isinstance(raw_synced_at, str):
        raise TrustGateError("JSON 画像库 synced_at 须为字符串或 null。", code="store_invalid")
    if isinstance(raw_synced_at, str):
        _assert_store_no_surrogates(raw_synced_at, "store.synced_at")
    synced_at = raw_synced_at if isinstance(raw_synced_at, str) else None

    raw_cov = payload.get("coverage")
    raw_cov_sets = _extract_raw_coverage_user_sets(raw_cov)
    coverage = sanitize_coverage(raw_cov)

    repo_bound = False
    repo_block: dict[str, Any] = {}
    if isinstance(payload.get("repositories"), dict):
        repos_map = payload["repositories"]
        matched_key = next((k for k in repos_map if str(k).lower() == repository.lower()), None)
        if matched_key and isinstance(repos_map[matched_key], dict):
            repo_block = repos_map[matched_key]
            repo_bound = True
    else:
        # Flat legacy format (#14 & R2-13): trim & verify consistency across top-level and coverage repository declarations!
        raw_top_repo = payload.get("repository")
        if raw_top_repo is not None and not isinstance(raw_top_repo, str):
            raise TrustGateError("JSON 画像库 repository 须为字符串。", code="store_invalid")
        top_repo = raw_top_repo.strip() if isinstance(raw_top_repo, str) and raw_top_repo.strip() else None
        raw_cov_repo = raw_cov.get("repository") if isinstance(raw_cov, dict) else None
        cov_repo = raw_cov_repo.strip() if isinstance(raw_cov_repo, str) and raw_cov_repo.strip() else None

        if top_repo and cov_repo and top_repo.lower() != cov_repo.lower():
            # Conflicting repository declarations: refuse to trust foreign/ambiguous profiles
            repo_block = {}
            repo_bound = False
        else:
            declared_repo = top_repo or cov_repo
            if declared_repo:
                if declared_repo.lower() == repository.lower():
                    repo_block = payload
                    repo_bound = True
                else:
                    repo_block = {}
                    repo_bound = False
            else:
                repo_block = payload
                repo_bound = False

    if require_repository_match and not repo_bound:
        raise TrustGateError("画像库未绑定目标仓库。", code="store_invalid")
    raw_profiles = repo_block.get("profiles") or []
    if not isinstance(raw_profiles, list):
        raise TrustGateError("画像库 profiles 字段须为数组。", code="store_invalid")
    profiles_map: dict[str, ContributorProfile] = {}
    for item in raw_profiles:
        prof = ContributorProfile.from_dict(item)
        if not repo_bound and prof.community_role in ("maintainer", "committer", "sig_member", "org_member"):
            # Unbound flat store cannot confer repo-specific T1 privileges (#14)
            prof = replace(prof, community_role="external", role_authoritative_source="unbound_flat_store_downgraded")
        profiles_map[prof.handle.lower()] = prof
    return profiles_map, synced_at, coverage, raw_cov_sets


def _load_sqlite_store(
    path: Path,
    repository: str,
    require_repository_match: bool = False,
) -> tuple[dict[str, ContributorProfile], str | None, dict[str, Any], dict[str, set[str]]]:
    if not path.is_file():
        raise TrustGateError(f"未找到 SQLite 贡献者画像库文件：{path}", code="store_not_found")
    uri = f"file:{quote(str(path.resolve()))}?mode=ro"
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=5.0)
        conn.row_factory = sqlite3.Row
    except sqlite3.Error as exc:
        raise TrustGateError(f"只读打开 SQLite 画像库失败：{exc}", code="store_invalid") from exc
    try:
        meta_rows = conn.execute("SELECT key, value FROM sync_metadata").fetchall()
        meta = {str(r["key"]): str(r["value"]) for r in meta_rows}
        synced_at = meta.get("synced_at") or None
        if synced_at is not None:
            _assert_store_no_surrogates(synced_at, "sqlite.synced_at")
        raw_cov = json.loads(meta["coverage_json"]) if "coverage_json" in meta else {}
        raw_cov_sets = _extract_raw_coverage_user_sets(raw_cov)
        coverage = sanitize_coverage(raw_cov)

        rows = conn.execute(
            "SELECT profile_json FROM contributor_profiles WHERE LOWER(repository) = LOWER(?)",
            (repository,),
        ).fetchall()
        if require_repository_match and not rows and str(coverage.get("repository", "")).lower() != repository.lower():
            raise TrustGateError("画像库未绑定目标仓库。", code="store_invalid")
        profiles_map: dict[str, ContributorProfile] = {}
        for r in rows:
            prof = ContributorProfile.from_dict(json.loads(r["profile_json"]))
            profiles_map[prof.handle.lower()] = prof
        return profiles_map, synced_at, coverage, raw_cov_sets
    except TrustGateError:
        raise
    except (sqlite3.Error, ValueError, KeyError) as exc:
        raise TrustGateError(f"读取 SQLite 画像库内容失败：{exc}", code="store_invalid") from exc
    finally:
        conn.close()


def _is_strict_int(val: Any) -> bool:
    return isinstance(val, int) and not isinstance(val, bool)


def _merge_profile_dict(base: ContributorProfile, patch_raw: dict[str, Any]) -> ContributorProfile:
    """Merge inline incremental update onto store profile, invalidating stale derived rates when raw counts change (#15, R2-03, R2-14)."""
    base_dict = base.to_canonical_dict()
    pr_count_keys = {"closed_prs_total", "merged_prs_count", "closed_unmerged_prs_count"}
    iss_count_keys = {"decided_issues_count", "valid_issues_count", "rejected_or_throttled_issues_count"}

    pr_counts_patched = any(k in patch_raw and patch_raw[k] is not None for k in pr_count_keys)
    iss_counts_patched = any(k in patch_raw and patch_raw[k] is not None for k in iss_count_keys)

    for k, v in patch_raw.items():
        if k != "handle" and v is not None and k in base_dict:
            base_dict[k] = v

    if pr_counts_patched:
        if patch_raw.get("pr_completion_rate_decayed") is None:
            base_dict["pr_completion_rate_decayed"] = None
        if "closed_unmerged_prs_count" not in patch_raw or patch_raw.get("closed_unmerged_prs_count") is None:
            closed_v = base_dict.get("closed_prs_total")
            merged_v = base_dict.get("merged_prs_count")
            if _is_strict_int(closed_v) and _is_strict_int(merged_v) and merged_v <= closed_v:
                base_dict["closed_unmerged_prs_count"] = closed_v - merged_v

    if iss_counts_patched:
        if patch_raw.get("issue_validity_rate_decayed") is None:
            base_dict["issue_validity_rate_decayed"] = None
        if (
            "rejected_or_throttled_issues_count" not in patch_raw
            or patch_raw.get("rejected_or_throttled_issues_count") is None
        ):
            dec_v = base_dict.get("decided_issues_count")
            val_v = base_dict.get("valid_issues_count")
            if _is_strict_int(dec_v) and _is_strict_int(val_v) and val_v <= dec_v:
                base_dict["rejected_or_throttled_issues_count"] = dec_v - val_v

    return ContributorProfile.from_dict(base_dict)


def resolve_contributor_context(
    *,
    work_item: WorkItem,
    store_path: str | None,
    require_repository_match: bool = False,
    inline_profile: dict[str, Any] | None,
    inline_profiles: list[dict[str, Any]] | None,
    owners_text: str | None,
    evaluated_at: str | None,
    policy: TrustGatePolicy,
) -> ResolvedContributorContext:
    """Resolve the target contributor's profile from store + inline patch + authoritative OWNERS/SIG YAML."""
    profiles_map: dict[str, ContributorProfile] = {}
    synced_at: str | None = None
    coverage: dict[str, Any] = {}
    raw_cov_sets: dict[str, set[str]] = {
        "history_window_truncated_users": set(),
        "details_sampled_users": set(),
        "endpoint_error_users": set(),
    }
    has_store = False

    if store_path:
        raw_path = Path(store_path).expanduser()
        resolved_path = raw_path if raw_path.is_absolute() else (PLUGIN_ROOT / raw_path).resolve()
        if resolved_path.suffix.lower() in (".sqlite", ".db", ".sqlite3"):
            profiles_map, synced_at, coverage, raw_cov_sets = _load_sqlite_store(resolved_path, work_item.repository, require_repository_match)
        else:
            profiles_map, synced_at, coverage, raw_cov_sets = _load_json_store(resolved_path, work_item.repository, require_repository_match)
        has_store = True

    author_key = work_item.author.lower()
    found_in_store = author_key in profiles_map
    has_inline = False

    if inline_profiles:
        for item in inline_profiles:
            if not isinstance(item, dict):
                raise TrustGateError("profiles 数组元素须为对象。", code="input_error")
            h = normalize_handle(item.get("handle"), field_name="profiles[].handle", required=True)
            hk = h.lower()
            if hk in profiles_map:
                profiles_map[hk] = _merge_profile_dict(profiles_map[hk], item)
            else:
                profiles_map[hk] = ContributorProfile.from_dict(item)
            if hk == author_key:
                has_inline = True

    if inline_profile is not None:
        if not isinstance(inline_profile, dict):
            raise TrustGateError("profile 须为对象。", code="input_error")
        patched = dict(inline_profile)
        if "handle" not in patched or patched["handle"] is None:
            patched["handle"] = work_item.author
        h = normalize_handle(patched.get("handle"), field_name="profile.handle", required=True)
        if h.lower() != author_key:
            raise TrustGateError(
                f"内联 profile.handle ({h}) 与 work_item.author ({work_item.author}) 不一致。",
                code="input_error",
            )
        if author_key in profiles_map:
            profiles_map[author_key] = _merge_profile_dict(profiles_map[author_key], patched)
        else:
            profiles_map[author_key] = ContributorProfile.from_dict(patched)
        has_inline = True

    roster = ParsedGovernanceRoster({}, False, False)
    if owners_text and owners_text.strip():
        roster = parse_owners_yaml_roster(owners_text, work_item.repository, platform=work_item.platform)
    owners_authoritative = roster.has_governance_sections

    prof = profiles_map.get(author_key)
    gov = roster.identities.get(author_key)

    if owners_authoritative:
        if gov is not None:
            if prof is None:
                prof = ContributorProfile(
                    handle=gov.handle,
                    display_name=gov.handle,
                    community_role=gov.community_role,
                    role_active=True,
                    affiliation_tier=gov.affiliation_tier,
                    affiliation_type=gov.affiliation_type,
                    role_authoritative_source="owners_sig_yaml",
                )
            else:
                prof = replace(
                    prof,
                    community_role=gov.community_role,
                    affiliation_tier=(
                        gov.affiliation_tier if gov.affiliation_tier != "unverified" else prof.affiliation_tier
                    ),
                    affiliation_type=gov.affiliation_type or prof.affiliation_type,
                    role_authoritative_source="owners_sig_yaml",
                )
        elif prof is not None and prof.community_role in ("maintainer", "committer", "sig_member"):
            prof = replace(
                prof,
                community_role="external",
                role_authoritative_source="owners_sig_yaml_unlisted_downgrade",
            )

    if prof is None:
        source = "cold_start_unindexed"
    else:
        parts: list[str] = []
        if found_in_store:
            parts.append("store")
        if has_inline:
            parts.append("inline")
        if owners_authoritative:
            parts.append("owners")
        source = "_plus_".join(parts) if parts else "inline"

    now_dt = parse_iso_utc(evaluated_at) if evaluated_at else datetime.now(timezone.utc)
    if evaluated_at and now_dt is None:
        raise TrustGateError(f"evaluated_at 时间格式非法：{evaluated_at!r}", code="input_error")
    assert now_dt is not None

    snapshot_fresh: bool | None = None
    snapshot_age_hours: float | None = None
    if has_store:
        if synced_at:
            sync_dt = parse_iso_utc(synced_at)
            if sync_dt is not None:
                delta_hours = (now_dt - sync_dt).total_seconds() / 3600.0
                snapshot_age_hours = round(delta_hours, 2)
                snapshot_fresh = (0.0 <= delta_hours <= policy.snapshot_max_age_hours)
            else:
                snapshot_fresh = False
        else:
            snapshot_fresh = False

    # Per-author completeness check (#01, R2-01, R2-02):
    # - Uses FULL untruncated coverage sets so users at position >= 65 never bypass completeness checks.
    # - Includes both profile.details_sampled_only and coverage.details_sampled_users.
    # - Store freshness/coverage applies when the author came from (or merged with) the store, or when no inline profile replaced a store miss.
    store_applies_to_author = has_store and (found_in_store or not has_inline)
    prof_incomplete = bool(prof is not None and (prof.history_truncated or prof.details_sampled_only))
    cov_incomplete = bool(
        store_applies_to_author
        and (
            (author_key in raw_cov_sets["history_window_truncated_users"])
            or (author_key in raw_cov_sets["details_sampled_users"])
            or (author_key in raw_cov_sets["endpoint_error_users"])
        )
    )
    fresh_ok = True if not store_applies_to_author else (snapshot_fresh is True)
    author_evidence_complete = (not prof_incomplete) and (not cov_incomplete) and fresh_ok

    hash_payload = {
        "repository": work_item.repository,
        "author": author_key,
        "profile": prof.to_canonical_dict() if prof else None,
        "profile_source": source,
        "synced_at": synced_at[:128] if isinstance(synced_at, str) else None,
        "snapshot_fresh": snapshot_fresh,
        "author_evidence_complete": author_evidence_complete,
        "coverage": coverage,
        "policy": policy.to_dict(),
    }
    snapshot_sha256 = hashlib.sha256(
        json.dumps(hash_payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
    ).hexdigest()

    return ResolvedContributorContext(
        profile=prof,
        profile_source=source,
        owners_authoritative=owners_authoritative,
        synced_at=synced_at,
        snapshot_fresh=snapshot_fresh,
        snapshot_age_hours=snapshot_age_hours,
        author_evidence_complete=author_evidence_complete,
        coverage=coverage,
        snapshot_sha256=snapshot_sha256,
    )
