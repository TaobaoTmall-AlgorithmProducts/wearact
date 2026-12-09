"""Central access to ``STREAMEDIT_*`` environment variables."""

from __future__ import annotations

import os

PREFIX = "STREAMEDIT_"


def get(name: str, default: str | None = None) -> str | None:
    return os.environ.get(PREFIX + name, default)
