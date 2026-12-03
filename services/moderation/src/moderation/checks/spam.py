from __future__ import annotations

import re
from collections import Counter

from moderation.rules import SpamRules
from moderation.verdict import Finding

_MENTION = re.compile(r"(?<![\w@])@[a-z0-9_][a-z0-9_.-]{0,31}", re.IGNORECASE)
_TOKEN = re.compile(r"\w+", re.UNICODE)


def longest_char_run(text: str) -> int:
    best = run = 0
    prev = ""
    for ch in text:
        if ch.isspace():
            run = 0
            prev = ""
            continue
        run = run + 1 if ch == prev else 1
        prev = ch
        best = max(best, run)
    return best


def caps_ratio(text: str) -> tuple[int, float]:
    letters = [c for c in text if c.isalpha() and (c.isupper() or c.islower())]
    if not letters:
        return 0, 0.0
    return len(letters), sum(1 for c in letters if c.isupper()) / len(letters)


def count_mentions(text: str) -> int:
    return len({m.group(0).casefold() for m in _MENTION.finditer(text)})


def dominant_token_ratio(text: str) -> tuple[int, float]:
    tokens = [t.casefold() for t in _TOKEN.findall(text)]
    if not tokens:
        return 0, 0.0
    _, top = Counter(tokens).most_common(1)[0]
    return len(tokens), top / len(tokens)


class SpamCheck:
    def __init__(self, rules: SpamRules) -> None:
        self._rules = rules

    def run(self, text: str) -> list[Finding]:
        r = self._rules
        if not r.enabled:
            return []
        findings: list[Finding] = []
        if len(text) > r.max_length:
            findings.append(
                Finding("spam.length", r.length_action, f"{len(text)} chars > {r.max_length}")
            )
        run = longest_char_run(text)
        if run > r.max_repeated_char_run:
            findings.append(
                Finding("spam.repeated_chars", r.repeated_char_action, f"run of {run} characters")
            )
        letters, ratio = caps_ratio(text)
        if letters >= r.caps_min_letters and ratio > r.max_caps_ratio:
            findings.append(Finding("spam.caps", r.caps_action, f"{ratio:.0%} uppercase letters"))
        mentions = count_mentions(text)
        if mentions > r.max_mentions:
            findings.append(
                Finding("spam.mentions", r.mentions_action, f"{mentions} distinct mentions")
            )
        tokens, dominance = dominant_token_ratio(text)
        if tokens >= r.repeated_token_min_tokens and dominance > r.max_repeated_token_ratio:
            findings.append(
                Finding(
                    "spam.repeated_tokens",
                    r.repeated_token_action,
                    f"one token is {dominance:.0%} of {tokens} tokens",
                )
            )
        return findings
