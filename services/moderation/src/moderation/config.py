from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

DEFAULT_RULES_PATH = Path(__file__).resolve().parents[2] / "rules.toml"


@dataclass(frozen=True, slots=True)
class Settings:
    rules_path: Path
    internal_token: str | None
    max_batch: int

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> Settings:
        source = os.environ if env is None else env
        max_batch = int(source.get("MAX_BATCH", "100"))
        if max_batch <= 0:
            raise ValueError("MAX_BATCH must be positive")
        return cls(
            rules_path=Path(source.get("RULES_PATH", str(DEFAULT_RULES_PATH))),
            internal_token=source.get("INTERNAL_TOKEN") or None,
            max_batch=max_batch,
        )
