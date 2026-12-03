from __future__ import annotations

from moderation.engine import Engine
from moderation.rules import parse_rules
from moderation.verdict import Action


def test_clean_message_is_allowed(engine: Engine) -> None:
    verdict = engine.classify("Lunch at noon?")
    assert verdict.action is Action.ALLOW
    assert verdict.text == "Lunch at noon?"
    assert verdict.findings == []


def test_profanity_is_masked(engine: Engine) -> None:
    verdict = engine.classify("well damn, that broke")
    assert verdict.action is Action.MASK
    assert verdict.text == "well d***, that broke"


def test_block_wins_and_hides_text(engine: Engine) -> None:
    verdict = engine.classify("damn, grab it at https://malware.test/payload")
    assert verdict.action is Action.BLOCK
    assert verdict.text == ""
    assert {f.rule for f in verdict.findings} == {"profanity", "links.blocked_domain"}


def test_flag_keeps_masking(engine: Engine) -> None:
    verdict = engine.classify("damn check bit.ly/promo")
    assert verdict.action is Action.FLAG
    assert verdict.text == "d*** check bit.ly/promo"


def test_custom_rules(engine: Engine) -> None:
    verdict = engine.classify("my card is 4111 1111 1111 1111")
    assert verdict.action is Action.BLOCK
    assert verdict.findings[0].rule == "custom.card-number"
    assert verdict.findings[0].detail == "looks like a payment card number"


def test_case_sensitive_custom_rule() -> None:
    engine = Engine(
        parse_rules(
            """
            [[custom]]
            name = "shout"
            pattern = "HELP"
            case_sensitive = true
            """
        )
    )
    assert engine.classify("help").action is Action.ALLOW
    assert engine.classify("HELP").action is Action.FLAG


def test_empty_ruleset_allows_everything() -> None:
    engine = Engine(
        parse_rules("[profanity]\nenabled=false\n[spam]\nenabled=false\n[links]\nenabled=false\n")
    )
    assert engine.classify("DAMN https://malware.test").action is Action.ALLOW
