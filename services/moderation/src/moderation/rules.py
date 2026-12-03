"""Rule configuration, loaded from TOML and validated with pydantic."""

from __future__ import annotations

import hashlib
import re
import tomllib
from pathlib import Path
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, field_validator

from moderation.verdict import Action

PositiveInt = Annotated[int, Field(gt=0)]
Ratio = Annotated[float, Field(gt=0, le=1)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class ProfanityRules(_Strict):
    enabled: bool = True
    action: Action = Action.MASK
    words: list[str] = Field(default_factory=list)
    severe_words: list[str] = Field(default_factory=list)
    severe_action: Action = Action.BLOCK
    allowlist: list[str] = Field(default_factory=list)

    @field_validator("words", "severe_words", "allowlist")
    @classmethod
    def _normalize_words(cls, value: list[str]) -> list[str]:
        cleaned = [w.strip().casefold() for w in value]
        if any(not w or not w.isalpha() for w in cleaned):
            raise ValueError("profanity words must be non-empty and alphabetic")
        return sorted(set(cleaned))


class SpamRules(_Strict):
    enabled: bool = True
    max_length: PositiveInt = 4000
    length_action: Action = Action.BLOCK
    max_repeated_char_run: PositiveInt = 12
    repeated_char_action: Action = Action.FLAG
    caps_min_letters: PositiveInt = 12
    max_caps_ratio: Ratio = 0.8
    caps_action: Action = Action.FLAG
    max_mentions: PositiveInt = 8
    mentions_action: Action = Action.BLOCK
    repeated_token_min_tokens: PositiveInt = 8
    max_repeated_token_ratio: Ratio = 0.6
    repeated_token_action: Action = Action.BLOCK


class LinkRules(_Strict):
    enabled: bool = True
    max_links: PositiveInt = 5
    too_many_action: Action = Action.FLAG
    blocked_domains: list[str] = Field(default_factory=list)
    blocked_action: Action = Action.BLOCK
    allowed_domains: list[str] = Field(default_factory=list)
    unlisted_action: Action = Action.FLAG
    shortener_domains: list[str] = Field(default_factory=list)
    shortener_action: Action = Action.FLAG
    ip_literal_action: Action = Action.FLAG
    punycode_action: Action = Action.FLAG
    bare_domain_tlds: list[str] = Field(
        default_factory=lambda: ["com", "net", "org", "io", "ly", "gg", "xyz", "ru", "co"]
    )

    @field_validator("blocked_domains", "allowed_domains", "shortener_domains", "bare_domain_tlds")
    @classmethod
    def _normalize_domains(cls, value: list[str]) -> list[str]:
        return sorted({d.strip().lower().lstrip(".") for d in value if d.strip()})


class CustomRule(_Strict):
    name: Annotated[str, Field(min_length=1, pattern=r"^[a-z0-9][a-z0-9_-]*$")]
    pattern: str
    action: Action = Action.FLAG
    reason: str = ""
    case_sensitive: bool = False

    @field_validator("pattern")
    @classmethod
    def _compiles(cls, value: str) -> str:
        try:
            re.compile(value)
        except re.error as exc:
            raise ValueError(f"invalid regex: {exc}") from exc
        return value

    def compiled(self) -> re.Pattern[str]:
        return re.compile(self.pattern, 0 if self.case_sensitive else re.IGNORECASE)


class RuleSet(_Strict):
    profanity: ProfanityRules = Field(default_factory=ProfanityRules)
    spam: SpamRules = Field(default_factory=SpamRules)
    links: LinkRules = Field(default_factory=LinkRules)
    custom: list[CustomRule] = Field(default_factory=list)

    @field_validator("custom")
    @classmethod
    def _unique_names(cls, value: list[CustomRule]) -> list[CustomRule]:
        names = [r.name for r in value]
        if len(names) != len(set(names)):
            raise ValueError("custom rule names must be unique")
        return value

    @property
    def version(self) -> str:
        return hashlib.sha256(self.model_dump_json().encode()).hexdigest()[:12]


class RulesError(Exception):
    pass


def parse_rules(source: str) -> RuleSet:
    try:
        data = tomllib.loads(source)
    except tomllib.TOMLDecodeError as exc:
        raise RulesError(f"invalid TOML: {exc}") from exc
    try:
        return RuleSet.model_validate(data)
    except ValueError as exc:
        raise RulesError(str(exc)) from exc


def load_rules(path: Path) -> RuleSet:
    try:
        source = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise RulesError(f"cannot read rules file {path}: {exc}") from exc
    return parse_rules(source)
