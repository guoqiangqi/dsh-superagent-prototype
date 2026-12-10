"""Step 1 (Find Scope): resolve deduplicated triage candidates while preserving dual governance roles."""

from __future__ import annotations

from dataclasses import replace

from .models import MaintainerProfile, ROLE_PRIORITY, RepoContext, VALID_ROLES, handle_key


def build_candidate_pool(context: RepoContext) -> list[MaintainerProfile]:
    """Assemble primary candidate profiles strictly from the authoritative Scope.

    v0.6.0 & P1-07 invariants:
    - Probationary `candidate_committers` NEVER enter this primary assignable pool; they are paired
      exclusively into `co_reviewers` when at least one A/B formal owner is recommended.
    - Community `scope.contributors` (intake-guard L2 tier) do NOT enter the primary assignable pool
      unless they independently qualified in `scope.related_contributors` from verified repo history.
    - Respects `context.strict_case_gitcode_id` when matching governance roster entries to profiles.
    - Dual-hat SIG Maintainer + repo Committer preserves `roles=('maintainer', 'committer')`.
    """
    strict_case = context.strict_case_gitcode_id
    formal_keys = {
        handle_key(h, strict_case=strict_case)
        for h in (*context.scope.committers, *context.scope.maintainers)
    }
    # P1-01: Unpromoted probationary `candidate_committers` MUST NEVER enter the primary assignable pool
    # (neither via overlapping `related_contributors` history nor via `profiles`-only fallback).
    candidate_keys = {
        handle_key(c.gitcode_id, strict_case=strict_case)
        for c in context.candidate_committers
    }

    role_entries: list[tuple[str, str, str]] = [
        *((handle, "committer", "owners_committer") for handle in context.scope.committers),
        *((handle, "maintainer", "sig_maintainer") for handle in context.scope.maintainers),
        *(
            (handle, "historical_related", "historical_related")
            for handle in context.scope.related_contributors
            if handle_key(handle, strict_case=strict_case) not in formal_keys
            and handle_key(handle, strict_case=strict_case) not in candidate_keys
        ),
    ]

    if not role_entries:
        # P1-07: When an authoritative Scope/OWNERS/sig_roster was explicitly supplied (even if empty!),
        # NEVER fall back to cached `context.profiles` and resurrect revoked members.
        if context.scope_authoritative:
            return []
        return sorted(
            (
                p
                for p in context.profiles.values()
                if p.role in VALID_ROLES and handle_key(p.handle, strict_case=strict_case) not in candidate_keys
            ),
            key=lambda p: (ROLE_PRIORITY.get(p.role, 99), handle_key(p.handle, strict_case=strict_case)),
        )

    roles_by_key: dict[str, list[str]] = {}
    canonical_handle: dict[str, str] = {}
    sources_by_key: dict[str, list[str]] = {}

    for handle, role, source in role_entries:
        key = handle_key(handle, strict_case=strict_case)
        canonical_handle.setdefault(key, handle)
        sources_by_key.setdefault(key, [])
        if source not in sources_by_key[key]:
            sources_by_key[key].append(source)
        roles_by_key.setdefault(key, [])
        if role not in roles_by_key[key]:
            roles_by_key[key].append(role)

    def _primary_role(key: str) -> tuple[str, tuple[str, ...]]:
        # P1-07: Formal roles come EXCLUSIVELY from `context.scope`; cached `existing.roles`
        # must NEVER re-grant an explicitly revoked role (such as a revoked SIG Maintainer).
        dedup = tuple(dict.fromkeys(roles_by_key[key]))
        if "maintainer" in dedup and "committer" in dedup:
            return "maintainer", ("maintainer", "committer", *(r for r in dedup if r not in ("maintainer", "committer")))
        primary = min(dedup, key=lambda r: ROLE_PRIORITY[r])
        return primary, dedup

    pool: list[MaintainerProfile] = []
    for key in sorted(roles_by_key, key=lambda k: (min(ROLE_PRIORITY[r] for r in roles_by_key[k]), k.lower(), k)):
        existing = context.profiles.get(key)
        primary_role, all_roles = _primary_role(key)
        sources = tuple(sources_by_key[key])
        if existing is not None:
            pool.append(
                replace(
                    existing,
                    handle=canonical_handle[key],
                    role=primary_role,
                    roles=all_roles,
                    scope_sources=sources,
                )
            )
        else:
            handle = canonical_handle[key]
            pool.append(
                MaintainerProfile(
                    handle=handle,
                    display_name=handle,
                    role=primary_role,
                    roles=all_roles,
                    scope_sources=sources,
                    profile_missing=True,
                )
            )

    return pool
