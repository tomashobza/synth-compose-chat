from __future__ import annotations

import hmac
import logging
import threading
from collections import Counter
from typing import Annotated

from fastapi import Depends, FastAPI, Header, HTTPException, Request, status

from moderation.config import Settings
from moderation.engine import Engine
from moderation.rules import RulesError, load_rules
from moderation.schemas import (
    BatchRequest,
    BatchResponse,
    ClassifyRequest,
    ClassifyResponse,
    RulesSummary,
    Stats,
)
from moderation.verdict import Action

log = logging.getLogger("moderation")


class State:
    def __init__(self, settings: Settings, engine: Engine) -> None:
        self.settings = settings
        self._engine = engine
        self._lock = threading.Lock()
        self.counts: Counter[str] = Counter()

    @property
    def engine(self) -> Engine:
        return self._engine

    def swap(self, engine: Engine) -> None:
        with self._lock:
            self._engine = engine

    def record(self, action: Action) -> None:
        with self._lock:
            self.counts[action.value] += 1


def get_state(request: Request) -> State:
    s: State = request.app.state.moderation
    return s


StateDep = Annotated[State, Depends(get_state)]


def create_app(settings: Settings | None = None, engine: Engine | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    engine = engine or Engine(load_rules(settings.rules_path))
    state = State(settings, engine)
    app = FastAPI(title="compose-chat moderation", version="0.1.0")
    app.state.moderation = state

    def require_token(
        request: Request, authorization: Annotated[str | None, Header()] = None
    ) -> None:
        expected = get_state(request).settings.internal_token
        if expected is None:
            return
        given = (authorization or "").removeprefix("Bearer ").strip()
        if not hmac.compare_digest(given.encode(), expected.encode()):
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "invalid internal token")

    auth = [Depends(require_token)]

    def classify_one(s: State, req: ClassifyRequest) -> ClassifyResponse:
        engine = s.engine
        verdict = engine.classify(req.text)
        s.record(verdict.action)
        if verdict.action is not Action.ALLOW:
            log.info(
                "verdict %s user=%s channel=%s rules=%s",
                verdict.action,
                req.user_id,
                req.channel_id,
                ",".join(f.rule for f in verdict.findings),
            )
        return ClassifyResponse.from_verdict(verdict, engine.rules.version)

    @app.get("/healthz")
    def healthz(s: StateDep) -> dict[str, str]:
        return {"status": "ok", "rules_version": s.engine.rules.version}

    @app.post("/v1/classify", dependencies=auth)
    def classify(req: ClassifyRequest, s: StateDep) -> ClassifyResponse:
        return classify_one(s, req)

    @app.post("/v1/classify/batch", dependencies=auth)
    def classify_batch(req: BatchRequest, s: StateDep) -> BatchResponse:
        if len(req.items) > s.settings.max_batch:
            raise HTTPException(
                status.HTTP_413_CONTENT_TOO_LARGE,
                f"batch of {len(req.items)} exceeds limit of {s.settings.max_batch}",
            )
        return BatchResponse(results=[classify_one(s, item) for item in req.items])

    @app.get("/v1/rules", dependencies=auth)
    def rules(s: StateDep) -> RulesSummary:
        r = s.engine.rules
        return RulesSummary(
            version=r.version,
            profanity_words=len(r.profanity.words),
            severe_words=len(r.profanity.severe_words),
            blocked_domains=len(r.links.blocked_domains),
            custom_rules=[c.name for c in r.custom],
        )

    @app.post("/v1/rules/reload", dependencies=auth)
    def reload_rules(s: StateDep) -> RulesSummary:
        try:
            fresh = load_rules(s.settings.rules_path)
        except RulesError as exc:
            # Keep serving the previous rules; a bad edit must not take moderation down.
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(exc)) from exc
        s.swap(Engine(fresh))
        log.info("rules reloaded, version %s", fresh.version)
        return rules(s)

    @app.get("/v1/stats", dependencies=auth)
    def stats(s: StateDep) -> Stats:
        return Stats(
            classified=sum(s.counts.values()),
            by_action=dict(s.counts),
            rules_version=s.engine.rules.version,
        )

    return app
