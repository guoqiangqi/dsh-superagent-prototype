"""Exchange one maintainer triage recommendation and optional LLM assists over JSON Lines."""

from __future__ import annotations

import json
from pathlib import Path
import sys
from typing import Any

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))

from triage.errors import TriageError
from triage.hybrid import recommend_assignees


def read_message(failure: str) -> dict[str, Any]:
    raw_line = sys.stdin.buffer.readline()
    if not raw_line:
        raise TriageError("桥接输入流提前结束。", code=failure, retryable=failure != "input_error")
    try:
        message = json.loads(raw_line.decode("utf-8"))
        if isinstance(message, dict):
            return message
    except (ValueError, RecursionError):
        pass
    raise TriageError(
        "桥接消息须为 UTF-8 JSON 对象。",
        code=failure,
        retryable=failure != "input_error",
    )


def send_message(kind: str, **fields: Any) -> None:
    encoded = (json.dumps({"type": kind, **fields}, ensure_ascii=False) + "\n").encode("utf-8")
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


def main() -> int:
    try:
        request = read_message("input_error")
        op = request.get("op")
        if op not in ("recommend", "deterministic"):
            raise TriageError("op 须为 recommend 或 deterministic。", code="input_error")
        task = request.get("input")
        if not isinstance(task, dict):
            raise TriageError("input 须为 JSON 对象。", code="input_error")

        if op == "deterministic":
            task = {**task, "llm_mode": "deterministic"}

        def model_callback(stage: str, system: str, payload: dict[str, Any]) -> dict[str, Any]:
            send_message("model_request", stage=stage, system=system, payload=payload)
            reply = read_message("model_bridge")
            msg_type = reply.get("type")
            if msg_type == "model_response" and isinstance(reply.get("result"), dict):
                return reply["result"]
            if msg_type == "model_error":
                raise TriageError(
                    str(reply.get("message") or "模型调用失败，触发确定性降级。"),
                    code=str(reply.get("code") or "model_error"),
                    retryable=True,
                )
            raise TriageError("宿主返回了无效的模型桥接消息。", code="model_bridge", retryable=True)

        result = recommend_assignees(
            task,
            model_callback=None if op == "deterministic" else model_callback,
        )
        send_message("result", result=result)
        return 0
    except TriageError as exc:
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
                "message": f"分诊引擎未预期异常：{type(exc).__name__}",
                "code": "worker_error",
                "retryable": False,
            },
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
