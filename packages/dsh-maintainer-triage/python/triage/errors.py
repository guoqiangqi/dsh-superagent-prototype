"""Structured errors raised by the maintainer triage engine."""


class TriageError(Exception):
    def __init__(self, message: str, *, code: str = "triage_error", retryable: bool = False) -> None:
        super().__init__(message)
        self.code = code
        self.retryable = retryable
