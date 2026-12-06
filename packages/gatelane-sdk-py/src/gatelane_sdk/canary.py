"""Canary traffic split, client side (P8).

``canary_bucket`` / ``choose_variant`` match the Worker and the JS SDK:
SHA-256(``<canary_id>:<key>``), first 4 bytes as a big-endian uint32,
mod 10000. The same key always gets the same side.
"""
from __future__ import annotations

import hashlib
from typing import Literal

CanaryVariant = Literal["candidate", "baseline"]


def canary_bucket(canary_id: str, key: str) -> int:
    digest = hashlib.sha256(f"{canary_id}:{key}".encode()).digest()
    return int.from_bytes(digest[:4], "big") % 10000


def choose_variant(canary_id: str, traffic_percent: float, key: str, state: str | None = None) -> CanaryVariant:
    """Which side serves ``key``. Rolled-back canaries serve the baseline, promoted ones the candidate."""
    if state in ("rolled_back", "failed"):
        return "baseline"
    if state == "promoted":
        return "candidate"
    return "candidate" if canary_bucket(canary_id, key) < round(traffic_percent * 100) else "baseline"
