from __future__ import annotations

import pytest

from moderation.checks.spam import (
    SpamCheck,
    caps_ratio,
    count_mentions,
    dominant_token_ratio,
    longest_char_run,
)
from moderation.rules import SpamRules
from moderation.verdict import Action


@pytest.fixture
def check() -> SpamCheck:
    return SpamCheck(SpamRules(max_length=50, max_mentions=2))


def rules_of(check: SpamCheck, text: str) -> list[str]:
    return [f.rule for f in check.run(text)]


def test_longest_char_run_resets_on_whitespace() -> None:
    assert longest_char_run("aaa bbbb  cc") == 4
    assert longest_char_run("") == 0


def test_caps_ratio_ignores_non_letters() -> None:
    letters, ratio = caps_ratio("ABC def 123!")
    assert letters == 6
    assert ratio == pytest.approx(0.5)
    assert caps_ratio("1234") == (0, 0.0)


def test_count_mentions_is_distinct_and_skips_emails() -> None:
    assert count_mentions("@bob @Bob @alice mail me at a@b.c") == 2


def test_dominant_token_ratio() -> None:
    assert dominant_token_ratio("buy buy buy now") == (4, 0.75)
    assert dominant_token_ratio("") == (0, 0.0)


def test_normal_message_is_clean(check: SpamCheck) -> None:
    assert check.run("Hey team, standup moved to 10:30 tomorrow.") == []


def test_too_long(check: SpamCheck) -> None:
    (finding,) = check.run("abcdefghij " * 5)
    assert finding.rule == "spam.length"
    assert finding.action is Action.BLOCK


def test_repeated_chars(check: SpamCheck) -> None:
    assert rules_of(check, "noooooooooooooooo") == ["spam.repeated_chars"]


def test_caps_needs_minimum_letters(check: SpamCheck) -> None:
    assert rules_of(check, "OK LOL") == []
    assert rules_of(check, "THIS IS VERY IMPORTANT") == ["spam.caps"]


def test_mentions(check: SpamCheck) -> None:
    assert rules_of(check, "@a @b @c hi") == ["spam.mentions"]


def test_repeated_tokens(check: SpamCheck) -> None:
    assert "spam.repeated_tokens" in rules_of(check, "win win win win win win win prize")


def test_disabled() -> None:
    assert SpamCheck(SpamRules(enabled=False, max_length=1)).run("long text") == []
