from __future__ import annotations

import pytest

from moderation.checks.links import LinkCheck, domain_matches, extract_links, is_ip_literal
from moderation.rules import LinkRules
from moderation.verdict import Action

TLDS = ["com", "io", "ly"]


def hosts(text: str) -> list[str]:
    return [link.host for link in extract_links(text, TLDS)]


def test_extracts_scheme_www_and_bare_links() -> None:
    text = "see https://Example.com/a?b=1, www.docs.io/x and bit.ly/abc."
    assert hosts(text) == ["example.com", "www.docs.io", "bit.ly"]


def test_trailing_punctuation_is_stripped() -> None:
    (link,) = extract_links("(https://example.com/path).", TLDS)
    assert link.url == "https://example.com/path"


def test_does_not_treat_filenames_or_emails_as_links() -> None:
    assert hosts("open notes.txt or mail bob@example.com") == []


def test_userinfo_trick_uses_real_host() -> None:
    assert hosts("http://paypal.com@evil.test/login") == ["evil.test"]


def test_no_duplicate_for_scheme_and_bare_overlap() -> None:
    assert hosts("https://example.com") == ["example.com"]


def test_domain_matches_subdomains_only_on_boundary() -> None:
    assert domain_matches("a.malware.test", ["malware.test"])
    assert domain_matches("malware.test", ["malware.test"])
    assert not domain_matches("notmalware.test", ["malware.test"])


@pytest.mark.parametrize(
    ("host", "expected"), [("10.0.0.1", True), ("[::1]", True), ("a.io", False)]
)
def test_is_ip_literal(host: str, expected: bool) -> None:
    assert is_ip_literal(host) is expected


def make(**kw: object) -> LinkCheck:
    return LinkCheck(LinkRules.model_validate({"bare_domain_tlds": TLDS, **kw}))


def test_blocked_domain() -> None:
    (finding,) = make(blocked_domains=["malware.test"]).run("get it at https://dl.malware.test/x")
    assert finding.rule == "links.blocked_domain"
    assert finding.action is Action.BLOCK
    assert "dl.malware.test" in finding.detail


def test_shortener_ip_and_punycode_are_flagged() -> None:
    check = make(shortener_domains=["bit.ly"])
    text = "bit.ly/x http://192.168.0.1/admin https://xn--pypal-4ve.com"
    assert {f.rule for f in check.run(text)} == {
        "links.shortener",
        "links.ip_literal",
        "links.punycode",
    }


def test_allowlist_flags_other_domains() -> None:
    findings = make(allowed_domains=["example.com"]).run(
        "https://docs.example.com ok but https://other.io not"
    )
    assert [f.rule for f in findings] == ["links.unlisted_domain"]
    assert "other.io" in findings[0].detail


def test_too_many_links() -> None:
    text = " ".join(f"https://s{i}.example.com" for i in range(4))
    findings = make(max_links=3).run(text)
    assert [f.rule for f in findings] == ["links.too_many"]


def test_no_links_no_findings() -> None:
    assert make().run("just words here") == []
