#!/usr/bin/env python3
"""
Emit the curated seed fixtures to DynamoDB-JSON files on disk.

Writes:
  seed/generated/pace-seed.json       — {"Items": [...]} PACE records
  seed/generated/architect-seed.json  — {"Items": [...]} ArchitectIQ records

These files are consumed by scripts/forge-seed.sh (via batch-write-item).
Regenerate whenever seed/fixtures.py changes:

    python3 seed/generate.py
"""
from __future__ import annotations

import json
import os

import fixtures

OUT_DIR = os.path.join(os.path.dirname(__file__), "generated")


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)
    pace = fixtures.build_pace_items()
    arch = fixtures.build_architect_items()

    with open(os.path.join(OUT_DIR, "pace-seed.json"), "w") as f:
        json.dump({"Items": pace}, f, indent=2)
    with open(os.path.join(OUT_DIR, "architect-seed.json"), "w") as f:
        json.dump({"Items": arch}, f, indent=2)

    print(f"Wrote {len(pace)} PACE items -> seed/generated/pace-seed.json")
    print(f"Wrote {len(arch)} Architect items -> "
          f"seed/generated/architect-seed.json")


if __name__ == "__main__":
    main()
