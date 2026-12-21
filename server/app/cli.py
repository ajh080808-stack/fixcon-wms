"""fixcon-sync CLI.

사용:
  python -m app.cli probe [--out /opt/fixcon-sync/probe/cafe24_snapshot.json] [--concurrency 8]
  python -m app.cli initial-load --snapshot <json> --dry-run
  python -m app.cli initial-load --snapshot <json> --apply [--batch 200]
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path

from .initial_load import run_from_snapshot
from .probe import collect, summarize


def _default_snapshot_path() -> str:
    from datetime import datetime, timedelta, timezone

    ts = datetime.now(timezone(timedelta(hours=9))).strftime("%Y%m%d_%H%M%S")
    return f"/opt/fixcon-sync/probe/cafe24_snapshot_{ts}.json"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="fixcon-sync")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_probe = sub.add_parser("probe", help="카페24 읽기 전용 수집(카테고리·상품·품목·주문 패턴)")
    p_probe.add_argument("--out", default=None)
    p_probe.add_argument("--concurrency", type=int, default=8)

    p_load = sub.add_parser("initial-load", help="스냅샷을 fixcon-wms DB 에 초기 적재")
    p_load.add_argument("--snapshot", required=True)
    g = p_load.add_mutually_exclusive_group(required=True)
    g.add_argument("--dry-run", action="store_true")
    g.add_argument("--apply", action="store_true")
    p_load.add_argument("--batch", type=int, default=200)

    args = ap.parse_args(argv)

    if args.cmd == "probe":
        path = args.out or _default_snapshot_path()
        snap = asyncio.run(collect(path))
        summary, md = summarize(snap)
        summary_path = str(Path(path).with_suffix(".summary.json"))
        md_path = str(Path(path).with_suffix(".summary.md"))
        Path(summary_path).write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
        Path(md_path).write_text(md, encoding="utf-8")
        print(f"[probe] snapshot: {path}")
        print(f"[probe] summary : {summary_path}")
        print(f"[probe] report  : {md_path}")
        print(md)
        return 0

    if args.cmd == "initial-load":
        dry_run = bool(args.dry_run)
        res = asyncio.run(run_from_snapshot(args.snapshot, dry_run=dry_run, batch_size=args.batch))
        print(json.dumps(res, ensure_ascii=False, indent=1))
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())
