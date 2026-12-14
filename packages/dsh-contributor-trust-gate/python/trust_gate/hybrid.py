"""Hybrid contributor trust & anti-abuse admission orchestrator (v0.3.0: 4-Dimension T1..T8 × 3-Tier redline/advisory/preferred)."""

from __future__ import annotations

import json
import math
from typing import Any, Callable, Dict

from .adapter import parse_iso_utc, resolve_contributor_context
from .errors import TrustGateError
from .models import MAX_SAFE_COUNT, TrustGatePolicy, VALID_LLM_MODES, WorkItem
from .prompts import GATE_ADVISORY_SYSTEM_PROMPT, SUBMISSION_CUE_SYSTEM_PROMPT
from .scoring import (
    compute_trust_dimensions,
    evaluate_admission_verdict,
    evaluate_anti_abuse_signals,
    utf16_code_unit_offset,
)

PLUGIN_ID = "dsh-community-contributor-trust-gate"
PLUGIN_VERSION = "0.3.0"
MAX_OUTPUT_UTF8_BYTES = 1_390_000
STAGE1_TITLE_MAX_CHARS = 2000
STAGE1_BODY_MAX_CHARS = 8000

ModelCallback = Callable[[str, str, Dict[str, Any]], Dict[str, Any]]

VALID_SUBMISSION_CUES = frozenset(
    {
        "substantive_technical_analysis",
        "unverified_test_or_ci_claim",
        "mechanical_cosmetic_or_typo_edit",
        "exploratory_architecture_probe",
    }
)

VALID_GATE_ACTIONS = frozenset(
    {
        "intercept_and_notify_sig_quota",
        "hold_compile_queue_for_maintainer_spot_check",
        "expedite_review_and_compile",
        "proceed_standard_admission_pipeline",
    }
)

VALID_FOCUS_SIGNALS = frozenset(
    {
        "S1_machine_burst",
        "S2_quota_throttled",
        "S3_low_yield_graveyard",
        "S4_compile_command_abuse",
        "S5_template_cloning",
        "S6_cross_repo_farming",
        "D1_identity_redline",
        "D2_malicious_redline",
        "D2_low_followup",
        "D3_strong_delivery",
        "D4_community_seat",
        "static_check_credit",
        "cold_start_fairness",
        "talent_cultivation_ready",
    }
)

ALLOWED_STAGE3_KEYS = frozenset({"recommended_gate_action", "focus_signals"})


def _quote_field_match(
    quote: str,
    visible_title: str,
    visible_body: str,
) -> tuple[str, tuple[int, int], tuple[int, int], str] | None:
    """Match verbatim substring ONLY within the exact title/body slice actually shown to Stage 1 (#27)."""
    needle = quote.strip()
    if len(needle) < 4:
        return None
    idx_t = visible_title.find(needle)
    if idx_t >= 0:
        end_cp = idx_t + len(needle)
        return (
            "title",
            (idx_t, end_cp),
            (utf16_code_unit_offset(visible_title, idx_t), utf16_code_unit_offset(visible_title, end_cp)),
            needle,
        )
    idx_b = visible_body.find(needle)
    if idx_b >= 0:
        end_cp = idx_b + len(needle)
        return (
            "body",
            (idx_b, end_cp),
            (utf16_code_unit_offset(visible_body, idx_b), utf16_code_unit_offset(visible_body, end_cp)),
            needle,
        )
    return None


def _parse_validated_cues(
    raw_reply: Any,
    visible_title: str,
    visible_body: str,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Validate Stage 1 cues: max 3 items, required numeric confidence, slice-bounded quote, fixed warning codes (#27)."""
    warnings: list[str] = []
    if not isinstance(raw_reply, dict) or not isinstance(raw_reply.get("cues"), list):
        return [], ["llm_classify_invalid_schema"]

    raw_cues = raw_reply["cues"]
    if len(raw_cues) > 3:
        warnings.append("llm_classify_excess_cues_trimmed")

    cues: list[dict[str, Any]] = []
    seen_types: set[str] = set()
    for item in raw_cues[:3]:
        if not isinstance(item, dict):
            warnings.append("llm_classify_non_object_item")
            continue
        ctype = item.get("cue_type")
        rquote = item.get("evidence_quote")
        if "confidence" not in item:
            warnings.append("llm_classify_missing_confidence")
            continue
        rconf = item.get("confidence")
        if not isinstance(ctype, str) or ctype.strip() not in VALID_SUBMISSION_CUES:
            warnings.append("llm_classify_unknown_cue")
            continue
        ctype = ctype.strip()
        if ctype in seen_types:
            continue
        if not isinstance(rquote, str):
            warnings.append(f"llm_classify_missing_quote:{ctype}")
            continue
        matched = _quote_field_match(rquote, visible_title, visible_body)
        if not matched:
            warnings.append(f"llm_classify_ungrounded_quote:{ctype}")
            continue
        if (
            isinstance(rconf, bool)
            or not isinstance(rconf, (int, float))
            or (isinstance(rconf, int) and abs(rconf) > MAX_SAFE_COUNT)
            or not math.isfinite(float(rconf))
        ):
            warnings.append(f"llm_classify_invalid_confidence:{ctype}")
            continue
        field_name, cp_span, u16_span, verbatim = matched
        conf = round(max(0.4, min(0.95, float(rconf))), 2)
        seen_types.add(ctype)
        cues.append(
            {
                "cue_type": ctype,
                "confidence": conf,
                "evidence_field": field_name,
                "evidence_quote": verbatim,
                "evidence_span": [cp_span[0], cp_span[1]],
                "evidence_span_utf16": [u16_span[0], u16_span[1]],
            }
        )
    if not cues and raw_cues:
        warnings.append("llm_classify_no_valid_grounded_cue")
    return cues, warnings


def _render_validated_advisory(
    raw_reply: Any,
    *,
    work_item: WorkItem,
    gate_out: dict[str, Any],
    trust_out: dict[str, Any],
    anti_abuse: dict[str, Any],
) -> tuple[str | None, list[str]]:
    """Validate Stage 3 closed-enum slots without echoing untrusted model values into diagnostic strings (#27)."""
    if not isinstance(raw_reply, dict):
        return None, ["llm_advisory_non_object"]
    extra_keys = set(raw_reply) - ALLOWED_STAGE3_KEYS
    if extra_keys:
        return None, ["llm_advisory_unexpected_keys"]

    action = raw_reply.get("recommended_gate_action")
    if not isinstance(action, str) or action not in VALID_GATE_ACTIONS:
        return None, ["llm_advisory_invalid_action"]

    verdict = gate_out["verdict"]
    qprio = gate_out["queue_priority"]
    expected_action = {
        ("intercept", "rejected_at_gate"): "intercept_and_notify_sig_quota",
        ("defer", "lowest_defer"): "hold_compile_queue_for_maintainer_spot_check",
        ("admit", "expedite"): "expedite_review_and_compile",
        ("admit", "normal"): "proceed_standard_admission_pipeline",
    }.get((verdict, qprio))
    if action != expected_action:
        return None, ["llm_advisory_action_mismatch"]

    raw_signals: Any = raw_reply.get("focus_signals", [])
    if not isinstance(raw_signals, list):
        return None, ["llm_advisory_signals_not_list"]

    triggered_set = set(anti_abuse["triggered_codes"])
    dims = trust_out["dimensions"]
    d1_rl = dims["D1_identity_clarity"]["redline_triggered"]
    d2_rl = dims["D2_participation_attitude"]["redline_triggered"]
    d2_adv = dims["D2_participation_attitude"]["advisory_score"]
    d3_adv = dims["D3_delivery_quality"]["advisory_score"]
    d4_pref = dims["D4_community_recognition"]["preferred_score"]
    cultiv_ok = trust_out["talent_cultivation"]["eligible_for_candidate_committer"]

    signal_clauses: list[str] = []
    warnings: list[str] = []
    for sig in raw_signals[:3]:
        if not isinstance(sig, str) or sig not in VALID_FOCUS_SIGNALS:
            warnings.append("llm_advisory_unknown_signal")
            continue
        if sig.startswith("S") and sig in triggered_set:
            signal_clauses.append(f"命中反刷单特征 {sig}")
        elif sig == "D1_identity_redline" and d1_rl:
            signal_clauses.append("触及身份清晰度禁令/造假红线")
        elif sig == "D2_malicious_redline" and d2_rl:
            signal_clauses.append("触及参与态度恶意行为红线")
        elif sig == "D2_low_followup" and d2_adv is not None and d2_adv < 50:
            signal_clauses.append(f"历史响应跟进或守规表现偏弱（D2={d2_adv:.0f}）")
        elif sig == "D3_strong_delivery" and d3_adv is not None and d3_adv >= 80:
            signal_clauses.append(f"历史交付质量优秀（D3={d3_adv:.0f}）")
        elif sig == "D4_community_seat" and d4_pref is not None and d4_pref >= 80:
            signal_clauses.append("持有社区正式授予席位或专家认证")
        elif sig == "static_check_credit" and gate_out["static_check_credit_applied"]:
            signal_clauses.append("本次主动完成静态检查修复获得履约加分")
        elif sig == "cold_start_fairness" and gate_out["contributor_archetype"] == "cold_start_newcomer":
            signal_clauses.append("冷启动新账号按 N/A 公平对待不扣分")
        elif sig == "talent_cultivation_ready" and cultiv_ok:
            signal_clauses.append("具备候补 Committer 长期培养提名潜力")
        else:
            warnings.append(f"llm_advisory_unverified_signal:{sig}")

    action_templates = {
        "intercept_and_notify_sig_quota": (
            f"建议外层编排器对 @{work_item.author} 的本次提交执行准入红线拦截（shadow 模式下记入拦截对照日志），"
            "不分配评审人与 Compile 资源。"
        ),
        "hold_compile_queue_for_maintainer_spot_check": (
            f"建议将 @{work_item.author} 的提交放入评审队列末尾并暂缓自动触发 Compile，"
            "待人工抽检改动有效或完成静态检查修复后再放行。"
        ),
        "expedite_review_and_compile": (
            f"建议对 @{work_item.author} 的提交给予优先队列排期与 Compile 门禁放行支持（审核深度仍严格按改动影响面执行）。"
        ),
        "proceed_standard_admission_pipeline": (
            f"建议将 @{work_item.author} 的提交正常转入下游规范检查、检视与标准分诊队列。"
        ),
    }
    prefix = f"核实焦点（{'、'.join(signal_clauses)}）：" if signal_clauses else ""
    return prefix + action_templates[action], warnings


def _enforce_output_byte_budget(result: dict[str, Any], work_item: WorkItem) -> dict[str, Any]:
    """Guarantee UTF-8 output <= MAX_OUTPUT_UTF8_BYTES with multi-stage re-measurement (#18)."""
    if len(json.dumps(result, ensure_ascii=False).encode("utf-8")) <= MAX_OUTPUT_UTF8_BYTES:
        return result

    result["data_freshness"]["coverage"] = {}
    if isinstance(result.get("anti_abuse", {}).get("evidence_samples"), list):
        result["anti_abuse"]["evidence_samples"] = result["anti_abuse"]["evidence_samples"][:2]

    raw_title = work_item.raw_title if work_item.raw_title != "" else work_item.title
    raw_body = work_item.raw_body if work_item.raw_body != "" else work_item.body
    cues = result.get("submission_cues") or []
    for cue in cues:
        q = cue.get("evidence_quote")
        if isinstance(q, str) and len(q) > 64:
            prefix = q[:64]
            src_text = raw_title if cue.get("evidence_field") == "title" else raw_body
            start_cp = cue["evidence_span"][0]
            end_cp = start_cp + len(prefix)
            cue["evidence_quote"] = prefix
            cue["evidence_span"] = [start_cp, end_cp]
            cue["evidence_span_utf16"] = [
                utf16_code_unit_offset(src_text, start_cp),
                utf16_code_unit_offset(src_text, end_cp),
            ]
            cue["evidence_quote_shortened"] = True

    result.setdefault("trace", {})["output_compacted"] = True
    if len(json.dumps(result, ensure_ascii=False).encode("utf-8")) <= MAX_OUTPUT_UTF8_BYTES:
        return result

    result["submission_cues"] = []
    result["anti_abuse"]["evidence_samples"] = []
    result["decision_reasons"] = [str(r)[:200] for r in (result.get("decision_reasons") or [])[:3]]
    result["executive_summary"] = str(result.get("executive_summary") or "")[:1000]
    raw_sa = result.get("data_freshness", {}).get("synced_at")
    if isinstance(raw_sa, str) and len(raw_sa) > 64:
        parsed_sa = parse_iso_utc(raw_sa)
        result["data_freshness"]["synced_at"] = (
            parsed_sa.strftime("%Y-%m-%dT%H:%M:%SZ") if parsed_sa is not None else raw_sa[:64]
        )
    result["trace"]["emergency_hard_compacted"] = True
    return result


def evaluate_contributor_trust_gate(
    task: dict[str, Any],
    *,
    model_callback: ModelCallback | None = None,
) -> dict[str, Any]:
    """Main entry point invoked by python/bridge.py."""
    if not isinstance(task, dict):
        raise TrustGateError("输入参数须为 JSON 对象。", code="input_error")
    allowed_top = {
        "work_item",
        "profile",
        "profiles",
        "store_path",
        "require_repository_match",
        "owners_text",
        "policy",
        "llm_mode",
        "evaluated_at",
    }
    unknown_top = set(task) - allowed_top
    if unknown_top:
        raise TrustGateError(f"输入包含未知顶层字段：{sorted(unknown_top)}", code="input_error")

    llm_mode = str(task.get("llm_mode") or "hybrid").strip().lower()
    if llm_mode not in VALID_LLM_MODES:
        raise TrustGateError(f"llm_mode 须为 {sorted(VALID_LLM_MODES)} 之一。", code="input_error")

    work_item = WorkItem.from_dict(task.get("work_item"))
    policy = TrustGatePolicy.from_dict(task.get("policy"))

    ctx = resolve_contributor_context(
        work_item=work_item,
        store_path=task.get("store_path"),
        require_repository_match=task.get("require_repository_match", False),
        inline_profile=task.get("profile"),
        inline_profiles=task.get("profiles"),
        owners_text=task.get("owners_text"),
        evaluated_at=task.get("evaluated_at"),
        policy=policy,
    )

    anti_abuse = evaluate_anti_abuse_signals(ctx.profile, policy)
    trust_out = compute_trust_dimensions(ctx.profile, policy, anti_abuse=anti_abuse)
    prelim_gate = evaluate_admission_verdict(
        work_item=work_item,
        profile=ctx.profile,
        trust_result=trust_out,
        anti_abuse=anti_abuse,
        policy=policy,
        author_evidence_complete=ctx.author_evidence_complete,
        snapshot_fresh=ctx.snapshot_fresh,
    )

    llm_warnings: list[str] = []
    llm_attempted = False
    stage1_accepted = False
    stage3_accepted = False
    cues: list[dict[str, Any]] = []

    want_stage1 = (
        model_callback is not None
        and llm_mode in ("hybrid", "classify_only")
        and bool(work_item.title or work_item.body)
        and (llm_mode == "classify_only" or prelim_gate["verdict"] != "intercept")
    )
    if want_stage1 and model_callback is not None:
        llm_attempted = True
        visible_title = (work_item.raw_title if work_item.raw_title != "" else work_item.title)[:STAGE1_TITLE_MAX_CHARS]
        visible_body = (work_item.raw_body if work_item.raw_body != "" else work_item.body)[:STAGE1_BODY_MAX_CHARS]
        try:
            s1_reply = model_callback(
                "classify_submission_cues",
                SUBMISSION_CUE_SYSTEM_PROMPT,
                {
                    "kind": work_item.kind,
                    "repository": work_item.repository,
                    "title": visible_title,
                    "body": visible_body,
                },
            )
            cues, w1 = _parse_validated_cues(s1_reply, visible_title, visible_body)
            llm_warnings.extend(w1)
            raw_cues_list = s1_reply.get("cues") if isinstance(s1_reply, dict) else None
            if isinstance(raw_cues_list, list) and (len(cues) > 0 or len(raw_cues_list) == 0):
                stage1_accepted = True
        except TrustGateError as exc:
            llm_warnings.append(f"stage1_fallback:{exc.code}")

    final_gate = (
        evaluate_admission_verdict(
            work_item=work_item,
            profile=ctx.profile,
            trust_result=trust_out,
            anti_abuse=anti_abuse,
            policy=policy,
            author_evidence_complete=ctx.author_evidence_complete,
            snapshot_fresh=ctx.snapshot_fresh,
            llm_cues=cues,
        )
        if cues
        else prelim_gate
    )

    advisory_note: str | None = None
    want_stage3 = model_callback is not None and llm_mode in ("hybrid", "advisory_only")
    if want_stage3 and model_callback is not None:
        llm_attempted = True
        try:
            s3_reply = model_callback(
                "summarize_gate_advisory",
                GATE_ADVISORY_SYSTEM_PROMPT,
                {
                    "verdict": final_gate["verdict"],
                    "queue_priority": final_gate["queue_priority"],
                    "compile_gate_recommendation": final_gate["compile_gate_recommendation"],
                    "contributor_archetype": final_gate["contributor_archetype"],
                    "static_check_credit_applied": final_gate["static_check_credit_applied"],
                    "redline_triggered": trust_out["redline_triggered"],
                    "trust_score": trust_out["trust_score"],
                    "triggered_anti_abuse_codes": anti_abuse["triggered_codes"],
                    "dimensions_summary": {
                        k: v["score"] for k, v in trust_out["dimensions"].items()
                    },
                },
            )
            advisory_note, w3 = _render_validated_advisory(
                s3_reply,
                work_item=work_item,
                gate_out=final_gate,
                trust_out=trust_out,
                anti_abuse=anti_abuse,
            )
            llm_warnings.extend(w3)
            if advisory_note is not None:
                stage3_accepted = True
        except TrustGateError as exc:
            llm_warnings.append(f"stage3_fallback:{exc.code}")

    if not llm_attempted:
        method = "deterministic_only"
    elif stage1_accepted or stage3_accepted:
        method = "hybrid_llm_assisted"
    else:
        method = "deterministic_fallback"

    result: dict[str, Any] = {
        "platform_object": {
            "id": f"{work_item.platform}:{work_item.repository}:{work_item.kind}:{work_item.number}",
            "platform": work_item.platform,
            "repository": work_item.repository,
            "kind": work_item.kind,
            "number": work_item.number,
            "author": work_item.author,
        },
        "authority": "Hypothesis",
        "egress_mode_recommended": "shadow",
        "verdict": final_gate["verdict"],
        "queue_priority": final_gate["queue_priority"],
        "compile_gate_recommendation": final_gate["compile_gate_recommendation"],
        "contributor_archetype": final_gate["contributor_archetype"],
        "static_check_credit_applied": final_gate["static_check_credit_applied"],
        "decision_reasons": final_gate["decision_reasons"],
        "trust_profile": {
            "handle": work_item.author,
            "profile_found": ctx.profile is not None,
            "profile_source": ctx.profile_source,
            "model_version": trust_out["model_version"],
            "redline_triggered": trust_out["redline_triggered"],
            "triggered_redlines": trust_out["triggered_redlines"],
            "advisory_score": trust_out["advisory_score"],
            "preferred_bonus": trust_out["preferred_bonus"],
            "trust_score": trust_out["trust_score"],
            "raw_weighted_score": trust_out["raw_weighted_score"],
            "trust_tier": trust_out["trust_tier"],
            "behavioral_evidence_sufficient": trust_out["behavioral_evidence_sufficient"],
            "applicable_weight_sum": trust_out["applicable_weight_sum"],
            "review_depth_policy": trust_out["review_depth_policy"],
            "talent_cultivation": trust_out["talent_cultivation"],
            "dimensions": trust_out["dimensions"],
        },
        "anti_abuse": anti_abuse,
        "maintainer_queue_digest": final_gate["maintainer_queue_digest"],
        "submission_cues": cues,
        "executive_summary": final_gate["executive_summary"],
        "llm_advisory_note": advisory_note,
        "summary_source": (
            "deterministic_plus_llm_advisory" if advisory_note is not None else "deterministic_template"
        ),
        "data_freshness": {
            "profile_source": ctx.profile_source,
            "owners_authoritative": ctx.owners_authoritative,
            "synced_at": ctx.synced_at,
            "snapshot_fresh": ctx.snapshot_fresh,
            "snapshot_age_hours": ctx.snapshot_age_hours,
            "author_evidence_complete": ctx.author_evidence_complete,
            "snapshot_sha256": ctx.snapshot_sha256,
            "coverage": ctx.coverage,
        },
        "trace": {
            "plugin_id": PLUGIN_ID,
            "plugin_version": PLUGIN_VERSION,
            "llm_mode_requested": llm_mode,
            "stage1_semantic_accepted": stage1_accepted,
            "stage3_semantic_accepted": stage3_accepted,
            "verdict_affected_by_llm": False,
            "llm_validation_warnings": llm_warnings[:16],
            "skill_feedback_observation": final_gate["skill_feedback_observation"],
        },
        "analysis": {
            "method": method,
            "usage": {},
            "reviews": [],
            "reviewer": {
                "provider": "deterministic",
                "model": "none",
                "reasoningEffort": "off",
            },
        },
    }

    return _enforce_output_byte_budget(result, work_item)
