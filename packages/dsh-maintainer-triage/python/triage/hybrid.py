"""Hybrid triage orchestrator (Plan A v0.6.1): verbatim-span module hints + deterministic core + co_reviewers + slot advisory."""

from __future__ import annotations

import json
import math
from typing import Any, Callable, Dict

from .adapter import resolve_repo_context
from .errors import TriageError
from .models import TriagePolicy, VALID_LLM_MODES, WorkItem
from .prompts import MODULE_INFER_SYSTEM_PROMPT, SUMMARY_SYSTEM_PROMPT
from .scope import build_candidate_pool
from .scoring import (
    ModuleResolution,
    parse_synced_at,
    resolve_deterministic_modules,
    resolve_keyword_fallback_modules,
    score_candidates,
    utf16_code_unit_offset,
)

PLUGIN_ID = "dsh-community-maintainer-triage"
PLUGIN_VERSION = "0.6.1"
MAX_OUTPUT_UTF8_BYTES = 1_390_000

ModelCallback = Callable[[str, str, Dict[str, Any]], Dict[str, Any]]

VALID_PRIMARY_ACTIONS = (
    "assign_top_candidate",
    "verify_capacity_before_assign",
    "co_review_with_backup",
    "escalate_human_coordinator",
)
VALID_CANDIDATE_ANGLES = (
    "module_match",
    "verified_headroom",
    "duty_balance",
    "capacity_needs_check",
    "backup_cultivation",
    "sig_escalation",
    "moderate_load_caution",
)
ALLOWED_STAGE3_KEYS = frozenset({"primary_action", "focus_handle", "secondary_handle", "candidate_angles"})


def _safe_diag_token(value: Any, max_chars: int = 48) -> str:
    """R3-P2-A: Bound untrusted diagnostic tokens so oversized LLM strings never bloat trace output."""
    text = "".join(ch if ch.isprintable() else " " for ch in str(value)).strip()
    if len(text) <= max_chars:
        return text
    return text[: max_chars - 3] + "..."


def _quote_field_match(
    quote: str,
    raw_title: str,
    raw_body: str,
) -> tuple[str, tuple[int, int], tuple[int, int], str] | None:
    """P1-04 & R3-P2-D: Match case-sensitive verbatim substring against the ORIGINAL unstripped field
    and return `(field_name, codepoint_span, utf16_span, verbatim_substring)`."""
    needle = quote.strip()
    if len(needle) < 2:
        return None
    idx_title = raw_title.find(needle)
    if idx_title >= 0:
        end_cp = idx_title + len(needle)
        u16_span = (utf16_code_unit_offset(raw_title, idx_title), utf16_code_unit_offset(raw_title, end_cp))
        return "title", (idx_title, end_cp), u16_span, needle
    idx_body = raw_body.find(needle)
    if idx_body >= 0:
        end_cp = idx_body + len(needle)
        u16_span = (utf16_code_unit_offset(raw_body, idx_body), utf16_code_unit_offset(raw_body, end_cp))
        return "body", (idx_body, end_cp), u16_span, needle
    return None


def _merge_llm_modules(
    raw_reply: Any,
    *,
    work_item: WorkItem,
    known_modules: tuple[str, ...],
    module_aliases: dict[str, tuple[str, ...]],
    base: ModuleResolution,
) -> tuple[ModuleResolution, list[str], bool]:
    """Validate LLM-inferred modules strictly against known_modules, exact verbatim quotes, and finite confidence."""
    warnings: list[str] = []
    if not isinstance(raw_reply, dict) or not isinstance(raw_reply.get("inferred_modules"), list):
        return base, ["llm_infer_invalid_schema"], False

    known_set = set(known_modules)
    alias_map: dict[str, str] = {m: m for m in known_set}
    for mod, aliases in module_aliases.items():
        if mod in known_set:
            for alias in aliases:
                alias_map[alias] = mod

    target_modules = dict(base.target_modules)
    sources = dict(base.sources)
    quotes = dict(base.evidence_quotes)
    fields = dict(base.evidence_fields)
    spans = dict(base.evidence_spans or {})
    spans_u16 = dict(base.evidence_spans_utf16 or {})
    raw_title = work_item.raw_title if work_item.raw_title != "" else work_item.title
    raw_body = work_item.raw_body if work_item.raw_body != "" else work_item.body

    accepted = 0
    for item in raw_reply["inferred_modules"][:5]:
        if not isinstance(item, dict):
            continue
        raw_mod = item.get("module")
        raw_quote = item.get("evidence_quote")
        raw_conf = item.get("confidence", 0.75)
        if not isinstance(raw_mod, str) or not isinstance(raw_quote, str):
            warnings.append("llm_infer_item_missing_fields")
            continue
        canonical = alias_map.get(raw_mod.strip().lower())
        if not canonical or canonical not in known_set:
            warnings.append(f"llm_infer_unknown_module:{_safe_diag_token(raw_mod)}")
            continue
        matched = _quote_field_match(raw_quote, raw_title, raw_body)
        if not matched:
            warnings.append(f"llm_infer_ungrounded_quote:{canonical}")
            continue
        matched_field, matched_span, matched_span_u16, verbatim = matched
        if isinstance(raw_conf, bool) or not isinstance(raw_conf, (int, float)) or not math.isfinite(float(raw_conf)):
            warnings.append(f"llm_infer_invalid_confidence:{canonical}")
            continue
        conf = round(max(0.4, min(0.95, float(raw_conf))), 2)
        if conf > target_modules.get(canonical, 0.0):
            target_modules[canonical] = conf
            sources[canonical] = "llm_inferred"
            quotes[canonical] = verbatim
            fields[canonical] = matched_field
            spans[canonical] = matched_span
            spans_u16[canonical] = matched_span_u16
            accepted += 1

    if accepted == 0 and raw_reply["inferred_modules"]:
        warnings.append("llm_infer_no_valid_grounded_module")

    return (
        ModuleResolution(
            target_modules=target_modules,
            sources=sources,
            evidence_quotes=quotes,
            evidence_fields=fields,
            evidence_spans=spans,
            evidence_spans_utf16=spans_u16,
            has_strong_deterministic_signal=base.has_strong_deterministic_signal,
        ),
        warnings,
        accepted > 0,
    )


def _render_candidate_angle(angle: str, item: dict[str, Any]) -> str | None:
    """Verify `angle` is factually true for `item` and return deterministic Chinese clause, else None."""
    ws = item["workload_snapshot"]
    sb = item["score_breakdown"]
    flags = item["flags"]
    wip_txt = (
        f"{ws['active_wip_weighted']}/{ws['max_active_wip']}"
        if ws["active_wip_weighted"] is not None
        else "未知"
    )
    r2_txt = str(ws["recent_2d_handled"]) if ws["recent_2d_handled"] is not None else "缺省"
    r7_txt = str(ws["recent_7d_handled"]) if ws["recent_7d_handled"] is not None else "缺省"

    if angle == "module_match":
        if bool(item["matched_modules"]) or item["matched_paths_count"] > 0:
            return f"模块/路径职责匹配（相关分 {sb['module_fit']}）"
        return None
    if angle == "verified_headroom":
        if item["capacity_verified"] and item["burnout_risk"] == "low":
            return f"容量已核实充裕（在途加权 {wip_txt}）"
        return None
    if angle == "duty_balance":
        if "duty_balance_boost" in flags or (item["capacity_verified"] and sb["duty_balance"] >= 75.0):
            return f"近期派单较少适合均衡履职（近 7 日 {r7_txt} 单）"
        return None
    if angle == "capacity_needs_check":
        if not item["capacity_verified"]:
            return "负荷覆盖待核实，指派前需确认实时排期"
        return None
    if angle == "backup_cultivation":
        if "mentor_co_review_paired" in flags:
            return "担任候补观察期导师，适合同单带教陪审"
        if item["role"] == "historical_related":
            return "可作为社区活跃贡献者辅助分诊参考"
        return None
    if angle == "sig_escalation":
        if "sig_escalation_backup" in flags or item["role"] == "maintainer":
            return "可按 SIG Maintainer 层级协调承接"
        return None
    if angle == "moderate_load_caution":
        if item["burnout_risk"] == "medium":
            return f"当前负荷偏忙（近 2 日 {r2_txt} 单），建议控制新增指派"
        return None
    return None


def _render_structured_llm_advisory(
    raw_reply: Any,
    *,
    recommendation_status: str,
    recommended_list: list[dict[str, Any]],
    co_reviewers: list[dict[str, Any]],
    avoided_overloaded: list[dict[str, Any]],
    data_freshness: dict[str, Any],
) -> tuple[str | None, dict[str, str], dict[str, Any] | None, str | None]:
    """P1-04 Option A: Accept ONLY closed template/angle codes + verified handles; render 100% deterministically."""
    if not isinstance(raw_reply, dict):
        return None, {}, None, "llm_summary_non_object"
    if any(key not in ALLOWED_STAGE3_KEYS for key in raw_reply):
        return None, {}, None, "llm_summary_unexpected_fields"

    action = raw_reply.get("primary_action")
    if not isinstance(action, str) or action not in VALID_PRIMARY_ACTIONS:
        return None, {}, None, "llm_summary_invalid_action"

    rec_by_handle = {item["handle"]: item for item in recommended_list}
    co_by_handle = {item["handle"]: item for item in co_reviewers}

    raw_focus = raw_reply.get("focus_handle")
    focus_handle: str | None = None
    if raw_focus is not None:
        if not isinstance(raw_focus, str) or raw_focus.strip().lstrip("@") not in rec_by_handle:
            return None, {}, None, f"llm_summary_invalid_focus_handle:{_safe_diag_token(raw_focus)}"
        focus_handle = raw_focus.strip().lstrip("@")

    raw_secondary = raw_reply.get("secondary_handle")
    secondary_handle: str | None = None
    if raw_secondary is not None:
        if not isinstance(raw_secondary, str):
            return None, {}, None, f"llm_summary_invalid_secondary_handle:{_safe_diag_token(raw_secondary)}"
        clean_sec = raw_secondary.strip().lstrip("@")
        if clean_sec not in rec_by_handle and clean_sec not in co_by_handle:
            return None, {}, None, f"llm_summary_invalid_secondary_handle:{_safe_diag_token(raw_secondary)}"
        secondary_handle = clean_sec

    avoid_clause = ""
    if avoided_overloaded:
        avoid_names = ", @".join(a["handle"] for a in avoided_overloaded[:3])
        avoid_clause = f"，同时继续对过载维护者 @{avoid_names} 保持避让"

    if action == "assign_top_candidate":
        if recommendation_status != "recommended" or not recommended_list:
            return None, {}, None, "llm_summary_status_mismatch"
        top_item = recommended_list[0]
        if focus_handle != top_item["handle"]:
            return None, {}, None, "llm_summary_focus_not_top_candidate"
        if top_item["priority_tier"] not in ("A", "B") or not top_item["capacity_verified"]:
            return None, {}, None, "llm_summary_unverified_capacity_for_direct_assign"
        ws = top_item["workload_snapshot"]
        wip_txt = f"{ws['active_wip_weighted']}/{ws['max_active_wip']}"
        r2_txt = str(ws["recent_2d_handled"])
        co_clause = ""
        if co_reviewers:
            c0 = co_reviewers[0]
            co_clause = f"，并同步配对候补观察期 Committer @{c0['handle']}（导师 @{c0['mentor']}，非放行计票）同单陪审"
        advisory_note = (
            f"协作建议：优先指派 #{top_item['rank']} [{top_item['priority_tier']} 档] @{top_item['handle']}"
            f"（{top_item['role_label']}，综合分 {top_item['total_score']}，已核实在途加权 {wip_txt}、近 2 日处理 {r2_txt} 单）承接"
            f"{co_clause}{avoid_clause}。"
        )
    elif action == "verify_capacity_before_assign":
        if recommendation_status != "recommended" or focus_handle is None:
            return None, {}, None, "llm_summary_status_mismatch"
        focus_item = rec_by_handle[focus_handle]
        if focus_item["priority_tier"] not in ("A", "B"):
            return None, {}, None, "llm_summary_tier_c_cannot_assign"
        if (
            focus_item["capacity_verified"]
            and not data_freshness.get("is_stale")
            and not data_freshness.get("is_incomplete")
            and not data_freshness.get("time_unverified")
        ):
            return None, {}, None, "llm_summary_capacity_already_verified"
        has_direct_match = bool(focus_item["matched_modules"]) or focus_item["matched_paths_count"] > 0
        match_clause = "模块/路径职责匹配，但" if has_direct_match else "已纳入候选池（未命中特定模块或路径信号），且"
        advisory_note = (
            f"协作建议：候选 #{focus_item['rank']} [{focus_item['priority_tier']} 档] @{focus_item['handle']}"
            f"（{focus_item['role_label']}，综合分 {focus_item['total_score']}）{match_clause}当前负荷覆盖待核实，"
            f"建议先确认其实时排期后再指派{avoid_clause}。"
        )
    elif action == "co_review_with_backup":
        if recommendation_status != "recommended" or focus_handle is None or secondary_handle is None:
            return None, {}, None, "llm_summary_co_review_missing_handles"
        if focus_handle == secondary_handle:
            return None, {}, None, "llm_summary_co_review_duplicate_handle"
        primary_item = rec_by_handle[focus_handle]
        if primary_item["priority_tier"] not in ("A", "B"):
            return None, {}, None, "llm_summary_co_review_invalid_tier"
        p_cap = "" if primary_item["capacity_verified"] else "，容量待核"
        if secondary_handle in co_by_handle:
            primary_roles = primary_item.get("roles") or [primary_item.get("role")]
            if "committer" not in primary_roles and "maintainer" not in primary_roles:
                return None, {}, None, "llm_summary_co_review_non_formal_primary"
            co_item = co_by_handle[secondary_handle]
            advisory_note = (
                f"协作建议：由 #{primary_item['rank']} [{primary_item['priority_tier']} 档] @{primary_item['handle']}"
                f"（{primary_item['role_label']}{p_cap}）主责把关，并配对候补观察期 Committer "
                f"@{co_item['handle']}（非独立放行计票，导师 @{co_item['mentor']}）同单陪审{avoid_clause}。"
            )
        else:
            backup_item = rec_by_handle[secondary_handle]
            if backup_item["priority_tier"] not in ("A", "B"):
                return None, {}, None, "llm_summary_co_review_invalid_tier"
            if primary_item["rank"] >= backup_item["rank"]:
                return None, {}, None, "llm_summary_co_review_inverted_rank"
            b_cap = "" if backup_item["capacity_verified"] else "，容量待核"
            advisory_note = (
                f"协作建议：由 #{primary_item['rank']} [{primary_item['priority_tier']} 档] @{primary_item['handle']}"
                f"（{primary_item['role_label']}{p_cap}）主责跟进，并由 #{backup_item['rank']} [{backup_item['priority_tier']} 档] "
                f"@{backup_item['handle']}（{backup_item['role_label']}{b_cap}）协同评审{avoid_clause}。"
            )
    else:  # escalate_human_coordinator
        can_escalate = (
            recommendation_status != "recommended"
            or bool(avoided_overloaded)
            or (recommended_list and not recommended_list[0]["capacity_verified"])
            or (recommended_list and recommended_list[0]["burnout_risk"] in ("medium", "unknown"))
        )
        if not can_escalate:
            return None, {}, None, "llm_summary_unwarranted_escalation"
        advisory_note = (
            f"协作建议：当前处于需人工协调场景（推荐状态：{recommendation_status}），"
            f"请结合过载避让与容量核实结果由 SIG 负责人协调分派{avoid_clause}。"
        )

    notes: dict[str, str] = {}
    validated_angles: dict[str, list[str]] = {}
    raw_angles = raw_reply.get("candidate_angles")
    if raw_angles is not None:
        if not isinstance(raw_angles, dict):
            return None, {}, None, "llm_summary_invalid_angles"
        for raw_h, angle_list in raw_angles.items():
            if not isinstance(raw_h, str):
                return None, {}, None, "llm_summary_invalid_angle_handle"
            clean_h = raw_h.strip().lstrip("@")
            if clean_h not in rec_by_handle:
                return None, {}, None, f"llm_summary_unknown_handle:{_safe_diag_token(raw_h)}"
            if not isinstance(angle_list, list) or not (1 <= len(angle_list) <= 3):
                return None, {}, None, f"llm_summary_invalid_angle_list:{clean_h}"
            item = rec_by_handle[clean_h]
            if item["priority_tier"] == "C":
                return None, {}, None, f"llm_summary_tier_c_angle_rejected:{clean_h}"
            clauses: list[str] = []
            dedup_codes: list[str] = []
            for code in angle_list:
                if not isinstance(code, str) or code not in VALID_CANDIDATE_ANGLES:
                    return None, {}, None, f"llm_summary_unknown_angle:{_safe_diag_token(code)}"
                if code in dedup_codes:
                    continue
                clause = _render_candidate_angle(code, item)
                if clause is None:
                    return None, {}, None, f"llm_summary_contradictory_angle:{clean_h}:{code}"
                dedup_codes.append(code)
                clauses.append(clause)
            notes[clean_h] = "；".join(clauses) + "。"
            validated_angles[clean_h] = dedup_codes

    slot_record = {
        "primary_action": action,
        "focus_handle": focus_handle,
        "secondary_handle": secondary_handle,
        "candidate_angles": validated_angles,
    }
    return advisory_note, notes, slot_record, None


def _enforce_output_byte_budget(
    result_obj: dict[str, Any],
    max_bytes: int = MAX_OUTPUT_UTF8_BYTES,
    *,
    work_item: WorkItem | None = None,
) -> dict[str, Any]:
    """R4-P2-A & R4-P2-D: Hard-enforce `<= max_bytes` UTF-8 JSON output across ALL output fields
    while strictly preserving `raw_field[span] == evidence_quote` on both codepoint and UTF-16 spans."""
    def _size(obj: dict[str, Any]) -> int:
        return len(json.dumps(obj, ensure_ascii=False).encode("utf-8"))

    trace = result_obj.get("trace")
    if isinstance(trace, dict) and isinstance(trace.get("llm_fallbacks"), list):
        if len(trace["llm_fallbacks"]) > 30 or any(len(fb) > 120 for fb in trace["llm_fallbacks"]):
            trace["output_budget_trimmed"] = True
        trace["llm_fallbacks"] = [
            (fb if len(fb) <= 120 else fb[:117] + "...")
            for fb in trace["llm_fallbacks"][:30]
        ]

    freshness = result_obj.get("data_freshness")
    if isinstance(freshness, dict) and "truncated_collections_total" in freshness:
        if isinstance(trace, dict):
            trace["output_budget_trimmed"] = True

    if _size(result_obj) <= max_bytes:
        return result_obj

    result_obj["trace"]["output_budget_trimmed"] = True
    if isinstance(freshness, dict) and isinstance(freshness.get("truncated_collections"), list):
        tc_list = freshness["truncated_collections"]
        if len(tc_list) > 16 or any(len(str(x)) > 64 for x in tc_list):
            prev_total = int(freshness.get("truncated_collections_total") or len(tc_list))
            clipped_tc = [
                (str(x) if len(str(x)) <= 64 else str(x)[:61] + "...")
                for x in tc_list[:16]
            ]
            freshness["truncated_collections"] = clipped_tc
            freshness["truncated_collections_total"] = prev_total
            freshness["truncated_collections_omitted"] = max(0, prev_total - len(clipped_tc))

    for item in result_obj.get("recommended_list") or []:
        if len(item.get("matched_paths") or []) > 3:
            item["matched_paths"] = item["matched_paths"][:3]
    for co in result_obj.get("co_reviewers") or []:
        if len(co.get("matched_paths") or []) > 3:
            co["matched_paths"] = co["matched_paths"][:3]
    if _size(result_obj) <= max_bytes:
        return result_obj

    for item in result_obj.get("recommended_list") or []:
        item["matched_paths"] = []
        if isinstance(item.get("display_name"), str) and len(item["display_name"]) > 120:
            item["display_name"] = item["display_name"][:117] + "..."
        if len(item.get("reasons") or []) > 3:
            item["reasons"] = [r[:240] for r in item["reasons"][:3]]
        if len(item.get("scope_sources") or []) > 5:
            item["scope_sources"] = item["scope_sources"][:5]
    for co in result_obj.get("co_reviewers") or []:
        co["matched_paths"] = []
        co["paths"] = [(p if len(str(p)) <= 120 else str(p)[:117] + "...") for p in (co.get("paths") or [])[:5]]
        if isinstance(co.get("display_name"), str) and len(co["display_name"]) > 120:
            co["display_name"] = co["display_name"][:117] + "..."
        if isinstance(co.get("reason"), str) and len(co["reason"]) > 240:
            co["reason"] = co["reason"][:237] + "..."
    for av in result_obj.get("avoided_overloaded") or []:
        if isinstance(av.get("display_name"), str) and len(av["display_name"]) > 120:
            av["display_name"] = av["display_name"][:117] + "..."
        if isinstance(av.get("reason"), str) and len(av["reason"]) > 240:
            av["reason"] = av["reason"][:237] + "..."
    if len(result_obj.get("avoided_overloaded") or []) > 20:
        result_obj["trace"]["avoided_overloaded_total_count"] = len(result_obj["avoided_overloaded"])
        result_obj["avoided_overloaded"] = result_obj["avoided_overloaded"][:20]
    if len(result_obj.get("excluded") or []) > 30:
        result_obj["trace"]["excluded_total_count"] = len(result_obj["excluded"])
        result_obj["excluded"] = result_obj["excluded"][:30]
    if _size(result_obj) <= max_bytes:
        return result_obj

    for mod_entry in result_obj.get("resolved_modules") or []:
        eq = mod_entry.get("evidence_quote")
        span_cp = mod_entry.get("evidence_span")
        ef = mod_entry.get("evidence_field")
        if isinstance(eq, str) and len(eq) > 160:
            if (
                work_item is not None
                and isinstance(span_cp, list)
                and len(span_cp) == 2
                and ef in ("title", "body")
            ):
                raw_src = work_item.raw_title if ef == "title" else work_item.raw_body
                start_cp = int(span_cp[0])
                new_eq = eq[:160]
                new_end_cp = start_cp + len(new_eq)
                if raw_src[start_cp:new_end_cp] == new_eq:
                    mod_entry["evidence_quote"] = new_eq
                    mod_entry["evidence_span"] = [start_cp, new_end_cp]
                    mod_entry["evidence_span_utf16"] = [
                        utf16_code_unit_offset(raw_src, start_cp),
                        utf16_code_unit_offset(raw_src, new_end_cp),
                    ]
                    mod_entry["evidence_quote_shortened"] = True

    for item in result_obj.get("recommended_list") or []:
        item["matched_modules"] = (item.get("matched_modules") or [])[:10]
        item["reasons"] = [r[:160] for r in (item.get("reasons") or [])[:1]]
    if len(result_obj.get("co_reviewers") or []) > 3:
        result_obj["trace"].setdefault("co_reviewers_total_count", len(result_obj["co_reviewers"]))
        result_obj["co_reviewers"] = result_obj["co_reviewers"][:3]
    if len(result_obj.get("avoided_overloaded") or []) > 5:
        result_obj["trace"].setdefault("avoided_overloaded_total_count", len(result_obj["avoided_overloaded"]))
        result_obj["avoided_overloaded"] = result_obj["avoided_overloaded"][:5]
    if len(result_obj.get("excluded") or []) > 5:
        result_obj["trace"].setdefault("excluded_total_count", len(result_obj["excluded"]))
        result_obj["excluded"] = result_obj["excluded"][:5]

    orig_rec_len = len(result_obj.get("recommended_list") or [])
    while _size(result_obj) > max_bytes and len(result_obj.get("recommended_list") or []) > 1:
        result_obj["recommended_list"].pop()
    if len(result_obj.get("recommended_list") or []) < orig_rec_len:
        result_obj["trace"]["recommended_total_count"] = orig_rec_len
        kept_handles = {item["handle"] for item in result_obj.get("recommended_list") or []}
        kept_co_handles = {item["handle"] for item in result_obj.get("co_reviewers") or []}
        tmpl = result_obj["trace"].get("llm_advisory_template")
        if isinstance(tmpl, dict):
            fh = tmpl.get("focus_handle")
            sh = tmpl.get("secondary_handle")
            if (fh and fh not in kept_handles) or (sh and sh not in kept_handles and sh not in kept_co_handles):
                result_obj["llm_advisory_note"] = None
                result_obj["summary_source"] = "deterministic_template"
                result_obj["trace"]["llm_advisory_template"] = None

    if _size(result_obj) > max_bytes and len(result_obj.get("resolved_modules") or []) > 5:
        result_obj["trace"]["resolved_modules_total_count"] = len(result_obj["resolved_modules"])
        result_obj["resolved_modules"] = result_obj["resolved_modules"][:5]

    if _size(result_obj) > max_bytes:
        for item in result_obj.get("recommended_list") or []:
            item["scope_sources"] = [
                (s if len(str(s)) <= 120 else str(s)[:117] + "...")
                for s in (item.get("scope_sources") or [])[:5]
            ]
            if isinstance(item.get("tags"), list):
                item["tags"] = [
                    (t if len(str(t)) <= 120 else str(t)[:117] + "...")
                    for t in item["tags"][:10]
                ]
        if isinstance(trace, dict) and isinstance(trace.get("data_sources"), list):
            trace["data_sources"] = [
                (s if len(str(s)) <= 120 else str(s)[:117] + "...")
                for s in trace["data_sources"][:16]
            ]

    if _size(result_obj) > max_bytes:
        for bucket_name in ("recommended_list", "co_reviewers", "avoided_overloaded"):
            for item in result_obj.get(bucket_name) or []:
                dn = item.get("display_name")
                if isinstance(dn, str) and len(dn) > 128:
                    item["display_name"] = dn[:125] + "..."
                if isinstance(item.get("paths"), list):
                    item["paths"] = [(p if len(str(p)) <= 160 else str(p)[:157] + "...") for p in item["paths"][:10]]
        for bucket_name in ("matched_sigs",):
            for container in (result_obj.get("data_freshness"), result_obj.get("trace")):
                if isinstance(container, dict) and isinstance(container.get(bucket_name), list):
                    container[bucket_name] = [
                        (s if len(str(s)) <= 64 else str(s)[:61] + "...") for s in container[bucket_name][:32]
                    ]

    if _size(result_obj) > MAX_OUTPUT_UTF8_BYTES:
        raise TriageError("输出体积超过安全上限 (1.39 MB)。", code="store_error")

    return result_obj


def recommend_assignees(
    payload: dict[str, Any],
    *,
    model_callback: ModelCallback | None = None,
) -> dict[str, Any]:
    """Run the 3-stage hybrid recommendation pipeline with deterministic facts, co_reviewers, and slot-rendered advisory."""
    if not isinstance(payload, dict):
        raise TriageError("输入须为 JSON 对象。", code="input_error")

    work_item = WorkItem.from_dict(payload.get("work_item"))
    llm_mode = str(payload.get("llm_mode") or "hybrid").strip().lower()
    if llm_mode not in VALID_LLM_MODES:
        raise TriageError(f"llm_mode 须为 {VALID_LLM_MODES} 之一。", code="input_error")

    eval_now = None
    raw_eval_at = payload.get("evaluated_at")
    if raw_eval_at is not None:
        if not isinstance(raw_eval_at, str) or not raw_eval_at.strip():
            raise TriageError("evaluated_at 须为合法的 ISO-8601 时间字符串。", code="input_error")
        eval_now = parse_synced_at(raw_eval_at)
        if eval_now is None:
            raise TriageError("evaluated_at 须为合法的 ISO-8601 时间字符串。", code="input_error")

    context = resolve_repo_context(
        repository=work_item.repository,
        platform=work_item.platform,
        store_path=payload.get("store_path"),
        require_repository_match=payload.get("require_repository_match", False),
        inline_scope=payload.get("scope"),
        inline_profiles=payload.get("profiles"),
        owners_text=payload.get("owners_text"),
        sig_roster=payload.get("sig_roster"),
        candidate_committers=payload.get("candidate_committers"),
        strict_case_gitcode_id=payload.get("strict_case_gitcode_id"),
        known_modules=payload.get("known_modules"),
        module_aliases=payload.get("module_aliases"),
        module_paths=payload.get("module_paths"),
    )

    merged_policy_raw = dict(context.policy_defaults)
    if isinstance(payload.get("policy"), dict):
        merged_policy_raw.update(payload["policy"])
    elif payload.get("policy") is not None:
        raise TriageError("policy must be an object.", code="input_error")
    policy = TriagePolicy.from_dict(merged_policy_raw)
    policy_sha = policy.sha256()

    pool = build_candidate_pool(context)

    llm_stages_called: list[str] = []
    llm_fallbacks: list[str] = []
    stage_outcomes: dict[str, str] = {
        "infer_modules": "skipped",
        "summarize_recommendation": "skipped",
    }
    module_inference_used_llm = False
    advisory_slot_record: dict[str, Any] | None = None

    # Stage 1: Deterministic module extraction -> optional LLM inference ONLY when ambiguous -> keyword fallback
    resolution = resolve_deterministic_modules(work_item, context)
    should_infer = (
        llm_mode in ("hybrid", "infer_only")
        and not resolution.has_strong_deterministic_signal
        and bool(context.known_modules)
        and bool((work_item.title + work_item.body).strip())
        and model_callback is not None
    )
    if should_infer:
        llm_stages_called.append("infer_modules")
        infer_payload = {
            "repository": work_item.repository,
            "kind": work_item.kind,
            "title": work_item.title,
            "body": work_item.body,
            "known_modules": list(context.known_modules),
            "module_aliases": {
                k: list(v) for k, v in context.module_aliases.items() if k in context.known_modules
            },
        }
        try:
            reply = model_callback("infer_modules", MODULE_INFER_SYSTEM_PROMPT, infer_payload)
            resolution, warnings, accepted_any = _merge_llm_modules(
                reply,
                work_item=work_item,
                known_modules=context.known_modules,
                module_aliases=context.module_aliases,
                base=resolution,
            )
            llm_fallbacks.extend(warnings)
            module_inference_used_llm = accepted_any
            stage_outcomes["infer_modules"] = "succeeded" if accepted_any else "fallback"
        except TriageError as exc:
            llm_fallbacks.append(f"infer_modules_fallback:{exc.code}")
            stage_outcomes["infer_modules"] = "fallback"

    if not resolution.target_modules:
        resolution = resolve_keyword_fallback_modules(work_item, context, resolution)

    # Stage 2: 100% deterministic scoring, capacity guardrails, burnout avoidance, mentor priority, co_reviewers
    scoring_result = score_candidates(work_item, pool, resolution, policy, context, now=eval_now)
    recommended_list = scoring_result["recommended_list"]
    co_reviewers = scoring_result["co_reviewers"]
    avoided_overloaded = scoring_result["avoided_overloaded"]
    excluded = scoring_result["excluded"]
    executive_summary = scoring_result["executive_summary"]
    llm_advisory_note: str | None = None
    summary_source = "deterministic_template"

    # Stage 3: Optional structured slot selection rendered 100% by deterministic code (zero free-form LLM text)
    should_summarize = (
        llm_mode in ("hybrid", "summary_only")
        and bool(recommended_list)
        and model_callback is not None
    )
    if should_summarize:
        llm_stages_called.append("summarize_recommendation")
        summary_payload = {
            "work_item": {
                "platform_object_id": work_item.platform_object_id,
                "kind": work_item.kind,
                "title": work_item.title,
                "resolved_modules": sorted(resolution.target_modules.keys()),
            },
            "recommendation_status": scoring_result["recommendation_status"],
            "data_freshness": scoring_result["data_freshness"],
            "recommended_list": [
                {
                    "rank": item["rank"],
                    "handle": item["handle"],
                    "role": item["role"],
                    "role_label": item["role_label"],
                    "priority_tier": item["priority_tier"],
                    "total_score": item["total_score"],
                    "burnout_risk": item["burnout_risk"],
                    "capacity_verified": item["capacity_verified"],
                    "score_breakdown": item["score_breakdown"],
                    "workload_snapshot": item["workload_snapshot"],
                    "matched_modules": item["matched_modules"],
                    "matched_paths_count": item["matched_paths_count"],
                    "flags": item["flags"],
                }
                for item in recommended_list
            ],
            "co_reviewers": [
                {
                    "handle": c["handle"],
                    "mentor": c["mentor"],
                    "mentor_recommended": c["mentor_recommended"],
                    "expires_at": c["expires_at"],
                    "non_binding": c["non_binding"],
                }
                for c in co_reviewers
            ],
            "avoided_overloaded": [
                {"handle": item["handle"], "burnout_risk": item["burnout_risk"]}
                for item in avoided_overloaded
            ],
            "excluded": [{"handle": item["handle"], "code": item["code"]} for item in excluded],
        }
        try:
            reply = model_callback("summarize_recommendation", SUMMARY_SYSTEM_PROMPT, summary_payload)
            advisory, notes, slot_record, err = _render_structured_llm_advisory(
                reply,
                recommendation_status=scoring_result["recommendation_status"],
                recommended_list=recommended_list,
                co_reviewers=co_reviewers,
                avoided_overloaded=avoided_overloaded,
                data_freshness=scoring_result["data_freshness"],
            )
            if advisory is not None:
                llm_advisory_note = advisory
                advisory_slot_record = slot_record
                summary_source = "deterministic_plus_llm_advisory"
                stage_outcomes["summarize_recommendation"] = "succeeded"
                for item in recommended_list:
                    if item["handle"] in notes:
                        item["summary_note"] = notes[item["handle"]]
            else:
                llm_fallbacks.append(f"summarize_fallback:{err}")
                stage_outcomes["summarize_recommendation"] = "fallback"
        except TriageError as exc:
            llm_fallbacks.append(f"summarize_fallback:{exc.code}")
            stage_outcomes["summarize_recommendation"] = "fallback"

    spans_map = resolution.evidence_spans or {}
    spans_u16_map = resolution.evidence_spans_utf16 or {}
    resolved_modules_out = [
        {
            "module": mod,
            "confidence": conf,
            "source": resolution.sources[mod],
            "evidence_quote": resolution.evidence_quotes.get(mod),
            "evidence_field": resolution.evidence_fields.get(mod),
            "evidence_span": list(spans_map[mod]) if mod in spans_map else None,
            "evidence_span_utf16": list(spans_u16_map[mod]) if mod in spans_u16_map else None,
        }
        for mod, conf in sorted(resolution.target_modules.items(), key=lambda kv: (-kv[1], kv[0]))
    ]

    output_obj = {
        "platform_object": {
            "id": work_item.platform_object_id,
            "platform": work_item.platform,
            "repository": work_item.repository,
            "kind": work_item.kind,
            "number": work_item.number,
        },
        "authority": "Hypothesis",
        "egress_mode_recommended": "shadow",
        "recommendation_status": scoring_result["recommendation_status"],
        "resolved_modules": resolved_modules_out,
        "recommended_list": recommended_list,
        "co_reviewers": co_reviewers,
        "avoided_overloaded": avoided_overloaded,
        "excluded": excluded,
        "executive_summary": executive_summary,
        "llm_advisory_note": llm_advisory_note,
        "summary_source": summary_source,
        "data_freshness": scoring_result["data_freshness"],
        "trace": {
            "plugin_id": PLUGIN_ID,
            "plugin_version": PLUGIN_VERSION,
            "llm_mode": llm_mode,
            "data_sources": list(context.data_sources),
            "policy_sha256": policy_sha,
            "snapshot_sha256": context.snapshot_sha256,
            "roster_commit_sha": context.roster_commit_sha,
            "matched_sigs": list(context.matched_sigs),
            "strict_case_gitcode_id": context.strict_case_gitcode_id,
            "candidate_committers_configured": len(context.candidate_committers),
            "scope_pool_size": len(pool),
            "peer_median_7d_handled": scoring_result["peer_median_7d_handled"],
            "all_committers_saturated": scoring_result["all_committers_saturated"],
            "relevant_committers_saturated": scoring_result["relevant_committers_saturated"],
            "no_relevant_committers": scoring_result["no_relevant_committers"],
            "llm_stages_called": llm_stages_called,
            "llm_stage_outcomes": stage_outcomes,
            "llm_fallbacks": llm_fallbacks,
            "llm_advisory_template": advisory_slot_record,
            "module_inference_used_llm": module_inference_used_llm,
            "ranking_affected_by_llm_module_hint": module_inference_used_llm,
            "deterministic_scoring_enforced": True,
        },
    }
    return _enforce_output_byte_budget(output_obj, work_item=work_item)
