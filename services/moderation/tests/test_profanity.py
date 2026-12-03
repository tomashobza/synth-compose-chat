from __future__ import annotations

import pytest

from moderation.checks.profanity import ProfanityCheck, mask
from moderation.rules import ProfanityRules
from moderation.verdict import Action, Span


@pytest.fixture
def check() -> ProfanityCheck:
    return ProfanityCheck(
        ProfanityRules(
            words=["damn", "ass", "asshole"],
            severe_words=["slurone"],
            allowlist=["assess"],
        )
    )


@pytest.mark.parametrize(
    "text",
    ["damn", "DAMN it", "d4mn", "d@mn", "daaaamn", "d.a.m.n", "d-a-m-n", "oh, damn!"],
)
def test_detects_obfuscated_words(check: ProfanityCheck, text: str) -> None:
    findings, _ = check.run(text)
    assert [f.rule for f in findings] == ["profanity"]
    assert findings[0].action is Action.MASK


@pytest.mark.parametrize("text", ["class", "assessment", "grass", "bass guitar", "goddamnit"])
def test_does_not_match_inside_words(check: ProfanityCheck, text: str) -> None:
    findings, _ = check.run(text)
    assert findings == []


def test_spaces_are_not_separators(check: ProfanityCheck) -> None:
    assert check.run("da mn")[0] == []


def test_prefers_longest_word(check: ProfanityCheck) -> None:
    findings, text = check.run("you asshole")
    (span,) = findings[0].spans
    assert text[span.start : span.end] == "asshole"


def test_severe_words_use_severe_action(check: ProfanityCheck) -> None:
    findings, _ = check.run("what a slurone and damn")
    by_rule = {f.rule: f for f in findings}
    assert by_rule["profanity.severe"].action is Action.BLOCK
    assert by_rule["profanity"].action is Action.MASK


def test_fullwidth_text_is_normalized(check: ProfanityCheck) -> None:
    findings, text = check.run("\uff44\uff41\uff4d\uff4e")  # fullwidth "damn"
    assert findings
    assert text == "damn"


def test_disabled_finds_nothing() -> None:
    check = ProfanityCheck(ProfanityRules(enabled=False, words=["damn"]))
    assert check.run("damn") == ([], "damn")


def test_rejects_non_alpha_words() -> None:
    with pytest.raises(ValueError, match="alphabetic"):
        ProfanityRules(words=["d4mn"])


def test_mask_keeps_first_letter() -> None:
    assert mask("oh damn it", [Span(3, 7)]) == "oh d*** it"


def test_mask_ignores_overlapping_spans() -> None:
    assert mask("abcdef", [Span(0, 4), Span(2, 5)]) == "a***ef"


def test_mask_without_spans_is_identity() -> None:
    assert mask("hello", []) == "hello"
