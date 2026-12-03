from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from moderation.app import create_app
from moderation.config import DEFAULT_RULES_PATH, Settings
from moderation.engine import Engine
from moderation.rules import RuleSet, load_rules


@pytest.fixture(scope="session")
def default_rules() -> RuleSet:
    return load_rules(DEFAULT_RULES_PATH)


@pytest.fixture
def engine(default_rules: RuleSet) -> Engine:
    return Engine(default_rules)


@pytest.fixture
def rules_file(tmp_path: Path) -> Path:
    path = tmp_path / "rules.toml"
    path.write_text(DEFAULT_RULES_PATH.read_text())
    return path


@pytest.fixture
def client(rules_file: Path) -> Iterator[TestClient]:
    settings = Settings(rules_path=rules_file, internal_token="s3cret", max_batch=3)
    with TestClient(create_app(settings)) as c:
        c.headers["Authorization"] = "Bearer s3cret"
        yield c
