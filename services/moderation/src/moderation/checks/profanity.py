"""Word-list profanity detection that survives common obfuscation.

Matching runs on the original text (so spans can be masked in place) using
per-letter character classes for leetspeak, tolerating stretched letters and
single punctuation separators like ``d.a.m.n``.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass

from moderation.rules import ProfanityRules
from moderation.verdict import Action, Finding, Span

_LEET: dict[str, str] = {
    "a": "a4@",
    "b": "b8",
    "e": "e3",
    "g": "g9",
    "i": "i1!|",
    "l": "l1|",
    "o": "o0",
    "s": "s5$",
    "t": "t7+",
    "z": "z2",
}

_SEPARATOR = r"[._\-*~]?"


def _letter_class(ch: str) -> str:
    variants = _LEET.get(ch, ch)
    return "[" + "".join(re.escape(v) for v in variants) + "]+"


def word_pattern(word: str) -> str:
    body = _SEPARATOR.join(_letter_class(ch) for ch in word)
    # Lookarounds instead of \b because leet variants like "$" and "@" are not word chars.
    return rf"(?<![a-z0-9]){body}(?![a-z0-9])"


@dataclass(frozen=True, slots=True)
class _Matcher:
    pattern: re.Pattern[str]
    action: Action
    rule: str


class ProfanityCheck:
    def __init__(self, rules: ProfanityRules) -> None:
        self._rules = rules
        self._allow = set(rules.allowlist)
        self._matchers: list[_Matcher] = []
        if rules.severe_words:
            self._matchers.append(
                _Matcher(self._compile(rules.severe_words), rules.severe_action, "profanity.severe")
            )
        if rules.words:
            self._matchers.append(_Matcher(self._compile(rules.words), rules.action, "profanity"))

    @staticmethod
    def _compile(words: list[str]) -> re.Pattern[str]:
        # Longest first so "asshole" wins over "ass" at the same position.
        ordered = sorted(words, key=len, reverse=True)
        return re.compile("|".join(f"(?:{word_pattern(w)})" for w in ordered), re.IGNORECASE)

    def _hits(self, text: str, matcher: _Matcher) -> list[Span]:
        spans = []
        for m in matcher.pattern.finditer(text):
            if m.group(0).casefold() in self._allow:
                continue
            spans.append(Span(m.start(), m.end()))
        return spans

    def run(self, text: str) -> tuple[list[Finding], str]:
        """Return findings and the text the spans refer to (possibly NFKC-normalized)."""
        if not self._rules.enabled or not self._matchers:
            return [], text
        findings = self._scan(text)
        if not findings:
            # Fullwidth and other compatibility forms evade the ASCII classes; retry normalized.
            normalized = unicodedata.normalize("NFKC", text)
            if normalized != text:
                findings = self._scan(normalized)
                if findings:
                    return findings, normalized
        return findings, text

    def _scan(self, text: str) -> list[Finding]:
        findings = []
        for matcher in self._matchers:
            spans = self._hits(text, matcher)
            if spans:
                findings.append(
                    Finding(
                        rule=matcher.rule,
                        action=matcher.action,
                        detail=f"{len(spans)} disallowed word(s)",
                        spans=tuple(spans),
                    )
                )
        return findings


def mask(text: str, spans: list[Span]) -> str:
    if not spans:
        return text
    out: list[str] = []
    cursor = 0
    for span in sorted(spans, key=lambda s: s.start):
        if span.start < cursor:
            continue
        out.append(text[cursor : span.start])
        word = text[span.start : span.end]
        out.append(word[0] + "*" * (len(word) - 1))
        cursor = span.end
    out.append(text[cursor:])
    return "".join(out)
