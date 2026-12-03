from __future__ import annotations

from moderation.checks.links import LinkCheck
from moderation.checks.profanity import ProfanityCheck, mask
from moderation.checks.spam import SpamCheck
from moderation.rules import RuleSet
from moderation.verdict import Action, Finding, Verdict


class Engine:
    """Runs every enabled check against a message and folds them into one verdict."""

    def __init__(self, rules: RuleSet) -> None:
        self.rules = rules
        self._profanity = ProfanityCheck(rules.profanity)
        self._spam = SpamCheck(rules.spam)
        self._links = LinkCheck(rules.links)
        self._custom = [(rule, rule.compiled()) for rule in rules.custom]

    def classify(self, text: str) -> Verdict:
        profanity, text = self._profanity.run(text)
        findings: list[Finding] = [*profanity, *self._spam.run(text), *self._links.run(text)]
        for rule, pattern in self._custom:
            hits = list(pattern.finditer(text))
            if hits:
                findings.append(
                    Finding(
                        rule=f"custom.{rule.name}",
                        action=rule.action,
                        detail=rule.reason or f"matched {len(hits)} time(s)",
                    )
                )

        action = Verdict.strongest(findings)
        if action is Action.BLOCK:
            # Never echo blocked content back; the client keeps its own copy.
            return Verdict(action=action, text="", findings=findings)
        masked = [s for f in findings if f.action is Action.MASK for s in f.spans]
        return Verdict(action=action, text=mask(text, masked), findings=findings)
