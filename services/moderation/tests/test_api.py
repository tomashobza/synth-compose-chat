from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from moderation.app import create_app
from moderation.config import Settings


def test_healthz_is_public(client: TestClient) -> None:
    del client.headers["Authorization"]
    res = client.get("/healthz")
    assert res.status_code == 200
    assert res.json()["status"] == "ok"


def test_requires_internal_token(client: TestClient) -> None:
    res = client.post("/v1/classify", json={"text": "hi"}, headers={"Authorization": "Bearer no"})
    assert res.status_code == 401


def test_token_optional_when_unset(rules_file: Path) -> None:
    settings = Settings(rules_path=rules_file, internal_token=None, max_batch=10)
    with TestClient(create_app(settings)) as c:
        assert c.post("/v1/classify", json={"text": "hi"}).status_code == 200


def test_classify_allow(client: TestClient) -> None:
    body = client.post("/v1/classify", json={"text": "hello", "user_id": "u1"}).json()
    assert body["action"] == "allow"
    assert body["text"] == "hello"
    assert body["reasons"] == []
    assert len(body["rules_version"]) == 12


def test_classify_mask_returns_spans(client: TestClient) -> None:
    body = client.post("/v1/classify", json={"text": "oh crap"}).json()
    assert body["action"] == "mask"
    assert body["text"] == "oh c***"
    assert body["reasons"][0]["spans"] == [{"start": 3, "end": 7}]


def test_classify_block(client: TestClient) -> None:
    body = client.post("/v1/classify", json={"text": "https://phishing.test/login"}).json()
    assert body["action"] == "block"
    assert body["text"] == ""
    assert body["reasons"][0]["rule"] == "links.blocked_domain"


def test_classify_validates_body(client: TestClient) -> None:
    assert client.post("/v1/classify", json={}).status_code == 422


def test_batch_and_limit(client: TestClient) -> None:
    items = [{"text": "hi"}, {"text": "damn"}]
    res = client.post("/v1/classify/batch", json={"items": items})
    assert [r["action"] for r in res.json()["results"]] == ["allow", "mask"]
    res = client.post("/v1/classify/batch", json={"items": items * 2})
    assert res.status_code == 413


def test_stats_count_actions(client: TestClient) -> None:
    client.post("/v1/classify", json={"text": "hi"})
    client.post("/v1/classify", json={"text": "damn"})
    stats = client.get("/v1/stats").json()
    assert stats["classified"] == 2
    assert stats["by_action"] == {"allow": 1, "mask": 1}


def test_reload_picks_up_new_rules(client: TestClient, rules_file: Path) -> None:
    before = client.get("/v1/rules").json()
    rules_file.write_text('[profanity]\nwords = ["heck"]\n')
    after = client.post("/v1/rules/reload").json()
    assert after["version"] != before["version"]
    assert after["profanity_words"] == 1
    assert client.post("/v1/classify", json={"text": "heck"}).json()["action"] == "mask"
    assert client.post("/v1/classify", json={"text": "damn"}).json()["action"] == "allow"


def test_reload_with_bad_rules_keeps_old(client: TestClient, rules_file: Path) -> None:
    version = client.get("/v1/rules").json()["version"]
    rules_file.write_text("[spam]\nmax_length = -1\n")
    res = client.post("/v1/rules/reload")
    assert res.status_code == 422
    assert client.get("/v1/rules").json()["version"] == version


def test_settings_from_env(tmp_path: Path) -> None:
    s = Settings.from_env({"RULES_PATH": str(tmp_path / "r.toml"), "INTERNAL_TOKEN": ""})
    assert s.internal_token is None
    assert s.rules_path == tmp_path / "r.toml"
    assert s.max_batch == 100
