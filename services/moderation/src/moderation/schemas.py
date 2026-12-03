from __future__ import annotations

from typing import Annotated

from pydantic import BaseModel, Field

from moderation.verdict import Action, Verdict

# Above the spam length limit on purpose, so oversized messages get a verdict instead of a 422.
MAX_TEXT = 100_000


class ClassifyRequest(BaseModel):
    text: Annotated[str, Field(max_length=MAX_TEXT)]
    user_id: str | None = None
    channel_id: str | None = None


class SpanOut(BaseModel):
    start: int
    end: int


class Reason(BaseModel):
    rule: str
    action: Action
    detail: str
    spans: list[SpanOut] = Field(default_factory=list)


class ClassifyResponse(BaseModel):
    action: Action
    text: str
    reasons: list[Reason]
    rules_version: str

    @classmethod
    def from_verdict(cls, verdict: Verdict, rules_version: str) -> ClassifyResponse:
        return cls(
            action=verdict.action,
            text=verdict.text,
            reasons=[
                Reason(
                    rule=f.rule,
                    action=f.action,
                    detail=f.detail,
                    spans=[SpanOut(start=s.start, end=s.end) for s in f.spans],
                )
                for f in verdict.findings
            ],
            rules_version=rules_version,
        )


class BatchRequest(BaseModel):
    items: list[ClassifyRequest]


class BatchResponse(BaseModel):
    results: list[ClassifyResponse]


class RulesSummary(BaseModel):
    version: str
    profanity_words: int
    severe_words: int
    blocked_domains: int
    custom_rules: list[str]


class Stats(BaseModel):
    classified: int
    by_action: dict[str, int]
    rules_version: str
