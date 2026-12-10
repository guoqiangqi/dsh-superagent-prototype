"""Structured errors for the contributor trust gate worker."""

from __future__ import annotations


class TrustGateError(Exception):
    """Domain error mapped across the Node <-> Python JSONL bridge."""

    def __init__(self, message: str, *, code: str = "input_error", retryable: bool = False) -> None:
        super().__init__(message)
        self.code = code
        self.retryable = retryable
