from __future__ import annotations

from pathlib import Path

import pytest

from moderation.rules import RulesError, RuleSet, load_rules, parse_rules
from moderation.verdict import Action


def test_default_rules_file_is_valid(default_rules: RuleSet) -> None:
    assert default_rules.profanity.words
    assert "malware.test" in default_rules.links.blocked_domains
    assert {r.name for r in default_rules.custom} == {"card-number", "private-key"}


def test_words_and_domains_are_normalized() -> None:
    rules = parse_rules(
        """
        [profanity]
        words = [" Damn ", "damn"]
        [links]
        blocked_domains = [".Evil.TEST"]
        """
    )
    assert rules.profanity.words == ["damn"]
    assert rules.links.blocked_domains == ["evil.test"]


def test_empty_document_uses_defaults() -> None:
    rules = parse_rules("")
    assert rules.spam.max_length == 4000
    assert rules.profanity.action is Action.MASK


@pytest.mark.parametrize(
    ("source", "message"),
    [
        ("[profanity\n", "invalid TOML"),
        ("[spam]\nmax_length = 0\n", "greater than 0"),
        ("[spam]\nunknown = 1\n", "Extra inputs"),
        ('[profanity]\naction = "nuke"\n', "action"),
        ('[[custom]]\nname = "x"\npattern = "("\n', "invalid regex"),
        (
            '[[custom]]\nname = "x"\npattern = "a"\n[[custom]]\nname = "x"\npattern = "b"\n',
            "unique",
        ),
        ('[[custom]]\nname = "Bad Name"\npattern = "a"\n', "pattern"),
    ],
)
def test_invalid_rules(source: str, message: str) -> None:
    with pytest.raises(RulesError, match=message):
        parse_rules(source)


def test_version_changes_with_content() -> None:
    a = parse_rules("[spam]\nmax_length = 10\n")
    b = parse_rules("[spam]\nmax_length = 11\n")
    assert a.version != b.version
    assert a.version == parse_rules("[spam]\nmax_length = 10\n").version


def test_load_missing_file(tmp_path: Path) -> None:
    with pytest.raises(RulesError, match="cannot read"):
        load_rules(tmp_path / "missing.toml")
