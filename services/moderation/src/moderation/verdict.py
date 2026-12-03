from __future__ import annotations

from dataclasses import dataclass, field
from enum import StrEnum


class Action(StrEnum):
    ALLOW = "allow"
    MASK = "mask"
    FLAG = "flag"
    BLOCK = "block"

    @property
    def severity(self) -> int:
        return _SEVERITY[self]


_SEVERITY = {Action.ALLOW: 0, Action.MASK: 1, Action.FLAG: 2, Action.BLOCK: 3}


@dataclass(frozen=True, slots=True)
class Span:
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class Finding:
    rule: str
    action: Action
    detail: str
    spans: tuple[Span, ...] = ()


@dataclass(slots=True)
class Verdict:
    action: Action
    text: str
    findings: list[Finding] = field(default_factory=list)

    @staticmethod
    def strongest(findings: list[Finding]) -> Action:
        return max((f.action for f in findings), key=lambda a: a.severity, default=Action.ALLOW)
