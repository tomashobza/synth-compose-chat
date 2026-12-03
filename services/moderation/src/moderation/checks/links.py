from __future__ import annotations

import ipaddress
import re
from dataclasses import dataclass
from urllib.parse import urlsplit

from moderation.rules import LinkRules
from moderation.verdict import Action, Finding, Span

_SCHEME_URL = re.compile(r"\b(?:https?|ftp)://[^\s<>\"']+", re.IGNORECASE)
_WWW_URL = re.compile(r"(?<![\w./@])www\.[^\s<>\"']+", re.IGNORECASE)
_TRAILING = ".,;:!?)]}'\""


@dataclass(frozen=True, slots=True)
class Link:
    url: str
    host: str
    span: Span


def _host_of(url: str) -> str:
    candidate = url if "://" in url else f"http://{url}"
    try:
        host = urlsplit(candidate).hostname or ""
    except ValueError:
        return ""
    return host.rstrip(".").lower()


def _clean(raw: str, start: int) -> tuple[str, Span]:
    stripped = raw.rstrip(_TRAILING)
    return stripped, Span(start, start + len(stripped))


def extract_links(text: str, bare_tlds: list[str]) -> list[Link]:
    links: list[Link] = []
    taken: list[Span] = []

    def add(raw: str, start: int) -> None:
        url, span = _clean(raw, start)
        if any(span.start < t.end and t.start < span.end for t in taken):
            return
        host = _host_of(url)
        if host:
            taken.append(span)
            links.append(Link(url=url, host=host, span=span))

    for m in _SCHEME_URL.finditer(text):
        add(m.group(0), m.start())
    for m in _WWW_URL.finditer(text):
        add(m.group(0), m.start())
    if bare_tlds:
        tlds = "|".join(re.escape(t) for t in sorted(bare_tlds, key=len, reverse=True))
        bare = re.compile(
            rf"(?<![\w.@/-])(?:[a-z0-9](?:[a-z0-9-]{{0,61}}[a-z0-9])?\.)+(?:{tlds})(?:/[^\s<>\"']*)?(?![\w.-]*\w)",
            re.IGNORECASE,
        )
        for m in bare.finditer(text):
            add(m.group(0), m.start())
    links.sort(key=lambda link: link.span.start)
    return links


def domain_matches(host: str, domains: list[str]) -> bool:
    return any(host == d or host.endswith("." + d) for d in domains)


def is_ip_literal(host: str) -> bool:
    try:
        ipaddress.ip_address(host.strip("[]"))
    except ValueError:
        return False
    return True


class LinkCheck:
    def __init__(self, rules: LinkRules) -> None:
        self._rules = rules

    def run(self, text: str) -> list[Finding]:
        r = self._rules
        if not r.enabled:
            return []
        links = extract_links(text, r.bare_domain_tlds)
        if not links:
            return []
        findings: list[Finding] = []
        if len(links) > r.max_links:
            findings.append(
                Finding("links.too_many", r.too_many_action, f"{len(links)} links > {r.max_links}")
            )

        def collect(rule: str, hits: list[Link], action: Action, what: str) -> None:
            if hits:
                hosts = ", ".join(sorted({link.host for link in hits}))
                findings.append(
                    Finding(rule, action, f"{what}: {hosts}", tuple(link.span for link in hits))
                )

        blocked = [link for link in links if domain_matches(link.host, r.blocked_domains)]
        collect("links.blocked_domain", blocked, r.blocked_action, "blocked domain")
        rest = [link for link in links if link not in blocked]
        collect(
            "links.shortener",
            [link for link in rest if domain_matches(link.host, r.shortener_domains)],
            r.shortener_action,
            "URL shortener",
        )
        collect(
            "links.ip_literal",
            [link for link in rest if is_ip_literal(link.host)],
            r.ip_literal_action,
            "IP address link",
        )
        collect(
            "links.punycode",
            [link for link in rest if any(p.startswith("xn--") for p in link.host.split("."))],
            r.punycode_action,
            "internationalized (punycode) domain",
        )
        if r.allowed_domains:
            collect(
                "links.unlisted_domain",
                [
                    link
                    for link in rest
                    if not domain_matches(link.host, r.allowed_domains)
                    and not is_ip_literal(link.host)
                ],
                r.unlisted_action,
                "domain not on allowlist",
            )
        return findings
