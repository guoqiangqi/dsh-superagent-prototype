"""Stateless contributor trust profile (VIT-T) & anti-abuse admission gate engine."""

from .errors import TrustGateError
from .hybrid import evaluate_contributor_trust_gate

__all__ = ["TrustGateError", "evaluate_contributor_trust_gate"]
