"""Exchange one contributor trust gate evaluation and optional bounded LLM assists over JSON Lines."""

from __future__ import annotations

import json
from pathlib import Path
import re
import sys
from typing import Any

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))

from trust_gate.errors import TrustGateError
from trust_gate.hybrid import evaluate_contributor_trust_gate

_SURROGATE_RE = re.compile(r"[\ud800-\udfff]")


def _contains_surrogate(obj: Any) -> bool:
    if isinstance(obj, str):
        return bool(_SURROGATE_RE.search(obj))
    if isinstance(obj, list):
        return any(_contains_surrogate(v) for v in obj)
    if isinstance(obj, dict):
        return any(_contains_surrogate(k) or _contains_surrogate(v) for k, v in obj.items())
    return False


def read_message(failure: str) -> dict[str, Any]:
    raw_line = sys.stdin.buffer.readline()
    if not raw_line:
        raise TrustGateError("桥接输入流提前结束。", code=failure, retryable=failure != "input_error")
    try:
        message = json.loads(raw_line.decode("utf-8"))
        if isinstance(message, dict):
            if _contains_surrogate(message):
                raise TrustGateError(
                    "桥接消息包含非法孤立 UTF-16 代理项字符。",
                    code=failure,
                    retryable=failure != "input_error",
                )
            return message
    except (ValueError, RecursionError):
        pass
    raise TrustGateError(
        "桥接消息须为 UTF-8 JSON 对象。",
        code=failure,
        retryable=failure != "input_error",
    )


def send_message(kind: str, **fields: Any) -> None:
    encoded = (json.dumps({"type": kind, **fields}, ensure_ascii=False) + "\n").encode(
        "utf-8", errors="replace"
    )
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


def main() -> int:
    try:
        request = read_message("input_error")
        op = request.get("op")
        if op not in ("evaluate", "deterministic"):
            raise TrustGateError("op 须为 evaluate 或 deterministic。", code="input_error")
        task = request.get("input")
        if not isinstance(task, dict):
            raise TrustGateError("input 须为 JSON 对象。", code="input_error")

        if op == "deterministic":
            task = {**task, "llm_mode": "deterministic"}

        def model_callback(stage: str, system: str, payload: dict[str, Any]) -> dict[str, Any]:
            send_message("model_request", stage=stage, system=system, payload=payload)
            reply = read_message("model_bridge")
            msg_type = reply.get("type")
            if msg_type == "model_response" and isinstance(reply.get("result"), dict):
                return reply["result"]
            if msg_type == "model_error":
                raise TrustGateError(
                    str(reply.get("message") or "模型调用失败，触发确定性降级。"),
                    code=str(reply.get("code") or "model_error"),
                    retryable=True,
                )
            raise TrustGateError("宿主返回了无效的模型桥接消息。", code="model_bridge", retryable=True)

        result = evaluate_contributor_trust_gate(
            task,
            model_callback=None if op == "deterministic" else model_callback,
        )
        send_message("result", result=result)
        return 0
    except TrustGateError as exc:
        send_message(
            "error",
            error={
                "message": str(exc),
                "code": exc.code,
                "retryable": exc.retryable,
            },
        )
        return 1
    except Exception as exc:  # pragma: no cover - defensive last resort
        send_message(
            "error",
            error={
                "message": f"准入评估引擎未预期异常：{type(exc).__name__}",
                "code": "worker_error",
                "retryable": False,
            },
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
