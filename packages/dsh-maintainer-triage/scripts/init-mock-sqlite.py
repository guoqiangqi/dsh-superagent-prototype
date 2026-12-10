#!/usr/bin/env python3
"""Build a local SQLite maintainer profile store from a JSON snapshot for testing/demo."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / "python"))

from triage.gitcode_sync import write_sqlite_store

DEFAULT_JSON = ROOT / "data" / "mock-profile-store.json"
DEFAULT_DB = ROOT / ".runtime" / "mock-profile-store.sqlite"


def _paths_collide(a: Path, b: Path) -> bool:
    ra = a.resolve()
    rb = b.resolve()
    if ra == rb:
        return True
    if ra.exists() and rb.exists():
        try:
            return os.path.samefile(ra, rb)
        except OSError:
            return False
    return False


def build_sqlite(json_path: Path, db_path: Path) -> None:
    if _paths_collide(json_path, db_path):
        raise ValueError("--input 与 --output 不能指向同一个文件路径。")
    payload = json.loads(json_path.read_text(encoding="utf-8"))
    write_sqlite_store(payload, db_path)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, default=DEFAULT_JSON)
    parser.add_argument("--output", type=Path, default=DEFAULT_DB)
    args = parser.parse_args()
    in_path = args.input.resolve()
    out_path = args.output.resolve()
    if _paths_collide(in_path, out_path):
        raise SystemExit("错误：--input 与 --output 不能指向同一个文件路径。")
    build_sqlite(in_path, out_path)
    print(f"SQLite 画像库已生成：{out_path}")


if __name__ == "__main__":
    main()
