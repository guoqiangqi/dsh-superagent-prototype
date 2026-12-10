"""Deterministic VIT-T (T1..T6) contributor trust calculator, S1..S6 anti-abuse engine, and 3-tier admission gate (v0.2.0)."""

from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Any

from .errors import TrustGateError
from .models import ContributorProfile, StaticCheckContext, TrustGatePolicy, WorkItem


def utf16_code_unit_offset(text: str, codepoint_index: int) -> int:
    """Convert Python Unicode code-point offset to JS UTF-16 code-unit offset."""
    prefix = text[:codepoint_index]
    return len(prefix.encode("utf-16-le")) // 2


def exponential_time_decay_weight(age_days: float, half_life_days: float | None) -> float:
    """Return recency weight in (0, 1]; returns 1.0 when half_life_days is None."""
    if half_life_days is None or half_life_days <= 0:
        return 1.0
    clamped = max(0.0, float(age_days))
    return math.exp(-math.log(2.0) * clamped / float(half_life_days))


def _tier_label(score: float | None) -> str:
    if score is None:
        return "N/A"
    if score >= 80.0:
        return "high"
    if score >= 40.0:
        return "medium"
    return "low"


@dataclass(frozen=True)
class SubMetricScore:
    name: str
    score: int | None  # 100 | 60 | 20 | None (N/A)
    tier: str  # high | medium | low | N/A
    evidence: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "score": self.score,
            "tier": self.tier,
            "evidence": self.evidence,
        }


@dataclass(frozen=True)
class DimensionScore:
    dimension: str
    weight: float
    score: float | None
    tier: str
    sub_metrics: tuple[SubMetricScore, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "dimension": self.dimension,
            "weight": self.weight,
            "score": round(self.score, 2) if self.score is not None else None,
            "tier": self.tier,
            "sub_metrics": [m.to_dict() for m in self.sub_metrics],
        }


def _select_rate(
    *,
    decayed_rate: float | None,
    profile_half_life: float | None,
    policy_half_life: float | None,
    numerator: int | None,
    denominator: int,
    metric_label: str,
) -> tuple[float | None, str]:
    """Select decayed rate when half-life matches, equal-weight ratio when half_life is None, or error on uncomputable mismatch (#05)."""
    if policy_half_life is None:
        if numerator is not None and denominator > 0:
            return numerator / denominator, "等权"
        if decayed_rate is not None and profile_half_life is None:
            return decayed_rate, "等权"
        raise TrustGateError(
            f"{metric_label} 请求等权计算（time_decay_half_life_days=null），但画像缺少原始分子计数。",
            code="input_error",
        )

    # Non-null policy half-life requested (R2-10: explicit equal-weight snapshot `profile_half_life=None` cannot masquerade as decayed!)
    if profile_half_life is None:
        raise TrustGateError(
            f"{metric_label} 画像为等权聚合快照（decay_half_life_days_used=null），不能在数值半衰期策略（{policy_half_life:g}d）下冒充时间衰减结果；请传 time_decay_half_life_days=null 或按对应半衰期重跑同步。",
            code="input_error",
        )
    if abs(profile_half_life - policy_half_life) >= 1e-6:
        raise TrustGateError(
            f"{metric_label} 预聚合半衰期（{profile_half_life:g}d）与请求策略（{policy_half_life:g}d）不一致，请重跑同步或传 null 使用等权计数。",
            code="input_error",
        )
    if decayed_rate is not None:
        return decayed_rate, f"半衰期 {policy_half_life:g}d 加权"
    if numerator is not None and denominator > 0:
        return numerator / denominator, "原始计数比例"

    return None, "无可用分子"


def compute_trust_dimensions(
    profile: ContributorProfile | None,
    policy: TrustGatePolicy,
) -> dict[str, Any]:
    """Compute VIT-T1..T6 strictly following Hongyun & Shengbao's 100/60/20/N/A design + Issue dual-track."""
    if profile is None:
        empty_dims = [
            DimensionScore("T1_identity", policy.weight_t1_identity, None, "N/A", ()),
            DimensionScore("T2_delivery", policy.weight_t2_delivery, None, "N/A", ()),
            DimensionScore("T3_collaboration", policy.weight_t3_collaboration, None, "N/A", ()),
            DimensionScore("T4_integrity", policy.weight_t4_integrity, None, "N/A", ()),
            DimensionScore("T5_activity", policy.weight_t5_activity, None, "N/A", ()),
            DimensionScore("T6_peer_help", policy.weight_t6_peer_help, None, "N/A", ()),
        ]
        return {
            "trust_score": None,
            "raw_weighted_score": None,
            "trust_tier": "N/A",
            "behavioral_evidence_sufficient": False,
            "applicable_weight_sum": 0.0,
            "dimensions": {d.dimension: d.to_dict() for d in empty_dims},
        }

    min_n = policy.min_sample_size

    # --- T1 Identity & Affiliation (0.15): evaluate all active/inactive identities and take MAX (#21) ---
    t1_candidates: list[tuple[int, str]] = []
    if profile.community_role != "external":
        if not profile.role_active:
            t1_candidates.append((20, f"历史社区角色（{profile.community_role}）已失效"))
        elif profile.community_role in ("maintainer", "committer", "sig_member", "org_member"):
            t1_candidates.append((100, f"本仓有效社区角色：{profile.community_role}"))
        elif profile.community_role == "other_repo_role":
            t1_candidates.append((60, "同组织其他仓库有效社区角色"))

    if profile.affiliation_tier == "lead_org":
        t1_candidates.append((100, "主导单位已核实有效成员"))
    elif profile.affiliation_tier == "partner_org":
        t1_candidates.append((60, f"合作单位已核实有效成员（{profile.affiliation_type or 'partner'}）"))
    elif profile.affiliation_tier == "unrelated_or_expired":
        t1_candidates.append((20, "身份与当前仓库无关或已过期"))

    if profile.verified_external_expert:
        t1_candidates.append((60, "经核实的外部知名技术专家"))

    if not t1_candidates:
        t1_score: int | None = None
        t1_ev = "无可核实单位身份或社区正式角色，按 N/A 处理（不扣分）。"
    else:
        t1_score = max(sc for sc, _ in t1_candidates)
        top_reasons = [desc for sc, desc in t1_candidates if sc == t1_score]
        other_notes = [desc for sc, desc in t1_candidates if sc < t1_score]
        t1_ev = "；".join(top_reasons) + (f"（另有低档项未拉低最高档：{'; '.join(other_notes)}）" if other_notes else "") + "。"

    t1_sub = SubMetricScore("identity_affiliation", t1_score, _tier_label(t1_score), t1_ev)
    d_t1 = DimensionScore(
        "T1_identity",
        policy.weight_t1_identity,
        float(t1_score) if t1_score is not None else None,
        _tier_label(t1_score),
        (t1_sub,),
    )

    # --- T2 Delivery Performance (0.25): pr_completion + regression_residue + issue_validity ---
    pr_comp_score: int | None = None
    closed_prs = profile.closed_prs_total or 0
    merged_prs = profile.merged_prs_count
    if closed_prs < min_n or (merged_prs is None and profile.pr_completion_rate_decayed is None):
        pr_comp_ev = f"历史已结项且有合入统计的 PR 不足 {min_n} 个（当前已结项={closed_prs}），记 N/A。"
    else:
        rate, rate_mode = _select_rate(
            decayed_rate=profile.pr_completion_rate_decayed,
            profile_half_life=profile.decay_half_life_days_used,
            policy_half_life=policy.time_decay_half_life_days,
            numerator=merged_prs,
            denominator=closed_prs,
            metric_label="T2.pr_completion",
        )
        if rate is None:
            pr_comp_ev = "缺少合入分子计数，记 N/A。"
        else:
            if rate >= 0.80:
                pr_comp_score = 100
            elif rate >= 0.50:
                pr_comp_score = 60
            else:
                pr_comp_score = 20
            m_disp = str(merged_prs) if merged_prs is not None else "预聚合"
            pr_comp_ev = f"历史已结项 PR {closed_prs} 个（合入 {m_disp} 个），{rate_mode}达成率 {rate * 100:.1f}%。"

    reg_score: int | None = None
    merged_for_reg = merged_prs or 0
    if merged_for_reg < min_n or (
        profile.attributed_regressions_resolved == 0 and profile.attributed_regressions_unresolved == 0
    ):
        reg_ev = "已合入 PR 不足或无已确认归因的回归缺陷记录，记 N/A。"
    elif profile.attributed_regressions_unresolved > 0:
        reg_score = 20
        reg_ev = f"存在 {profile.attributed_regressions_unresolved} 项归因于历史合入且仍未解决的缺陷/回归。"
    else:
        reg_score = 60
        reg_ev = f"历史曾有 {profile.attributed_regressions_resolved} 项归因问题，均已修复或回滚。"

    iss_val_score: int | None = None
    decided_iss = profile.decided_issues_count or 0
    valid_iss = profile.valid_issues_count
    rej_iss = profile.rejected_or_throttled_issues_count
    if decided_iss < min_n or (valid_iss is None and profile.issue_validity_rate_decayed is None):
        iss_val_ev = f"已有明确有效/驳回结论的历史关闭 Issue 不足 {min_n} 个（当前={decided_iss}），记 N/A。"
    else:
        irate, irate_mode = _select_rate(
            decayed_rate=profile.issue_validity_rate_decayed,
            profile_half_life=profile.decay_half_life_days_used,
            policy_half_life=policy.time_decay_half_life_days,
            numerator=valid_iss,
            denominator=decided_iss,
            metric_label="T2.issue_validity",
        )
        if irate is None:
            iss_val_ev = "缺少有效 Issue 计数，记 N/A。"
        else:
            if irate >= 0.80:
                iss_val_score = 100
            elif irate >= 0.50:
                iss_val_score = 60
            else:
                iss_val_score = 20
            iss_val_ev = (
                f"已有明确结论的关闭 Issue {decided_iss} 个（有效 {valid_iss if valid_iss is not None else '-'} 个，"
                f"驳回/冗余占CI/限流 {rej_iss if rej_iss is not None else '-'} 个），{irate_mode}有效率 {irate * 100:.1f}%。"
            )

    t2_subs = (
        SubMetricScore("pr_completion", pr_comp_score, _tier_label(pr_comp_score), pr_comp_ev),
        SubMetricScore("regression_residue", reg_score, _tier_label(reg_score), reg_ev),
        SubMetricScore("issue_validity", iss_val_score, _tier_label(iss_val_score), iss_val_ev),
    )
    t2_vals = [s.score for s in t2_subs if s.score is not None]
    t2_dim_score = (sum(t2_vals) / len(t2_vals)) if t2_vals else None
    d_t2 = DimensionScore("T2_delivery", policy.weight_t2_delivery, t2_dim_score, _tier_label(t2_dim_score), t2_subs)

    # --- T3 Collaboration & Follow-up (0.20) ---
    act_n = profile.actionable_review_items_count or 0
    rt_score: int | None = None
    re_score: int | None = None
    if act_n < min_n:
        rt_ev = f"需要作者回应的评审/补证评论为 {act_n} 条（少于 {min_n}），记 N/A。"
        re_ev = rt_ev
    else:
        med_wd = profile.median_response_workdays
        if med_wd is None:
            rt_ev = "缺少工作日响应时长统计，记 N/A。"
        else:
            if med_wd <= 7.0:
                rt_score = 100
            elif med_wd <= 14.0:
                rt_score = 60
            else:
                rt_score = 20
            rt_ev = f"需回应事项 {act_n} 条，首次实质回应中位耗时 {med_wd:.1f} 个自然工作日。"

        if profile.effective_responses_count is None:
            re_ev = "缺少实质对题回应计数，记 N/A。"
        else:
            eff_rate = min(1.0, profile.effective_responses_count / act_n)
            if eff_rate >= 0.80:
                re_score = 100
            elif eff_rate >= 0.50:
                re_score = 60
            else:
                re_score = 20
            re_ev = f"需回应评论 {act_n} 条中实质响应 {profile.effective_responses_count} 条（{eff_rate * 100:.1f}%，已排除纯收到/表情与 /compile）。"

    foll_req = profile.followup_required_items_count or 0
    fc_score: int | None = None
    if foll_req < min_n or profile.followup_completed_items_count is None:
        fc_ev = f"需持续修改/补证事项为 {foll_req} 个（少于 {min_n}），记 N/A。"
    else:
        fc_rate = min(1.0, profile.followup_completed_items_count / foll_req)
        if fc_rate >= 0.80:
            fc_score = 100
        elif fc_rate >= 0.50:
            fc_score = 60
        else:
            fc_score = 20
        fc_ev = f"需持续跟进事项 {foll_req} 个，最终闭环 {profile.followup_completed_items_count} 个（{fc_rate * 100:.1f}%）。"

    t3_subs = (
        SubMetricScore("response_timeliness", rt_score, _tier_label(rt_score), rt_ev),
        SubMetricScore("response_effectiveness", re_score, _tier_label(re_score), re_ev),
        SubMetricScore("followup_completion", fc_score, _tier_label(fc_score), fc_ev),
    )
    t3_vals = [s.score for s in t3_subs if s.score is not None]
    t3_dim_score = (sum(t3_vals) / len(t3_vals)) if t3_vals else None
    d_t3 = DimensionScore("T3_collaboration", policy.weight_t3_collaboration, t3_dim_score, _tier_label(t3_dim_score), t3_subs)

    # --- T4 Integrity & Compliance (0.20) ---
    decl_n = profile.verifiable_declarations_count or 0
    incons_n = profile.inconsistent_declarations_count or 0
    decl_score: int | None = None
    if decl_n == 0:
        decl_ev = "无可核验的测试/签名/事实声明记录，记 N/A。"
    elif incons_n > 0:
        decl_score = 20
        decl_ev = f"核验 {decl_n} 项声明，发现 {incons_n} 项与日志/签名/代码事实不符。"
    else:
        decl_score = 100
        decl_ev = f"核验 {decl_n} 项声明，全部与事实一致。"

    comp_score: int | None = None
    if profile.compliance_status == "banned_or_revoked":
        comp_score = 20
        comp_ev = "存在严重违规记录（账号受限封禁或社区角色因违规撤销）。"
    elif profile.compliance_status == "active_violation":
        comp_score = 20
        notes_str = "；".join(profile.violation_notes[:3]) if profile.violation_notes else "存在未纠正的项目规则/限流违规"
        comp_ev = f"存在未纠正违规：{notes_str}。"
    elif profile.compliance_status == "violation_resolved":
        comp_score = 60
        comp_ev = "历史曾有规则提醒或轻微违规，但均已纠正。"
    else:
        comp_ev = "未发现已确认违规记录，按规则记 N/A（不虚抬总分）。"

    t4_subs = (
        SubMetricScore("declaration_consistency", decl_score, _tier_label(decl_score), decl_ev),
        SubMetricScore("compliance_record", comp_score, _tier_label(comp_score), comp_ev),
    )
    t4_vals = [s.score for s in t4_subs if s.score is not None]
    t4_dim_score = (sum(t4_vals) / len(t4_vals)) if t4_vals else None
    d_t4 = DimensionScore("T4_integrity", policy.weight_t4_integrity, t4_dim_score, _tier_label(t4_dim_score), t4_subs)

    # --- T5 Off-repo Community Activity (0.10) ---
    act_div_score: int | None = None
    act_dep_score: int | None = None
    if not profile.activity_types_count:
        act_div_ev = "暂无已绑定的代码仓外社区活动记录，记 N/A。"
        act_dep_ev = act_div_ev
    else:
        if profile.activity_types_count >= 3:
            act_div_score = 100
        elif profile.activity_types_count == 2:
            act_div_score = 60
        else:
            act_div_score = 20
        act_div_ev = f"已绑定参与 {profile.activity_types_count} 类社区活动。"
        if profile.activity_highest_depth in ("produced_outcome", "organized_or_mentored"):
            act_dep_score = 100
            act_dep_ev = f"活动最高投入度为 {profile.activity_highest_depth}（产出成果或担任导师/讲师）。"
        elif profile.activity_highest_depth == "participated":
            act_dep_score = 60
            act_dep_ev = "具备签到/结业等实际参与记录。"
        else:
            act_dep_ev = "未提供活动投入度档位，记 N/A。"

    t5_subs = (
        SubMetricScore("activity_diversity", act_div_score, _tier_label(act_div_score), act_div_ev),
        SubMetricScore("activity_depth", act_dep_score, _tier_label(act_dep_score), act_dep_ev),
    )
    t5_vals = [s.score for s in t5_subs if s.score is not None]
    t5_dim_score = (sum(t5_vals) / len(t5_vals)) if t5_vals else None
    d_t5 = DimensionScore("T5_activity", policy.weight_t5_activity, t5_dim_score, _tier_label(t5_dim_score), t5_subs)

    # --- T6 Peer Help (0.10) ---
    help_n = profile.peer_help_comments_count or 0
    help_acc = profile.peer_help_accepted_count or 0
    he_score: int | None = None
    hc_score: int | None = None
    if help_n < min_n:
        he_ev = f"他人事项中实质帮助评论为 {help_n} 条（少于 {min_n}），帮助有效性记 N/A。"
    else:
        hrate = min(1.0, help_acc / help_n)
        if hrate >= 0.80:
            he_score = 100
        elif hrate >= 0.50:
            he_score = 60
        else:
            he_score = 20
        he_ev = f"提供帮助评论 {help_n} 条，被确认或采纳 {help_acc} 次（{hrate * 100:.1f}%）。"

    if help_acc == 0:
        hc_ev = "暂无被确认或采纳的互助记录，帮助持续性记 N/A。"
    elif help_acc == 1:
        hc_score = 20
        hc_ev = "仅有 1 次被采纳的有效互助。"
    elif profile.peer_help_multi_thread_multi_week:
        hc_score = 100
        hc_ev = f"在多个不同线程且跨多周持续提供有效互助（共 {help_acc} 次）。"
    else:
        hc_score = 60
        hc_ev = f"提供 {help_acc} 次有效互助，集中在少数线程或同一周内。"

    t6_subs = (
        SubMetricScore("help_effectiveness", he_score, _tier_label(he_score), he_ev),
        SubMetricScore("help_continuity", hc_score, _tier_label(hc_score), hc_ev),
    )
    t6_vals = [s.score for s in t6_subs if s.score is not None]
    t6_dim_score = (sum(t6_vals) / len(t6_vals)) if t6_vals else None
    d_t6 = DimensionScore("T6_peer_help", policy.weight_t6_peer_help, t6_dim_score, _tier_label(t6_dim_score), t6_subs)

    all_dims = (d_t1, d_t2, d_t3, d_t4, d_t5, d_t6)
    evaluable = [d for d in all_dims if d.score is not None]
    weight_sum = sum(d.weight for d in evaluable)
    raw_weighted = (sum((d.score or 0.0) * d.weight for d in evaluable) / weight_sum) if weight_sum > 0 else None

    # Positive declaration consistency alone requires >= min_n closed history so newcomers don't cut queue,
    # whereas verified negative integrity (decl_score == 20 or comp_score is not None) ALWAYS takes effect immediately (#22)!
    has_closed_history = ((profile.closed_prs_total or 0) + (profile.decided_issues_count or 0)) >= min_n
    t4_qualifies_behavior = (comp_score is not None) or (decl_score == 20) or (decl_score is not None and has_closed_history)
    behavioral_sufficient = any(d.score is not None for d in (d_t2, d_t3, d_t6)) or t4_qualifies_behavior
    trust_score = round(raw_weighted, 2) if (raw_weighted is not None and behavioral_sufficient) else None

    return {
        "trust_score": trust_score,
        "raw_weighted_score": round(raw_weighted, 2) if raw_weighted is not None else None,
        "trust_tier": _tier_label(trust_score),
        "behavioral_evidence_sufficient": behavioral_sufficient,
        "applicable_weight_sum": round(weight_sum, 4),
        "dimensions": {d.dimension: d.to_dict() for d in all_dims},
    }


def evaluate_anti_abuse_signals(
    profile: ContributorProfile | None,
    policy: TrustGatePolicy,
) -> dict[str, Any]:
    """Run S1..S6 deterministic anti-abuse / community-thief detectors grounded in cann/ops-nn empirical patterns."""
    signals: list[dict[str, Any]] = []
    if profile is None:
        return {
            "risk_level": "none",
            "critical_count": 0,
            "primary_critical_count": 0,
            "warning_count": 0,
            "triggered_codes": [],
            "critical_codes": [],
            "warning_codes": [],
            "signals": [],
            "evidence_samples": [],
        }

    # S1: Machine burst submission cadence
    s1_sev = "none"
    if (
        profile.max_24h_submissions >= policy.burst_24h_critical
        or profile.sub_2min_intervals_count >= policy.sub_2min_critical
        or profile.paired_self_issue_pr_burst_count >= 5
    ):
        s1_sev = "critical"
    elif (
        profile.max_24h_submissions >= policy.burst_24h_warning
        or profile.sub_2min_intervals_count >= policy.sub_2min_warning
    ):
        s1_sev = "warning"
    signals.append(
        {
            "code": "S1_machine_burst",
            "severity": s1_sev,
            "metrics": {
                "max_24h_submissions": profile.max_24h_submissions,
                "sub_2min_intervals_count": profile.sub_2min_intervals_count,
                "paired_self_issue_pr_burst_count": profile.paired_self_issue_pr_burst_count,
            },
            "reason": (
                f"单日峰值提交 {profile.max_24h_submissions} 单，单日同类型 <2 分钟连续提交 {profile.sub_2min_intervals_count} 次"
                + (
                    f"，独立一对一自提 Issue 秒配 PR {profile.paired_self_issue_pr_burst_count} 组。"
                    if profile.paired_self_issue_pr_burst_count
                    else "。"
                )
            ),
        }
    )

    # S2: SIG open quota throttling / repeated submission under restriction
    open_iss = profile.open_issues_count or 0
    open_pr = profile.open_prs_count or 0
    at_cap = open_iss >= policy.sig_open_issues_cap or open_pr >= policy.sig_open_prs_cap
    s2_sev = "none"
    if profile.quota_throttled_count >= policy.quota_throttled_critical or (profile.quota_throttled_count >= 1 and at_cap):
        s2_sev = "critical"
    elif profile.quota_throttled_count >= 1 or at_cap:
        s2_sev = "warning"
    signals.append(
        {
            "code": "S2_quota_throttled",
            "severity": s2_sev,
            "metrics": {
                "quota_throttled_count": profile.quota_throttled_count,
                "open_issues_count": open_iss,
                "open_prs_count": open_pr,
                "at_or_above_sig_cap": at_cap,
            },
            "reason": (
                f"历史因触发 SIG 在途上限被维护者限流关单 {profile.quota_throttled_count} 单；"
                f"当前在途 Open Issue {open_iss}/{policy.sig_open_issues_cap}、Open PR {open_pr}/{policy.sig_open_prs_cap}。"
            ),
        }
    )

    # S3: Mass low-yield / rejected graveyard (never treats missing numerator as 0 merged #20!)
    closed_prs = profile.closed_prs_total or 0
    has_pr_outcome_counts = (
        profile.closed_unmerged_prs_count is not None or profile.merged_prs_count is not None
    )
    if closed_prs > 0 and has_pr_outcome_counts:
        unmerged_prs = (
            profile.closed_unmerged_prs_count
            if profile.closed_unmerged_prs_count is not None
            else max(0, closed_prs - (profile.merged_prs_count or 0))
        )
        pr_unmerged_rate = unmerged_prs / closed_prs
    else:
        unmerged_prs = 0
        pr_unmerged_rate = 0.0

    decided_iss = profile.decided_issues_count or 0
    has_iss_outcome_counts = (
        profile.rejected_or_throttled_issues_count is not None or profile.valid_issues_count is not None
    )
    if decided_iss > 0 and has_iss_outcome_counts:
        rej_iss = (
            profile.rejected_or_throttled_issues_count
            if profile.rejected_or_throttled_issues_count is not None
            else max(0, decided_iss - (profile.valid_issues_count or 0))
        )
        iss_rej_rate = rej_iss / decided_iss
    else:
        rej_iss = 0
        iss_rej_rate = 0.0

    s3_sev = "none"
    if (
        has_pr_outcome_counts
        and closed_prs >= policy.graveyard_min_closed_prs_critical
        and pr_unmerged_rate >= policy.graveyard_pr_unmerged_rate_critical
    ) or (
        has_iss_outcome_counts
        and decided_iss >= policy.graveyard_min_decided_issues_critical
        and iss_rej_rate >= policy.graveyard_issue_reject_rate_critical
    ):
        s3_sev = "critical"
    elif (
        has_pr_outcome_counts
        and closed_prs >= policy.graveyard_min_closed_prs_warning
        and pr_unmerged_rate >= policy.graveyard_pr_unmerged_rate_warning
    ) or (
        has_iss_outcome_counts
        and decided_iss >= policy.graveyard_min_decided_issues_warning
        and iss_rej_rate >= policy.graveyard_issue_reject_rate_warning
    ):
        s3_sev = "warning"
    signals.append(
        {
            "code": "S3_low_yield_graveyard",
            "severity": s3_sev,
            "metrics": {
                "closed_prs_total": closed_prs,
                "closed_unmerged_prs_count": unmerged_prs if has_pr_outcome_counts else None,
                "pr_unmerged_rate": round(pr_unmerged_rate, 4) if has_pr_outcome_counts else None,
                "decided_issues_count": decided_iss,
                "rejected_or_throttled_issues_count": rej_iss if has_iss_outcome_counts else None,
                "issue_reject_rate": round(iss_rej_rate, 4) if has_iss_outcome_counts else None,
            },
            "reason": (
                f"已结项 PR {closed_prs} 个中未合入关闭 {unmerged_prs if has_pr_outcome_counts else '未知'} 个（未合入率 {pr_unmerged_rate * 100:.1f}%）；"
                f"有明确结论的关闭 Issue {decided_iss} 个中被驳回/冗余占CI/限流清理 {rej_iss if has_iss_outcome_counts else '未知'} 个（废单率 {iss_rej_rate * 100:.1f}%）。"
            ),
        }
    )

    # S4: Automated /compile command hammering & cron polling
    s4_sev = "none"
    if (
        profile.max_compile_cmds_single_pr_no_commit >= policy.compile_repeat_critical
        or profile.hourly_cron_compile_detected
    ):
        s4_sev = "critical"
    elif (
        profile.max_compile_cmds_single_pr_no_commit >= policy.compile_repeat_warning
        or profile.fast_auto_compile_count >= policy.fast_auto_compile_warning
    ):
        s4_sev = "warning"
    signals.append(
        {
            "code": "S4_compile_command_abuse",
            "severity": s4_sev,
            "metrics": {
                "max_compile_cmds_single_pr_no_commit": profile.max_compile_cmds_single_pr_no_commit,
                "fast_auto_compile_count": profile.fast_auto_compile_count,
                "hourly_cron_compile_detected": profile.hourly_cron_compile_detected,
            },
            "reason": (
                f"单 PR 无新代码推送连刷 /compile 峰值 {profile.max_compile_cmds_single_pr_no_commit} 次，"
                f"建单秒刷 /compile {profile.fast_auto_compile_count} 次，"
                f"密集整点定时轮询刷门禁={'是' if profile.hourly_cron_compile_detected else '否'}。"
            ),
        }
    )

    # S5: Homogeneous template-cloning swarm
    tpl_size = profile.largest_template_cluster_size
    tpl_rej = profile.largest_template_cluster_reject_rate if profile.largest_template_cluster_reject_rate is not None else 0.0
    s5_sev = "none"
    if tpl_size >= policy.template_cluster_critical and tpl_rej >= policy.template_cluster_reject_rate_critical:
        s5_sev = "critical"
    elif tpl_size >= policy.template_cluster_warning and tpl_rej >= 0.40:
        s5_sev = "warning"
    signals.append(
        {
            "code": "S5_template_cloning",
            "severity": s5_sev,
            "metrics": {
                "largest_template_cluster_size": tpl_size,
                "largest_template_cluster_reject_rate": round(tpl_rej, 4),
                "largest_template_pattern": profile.largest_template_pattern,
            },
            "reason": (
                f"最大同骨架模板批量提交簇规模 {tpl_size} 单（簇内已证实未合入/驳回率 {tpl_rej * 100:.1f}%）"
                + (f"，典型骨架：{profile.largest_template_pattern}" if profile.largest_template_pattern else "")
                + "。"
            ),
        }
    )

    # S6: Cross-repo points farming footprint (corroborator / amplifier only)
    s6_sev = "none"
    farming_repos_n = len(profile.cross_repo_farming_repos)
    if profile.max_24h_forked_repos >= policy.cross_repo_forks_24h_critical and farming_repos_n >= 2:
        s6_sev = "critical"
    elif profile.max_24h_forked_repos >= policy.cross_repo_forks_24h_warning or farming_repos_n >= 2:
        s6_sev = "warning"
    signals.append(
        {
            "code": "S6_cross_repo_farming",
            "severity": s6_sev,
            "metrics": {
                "max_24h_forked_repos": profile.max_24h_forked_repos,
                "cross_repo_farming_repos": list(profile.cross_repo_farming_repos),
            },
            "reason": (
                f"近期公开跨仓摘要显示单日集中批量 Fork 峰值 {profile.max_24h_forked_repos} 个仓库，"
                f"外仓出现高频/秒刷异常行为的仓库 {farming_repos_n} 个"
                + (f"（{', '.join(profile.cross_repo_farming_repos[:4])}）" if farming_repos_n else "")
                + "。"
            ),
        }
    )

    crit_codes = [s["code"] for s in signals if s["severity"] == "critical"]
    warn_codes = [s["code"] for s in signals if s["severity"] == "warning"]

    # Primary repo-level criticals (excluding corroborative S6)
    primary_crit_count = sum(1 for c in crit_codes if c != "S6_cross_repo_farming")
    # Substantive quality/abuse criticals (S2, S3, S4, S5): even a single critical here demands manual hold (`elevated`),
    # whereas S1 (CLI/Agent cadence) alone without quality/abuse problems remains `watch` (#02)!
    substantive_crit_codes = [c for c in crit_codes if c not in ("S1_machine_burst", "S6_cross_repo_farming")]
    non_cadence_warnings = [c for c in warn_codes if c not in ("S1_machine_burst", "S6_cross_repo_farming")]

    # Note (#13): S1 + S6 alone (without any S2/S3/S4/S5 quality or abuse signal in the target repo) reaches at most `elevated`
    # rather than `critical` auto-intercept, preventing unverified issue bursts + remote activity from auto-blocking without quality evidence.
    has_repo_quality_or_abuse_signal = bool(substantive_crit_codes or non_cadence_warnings)

    if len(crit_codes) >= 2 and primary_crit_count >= 1 and (primary_crit_count >= 2 or has_repo_quality_or_abuse_signal):
        risk_level = "critical"
    elif primary_crit_count == 1 and len(warn_codes) >= 2 and has_repo_quality_or_abuse_signal:
        risk_level = "critical"
    elif substantive_crit_codes or (len(crit_codes) >= 2) or (len(crit_codes) == 1 and non_cadence_warnings) or len(non_cadence_warnings) >= 2:
        risk_level = "elevated"
    elif len(crit_codes) >= 1 or len(warn_codes) >= 1:
        risk_level = "watch"
    else:
        risk_level = "none"

    return {
        "risk_level": risk_level,
        "critical_count": len(crit_codes),
        "primary_critical_count": primary_crit_count,
        "warning_count": len(warn_codes),
        "triggered_codes": crit_codes + warn_codes,
        "critical_codes": crit_codes,
        "warning_codes": warn_codes,
        "signals": signals,
        "evidence_samples": list(profile.evidence_samples[:12]),
    }


def evaluate_admission_verdict(
    *,
    work_item: WorkItem,
    profile: ContributorProfile | None,
    trust_result: dict[str, Any],
    anti_abuse: dict[str, Any],
    policy: TrustGatePolicy,
    author_evidence_complete: bool = True,
    snapshot_fresh: bool | None = None,
    llm_cues: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Produce deterministic 3-tier verdict (`intercept` | `defer` | `admit`), Compile gate recommendation,
    static-check remediation flywheel credit, and Maintainer queue digest."""
    trust_score: float | None = trust_result["trust_score"]
    beh_sufficient: bool = trust_result["behavioral_evidence_sufficient"]
    t1_score = trust_result["dimensions"]["T1_identity"]["score"]
    t3_score = trust_result["dimensions"]["T3_collaboration"]["score"]
    sc: StaticCheckContext = work_item.static_check

    # Exemption strictly limited to active repository maintainer / committer (#02)
    is_authoritative_core = bool(
        profile is not None
        and profile.role_active
        and profile.community_role in ("maintainer", "committer")
        and profile.compliance_status not in ("active_violation", "banned_or_revoked")
    )
    is_verified_expert = bool(
        profile is not None
        and profile.verified_external_expert
        and profile.compliance_status not in ("active_violation", "banned_or_revoked")
    )

    verified_remediation = sc.is_verified_remediation()
    contradictory_remediation_claim = (sc.status == "remediated_pass" and not verified_remediation)

    reasons: list[str] = []
    static_check_credit_applied = False

    # 1. Hard INTERCEPT redlines: external compound critical risk is NEVER waived by high historical T (#02)!
    hard_compliance_block = bool(
        profile is not None and profile.compliance_status in ("banned_or_revoked", "active_violation")
    )
    compound_thief_block = bool(
        not is_authoritative_core and anti_abuse["risk_level"] == "critical"
    )

    if hard_compliance_block or compound_thief_block:
        verdict = "intercept"
        queue_priority = "rejected_at_gate"
        compile_gate = "block_compile"
        archetype = "suspected_points_farmer" if compound_thief_block else "compliance_restricted_account"
        if hard_compliance_block and profile is not None:
            note_txt = "；".join(profile.violation_notes[:2]) if profile.violation_notes else profile.compliance_status
            reasons.append(f"命中 T4 守规红线（{note_txt}）")
        if compound_thief_block:
            reasons.append(
                f"命中复合型低可信刷单特征（危急信号：{', '.join(anti_abuse['critical_codes'])}"
                + (f"；预警：{', '.join(anti_abuse['warning_codes'])}" if anti_abuse["warning_codes"] else "")
                + "）"
            )
    else:
        # 2. Check DEFER conditions (#02 & R2-12: substantive elevated/S4 abuse ALWAYS holds for manual review, even for core members;
        #    normal S1 high-output batch PRs by maintainers stay `watch` and are never deferred!)
        low_trust_flag = beh_sufficient and trust_score is not None and trust_score < policy.trust_defer_threshold
        elevated_abuse_flag = (
            anti_abuse["risk_level"] == "elevated"
            or (
                is_authoritative_core
                and anti_abuse["risk_level"] == "critical"
                and "S4_compile_command_abuse" in anti_abuse["critical_codes"]
            )
        )
        unremediated_static_low_collab = (
            sc.status == "failed_pending"
            and t3_score is not None
            and t3_score < 50.0
        )

        needs_defer = low_trust_flag or elevated_abuse_flag or unremediated_static_low_collab

        if (
            needs_defer
            and policy.enable_static_check_credit_flywheel
            and verified_remediation
            and not elevated_abuse_flag
            and anti_abuse["critical_count"] == 0
        ):
            verdict = "admit"
            queue_priority = "normal"
            compile_gate = "standard_queue"
            archetype = "remediated_low_trust_contributor"
            static_check_credit_applied = True
            reasons.append(
                f"历史信誉偏低（T={trust_score}），但本次已真实修复全部 {sc.findings_resolved}/{sc.findings_total} 项静态检查问题（0 忽略），触发履约加分飞轮恢复常规待审队列"
            )
        elif needs_defer:
            verdict = "defer"
            queue_priority = "lowest_defer"
            compile_gate = "hold_manual_review"
            archetype = "low_trust_deferred_contributor"
            if low_trust_flag:
                reasons.append(f"历史行为可信分偏低（T={trust_score} < {policy.trust_defer_threshold:.0f}）")
            if elevated_abuse_flag:
                reasons.append(f"存在显著异常提交/门禁风险信号（{', '.join(anti_abuse['triggered_codes'])}），需人工把关")
            if unremediated_static_low_collab:
                reasons.append(f"本次静态检查仍未修复且历史协作响应分偏低（T3={t3_score}）")
            if contradictory_remediation_claim:
                reasons.append("静态检查声明 remediated_pass 但缺乏完整修复计数证据（零发现/部分修复/含忽略），不予豁免人工把关")
            reasons.append("建议排至评审队列末尾并暂缓自动触发 Compile，交由 Maintainer 查看履约画像后决定")
        else:
            # 3. ADMIT: subdivide into expedite vs normal, guarded by freshness & completeness (#01, #02, #03)
            verdict = "admit"
            if is_authoritative_core:
                queue_priority = "expedite"
                compile_gate = "prioritize_compile"
                archetype = "core_maintainer_or_committer"
                reasons.append(f"本仓权威在任社区成员（{profile.community_role if profile else 'core'}，T1=100）")
            elif is_verified_expert and anti_abuse["critical_count"] == 0 and author_evidence_complete:
                queue_priority = "expedite"
                compile_gate = "prioritize_compile"
                archetype = "verified_external_expert"
                reasons.append("经核实的外部知名技术专家提交，未见机器刷单特征，优先交维护者关注")
            elif (
                beh_sufficient
                and trust_score is not None
                and trust_score >= policy.trust_expedite_threshold
                and anti_abuse["critical_count"] == 0
                and author_evidence_complete
            ):
                queue_priority = "expedite"
                compile_gate = "prioritize_compile"
                archetype = "high_trust_contributor"
                reasons.append(f"历史交付与协作记录优秀（T={trust_score} >= {policy.trust_expedite_threshold:.0f}），快照新鲜完整且零危急刷单信号")
            elif (
                policy.enable_static_check_credit_flywheel
                and verified_remediation
                and (trust_score is not None and trust_score >= policy.trust_static_credit_expedite_threshold)
                and anti_abuse["critical_count"] == 0
                and anti_abuse["warning_count"] == 0
                and author_evidence_complete
            ):
                queue_priority = "expedite"
                compile_gate = "prioritize_compile"
                archetype = "trusted_contributor_with_static_credit"
                static_check_credit_applied = True
                reasons.append(
                    f"历史信誉良好（T={trust_score}）且本次真实修复全部 {sc.findings_resolved}/{sc.findings_total} 项静态检查问题，提升评审与 Compile 触发优先级"
                )
            elif not beh_sufficient and t1_score is None:
                queue_priority = "normal"
                compile_gate = "standard_queue"
                archetype = "cold_start_newcomer"
                reasons.append("历史已结项样本不足（T=N/A 冷启动新人），未见异常高频刷单信号，按常规准入公平进入后续内容与静态检查")
            else:
                queue_priority = "normal"
                compile_gate = "standard_queue"
                archetype = "regular_contributor"
                if (
                    beh_sufficient
                    and trust_score is not None
                    and trust_score >= policy.trust_expedite_threshold
                    and not author_evidence_complete
                ):
                    reasons.append(
                        f"历史可信分较高（T={trust_score}），但画像快照失鲜（fresh={snapshot_fresh}）或该账号历史/评论详情仅抽样未全量覆盖，稳健取消自动优先放行并按常规队列处理"
                    )
                else:
                    reasons.append(
                        f"常规信誉贡献者（T={trust_score if trust_score is not None else 'N/A'}），未命中拦截或延后红线，正常进入待审队列"
                    )
                if contradictory_remediation_claim:
                    reasons.append("静态检查声明 remediated_pass 但修复计数不完整，未授予额外优先级加成")

    skill_feedback_observation: dict[str, Any] = {
        "static_check_status": sc.status,
        "verified_remediation": verified_remediation,
        "skill_id": sc.skill_id,
        "findings_total": sc.findings_total,
        "findings_resolved": sc.findings_resolved,
        "findings_ignored": sc.findings_ignored,
        "high_trust_ignored_bot_signal": bool(
            sc.status == "ignored_all_bot_findings"
            and ((trust_score is not None and trust_score >= 70.0) or is_authoritative_core)
        ),
    }

    kind_cn = "PR" if work_item.kind == "pr" else "Issue"
    verdict_cn = {
        "intercept": "建议拦截（INTERCEPT）",
        "defer": "建议置后评审并暂缓 Compile（DEFER）",
        "admit": "建议准入（ADMIT · 优先）" if queue_priority == "expedite" else "建议准入（ADMIT · 常规）",
    }[verdict]
    t_disp = f"{trust_score:.1f}" if trust_score is not None else "N/A（冷启动/不扣分）"

    executive_summary = (
        f"[{verdict_cn}] {work_item.repository} {kind_cn} #{work_item.number}（提交者 @{work_item.author}）："
        f"可信画像 T={t_disp}，反刷单风险={anti_abuse['risk_level']}，"
        f"队列优先级={queue_priority}，门禁建议={compile_gate}。"
        f"核心依据：{'；'.join(reasons)}。"
    )

    maintainer_queue_digest = {
        "contributor_handle": work_item.author,
        "contributor_archetype": archetype,
        "trust_score_display": t_disp,
        "static_check_fulfillment": sc.status,
        "static_check_credit_applied": static_check_credit_applied,
        "historical_delivery_brief": (
            trust_result["dimensions"]["T2_delivery"]["sub_metrics"][0]["evidence"]
            if trust_result["dimensions"]["T2_delivery"]["sub_metrics"]
            else "暂无历史 PR 交付记录。"
        ),
        "historical_issue_brief": (
            trust_result["dimensions"]["T2_delivery"]["sub_metrics"][2]["evidence"]
            if len(trust_result["dimensions"]["T2_delivery"]["sub_metrics"]) >= 3
            else "暂无历史 Issue 结论记录。"
        ),
        "recommended_maintainer_action": {
            "intercept": "建议在准入口拦截退回或按 SIG 在途配额规范提示先闭环存量单，不分配评审人与 Compile 算力。",
            "defer": "建议置入评审队列末尾，暂不自动触发 Compile；待维护者快速抽检本次静态检查与改动价值后再决定。",
            "admit": (
                "高信誉/已履约提交，建议在评审队列中优先排期并放行/代触发 Compile。"
                if queue_priority == "expedite"
                else "建议按常规流程进入后续内容检查（Slop/静态检查）与标准评审队列。"
            ),
        }[verdict],
    }

    return {
        "verdict": verdict,
        "queue_priority": queue_priority,
        "compile_gate_recommendation": compile_gate,
        "contributor_archetype": archetype,
        "static_check_credit_applied": static_check_credit_applied,
        "decision_reasons": reasons,
        "maintainer_queue_digest": maintainer_queue_digest,
        "skill_feedback_observation": skill_feedback_observation,
        "llm_submission_cues": llm_cues or [],
        "executive_summary": executive_summary,
    }
