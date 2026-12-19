"""Provider selection, prioritization, fallback, and retry."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple, Any, Union

from ..providers.base import (
    ChatMessage,
    CompletionRequest,
    CompletionResult,
    LLMProvider,
    ProviderConfig,
    ProviderHealth,
    ProviderHealthStatus,
)
from ..providers.registry import ProviderRegistry, get_provider_registry
from ..providers.cli_llm import ProviderLimitError
from ..providers import accounts
from . import switching
from .capacity import clear_limit, observe_worker_capacity, record_limit
from .native_sessions import clear_native_session, get_native_session, save_native_session

logger = logging.getLogger(__name__)

# Per-user round-robin cursor for ROUTING_STRATEGY=round_robin
_rr_index: Dict[int, int] = {}

# In-memory cache for provider health statuses: (monotonic_ts, status) (A-MED-01).
# Non-healthy statuses expire after 45s so a transient failure never permanently poisons a provider.
_HEALTH_NEGATIVE_TTL_S = 45.0
_provider_health_cache: Dict[str, Tuple[float, ProviderHealthStatus]] = {}


def _cached_health(provider_id: str) -> Optional[ProviderHealthStatus]:
    entry = _provider_health_cache.get(provider_id)
    if entry is None:
        return None
    if isinstance(entry, tuple):
        ts, status = entry
        if status != ProviderHealthStatus.HEALTHY and (time.monotonic() - ts) >= _HEALTH_NEGATIVE_TTL_S:
            _provider_health_cache.pop(provider_id, None)
            return None
        return status
    return entry


def invalidate_health_cache(provider_id: Optional[str] = None) -> None:
    """Clear cached health status for one provider or all providers."""
    if provider_id is None:
        _provider_health_cache.clear()
    else:
        _provider_health_cache.pop(provider_id, None)
# Moving average per (provider, lane). A 30 s planner call must not make the same
# provider look slow for a 2 s quick answer.
_response_times: Dict[Tuple[str, str], float] = {}


def call_lane(quick: bool, read_workspace: Optional[str], tier: Optional[str]) -> str:
    return tier or ("ask" if read_workspace else "quick" if quick else "default")
# Measured Windows median cold-start priors (ms) before live samples arrive.
_DEFAULT_LATENCY_MS: Dict[str, float] = {
    "claude-cli": 3200.0,
    "codex-cli": 6800.0,
    "gemini-cli": 10200.0,
}


@dataclass
class RoutingDecision:
    provider_id: str
    model: str
    reason: str
    attempts: int = 1
    fallbacks_used: List[str] = field(default_factory=list)
    routing_strategy: str = "auto"


class ProviderRouter:
    """
    Selects LLM providers by priority, runs health-aware fallback chains,
    and applies retry with exponential backoff.
    """

    def __init__(
        self,
        registry: Optional[ProviderRegistry] = None,
        max_retries: int = 3,
        retry_base_delay: float = 0.5,
    ) -> None:
        self.registry = registry or get_provider_registry()
        self.max_retries = max_retries
        self.retry_base_delay = retry_base_delay

    async def health_check_all(
        self, configs: List[ProviderConfig]
    ) -> List[ProviderHealth]:
        async def probe(impl, cfg):
            try:
                return await impl.health_check(cfg)
            except Exception:
                # A failed launcher must not hide the other available CLIs.
                logger.warning("Provider health check failed for %s", cfg.provider_id)
                return ProviderHealth(cfg.provider_id, ProviderHealthStatus.UNAVAILABLE,
                                      message="Provider health check failed.")

        tasks = []
        for cfg in configs:
            impl = self.registry.get(cfg.provider_id)
            if impl:
                tasks.append(probe(impl, cfg))
        if not tasks:
            return []
        selected = accounts.active.copy()
        results = await asyncio.gather(*tasks)
        now = time.monotonic()
        for h in results:
            slug = h.provider_id.removesuffix("-cli")
            if selected.get(slug, "default") == accounts.active.get(slug, "default"):
                _provider_health_cache[h.provider_id] = (now, h.status)
        return results

    def order_configs(
        self,
        configs: List[ProviderConfig],
        routing_strategy: str = "auto",
        user_id: int = 0,
        preferred_provider_id: Optional[str] = None,
        lane: str = "default",
    ) -> List[ProviderConfig]:
        """Order enabled configs per orchestrator routing strategy (CRIT-005)."""
        enabled = [
            c
            for c in configs
            if c.enabled
            and (
                c.api_key
                or (c.extra or {}).get("oauth")
                or (c.extra or {}).get("cli_subscription")
            )
        ]
        strategy = (routing_strategy or "auto").lower().replace("-", "_")
        
        # Filter out exhausted configs
        valid_configs = [
            c for c in enabled
            if (c.extra or {}).get("quota_status") != "exhausted"
        ]

        available = [
            c for c in valid_configs
            if _cached_health(c.provider_id) not in (ProviderHealthStatus.UNAVAILABLE, ProviderHealthStatus.DEGRADED)
        ]
        unavailable = [
            c for c in valid_configs
            if _cached_health(c.provider_id) in (ProviderHealthStatus.UNAVAILABLE, ProviderHealthStatus.DEGRADED)
        ]

        is_warn = lambda c: 1 if (c.extra or {}).get("quota_status") == "warn" else 0

        if strategy in ("least_cost", "least-cost"):
            ordered_available = sorted(available, key=lambda c: (is_warn(c), c.cost_per_1k_tokens, c.priority))
        elif strategy in ("fastest", "fast"):
            latencies = {
                c.provider_id: _response_times.get(
                    (c.provider_id, lane),
                    _DEFAULT_LATENCY_MS.get(c.provider_id, float(c.priority * 300)),
                )
                for c in available
            }
            ordered_available = sorted(available, key=lambda c: (is_warn(c), latencies.get(c.provider_id, 9999), c.priority))
        elif strategy == "lead":
            # The strongest agent leads; one near its limit goes after the others.
            from .lead import LEAD_RANK
            ordered_available = sorted(available, key=lambda c: (is_warn(c), LEAD_RANK.get(c.provider_id, 9), c.priority))
        elif strategy in ("round_robin", "round-robin"):
            normal_available = [c for c in available if (c.extra or {}).get("quota_status") != "warn"]
            warn_available = [c for c in available if (c.extra or {}).get("quota_status") == "warn"]
            if not normal_available:
                ordered_available = []
            else:
                idx = _rr_index.get(user_id, 0) % len(normal_available)
                _rr_index[user_id] = idx + 1
                ordered_available = normal_available[idx:] + normal_available[:idx]
            ordered_available = ordered_available + sorted(warn_available, key=lambda c: c.priority)
        else:
            ordered_available = sorted(available, key=lambda c: (is_warn(c), c.priority))

        ordered = ordered_available + sorted(unavailable, key=lambda c: (is_warn(c), c.priority))
        for index, candidate in enumerate(ordered):
            if candidate.provider_id == preferred_provider_id:
                ordered.insert(0, ordered.pop(index))
                break
        return ordered

    async def complete_with_fallback(
        self,
        configs: List[ProviderConfig],
        messages: List[ChatMessage],
        model: Optional[str] = None,
        temperature: float = 0.2,
        max_tokens: int = 4096,
        routing_strategy: str = "auto",
        user_id: int = 0,
        preferred_provider_id: Optional[str] = None,
        db: Optional[Any] = None,
        quick: bool = False,
        local_tools: bool = False,
        read_workspace: Optional[str] = None,
        allowance: Optional[dict] = None,
        session_id: Optional[int] = None,
        deadline=None,
        effort: Optional[str] = None,
        on_answer_delta: Callable[[str], None] | None = None,
        on_activity: Callable[[str], None] | None = None,
        tier: Optional[str] = None,
        image_paths: Optional[List[str]] = None,
        persist_session: bool = False,
        session_mode: str = "ask",
        resume_prompt: Optional[Union[str, Dict[str, str]]] = None,
        lead: bool = False,
        mcp_servers: Optional[Dict[str, Any]] = None,
        system_prompt_for: Optional[Callable[[str], str]] = None,
    ) -> Tuple[CompletionResult, RoutingDecision]:
        lane = call_lane(quick, read_workspace, tier)
        ordered = self.order_configs(
            configs,
            routing_strategy=routing_strategy,
            user_id=user_id,
            preferred_provider_id=preferred_provider_id,
            lane=lane,
        )

        # Only an explicit choice (or no remaining active CLI) should block
        # an otherwise healthy automatic route on an account decision.
        if db and session_id and on_activity:
            for config in configs:
                if (config.enabled and config.extra.get("profile_limited")
                        and (config.provider_id == preferred_provider_id or not ordered)):
                    ordered.insert(0, config)
                    break
        if not ordered:
            # Check if there were enabled configs that got filtered out due to quota limits
            enabled_configs = [
                c
                for c in configs
                if c.enabled
                and (
                    c.api_key
                    or (c.extra or {}).get("oauth")
                    or (c.extra or {}).get("cli_subscription")
                )
            ]
            if enabled_configs:
                from backend.utils.exceptions import QuotaExceededError
                raise QuotaExceededError(
                    "All configured LLM providers have exceeded their quota limits."
                )

        fallbacks: List[str] = []
        last_error: Optional[Exception] = None

        for cfg in ordered:
            impl = self.registry.get(cfg.provider_id)
            if not impl or not impl.is_configured(cfg):
                continue

            # A lead may have edited files before it failed: never run the same turn twice.
            max_attempts = 1 if quick or lead else self.max_retries
            slug = cfg.provider_id.removesuffix("-cli")
            choice = None
            if cfg.extra.get("profile_limited"):
                choice = await switching.ask_chat(db, user_id, slug, session_id, on_activity, deadline,
                                                  accounts.profile_for(slug), quick)
                if choice is False:
                    raise RuntimeError("Switch declined. No other account was used.")
                if not choice:
                    last_error = RuntimeError("The selected account has no remaining quota.")
                    continue
            attempt = 0
            while attempt < max_attempts:
                if allowance is not None:
                    if allowance["remaining"] < allowance["estimate"]:
                        raise RuntimeError("Planner retry stopped by the token budget. Adjust Team settings to retry.")
                    allowance["remaining"] -= allowance["estimate"]
                    allowance["reserved"] += allowance["estimate"]
                attempt += 1
                active_profile = (choice or {}).get("profile") or accounts.profile_for(slug)
                try:
                    started = time.monotonic()
                    if on_activity:
                        on_activity(f"Contacting {cfg.display_name}")
                    native_resume_id = (
                        await get_native_session(
                            db,
                            session_id=session_id,
                            provider_slug=slug,
                            profile=active_profile,
                            workspace_path=read_workspace,
                            mode_kind=session_mode,
                        )
                        if persist_session and cfg.extra.get("cli_subscription") and read_workspace
                        else None
                    )
                    req_meta: Dict[str, Any] = {
                        "quick": quick,
                        "tier": tier,
                        "local_tools": local_tools,
                        "read_workspace": read_workspace,
                        "effort": (
                            effort if preferred_provider_id in (None, cfg.provider_id)
                            and cfg.extra.get("cli_subscription") else None
                        ),
                        "on_activity": on_activity,
                        "on_answer_delta": on_answer_delta if quick or lead else None,
                    }
                    if lead:
                        req_meta["lead"] = True
                        if mcp_servers:
                            req_meta["mcp_servers"] = mcp_servers
                    if image_paths:
                        req_meta["image_paths"] = list(image_paths)
                    if persist_session and cfg.extra.get("cli_subscription") and read_workspace:
                        req_meta["persist_session"] = True
                        if native_resume_id:
                            req_meta["resume_session_id"] = native_resume_id
                            provider_resume = (
                                resume_prompt.get(cfg.provider_id) if isinstance(resume_prompt, dict) else resume_prompt
                            )
                            if provider_resume:
                                req_meta["resume_prompt"] = provider_resume
                    call_messages = messages
                    if system_prompt_for is not None:
                        sys_prompt = system_prompt_for(cfg.provider_id)
                        if messages and messages[0].role == "system":
                            call_messages = [ChatMessage(role="system", content=sys_prompt), *messages[1:]]
                        else:
                            call_messages = [ChatMessage(role="system", content=sys_prompt), *messages]
                    completion = impl.complete(
                        cfg,
                        CompletionRequest(
                            messages=call_messages,
                            model=(
                                model if preferred_provider_id in (None, cfg.provider_id)
                                and model not in (cfg.provider_id, "auto", "default")
                                else None
                            ) or cfg.default_model,
                            temperature=temperature,
                            max_tokens=max_tokens,
                            metadata=req_meta,
                        ),
                    )
                    quick_timeout = (90 if len(ordered) == 1 else 48) if read_workspace else (28 if len(ordered) == 1 else 17)
                    # The selected login may change while looking up native
                    # session state. Execute and save under that same profile.
                    with accounts.for_request(slug, choice, profile=active_profile):
                        result = await asyncio.wait_for(completion, timeout=quick_timeout) if quick else await completion
                    if persist_session and cfg.extra.get("cli_subscription") and read_workspace and db is not None:
                        new_native_id = (result.raw or {}).get("native_session_id")
                        if new_native_id:
                            await save_native_session(
                                db,
                                session_id=session_id,
                                provider_slug=slug,
                                profile=active_profile,
                                workspace_path=read_workspace,
                                mode_kind=session_mode,
                                native_session_id=new_native_id,
                            )
                        elif (result.raw or {}).get("resume_fell_back"):
                            await clear_native_session(
                                db,
                                session_id=session_id,
                                provider_slug=slug,
                                profile=active_profile,
                                workspace_path=read_workspace,
                                mode_kind=session_mode,
                            )
                    elapsed = (time.monotonic() - started) * 1000
                    old_time = _response_times.get((cfg.provider_id, lane), elapsed)
                    _response_times[(cfg.provider_id, lane)] = old_time * 0.7 + elapsed * 0.3
                    if active_profile == accounts.active.get(slug, "default"):
                        _provider_health_cache[cfg.provider_id] = (time.monotonic(), ProviderHealthStatus.HEALTHY)
                    observe_worker_capacity(cfg.provider_id.removesuffix("-cli"), result.raw)
                    if db is not None and user_id and cfg.extra.get("cli_subscription"):
                        await clear_limit(db, user_id, slug, active_profile)
                    
                    if db and user_id:
                        provider_db_id = cfg.extra.get("provider_db_id")
                        if provider_db_id:
                            from backend.services.quota_service import record_usage
                            await record_usage(
                                db,
                                provider_db_id=provider_db_id,
                                user_id=user_id,
                                tokens=result.tokens_used,
                                requests=1,
                            )

                    return result, RoutingDecision(
                        provider_id=cfg.provider_id,
                        model=result.model,
                        reason=f"primary after {len(fallbacks)} fallback(s)"
                        if fallbacks
                        else "primary provider",
                        attempts=attempt,
                        fallbacks_used=fallbacks,
                        routing_strategy=routing_strategy,
                    )
                except ProviderLimitError as exc:
                    last_error = exc
                    if db is not None and user_id and cfg.extra.get("cli_subscription"):
                        profile = getattr(exc, "profile", None) or (choice or {}).get("profile") or accounts.profile_for(slug)
                        await record_limit(db, user_id, slug, exc.reset_at, profile)
                        await db.commit()
                        if not choice:
                            choice = await switching.ask_chat(db, user_id, slug, session_id, on_activity, deadline, profile, quick)
                            if choice is False:
                                raise RuntimeError("Switch declined. No other account was used.")
                            if choice:
                                max_attempts = attempt + 1
                                continue
                    break
                except Exception as e:
                    last_error = e
                    err_low = str(e).lower()
                    non_retryable = any(
                        tok in err_low
                        for tok in (
                            "credit balance",
                            "not logged in",
                            "not signed in",
                            "authentication required",
                            "timed out",
                            "ineligibletier",
                            "unsupported_client",
                            "deprecated",
                            "model_not_found",
                            "not available on your current plan",
                            "executable not found",
                            "401",
                            "403",
                            "429",
                        )
                    )
                    logger.warning(
                        "Provider %s attempt %s failed%s: %s",
                        cfg.provider_id,
                        attempt,
                        " (non-retryable, failing over immediately)" if non_retryable else "",
                        e,
                    )
                    if non_retryable or attempt >= max_attempts:
                        if active_profile == accounts.active.get(slug, "default"):
                            _provider_health_cache[cfg.provider_id] = (time.monotonic(), ProviderHealthStatus.UNAVAILABLE)
                        break
                    await asyncio.sleep(self.retry_base_delay * attempt)

            fallbacks.append(cfg.provider_id)

        raise RuntimeError(
            f"All configured LLM providers failed. Last error: {last_error}"
        )
