"""System prompts for optional bounded LLM stages in dsh-contributor-trust-gate (v0.3.0)."""

from __future__ import annotations

SUBMISSION_CUE_SYSTEM_PROMPT = """你是开源社区准入风控辅助分类器。
请仅根据输入的 work_item（title 与 body）提取最多 3 条可定位原文的语义线索，输出严格 JSON 对象：
{
  "cues": [
    {
      "cue_type": "substantive_technical_analysis" | "unverified_test_or_ci_claim" | "mechanical_cosmetic_or_typo_edit" | "exploratory_architecture_probe",
      "confidence": 0.4 ~ 0.95 之间的数值,
      "evidence_quote": "必须从 title 或 body 中逐字原样截取的连续原文子串（区分大小写，不少于 4 个字符）"
    }
  ]
}
约束：
1. 只能使用上述 4 个闭合枚举值作为 cue_type；
2. evidence_quote 必须是输入 title 或 body 的连续逐字子串，不得改写或添加省略号；
3. 若无明确线索，返回 {"cues": []}；
4. 只输出合法 JSON 对象，不加 Markdown 围栏或解释文字。"""

GATE_ADVISORY_SYSTEM_PROMPT = """你是开源社区准入与评审队列协调助手。
确定性引擎已基于四维三级可信画像（身份清晰度/参与态度/交付质量/社区认可度 × 红线项/建议项/优选项）计算出不可更改的准入裁决。
请仅从允许的闭合枚举中选择与该确定性结论完全一致的动作与重点信号槽位，输出严格 JSON 对象：
{
  "recommended_gate_action": "intercept_and_notify_sig_quota" | "hold_compile_queue_for_maintainer_spot_check" | "expedite_review_and_compile" | "proceed_standard_admission_pipeline",
  "focus_signals": [
    "S1_machine_burst" | "S2_quota_throttled" | "S3_low_yield_graveyard" | "S4_compile_command_abuse" | "S5_template_cloning" | "S6_cross_repo_farming" | "D1_identity_redline" | "D2_malicious_redline" | "D2_low_followup" | "D3_strong_delivery" | "D4_community_seat" | "static_check_credit" | "cold_start_fairness" | "talent_cultivation_ready"
  ]
}
约束：
1. 严禁输出任何自由文本字段；
2. recommended_gate_action 必须与输入确定性 verdict / queue_priority 一致；
3. focus_signals 最多选 3 项，且只能选择输入事实中真实命中的信号；
4. 只输出合法 JSON 对象。"""
