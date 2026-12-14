"""Read-only maintainer profile data adapters (Plan A v0.6.0: inline, JSON, SQLite, OWNERS/SIG YAML, cross-repo sig_roster)."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field, replace
import hashlib
import json
from pathlib import Path
import re
import sqlite3
from typing import Any
from urllib.parse import quote

from .errors import TriageError
from .models import (
    CandidateCommitter,
    HANDLE_RE,
    MAX_SAFE_COUNT,
    MaintainerProfile,
    RepoContext,
    ScopeSpec,
    SigRosterSpec,
    handle_key,
    normalize_handle,
    normalize_repo_relpath,
    parse_candidate_committers_list,
)

PLUGIN_ROOT = Path(__file__).resolve().parents[2]
UNSUPPORTED_YAML_RE = re.compile(r"(^|\s)(!![A-Za-z0-9_:/.\-]+|&[A-Za-z0-9_.\-]+|\*[A-Za-z0-9_.\-]+)")
BLOCK_SCALAR_VAL_RE = re.compile(r"^[|>][+-]?\d*$")
YAML_KEY_VAL_RE = re.compile(r'^(?:"([^"]+)"|\'([^\']+)\'|([A-Za-z0-9_.\-/]+))[ \t]*:(?:[ \t]+(.*))?$')
YAML_DASH_RE = re.compile(r"^-(?:([ \t]+)(.*))?$")
# P1-07: Only select handles proven for the target platform (or generic handle/id);
# NEVER fall back to another platform's account (e.g. gitee_id / github_id on atomgit).
PLATFORM_ID_PREFERENCE = {
    "atomgit": ("gitcode_id", "atomgit_id", "handle", "id"),
    "gitcode": ("gitcode_id", "atomgit_id", "handle", "id"),
    "github": ("github_id", "handle", "id"),
    "gitee": ("gitee_id", "handle", "id"),
}
INACTIVE_MAINTAINER_HEADING_TOKENS = ("former", "emeritus", "retired", "alumni", "past", "历史", "卸任", "往届", "原", "历任")


@dataclass(frozen=True)
class ParsedOwners:
    scope: ScopeSpec
    declared_roles: frozenset[str] = frozenset()
    candidate_committers: tuple[CandidateCommitter, ...] = ()
    path_owners: dict[str, tuple[str, ...]] = field(default_factory=dict)
    owned_paths_by_handle: dict[str, tuple[str, ...]] = field(default_factory=dict)
    modules_by_handle: dict[str, tuple[str, ...]] = field(default_factory=dict)
    module_paths: dict[str, tuple[str, ...]] = field(default_factory=dict)
    known_modules: tuple[str, ...] = ()
    is_sig_info: bool = False
    repo_matched: bool = True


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
    """Replace contents inside single or double quotes with spaces before checking YAML syntax tokens."""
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


def _is_inactive_section_name(name: str) -> bool:
    low = name.strip().lower()
    return any(tok in low for tok in INACTIVE_MAINTAINER_HEADING_TOKENS)


def _unquote(value: str) -> str:
    cleaned = _strip_inline_comment(value)
    if len(cleaned) >= 2 and cleaned[0] == cleaned[-1] and cleaned[0] in ("'", '"'):
        return cleaned[1:-1].strip()
    return cleaned


def _path_to_module_name(path_entry: str) -> str:
    cleaned = normalize_repo_relpath(_unquote(path_entry))
    if not cleaned:
        return ""
    parts = [p for p in cleaned.split("/") if p and p != "**" and p != "*"]
    if not parts:
        return ""
    if parts[0].lower() == "include" and len(parts) >= 3 and "." not in parts[2]:
        cand = parts[2].lower()
        return "" if ("*" in cand or "?" in cand) else cand
    if parts[0].lower() == "src" and len(parts) >= 3 and parts[1].lower() in ("ops", "op_host", "op_kernel") and "." not in parts[2]:
        cand = parts[2].lower()
        return "" if ("*" in cand or "?" in cand) else cand
    first = parts[0].lower()
    if "*" in first or "?" in first:
        return ""
    return first


def _normalize_entry_pattern(path_entry: str) -> str:
    cleaned = normalize_repo_relpath(_unquote(path_entry)).rstrip("/")
    if not cleaned or cleaned == "**":
        return ""
    if "*" in cleaned or "?" in cleaned:
        return cleaned
    return f"{cleaned}/**"


def _pick_person_handle(record: dict[str, str], platform: str) -> str | None:
    order = PLATFORM_ID_PREFERENCE.get(platform.lower(), PLATFORM_ID_PREFERENCE["atomgit"])
    for key in order:
        raw = record.get(key)
        if raw:
            return normalize_handle(raw, f"owners.{key}")
    return None


_YAML_EMPTY = object()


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
        raise TriageError(
            f"OWNERS/sig-info.yaml 第 {line_no} 行不支持流式集合语法，请使用标准缩进结构。",
            code="input_error",
        )
    return _unquote(raw_val)


def _tokenize_block_yaml(text: str) -> list[tuple[int, int, str]]:
    """Tokenize supported indentation-scoped YAML into `(line_no, indent, content)` tuples.

    Replaces multi-line block scalars (`|`, `>`, `|-`, `>-`) with empty quoted strings `''`
    before AST parsing so literal prose inside descriptions/metadata can never inject structure.
    """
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
            raise TriageError(
                f"OWNERS/sig-info.yaml 第 {line_no} 行缩进不能使用 Tab 字符。",
                code="input_error",
            )

        raw_stripped = line.strip()
        if not raw_stripped or raw_stripped.startswith("#"):
            continue

        stripped = _strip_inline_comment(raw_stripped)
        if not stripped:
            continue

        if UNSUPPORTED_YAML_RE.search(_mask_quoted_literals(stripped)):
            raise TriageError(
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
    """Parse supported block-YAML subset into nested `dict` / `list` / `str` / `None` AST."""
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

    def _parse_mapping(
        idx: int,
        map_indent: int,
        initial: dict[str, Any] | None = None,
    ) -> tuple[dict[str, Any], int]:
        out: dict[str, Any] = dict(initial) if initial else {}
        while idx < len(tokens):
            ln, ind, txt = tokens[idx]
            if ind < map_indent:
                break
            if ind > map_indent:
                raise TriageError(
                    f"OWNERS/sig-info.yaml 第 {ln} 行映射缩进不一致。",
                    code="input_error",
                )
            if _is_seq_token(txt):
                break
            kv = _split_yaml_kv(txt)
            if not kv:
                raise TriageError(
                    f"OWNERS/sig-info.yaml 第 {ln} 行格式无效。",
                    code="input_error",
                )
            key_raw, val_raw = kv
            key_low = key_raw.lower()
            if key_low in out:
                raise TriageError(
                    f"OWNERS/sig-info.yaml 第 {ln} 行存在重复键 {key_raw!r}。",
                    code="input_error",
                )
            parsed_val = _parse_yaml_scalar(val_raw, ln)
            if parsed_val is _YAML_EMPTY:
                child_val, idx = _parse_child_of_key(idx + 1, map_indent)
                out[key_low] = child_val
            else:
                idx += 1
                if idx < len(tokens) and tokens[idx][1] > map_indent:
                    raise TriageError(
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
                raise TriageError(
                    f"OWNERS/sig-info.yaml 第 {ln} 行列表缩进不一致。",
                    code="input_error",
                )
            if not _is_seq_token(txt):
                break
            m_dash = YAML_DASH_RE.match(txt)
            if not m_dash:
                raise TriageError(
                    f"OWNERS/sig-info.yaml 第 {ln} 行列表项格式无效。",
                    code="input_error",
                )
            gap = m_dash.group(1) or ""
            after_dash = (m_dash.group(2) or "").strip()
            if not after_dash:
                if idx + 1 < len(tokens) and tokens[idx + 1][1] > seq_indent:
                    nxt_ln, nxt_ind, nxt_txt = tokens[idx + 1]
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
                        raise TriageError(
                            f"OWNERS/sig-info.yaml 第 {tokens[idx][0]} 行列表映射缩进不一致。",
                            code="input_error",
                        )
                item_dict, idx = _parse_mapping(idx, item_map_indent, initial={k_low: first_val})
                if idx < len(tokens) and seq_indent < tokens[idx][1] < item_map_indent:
                    raise TriageError(
                        f"OWNERS/sig-info.yaml 第 {tokens[idx][0]} 行列表项内部缩进不一致。",
                        code="input_error",
                    )
                items.append(item_dict)
            else:
                scalar_item = _parse_yaml_scalar(after_dash, ln)
                items.append(None if scalar_item is _YAML_EMPTY else scalar_item)
                idx += 1
                if idx < len(tokens) and tokens[idx][1] > seq_indent:
                    raise TriageError(
                        f"OWNERS/sig-info.yaml 第 {tokens[idx][0]} 行标量列表项后出现意外缩进。",
                        code="input_error",
                    )
        return items, idx

    first_ln, first_ind, first_txt = tokens[0]
    if first_ind != 0 or _is_seq_token(first_txt):
        raise TriageError(
            f"OWNERS/sig-info.yaml 第 {first_ln} 行须以顶层键值映射开头。",
            code="input_error",
        )
    root, next_idx = _parse_mapping(0, 0)
    if next_idx < len(tokens):
        bad_ln = tokens[next_idx][0]
        raise TriageError(
            f"OWNERS/sig-info.yaml 第 {bad_ln} 行结构无法归属到有效缩进块。",
            code="input_error",
        )
    return root


def _extract_yaml_path_list(raw_path_node: Any, field_label: str) -> list[str]:
    out: list[str] = []
    if isinstance(raw_path_node, str):
        if raw_path_node.strip():
            out.append(raw_path_node.strip())
    elif isinstance(raw_path_node, list):
        for el in raw_path_node:
            if isinstance(el, str) and el.strip():
                out.append(el.strip())
            elif el is not None:
                raise TriageError(f"OWNERS/sig-info.yaml {field_label} 项须为字符串。", code="input_error")
    elif raw_path_node is not None:
        raise TriageError(f"OWNERS/sig-info.yaml {field_label} 格式无效。", code="input_error")
    return out


def parse_org_info_yaml(
    text: str,
    *,
    platform: str = "atomgit",
    strict_case: bool = True,
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Parse `CANN/org-info.yaml` to extract `(org_maintainers, sig_directory_names)`."""
    if not text or not text.strip():
        return (), ()
    ast = _parse_block_yaml_ast(text)
    org_maintainers: list[str] = []
    seen_handles: set[str] = set()
    sig_names: list[str] = []

    def _add_org_handle(h: str | None) -> None:
        if not h:
            return
        k = handle_key(h, strict_case=strict_case)
        if k not in seen_handles:
            seen_handles.add(k)
            org_maintainers.append(h)

    for section_key in ("maintainers", "pmc", "tsc", "committers"):
        if section_key in ast and not _is_inactive_section_name(section_key):
            node = ast[section_key]
            if node is None or node == []:
                continue
            if not isinstance(node, list):
                raise TriageError(f"org-info.yaml {section_key} 字段须为成员列表。", code="input_error")
            for item in node:
                if item is None:
                    continue
                if isinstance(item, str):
                    if item.strip():
                        _add_org_handle(normalize_handle(item.strip(), f"org_info.{section_key}"))
                elif isinstance(item, dict):
                    scalar_fields = {
                        str(k).lower(): v.strip()
                        for k, v in item.items()
                        if isinstance(v, str) and v.strip()
                    }
                    _add_org_handle(_pick_person_handle(scalar_fields, platform))
                else:
                    raise TriageError(f"org-info.yaml {section_key} 成员记录格式无效。", code="input_error")

    raw_sigs = ast.get("sigs")
    if isinstance(raw_sigs, list):
        for s_item in raw_sigs:
            sig_val: str | None = None
            if isinstance(s_item, str):
                sig_val = s_item.strip()
            elif isinstance(s_item, dict):
                for sk in ("name", "sig_name", "sig", "dir", "path"):
                    v = s_item.get(sk)
                    if isinstance(v, str) and v.strip():
                        sig_val = v.strip().split("/")[-1]
                        break
            if sig_val and HANDLE_RE.match(sig_val) and sig_val not in sig_names:
                sig_names.append(sig_val)

    return tuple(org_maintainers), tuple(sig_names)


def parse_owners_yaml_rich(
    text: str,
    repository: str,
    *,
    platform: str = "atomgit",
    strict_case: bool = False,
) -> ParsedOwners:
    """Strictly parse OWNERS / CANN sig-info.yaml via a two-stage block-YAML AST (R4-P1-B & v0.6.0).

    - Rejects legacy `potential_candidates` in favor of structured `candidate_committers`
      (`gitcode_id` + `mentor` + `paths` + `expires_at`).
    - Supports both `repositories[*].entry_configs[*].path` AND `repositories[*].paths / file_list`.
    - When `"repositories"` is present (`is_sig_info=True`), top-level SIG lists apply ONLY if at least
      one `repositories[*]` entry matches `repository` (`repo_matched=True`).
    """
    ast = _parse_block_yaml_ast(text)
    if "potential_candidates" in ast:
        raise TriageError(
            "OWNERS/sig-info.yaml 中的 potential_candidates 已在 v0.6.0 下线，请改用带 gitcode_id、mentor、paths、expires_at 的 candidate_committers。",
            code="input_error",
        )

    is_sig_info = "repositories" in ast
    if not is_sig_info and "entry_configs" in ast:
        raise TriageError(
            "单仓平面 OWNERS 不支持顶层 entry_configs；多目录职责请通过 sig-info.yaml repositories[*].entry_configs 或 sig_roster.path_owners 传入。",
            code="input_error",
        )
    maintainers: list[str] = []
    committers: list[str] = []
    contributors: list[str] = []
    candidates: list[CandidateCommitter] = []
    declared_roles: set[str] = set()
    path_owners: dict[str, list[str]] = {}
    owned_paths: dict[str, list[str]] = {}
    handle_modules: dict[str, list[str]] = {}
    module_paths: dict[str, list[str]] = {}
    known_modules: list[str] = []

    target_repo = repository.strip().lower()
    target_basename = target_repo.split("/")[-1]
    role_sections = {"maintainers", "committers", "approvers", "reviewers", "contributors"}

    def _mark_declared(section_key: str) -> None:
        if section_key == "maintainers":
            declared_roles.add("maintainers")
        elif section_key == "contributors":
            declared_roles.add("contributors")
        elif section_key == "candidate_committers":
            declared_roles.add("candidate_committers")
        elif section_key in ("committers", "approvers", "reviewers", "entry_configs"):
            declared_roles.add("committers")

    def _add(bucket: list[str], handle: str) -> None:
        hk = handle_key(handle, strict_case=strict_case)
        if handle and hk not in {handle_key(x, strict_case=strict_case) for x in bucket}:
            bucket.append(handle)

    def _add_path_owner(path_key: str, handle: str) -> None:
        bucket = path_owners.setdefault(path_key, [])
        _add(bucket, handle)

    def _repo_matches(candidate: str) -> bool:
        norm = _unquote(candidate).lower()
        return norm == target_repo or norm == target_basename

    def _record_entry_owner(handle: str, paths_for_entry: list[str], *, as_maintainer: bool = False) -> None:
        if as_maintainer:
            _add(maintainers, handle)
        else:
            _add(committers, handle)
        h_key = handle_key(handle, strict_case=strict_case)
        if not paths_for_entry:
            _add_path_owner("", handle)
            return
        recorded_any_subpath = False
        for raw_path in paths_for_entry:
            pat = _normalize_entry_pattern(raw_path)
            mod = _path_to_module_name(raw_path)
            if pat:
                recorded_any_subpath = True
                _add_path_owner(pat, handle)
                owned_paths.setdefault(h_key, [])
                if pat not in owned_paths[h_key]:
                    owned_paths[h_key].append(pat)
            if mod:
                handle_modules.setdefault(h_key, [])
                if mod not in handle_modules[h_key]:
                    handle_modules[h_key].append(mod)
                if mod not in known_modules:
                    known_modules.append(mod)
                if pat:
                    module_paths.setdefault(mod, [])
                    if pat not in module_paths[mod]:
                        module_paths[mod].append(pat)
        if not recorded_any_subpath:
            _add_path_owner("", handle)

    def _extract_person_handle(item: Any, ctx_label: str) -> str | None:
        if item is None:
            return None
        if isinstance(item, str):
            cleaned = item.strip()
            if not cleaned:
                return None
            return normalize_handle(cleaned, ctx_label)
        if isinstance(item, dict):
            scalar_fields = {
                str(k).lower(): v.strip()
                for k, v in item.items()
                if isinstance(v, str) and v.strip()
            }
            return _pick_person_handle(scalar_fields, platform)
        raise TriageError(f"OWNERS/sig-info.yaml {ctx_label} 成员记录格式无效。", code="input_error")

    def _collect_role_list(node: Any, section_key: str, *, entry_paths: list[str] | None = None) -> None:
        if node is None or node == []:
            return
        if not isinstance(node, list):
            raise TriageError(
                f"OWNERS/sig-info.yaml {section_key} 字段须为成员列表。",
                code="input_error",
            )
        for item in node:
            handle = _extract_person_handle(item, f"owners.{section_key}")
            if not handle:
                continue
            if section_key == "contributors":
                _add(contributors, handle)
            elif section_key == "maintainers":
                if entry_paths:
                    _record_entry_owner(handle, entry_paths, as_maintainer=True)
                else:
                    _add(maintainers, handle)
                    _add_path_owner("", handle)
            elif entry_paths is not None:
                _record_entry_owner(handle, entry_paths)
            else:
                _add(committers, handle)
                _add_path_owner("", handle)

    def _collect_candidate_committers(
        node: Any,
        *,
        default_source: str,
        fallback_paths: list[str] | None = None,
    ) -> None:
        if node is None or node == []:
            return
        if not isinstance(node, list):
            raise TriageError("OWNERS/sig-info.yaml candidate_committers 字段须为列表。", code="input_error")
        for idx, item in enumerate(node):
            if item is None:
                continue
            if not isinstance(item, dict):
                raise TriageError(
                    "OWNERS/sig-info.yaml candidate_committers 元素须为含 gitcode_id、mentor、paths、expires_at 的映射对象。",
                    code="input_error",
                )
            norm_item = dict(item)
            if isinstance(norm_item.get("paths"), str):
                norm_item["paths"] = [norm_item["paths"]]
            cand = CandidateCommitter.from_dict(
                norm_item,
                index=idx,
                default_source=default_source,
                fallback_paths=fallback_paths,
            )
            sig = (
                handle_key(cand.gitcode_id, strict_case=strict_case),
                handle_key(cand.mentor, strict_case=strict_case),
                cand.paths,
                cand.started_at,
                cand.expires_at,
                cand.source,
            )
            if not any(
                (
                    handle_key(c.gitcode_id, strict_case=strict_case),
                    handle_key(c.mentor, strict_case=strict_case),
                    c.paths,
                    c.started_at,
                    c.expires_at,
                    c.source,
                )
                == sig
                for c in candidates
            ):
                candidates.append(cand)

    matched_repo_items: list[dict[str, Any]] = []
    if is_sig_info:
        repos_node = ast["repositories"]
        if repos_node is not None and repos_node != []:
            if not isinstance(repos_node, list):
                raise TriageError("OWNERS/sig-info.yaml repositories 字段须为列表。", code="input_error")
            for repo_item in repos_node:
                if repo_item is None:
                    continue
                if not isinstance(repo_item, dict):
                    raise TriageError("OWNERS/sig-info.yaml repositories 元素须为映射对象。", code="input_error")
                if "potential_candidates" in repo_item:
                    raise TriageError(
                        "OWNERS/sig-info.yaml repositories 中的 potential_candidates 已在 v0.6.0 下线，请改用 candidate_committers。",
                        code="input_error",
                    )
                raw_repo_target = repo_item.get("repo")
                repo_candidates: list[str] = []
                if isinstance(raw_repo_target, str):
                    repo_candidates = [raw_repo_target]
                elif isinstance(raw_repo_target, list):
                    for rc in raw_repo_target:
                        if isinstance(rc, str):
                            repo_candidates.append(rc)
                        elif rc is not None:
                            raise TriageError("OWNERS/sig-info.yaml repo 名称须为字符串。", code="input_error")
                elif raw_repo_target is not None:
                    raise TriageError("OWNERS/sig-info.yaml repo 字段格式无效。", code="input_error")

                if any(_repo_matches(cand) for cand in repo_candidates):
                    matched_repo_items.append(repo_item)

    repo_matched = (not is_sig_info) or bool(matched_repo_items)
    if not repo_matched:
        return ParsedOwners(
            scope=ScopeSpec(),
            declared_roles=frozenset(),
            is_sig_info=True,
            repo_matched=False,
        )

    cand_default_source = "sig_roster" if is_sig_info else "owners_yaml"

    # 1. Top-level active governance role lists (flat OWNERS or matched SIG-level lists)
    for top_key, top_val in ast.items():
        if _is_inactive_section_name(top_key):
            continue
        if top_key in role_sections:
            _mark_declared(top_key)
            _collect_role_list(top_val, top_key)
        elif top_key == "candidate_committers":
            _mark_declared("candidate_committers")
            _collect_candidate_committers(top_val, default_source=cand_default_source, fallback_paths=None)

    # 2. Matched CANN `repositories` entries
    for repo_item in matched_repo_items:
        repo_paths: list[str] = []
        if "paths" in repo_item:
            repo_paths.extend(_extract_yaml_path_list(repo_item.get("paths"), "repositories.paths"))
        if "file_list" in repo_item:
            repo_paths.extend(_extract_yaml_path_list(repo_item.get("file_list"), "repositories.file_list"))

        for r_key, r_val in repo_item.items():
            if _is_inactive_section_name(r_key):
                continue
            if r_key in role_sections:
                _mark_declared(r_key)
                _collect_role_list(r_val, r_key, entry_paths=repo_paths if repo_paths else None)
            elif r_key == "candidate_committers":
                _mark_declared("candidate_committers")
                _collect_candidate_committers(
                    r_val,
                    default_source="sig_roster",
                    fallback_paths=repo_paths if repo_paths else None,
                )
            elif r_key == "entry_configs":
                _mark_declared("entry_configs")
                if r_val is None or r_val == []:
                    continue
                if not isinstance(r_val, list):
                    raise TriageError("OWNERS/sig-info.yaml entry_configs 须为列表。", code="input_error")
                for entry in r_val:
                    if entry is None:
                        continue
                    if not isinstance(entry, dict):
                        raise TriageError("OWNERS/sig-info.yaml entry_configs 项须为映射对象。", code="input_error")
                    if "potential_candidates" in entry:
                        raise TriageError(
                            "OWNERS/sig-info.yaml entry_configs 中的 potential_candidates 已在 v0.6.0 下线，请改用 candidate_committers。",
                            code="input_error",
                        )
                    entry_paths = _extract_yaml_path_list(entry.get("path"), "entry_configs.path")
                    for e_key, e_val in entry.items():
                        if _is_inactive_section_name(e_key):
                            continue
                        if e_key in ("committers", "approvers", "reviewers"):
                            _collect_role_list(e_val, e_key, entry_paths=entry_paths)
                        elif e_key == "maintainers":
                            _mark_declared("maintainers")
                            _collect_role_list(e_val, "maintainers", entry_paths=entry_paths)
                        elif e_key == "candidate_committers":
                            _mark_declared("candidate_committers")
                            _collect_candidate_committers(
                                e_val,
                                default_source="sig_roster",
                                fallback_paths=entry_paths if entry_paths else (repo_paths if repo_paths else None),
                            )

    return ParsedOwners(
        scope=ScopeSpec(
            committers=tuple(committers),
            maintainers=tuple(maintainers),
            contributors=tuple(contributors),
        ),
        declared_roles=frozenset(declared_roles),
        candidate_committers=tuple(candidates),
        path_owners={k: tuple(v) for k, v in path_owners.items()},
        owned_paths_by_handle={k: tuple(v) for k, v in owned_paths.items()},
        modules_by_handle={k: tuple(v) for k, v in handle_modules.items()},
        module_paths={k: tuple(v) for k, v in module_paths.items()},
        known_modules=tuple(known_modules),
        is_sig_info=is_sig_info,
        repo_matched=True,
    )


def parse_owners_yaml_text(text: str, repository: str, *, platform: str = "atomgit") -> ScopeSpec:
    """Backwards-compatible helper returning only ScopeSpec from OWNERS / sig-info.yaml."""
    return parse_owners_yaml_rich(text, repository, platform=platform).scope


def parse_sig_readme_text(
    text: str,
    *,
    strict_case: bool = False,
) -> tuple[tuple[str, ...], dict[str, str]]:
    """Extract active SIG Maintainer handles and display names from a CANN SIG README.md.

    Explicitly excludes historical sections such as `Former Maintainers` / `历任 Maintainer`.
    """
    maintainers: list[str] = []
    display_names: dict[str, str] = {}
    in_maintainer_section = False
    section_level = 0
    inactive_sub_level: int | None = None

    heading_re = re.compile(r"^(#+)\s+(.+)$")
    member_re = re.compile(r"^[-*]\s*([^\[@]*?)\s*\[@([A-Za-z0-9_.\-]+)\]\([^)]+\)")

    for raw_line in text.splitlines():
        stripped = raw_line.strip()
        m_head = heading_re.match(stripped)
        if m_head:
            level = len(m_head.group(1))
            title = m_head.group(2).strip().lower()
            is_inactive = _is_inactive_section_name(title)
            if in_maintainer_section:
                if level <= section_level:
                    if "maintainer" in title and not is_inactive:
                        in_maintainer_section = True
                        section_level = level
                        inactive_sub_level = None
                    else:
                        in_maintainer_section = False
                        inactive_sub_level = None
                elif is_inactive:
                    if inactive_sub_level is None or level < inactive_sub_level:
                        inactive_sub_level = level
                elif inactive_sub_level is not None and level <= inactive_sub_level:
                    inactive_sub_level = None
            elif "maintainer" in title and not is_inactive:
                in_maintainer_section = True
                section_level = level
                inactive_sub_level = None
            continue

        m_mem = member_re.match(stripped)
        if m_mem:
            name_part = m_mem.group(1).strip().strip("：:-")
            handle = normalize_handle(m_mem.group(2))
            hk = handle_key(handle, strict_case=strict_case)
            if name_part:
                display_names[hk] = name_part
                display_names.setdefault(handle.lower(), name_part)
            if (
                in_maintainer_section
                and inactive_sub_level is None
                and hk not in {handle_key(x, strict_case=strict_case) for x in maintainers}
            ):
                maintainers.append(handle)

    return tuple(maintainers), display_names


def _derive_ownership_from_path_owners(
    path_owners: dict[str, tuple[str, ...]],
    *,
    strict_case: bool,
) -> tuple[
    dict[str, tuple[str, ...]],
    dict[str, tuple[str, ...]],
    dict[str, tuple[str, ...]],
    tuple[str, ...],
]:
    """Convert `path_owners` (`""` or directory/glob -> handles) into per-handle `owned_paths` and module maps."""
    owned_by_h: dict[str, list[str]] = {}
    mods_by_h: dict[str, list[str]] = {}
    mod_paths: dict[str, list[str]] = {}
    known_mods: list[str] = []

    for raw_path, owners in path_owners.items():
        if not raw_path:
            continue
        pat = _normalize_entry_pattern(raw_path)
        mod = _path_to_module_name(raw_path)
        if mod and mod not in known_mods:
            known_mods.append(mod)
            if pat:
                mod_paths.setdefault(mod, [])
                if pat not in mod_paths[mod]:
                    mod_paths[mod].append(pat)
        for h in owners:
            hk = handle_key(h, strict_case=strict_case)
            if pat:
                owned_by_h.setdefault(hk, [])
                if pat not in owned_by_h[hk]:
                    owned_by_h[hk].append(pat)
            if mod:
                mods_by_h.setdefault(hk, [])
                if mod not in mods_by_h[hk]:
                    mods_by_h[hk].append(mod)

    return (
        {k: tuple(v) for k, v in owned_by_h.items()},
        {k: tuple(v) for k, v in mods_by_h.items()},
        {k: tuple(v) for k, v in mod_paths.items()},
        tuple(known_mods),
    )


def validate_coverage_metadata(raw_cov: Any, *, error_code: str = "store_error") -> dict[str, Any]:
    """Validate snapshot coverage metadata strictly at adapter/scoring boundaries (P2-03)."""
    if raw_cov is None:
        return {}
    if not isinstance(raw_cov, dict):
        raise TriageError("画像快照 coverage 元数据须为 JSON 对象。", code=error_code)
    for int_key in (
        "endpoint_errors",
        "pr_details_failed",
        "lookback_days",
        "open_prs_missing_details",
        "open_prs_scanned",
        "open_prs_in_detail_set",
        "open_prs_with_details",
        "open_issues_scanned",
        "recent_issues_scanned",
        "issue_comments_scanned",
        "recent_prs_scanned",
        "pr_details_fetched",
        "pr_details_requested",
        "open_issues_total",
        "recent_issues_total",
        "issue_comments_total",
        "open_prs_total",
        "recent_prs_total",
        "unknown_author_prs_skipped",
        "unknown_author_pr_events_skipped",
        "unknown_author_issue_comments_skipped",
        "sigs_scanned",
    ):
        val = raw_cov.get(int_key)
        if val is not None and (type(val) is not int or val < 0 or val > MAX_SAFE_COUNT):
            raise TriageError(f"画像快照 coverage.{int_key} 须为非负整数。", code=error_code)
    trunc_val = raw_cov.get("truncated")
    if trunc_val is not None and not isinstance(trunc_val, bool):
        raise TriageError("画像快照 coverage.truncated 须为布尔值。", code=error_code)
    trunc_cols = raw_cov.get("truncated_collections")
    if trunc_cols is not None:
        if not isinstance(trunc_cols, list) or any(not isinstance(item, str) for item in trunc_cols):
            raise TriageError("画像快照 coverage.truncated_collections 须为字符串数组。", code=error_code)
    return dict(raw_cov)


def _extract_synced_at_fields(raw_val: Any, *, key_present: bool) -> tuple[str | None, bool, bool]:
    """Return `(synced_at_str, synced_at_present, synced_at_invalid_type)`."""
    if not key_present or raw_val is None:
        return None, False, False
    if isinstance(raw_val, str):
        stripped = raw_val.strip()
        if stripped:
            return stripped, True, False
        return None, True, True
    return None, True, True


def _resolve_store_file(path: str | Path) -> Path:
    candidate = Path(path).expanduser()
    if candidate.is_absolute() or candidate.is_file():
        return candidate.resolve()
    packaged = PLUGIN_ROOT / candidate
    if packaged.is_file():
        return packaged.resolve()
    return candidate.resolve()


class ProfileStoreAdapter(ABC):
    """Read-only interface for loading repository scope and maintainer profiles."""

    @abstractmethod
    def load_repository(self, repository: str, *, require_repository_match: bool = False) -> RepoContext:
        """Return scope, profiles, metadata, and known modules for one repository."""


class InlineProfileAdapter(ProfileStoreAdapter):
    def __init__(
        self,
        *,
        scope: ScopeSpec | None = None,
        profiles: list[dict[str, Any]] | None = None,
        known_modules: list[str] | None = None,
        module_aliases: dict[str, list[str]] | None = None,
        module_paths: dict[str, list[str]] | None = None,
        strict_case: bool = False,
    ) -> None:
        self._scope = scope or ScopeSpec()
        self._profiles_raw = profiles or []
        self._strict_case = strict_case
        self._known_modules = tuple(
            dict.fromkeys(m.strip().lower() for m in (known_modules or []) if isinstance(m, str) and m.strip())
        )
        self._module_aliases = {
            k.strip().lower(): tuple(v.strip().lower() for v in vals if isinstance(v, str) and v.strip())
            for k, vals in (module_aliases or {}).items()
            if isinstance(k, str) and k.strip() and isinstance(vals, list)
        }
        self._module_paths = {
            k.strip().lower(): tuple(v.strip() for v in vals if isinstance(v, str) and v.strip())
            for k, vals in (module_paths or {}).items()
            if isinstance(k, str) and k.strip() and isinstance(vals, list)
        }

    def load_repository(self, repository: str, *, require_repository_match: bool = False) -> RepoContext:
        profiles: dict[str, MaintainerProfile] = {}
        for idx, item in enumerate(self._profiles_raw):
            profile = MaintainerProfile.from_dict(item, index=idx)
            profiles[handle_key(profile.handle, strict_case=self._strict_case)] = profile
        return RepoContext(
            repository=repository,
            scope=self._scope,
            profiles=profiles,
            known_modules=self._known_modules,
            module_aliases=self._module_aliases,
            module_paths=self._module_paths,
            data_sources=("inline_payload",),
            strict_case_gitcode_id=self._strict_case,
        )


class JsonFileProfileAdapter(ProfileStoreAdapter):
    def __init__(self, path: str | Path) -> None:
        self._path = _resolve_store_file(path)

    def load_repository(self, repository: str, *, require_repository_match: bool = False) -> RepoContext:
        if not self._path.is_file():
            raise TriageError(
                f"画像数据源文件不存在：{self._path}",
                code="store_not_found",
                retryable=False,
            )
        try:
            raw_bytes = self._path.read_bytes()
            payload = json.loads(raw_bytes.decode("utf-8"))
        except (OSError, ValueError) as exc:
            raise TriageError(
                f"无法解析 JSON 画像库：{self._path}",
                code="store_error",
                retryable=False,
            ) from exc
        if not isinstance(payload, dict):
            raise TriageError("JSON 画像库根对象须为 dict。", code="store_error")

        file_sha = hashlib.sha256(raw_bytes).hexdigest()
        synced_at, synced_at_present, synced_at_invalid_type = _extract_synced_at_fields(
            payload.get("synced_at"),
            key_present="synced_at" in payload,
        )
        has_cov_key = ("coverage" in payload and payload.get("coverage") is not None) or (
            "stats" in payload and payload.get("stats") is not None
        )
        raw_cov = payload.get("coverage") if "coverage" in payload else payload.get("stats")
        coverage = validate_coverage_metadata(raw_cov, error_code="store_error")

        repos = payload.get("repositories")
        if isinstance(repos, dict):
            repo_block = repos.get(repository) or repos.get(repository.lower())
            if repo_block is None:
                for key, val in repos.items():
                    if isinstance(key, str) and key.lower() == repository.lower():
                        repo_block = val
                        break
        else:
            if require_repository_match:
                declared = [value for value in (payload.get("repository"), coverage.get("repository")) if value is not None]
                if not declared or any(str(value).strip().lower() != repository.lower() for value in declared):
                    raise TriageError("画像库未绑定目标仓库。", code="store_error")
            repo_block = payload

        if not isinstance(repo_block, dict):
            if require_repository_match:
                raise TriageError("画像库未绑定目标仓库。", code="store_error")
            return RepoContext(
                repository=repository,
                scope=ScopeSpec(),
                profiles={},
                known_modules=(),
                module_aliases={},
                module_paths={},
                data_sources=(f"json_store:{self._path.name}",),
                synced_at=synced_at,
                synced_at_present=synced_at_present,
                synced_at_invalid_type=synced_at_invalid_type,
                scope_authoritative=True,
                coverage_present=has_cov_key and bool(coverage),
                coverage=coverage,
                snapshot_sha256=file_sha,
            )

        sig_roster_obj: SigRosterSpec | None = None
        if repo_block.get("sig_roster") is not None:
            sig_roster_obj = SigRosterSpec.from_dict(repo_block["sig_roster"])

        raw_strict_flag = repo_block.get("strict_case_gitcode_id")
        if raw_strict_flag is not None:
            if not isinstance(raw_strict_flag, bool):
                raise TriageError("JSON 画像库 strict_case_gitcode_id 须为布尔值。", code="store_error")
            strict_case = raw_strict_flag
        elif sig_roster_obj is not None:
            strict_case = sig_roster_obj.strict_case_gitcode_id
        else:
            strict_case = False

        if repo_block.get("candidate_committers") is not None:
            cands = parse_candidate_committers_list(
                repo_block["candidate_committers"],
                name="store.candidate_committers",
                default_source="sig_roster" if sig_roster_obj is not None else "repo_policy",
                strict_case=strict_case,
            )
        elif sig_roster_obj is not None:
            cands = sig_roster_obj.candidate_committers
        else:
            cands = ()

        scope_present = ("scope" in repo_block and repo_block.get("scope") is not None) or (sig_roster_obj is not None)
        if repo_block.get("scope") is not None:
            scope = ScopeSpec.from_dict(repo_block.get("scope"), strict_case=strict_case)
        elif sig_roster_obj is not None:
            scope = ScopeSpec(
                committers=sig_roster_obj.committers,
                maintainers=sig_roster_obj.maintainers,
                contributors=sig_roster_obj.contributors,
            )
        else:
            scope = ScopeSpec()

        profiles: dict[str, MaintainerProfile] = {}
        for idx, item in enumerate(repo_block.get("profiles") or []):
            profile = MaintainerProfile.from_dict(item, index=idx)
            profiles[handle_key(profile.handle, strict_case=strict_case)] = profile

        known_modules = tuple(
            dict.fromkeys(
                m.strip().lower()
                for m in (repo_block.get("known_modules") or [])
                if isinstance(m, str) and m.strip()
            )
        )
        aliases = {
            k.strip().lower(): tuple(v.strip().lower() for v in vals if isinstance(v, str) and v.strip())
            for k, vals in (repo_block.get("module_aliases") or {}).items()
            if isinstance(k, str) and isinstance(vals, list)
        }
        mod_paths = {
            k.strip().lower(): tuple(v.strip() for v in vals if isinstance(v, str) and v.strip())
            for k, vals in (repo_block.get("module_paths") or {}).items()
            if isinstance(k, str) and isinstance(vals, list)
        }
        policy_defaults = repo_block.get("policy_defaults")
        roster_sha = (
            sig_roster_obj.roster_commit_sha
            if sig_roster_obj is not None
            else (
                repo_block.get("roster_commit_sha").strip()
                if isinstance(repo_block.get("roster_commit_sha"), str) and repo_block.get("roster_commit_sha").strip()
                else (
                    coverage.get("roster_commit_sha").strip()
                    if isinstance(coverage.get("roster_commit_sha"), str) and coverage.get("roster_commit_sha").strip()
                    else None
                )
            )
        )
        matched_sigs = (
            sig_roster_obj.matched_sigs
            if sig_roster_obj is not None
            else tuple(
                s.strip()
                for s in (repo_block.get("matched_sigs") or coverage.get("matched_sigs") or [])
                if isinstance(s, str) and s.strip()
            )
        )
        return RepoContext(
            repository=repository,
            scope=scope,
            profiles=profiles,
            known_modules=known_modules,
            module_aliases=aliases,
            module_paths=mod_paths,
            data_sources=(f"json_store:{self._path.name}",),
            policy_defaults=policy_defaults if isinstance(policy_defaults, dict) else {},
            candidate_committers=cands,
            sig_roster=sig_roster_obj,
            roster_commit_sha=roster_sha,
            matched_sigs=matched_sigs,
            strict_case_gitcode_id=strict_case,
            synced_at=synced_at,
            synced_at_present=synced_at_present,
            synced_at_invalid_type=synced_at_invalid_type,
            scope_authoritative=scope_present,
            coverage_present=has_cov_key and bool(coverage),
            coverage=coverage,
            snapshot_sha256=file_sha,
        )


class SqliteProfileAdapter(ProfileStoreAdapter):
    """Read-only SQLite adapter validating all loaded rows via MaintainerProfile / SigRosterSpec."""

    def __init__(self, path: str | Path) -> None:
        self._path = _resolve_store_file(path)

    def load_repository(self, repository: str, *, require_repository_match: bool = False) -> RepoContext:
        if not self._path.is_file():
            raise TriageError(
                f"SQLite 画像库文件不存在：{self._path}",
                code="store_not_found",
                retryable=False,
            )
        file_sha = hashlib.sha256(self._path.read_bytes()).hexdigest()
        uri = f"file:{quote(str(self._path))}?mode=ro"
        try:
            conn = sqlite3.connect(uri, uri=True)
            conn.row_factory = sqlite3.Row
        except sqlite3.Error as exc:
            raise TriageError(
                f"无法以只读模式打开 SQLite 画像库：{self._path}",
                code="store_error",
                retryable=False,
            ) from exc

        try:
            synced_at: str | None = None
            synced_at_present = False
            synced_at_invalid_type = False
            coverage_present = False
            coverage: dict[str, Any] = {}
            has_meta = conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='sync_metadata'"
            ).fetchone()
            if has_meta:
                meta_rows = {
                    row["key"]: row["value"]
                    for row in conn.execute("SELECT key, value FROM sync_metadata").fetchall()
                }
                if "synced_at" in meta_rows:
                    synced_at, synced_at_present, synced_at_invalid_type = _extract_synced_at_fields(
                        meta_rows.get("synced_at"),
                        key_present=True,
                    )
                if meta_rows.get("coverage_json"):
                    parsed_cov = json.loads(meta_rows["coverage_json"])
                    coverage = validate_coverage_metadata(parsed_cov, error_code="store_error")
                    coverage_present = bool(coverage)
                elif meta_rows.get("stats_json"):
                    parsed_stats = json.loads(meta_rows["stats_json"])
                    coverage = validate_coverage_metadata(parsed_stats, error_code="store_error")
                    coverage_present = bool(coverage)

            repo_cols = {
                row["name"]
                for row in conn.execute("PRAGMA table_info(repositories)").fetchall()
            }
            opt_repo_cols = [
                col
                for col in (
                    "scope_authoritative",
                    "sig_roster_json",
                    "candidate_committers_json",
                    "strict_case_gitcode_id",
                )
                if col in repo_cols
            ]
            extra_sql = (", " + ", ".join(opt_repo_cols)) if opt_repo_cols else ""
            repo_row = conn.execute(
                f"SELECT known_modules_json, module_aliases_json, module_paths_json, policy_defaults_json{extra_sql} "
                "FROM repositories WHERE lower(repository) = lower(?)",
                (repository,),
            ).fetchone()

            if require_repository_match and repo_row is None:
                raise TriageError("画像库未绑定目标仓库。", code="store_error")
            known_modules: tuple[str, ...] = ()
            aliases: dict[str, tuple[str, ...]] = {}
            mod_paths: dict[str, tuple[str, ...]] = {}
            policy_defaults: dict[str, Any] = {}
            sig_roster_obj: SigRosterSpec | None = None
            cands: tuple[CandidateCommitter, ...] = ()
            strict_case = False

            if repo_row is not None:
                known_modules = tuple(
                    m.strip().lower()
                    for m in json.loads(repo_row["known_modules_json"] or "[]")
                    if isinstance(m, str) and m.strip()
                )
                aliases = {
                    k.strip().lower(): tuple(v.strip().lower() for v in vals)
                    for k, vals in json.loads(repo_row["module_aliases_json"] or "{}").items()
                }
                mod_paths = {
                    k.strip().lower(): tuple(v.strip() for v in vals)
                    for k, vals in json.loads(repo_row["module_paths_json"] or "{}").items()
                }
                loaded_policy = json.loads(repo_row["policy_defaults_json"] or "{}")
                if isinstance(loaded_policy, dict):
                    policy_defaults = loaded_policy
                if "sig_roster_json" in repo_cols and repo_row["sig_roster_json"]:
                    parsed_sr = json.loads(repo_row["sig_roster_json"])
                    if parsed_sr is not None:
                        sig_roster_obj = SigRosterSpec.from_dict(parsed_sr)
                if "strict_case_gitcode_id" in repo_cols and repo_row["strict_case_gitcode_id"] is not None:
                    strict_case = bool(repo_row["strict_case_gitcode_id"])
                elif sig_roster_obj is not None:
                    strict_case = sig_roster_obj.strict_case_gitcode_id
                if "candidate_committers_json" in repo_cols and repo_row["candidate_committers_json"]:
                    parsed_cc = json.loads(repo_row["candidate_committers_json"])
                    cands = parse_candidate_committers_list(
                        parsed_cc,
                        name="sqlite.candidate_committers",
                        default_source="sig_roster" if sig_roster_obj is not None else "repo_policy",
                        strict_case=strict_case,
                    )
                elif sig_roster_obj is not None:
                    cands = sig_roster_obj.candidate_committers

            scope_rows = conn.execute(
                "SELECT handle, role FROM repo_scope WHERE lower(repository) = lower(?)",
                (repository,),
            ).fetchall()
            committers: list[str] = []
            maintainers: list[str] = []
            contributors: list[str] = []
            related: list[str] = []
            for row in scope_rows:
                role = (row["role"] or "").strip().lower()
                handle = normalize_handle(row["handle"], "repo_scope.handle")
                if role == "committer":
                    committers.append(handle)
                elif role == "maintainer":
                    maintainers.append(handle)
                elif role == "contributor":
                    contributors.append(handle)
                elif role == "potential_candidate":
                    raise TriageError(
                        "SQLite 画像库包含已下线的 potential_candidate 角色，请使用 v0.6.0 重新同步或改用 candidate_committers。",
                        code="store_error",
                    )
                else:
                    related.append(handle)

            exp_rows = conn.execute(
                "SELECT handle, module, handled_count, last_active_days_ago "
                "FROM maintainer_module_experience WHERE lower(repository) = lower(?)",
                (repository,),
            ).fetchall()
            exp_by_handle: dict[str, dict[str, dict[str, Any]]] = {}
            for row in exp_rows:
                h_norm = normalize_handle(row["handle"], "exp.handle")
                hk = handle_key(h_norm, strict_case=strict_case)
                exp_by_handle.setdefault(hk, {})[row["module"].strip().lower()] = {
                    "handled_count": row["handled_count"],
                    "last_active_days_ago": row["last_active_days_ago"],
                }

            col_names = {
                row["name"]
                for row in conn.execute("PRAGMA table_info(maintainer_profiles)").fetchall()
            }
            extra_roles = ", roles_json" if "roles_json" in col_names else ""
            extra_engaged = ", open_prs_engaged" if "open_prs_engaged" in col_names else ""
            prof_rows = conn.execute(
                "SELECT handle, display_name, role, modules_json, owned_paths_json, recent_touched_paths_json, "
                "open_issues_assigned, open_prs_reviewing, recent_2d_handled, recent_7d_handled, "
                f"recent_30d_handled, median_response_hours, availability, max_active_wip, tags_json{extra_roles}{extra_engaged} "
                "FROM maintainer_profiles WHERE lower(repository) = lower(?)",
                (repository,),
            ).fetchall()
            profiles: dict[str, MaintainerProfile] = {}
            for idx, row in enumerate(prof_rows):
                handle = normalize_handle(row["handle"], f"sqlite.profiles[{idx}].handle")
                hk = handle_key(handle, strict_case=strict_case)
                raw_dict: dict[str, Any] = {
                    "handle": handle,
                    "display_name": (row["display_name"] or handle).strip(),
                    "role": (row["role"] or "historical_related").strip().lower(),
                    "modules": json.loads(row["modules_json"] or "[]"),
                    "owned_paths": json.loads(row["owned_paths_json"] or "[]"),
                    "recent_touched_paths": json.loads(row["recent_touched_paths_json"] or "[]"),
                    "open_issues_assigned": row["open_issues_assigned"],
                    "open_prs_reviewing": row["open_prs_reviewing"],
                    "recent_2d_handled": row["recent_2d_handled"],
                    "recent_7d_handled": row["recent_7d_handled"],
                    "recent_30d_handled": row["recent_30d_handled"],
                    "median_response_hours": row["median_response_hours"],
                    "availability": (row["availability"] or "available").strip().lower(),
                    "max_active_wip": row["max_active_wip"],
                    "tags": json.loads(row["tags_json"] or "[]"),
                    "module_experience": exp_by_handle.get(hk, {}),
                }
                if "roles_json" in col_names and row["roles_json"]:
                    raw_dict["roles"] = json.loads(row["roles_json"])
                if "open_prs_engaged" in col_names:
                    raw_dict["open_prs_engaged"] = row["open_prs_engaged"]
                profile = MaintainerProfile.from_dict(raw_dict, index=idx)
                profiles[hk] = profile

            if repo_row is not None and "scope_authoritative" in repo_cols:
                scope_auth_flag = bool(repo_row["scope_authoritative"]) or (sig_roster_obj is not None)
            else:
                scope_auth_flag = bool(scope_rows) or (sig_roster_obj is not None)

            def _dedup(handles: list[str]) -> tuple[str, ...]:
                seen: set[str] = set()
                out_h: list[str] = []
                for h in handles:
                    k = handle_key(h, strict_case=strict_case)
                    if k not in seen:
                        seen.add(k)
                        out_h.append(h)
                return tuple(out_h)

            return RepoContext(
                repository=repository,
                scope=ScopeSpec(
                    committers=_dedup(committers),
                    maintainers=_dedup(maintainers),
                    contributors=_dedup(contributors),
                    related_contributors=_dedup(related),
                ),
                profiles=profiles,
                known_modules=known_modules,
                module_aliases=aliases,
                module_paths=mod_paths,
                data_sources=(f"sqlite_store:{self._path.name}",),
                policy_defaults=policy_defaults,
                candidate_committers=cands,
                sig_roster=sig_roster_obj,
                roster_commit_sha=(
                    sig_roster_obj.roster_commit_sha
                    if sig_roster_obj is not None
                    else (
                        coverage.get("roster_commit_sha").strip()
                        if isinstance(coverage.get("roster_commit_sha"), str) and coverage.get("roster_commit_sha").strip()
                        else None
                    )
                ),
                matched_sigs=(
                    sig_roster_obj.matched_sigs
                    if sig_roster_obj is not None
                    else tuple(
                        s.strip()
                        for s in (coverage.get("matched_sigs") or [])
                        if isinstance(s, str) and s.strip()
                    )
                ),
                strict_case_gitcode_id=strict_case,
                synced_at=synced_at,
                synced_at_present=synced_at_present,
                synced_at_invalid_type=synced_at_invalid_type,
                scope_authoritative=scope_auth_flag,
                coverage_present=coverage_present,
                coverage=coverage,
                snapshot_sha256=file_sha,
            )
        except TriageError:
            raise
        except (sqlite3.Error, ValueError) as exc:
            raise TriageError(
                f"查询 SQLite 画像库失败：{exc}",
                code="store_error",
                retryable=False,
            ) from exc
        finally:
            conn.close()


def _adapter_for_path(store_path: str) -> ProfileStoreAdapter:
    suffix = Path(store_path).suffix.lower()
    if suffix in (".db", ".sqlite", ".sqlite3"):
        return SqliteProfileAdapter(store_path)
    if suffix == ".json":
        return JsonFileProfileAdapter(store_path)
    raise TriageError(
        f"不支持的画像库文件后缀：{suffix or '(空)'}，仅支持 .json / .sqlite / .db。",
        code="input_error",
    )


def _compute_context_sha(
    *,
    repository: str,
    scope: ScopeSpec,
    scope_authoritative: bool,
    strict_case_gitcode_id: bool,
    roster_commit_sha: str | None,
    matched_sigs: tuple[str, ...],
    sig_roster: SigRosterSpec | None,
    candidate_committers: tuple[CandidateCommitter, ...],
    profiles: dict[str, MaintainerProfile],
    known_modules: tuple[str, ...],
    module_aliases: dict[str, tuple[str, ...]],
    module_paths: dict[str, tuple[str, ...]],
    synced_at: str | None,
    synced_at_present: bool,
    synced_at_invalid_type: bool,
    coverage_present: bool,
    coverage: dict[str, Any],
    base_sha: str,
) -> str:
    """P2-01 & v0.6.0: Hash ALL effective context data, including sig_roster, roster_commit_sha, and candidate_committers."""
    payload = {
        "repository": repository,
        "base_sha": base_sha,
        "synced_at": synced_at,
        "synced_at_present": synced_at_present,
        "synced_at_invalid_type": synced_at_invalid_type,
        "scope_authoritative": scope_authoritative,
        "strict_case_gitcode_id": strict_case_gitcode_id,
        "roster_commit_sha": roster_commit_sha,
        "matched_sigs": list(matched_sigs),
        "sig_roster": sig_roster.to_canonical_dict() if sig_roster is not None else None,
        "candidate_committers": [c.to_canonical_dict() for c in candidate_committers],
        "coverage_present": coverage_present,
        "coverage": coverage,
        "scope": scope.to_canonical_dict(),
        "known_modules": list(known_modules),
        "module_aliases": {k: list(v) for k, v in sorted(module_aliases.items())},
        "module_paths": {k: list(v) for k, v in sorted(module_paths.items())},
        "profiles": {k: prof.to_canonical_dict() for k, prof in sorted(profiles.items())},
    }
    return hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


def resolve_repo_context(
    *,
    repository: str,
    platform: str = "atomgit",
    store_path: str | None = None,
    require_repository_match: bool = False,
    inline_scope: dict[str, Any] | None = None,
    inline_profiles: list[dict[str, Any]] | None = None,
    owners_text: str | None = None,
    sig_roster: dict[str, Any] | None = None,
    candidate_committers: list[dict[str, Any]] | None = None,
    strict_case_gitcode_id: bool | None = None,
    known_modules: list[str] | None = None,
    module_aliases: dict[str, list[str]] | None = None,
    module_paths: dict[str, list[str]] | None = None,
) -> RepoContext:
    """Resolve authoritative Scope, cross-repo SIG roster, probationary candidate_committers, and profiles."""
    if owners_text is not None and not isinstance(owners_text, str):
        raise TriageError("owners_text must be a string or null.", code="input_error")
    if strict_case_gitcode_id is not None and not isinstance(strict_case_gitcode_id, bool):
        raise TriageError("strict_case_gitcode_id must be a boolean or null.", code="input_error")

    parsed_caller_roster = SigRosterSpec.from_dict(sig_roster) if sig_roster is not None else None

    scope = ScopeSpec()
    scope_authoritative = False
    base_profiles_list: list[MaintainerProfile] = []
    base_sig_roster: SigRosterSpec | None = None
    eff_candidates: list[CandidateCommitter] = []
    base_strict_case = False
    roster_commit_sha: str | None = None
    matched_sigs: tuple[str, ...] = ()
    modules: list[str] = []
    aliases: dict[str, list[str]] = {}
    paths: dict[str, list[str]] = {}
    sources: list[str] = []
    policy_defaults: dict[str, Any] = {}
    synced_at: str | None = None
    synced_at_present = False
    synced_at_invalid_type = False
    coverage_present = False
    coverage: dict[str, Any] = {}
    base_sha = ""

    if store_path:
        base = _adapter_for_path(store_path).load_repository(repository, require_repository_match=require_repository_match)
        scope = base.scope
        scope_authoritative = base.scope_authoritative
        base_profiles_list = list(base.profiles.values())
        base_sig_roster = base.sig_roster
        eff_candidates = list(base.candidate_committers)
        base_strict_case = base.strict_case_gitcode_id
        roster_commit_sha = base.roster_commit_sha
        matched_sigs = base.matched_sigs
        modules.extend(base.known_modules)
        for mod, vals in base.module_aliases.items():
            aliases.setdefault(mod, []).extend(vals)
        for mod, vals in base.module_paths.items():
            paths.setdefault(mod, []).extend(vals)
        sources.extend(base.data_sources)
        policy_defaults.update(base.policy_defaults)
        synced_at = base.synced_at
        synced_at_present = base.synced_at_present
        synced_at_invalid_type = base.synced_at_invalid_type
        coverage_present = base.coverage_present
        coverage = dict(base.coverage)
        base_sha = base.snapshot_sha256

    if strict_case_gitcode_id is not None:
        effective_strict_case = strict_case_gitcode_id
    elif parsed_caller_roster is not None:
        effective_strict_case = parsed_caller_roster.strict_case_gitcode_id
    else:
        effective_strict_case = base_strict_case

    profiles: dict[str, MaintainerProfile] = {
        handle_key(p.handle, strict_case=effective_strict_case): p for p in base_profiles_list
    }
    if base_profiles_list and effective_strict_case != base_strict_case:
        scope = ScopeSpec(
            committers=scope.committers,
            maintainers=scope.maintainers,
            contributors=scope.contributors,
            related_contributors=scope.related_contributors,
        )

    def _merge_inline_profile(existing: MaintainerProfile, incoming: MaintainerProfile, raw_item: dict[str, Any]) -> MaintainerProfile:
        return replace(
            existing,
            handle=incoming.handle if "handle" in raw_item else existing.handle,
            display_name=incoming.display_name if "display_name" in raw_item else existing.display_name,
            role=incoming.role if "role" in raw_item else existing.role,
            roles=incoming.roles if ("roles" in raw_item or "role" in raw_item) else existing.roles,
            scope_sources=incoming.scope_sources if "scope_sources" in raw_item else existing.scope_sources,
            modules=incoming.modules if "modules" in raw_item else existing.modules,
            owned_paths=incoming.owned_paths if "owned_paths" in raw_item else existing.owned_paths,
            recent_touched_paths=(
                incoming.recent_touched_paths if "recent_touched_paths" in raw_item else existing.recent_touched_paths
            ),
            open_issues_assigned=(
                incoming.open_issues_assigned if "open_issues_assigned" in raw_item else existing.open_issues_assigned
            ),
            open_prs_reviewing=(
                incoming.open_prs_reviewing if "open_prs_reviewing" in raw_item else existing.open_prs_reviewing
            ),
            open_prs_engaged=(
                incoming.open_prs_engaged if "open_prs_engaged" in raw_item else existing.open_prs_engaged
            ),
            recent_2d_handled=(
                incoming.recent_2d_handled if "recent_2d_handled" in raw_item else existing.recent_2d_handled
            ),
            recent_7d_handled=(
                incoming.recent_7d_handled if "recent_7d_handled" in raw_item else existing.recent_7d_handled
            ),
            recent_30d_handled=(
                incoming.recent_30d_handled if "recent_30d_handled" in raw_item else existing.recent_30d_handled
            ),
            median_response_hours=(
                incoming.median_response_hours if "median_response_hours" in raw_item else existing.median_response_hours
            ),
            availability=incoming.availability if "availability" in raw_item else existing.availability,
            max_active_wip=incoming.max_active_wip if "max_active_wip" in raw_item else existing.max_active_wip,
            tags=incoming.tags if "tags" in raw_item else existing.tags,
            module_experience=(
                incoming.module_experience if "module_experience" in raw_item else existing.module_experience
            ),
            profile_missing=False,
        )

    def _apply_static_ownership(
        owned_by_h: dict[str, tuple[str, ...]],
        mods_by_h: dict[str, tuple[str, ...]],
        mod_paths_map: dict[str, tuple[str, ...]],
        known_mods_tup: tuple[str, ...],
        formal_handles: tuple[str, ...],
    ) -> None:
        modules.extend(known_mods_tup)
        for mod, vals in mod_paths_map.items():
            paths[mod] = list(vals)
        for hk, existing in list(profiles.items()):
            new_paths = owned_by_h.get(hk, ())
            new_static_mods = mods_by_h.get(hk, ())
            exp_backed_mods = tuple(
                mod for mod, exp in existing.module_experience.items() if exp.handled_count >= 2
            )
            profiles[hk] = replace(
                existing,
                owned_paths=new_paths,
                modules=tuple(dict.fromkeys((*new_static_mods, *exp_backed_mods))),
            )
        for hk, p_list in owned_by_h.items():
            if hk not in profiles:
                m_list = mods_by_h.get(hk, ())
                canonical = next(
                    (h for h in formal_handles if handle_key(h, strict_case=effective_strict_case) == hk),
                    hk,
                )
                profiles[hk] = MaintainerProfile(
                    handle=canonical,
                    display_name=canonical,
                    role="committer",
                    roles=("committer",),
                    owned_paths=p_list,
                    modules=m_list,
                    profile_missing=True,
                )

    # 1. Merge dynamic/inline profile overrides FIRST (field-by-field for existing profiles),
    # BEFORE applying authoritative `sig_roster` / `owners_text` static directory ownership (R4-P1-B & v0.5.1 P1-2).
    if (
        inline_scope is not None
        or inline_profiles is not None
        or known_modules is not None
        or module_aliases is not None
        or module_paths is not None
    ):
        parsed_inline_scope = ScopeSpec.from_dict(inline_scope, strict_case=effective_strict_case)
        inline = InlineProfileAdapter(
            scope=parsed_inline_scope,
            profiles=inline_profiles,
            known_modules=known_modules,
            module_aliases=module_aliases,
            module_paths=module_paths,
            strict_case=effective_strict_case,
        ).load_repository(repository)
        raw_by_handle: dict[str, dict[str, Any]] = {}
        for raw_entry in inline_profiles or []:
            if isinstance(raw_entry, dict) and isinstance(raw_entry.get("handle"), str):
                h_norm = normalize_handle(raw_entry["handle"], "profile.handle")
                if h_norm:
                    raw_by_handle[handle_key(h_norm, strict_case=effective_strict_case)] = raw_entry
        for hk, inc_prof in inline.profiles.items():
            if hk in profiles and hk in raw_by_handle:
                profiles[hk] = _merge_inline_profile(profiles[hk], inc_prof, raw_by_handle[hk])
            else:
                profiles[hk] = inc_prof
        modules.extend(inline.known_modules)
        for mod, vals in inline.module_aliases.items():
            aliases.setdefault(mod, []).extend(vals)
        for mod, vals in inline.module_paths.items():
            paths.setdefault(mod, []).extend(vals)
        sources.extend(inline.data_sources)

    active_sig_roster = parsed_caller_roster if parsed_caller_roster is not None else base_sig_roster
    has_owners_text = isinstance(owners_text, str) and bool(owners_text.strip())

    # 2A. Cross-repo `sig_roster` supplied by caller without `owners_text`
    if parsed_caller_roster is not None and not has_owners_text:
        scope = ScopeSpec(
            committers=parsed_caller_roster.committers,
            maintainers=parsed_caller_roster.maintainers,
            contributors=parsed_caller_roster.contributors,
            related_contributors=scope.related_contributors,
        )
        scope_authoritative = True
        eff_candidates = list(parsed_caller_roster.candidate_committers)
        roster_commit_sha = parsed_caller_roster.roster_commit_sha
        matched_sigs = parsed_caller_roster.matched_sigs
        sr_owned, sr_mods, sr_mpaths, sr_kmods = _derive_ownership_from_path_owners(
            parsed_caller_roster.path_owners,
            strict_case=effective_strict_case,
        )
        _apply_static_ownership(
            sr_owned,
            sr_mods,
            sr_mpaths,
            sr_kmods,
            (*parsed_caller_roster.committers, *parsed_caller_roster.maintainers),
        )
        sources.append(f"sig_roster:{parsed_caller_roster.source_repo}@{parsed_caller_roster.roster_commit_sha[:12]}")

    # 2B. Authoritative `owners_text` (either standalone, replacing store, or local `OWNERS` merged over `sig_roster`)
    if has_owners_text:
        assert owners_text is not None
        parsed = parse_owners_yaml_rich(
            owners_text,
            repository,
            platform=platform,
            strict_case=effective_strict_case,
        )
        scope_authoritative = True
        if parsed.is_sig_info or active_sig_roster is None:
            if parsed.is_sig_info:
                active_sig_roster = None
                roster_commit_sha = None
                matched_sigs = ()
                coverage.pop("roster_commit_sha", None)
                coverage.pop("matched_sigs", None)
                # P1-04: A complete `repositories`-based sig-info.yaml replaces ALL cached formal roles
                # (including cached `maintainers` when the new sig-info.yaml has no top-level `maintainers:` key).
                scope = ScopeSpec(
                    committers=parsed.scope.committers,
                    maintainers=parsed.scope.maintainers,
                    contributors=parsed.scope.contributors,
                    related_contributors=scope.related_contributors,
                )
            else:
                scope = scope.replace_formal_from(parsed.scope, parsed.declared_roles)
            if parsed.is_sig_info or "candidate_committers" in parsed.declared_roles:
                eff_candidates = list(parsed.candidate_committers)
            _apply_static_ownership(
                parsed.owned_paths_by_handle,
                parsed.modules_by_handle,
                parsed.module_paths,
                parsed.known_modules,
                (*parsed.scope.committers, *parsed.scope.maintainers),
            )
        else:
            # `merge.ts:536-547`: Local in-repo `OWNERS` takes precedence for declared root/paths;
            # cross-repo `active_sig_roster` fills undeclared roles and un-overridden directory pathOwners!
            roster_commit_sha = active_sig_roster.roster_commit_sha
            matched_sigs = active_sig_roster.matched_sigs
            eff_maintainers = (
                parsed.scope.maintainers
                if "maintainers" in parsed.declared_roles
                else active_sig_roster.maintainers
            )
            eff_contributors = (
                parsed.scope.contributors
                if "contributors" in parsed.declared_roles
                else active_sig_roster.contributors
            )
            merged_path_owners: dict[str, tuple[str, ...]] = dict(active_sig_roster.path_owners)
            if "committers" in parsed.declared_roles:
                if parsed.path_owners:
                    for pk, pv in parsed.path_owners.items():
                        merged_path_owners[pk] = pv
                else:
                    # Explicitly empty `committers: []` in local root OWNERS clears root `""` owners.
                    merged_path_owners[""] = ()

            base_comms: list[str] = list(
                parsed.scope.committers
                if "committers" in parsed.declared_roles
                else active_sig_roster.committers
            )
            seen_comm_k = {handle_key(h, strict_case=effective_strict_case) for h in base_comms}
            for pk, owners_list in merged_path_owners.items():
                if pk == "":
                    continue
                for h in owners_list:
                    hk = handle_key(h, strict_case=effective_strict_case)
                    if hk not in seen_comm_k:
                        seen_comm_k.add(hk)
                        base_comms.append(h)

            scope = ScopeSpec(
                committers=tuple(base_comms),
                maintainers=eff_maintainers,
                contributors=eff_contributors,
                related_contributors=scope.related_contributors,
            )

            if "candidate_committers" in parsed.declared_roles:
                # P2-02: An explicitly empty `candidate_committers: []` clears active_sig_roster candidates;
                # non-empty local candidate entries override matching accounts in active_sig_roster.
                if not parsed.candidate_committers:
                    eff_candidates = []
                else:
                    merged_cands: list[CandidateCommitter] = list(parsed.candidate_committers)
                    seen_cand_k = {handle_key(c.gitcode_id, strict_case=effective_strict_case) for c in merged_cands}
                    for c in active_sig_roster.candidate_committers:
                        ck = handle_key(c.gitcode_id, strict_case=effective_strict_case)
                        if ck not in seen_cand_k:
                            merged_cands.append(c)
                    eff_candidates = merged_cands
            else:
                eff_candidates = list(active_sig_roster.candidate_committers)

            m_owned, m_mods, m_mpaths, m_kmods = _derive_ownership_from_path_owners(
                merged_path_owners,
                strict_case=effective_strict_case,
            )
            _apply_static_ownership(
                m_owned,
                m_mods,
                m_mpaths,
                m_kmods,
                (*scope.committers, *scope.maintainers),
            )
            if parsed_caller_roster is not None:
                sources.append(f"sig_roster:{active_sig_roster.source_repo}@{active_sig_roster.roster_commit_sha[:12]}")
        sources.append("owners_sig_yaml")

    # 3. Explicit `inline_scope` role list overrides
    if inline_scope is not None:
        parsed_inline_scope = ScopeSpec.from_dict(inline_scope, strict_case=effective_strict_case)
        scope_authoritative = True
        scope = ScopeSpec(
            committers=parsed_inline_scope.committers if "committers" in inline_scope else scope.committers,
            maintainers=parsed_inline_scope.maintainers if "maintainers" in inline_scope else scope.maintainers,
            contributors=parsed_inline_scope.contributors if "contributors" in inline_scope else scope.contributors,
            related_contributors=(
                parsed_inline_scope.related_contributors
                if "related_contributors" in inline_scope
                else scope.related_contributors
            ),
        )

    # 4. Explicit inline `candidate_committers` override
    if candidate_committers is not None:
        eff_candidates = list(
            parse_candidate_committers_list(
                candidate_committers,
                name="candidate_committers",
                default_source="repo_policy",
                strict_case=effective_strict_case,
            )
        )
        if "inline_payload" not in sources:
            sources.append("inline_payload")

    # 5. Formal governance automatically supersedes probationary `candidate_committers` (`merge.ts:578-582`)
    formal_keys = {
        handle_key(h, strict_case=effective_strict_case)
        for h in (*scope.committers, *scope.maintainers)
    }
    filtered_candidates = tuple(
        c for c in eff_candidates if handle_key(c.gitcode_id, strict_case=effective_strict_case) not in formal_keys
    )

    for profile in profiles.values():
        modules.extend(profile.modules)
        modules.extend(profile.module_experience.keys())

    dedup_modules = tuple(dict.fromkeys(m for m in modules if m))
    dedup_aliases = {k: tuple(dict.fromkeys(v)) for k, v in aliases.items()}
    dedup_paths = {k: tuple(dict.fromkeys(v)) for k, v in paths.items()}
    snap_sha = _compute_context_sha(
        repository=repository,
        scope=scope,
        scope_authoritative=scope_authoritative,
        strict_case_gitcode_id=effective_strict_case,
        roster_commit_sha=roster_commit_sha,
        matched_sigs=matched_sigs,
        sig_roster=active_sig_roster,
        candidate_committers=filtered_candidates,
        profiles=profiles,
        known_modules=dedup_modules,
        module_aliases=dedup_aliases,
        module_paths=dedup_paths,
        synced_at=synced_at,
        synced_at_present=synced_at_present,
        synced_at_invalid_type=synced_at_invalid_type,
        coverage_present=coverage_present,
        coverage=coverage,
        base_sha=base_sha,
    )

    return RepoContext(
        repository=repository,
        scope=scope,
        profiles=profiles,
        known_modules=dedup_modules,
        module_aliases=dedup_aliases,
        module_paths=dedup_paths,
        data_sources=tuple(dict.fromkeys(sources)) or ("empty",),
        policy_defaults=policy_defaults,
        candidate_committers=filtered_candidates,
        sig_roster=active_sig_roster,
        roster_commit_sha=roster_commit_sha,
        matched_sigs=matched_sigs,
        strict_case_gitcode_id=effective_strict_case,
        synced_at=synced_at,
        synced_at_present=synced_at_present,
        synced_at_invalid_type=synced_at_invalid_type,
        scope_authoritative=scope_authoritative,
        coverage_present=coverage_present,
        coverage=coverage,
        snapshot_sha256=snap_sha,
    )
