#!/usr/bin/env python3
"""Remove dsh-contributor-trust-gate and its config override from a Harness profile."""

from __future__ import annotations

import argparse
import datetime
import os
from pathlib import Path
import shutil
import subprocess

ROOT = Path(__file__).resolve().parents[1]
PLUGIN_ID = "community-contributor-trust-gate"
PACKAGE_NAME = "dsh-community-contributor-trust-gate"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", default="web")
    args = parser.parse_args()

    if not args.profile.replace("-", "").replace("_", "").isalnum():
        raise ValueError("Invalid profile name")
    if args.profile == "desktop":
        raise RuntimeError("此脚本不支持桌面 App 保留的 desktop 配置。")

    dsh = shutil.which("dsh")
    if not dsh or not shutil.which("pnpm"):
        raise RuntimeError("请先确认 dsh 和 pnpm 命令在当前终端可用。")
    dsh_real = os.path.realpath(dsh)

    profile = Path(os.environ.get("DSH_HOME", str(Path.home() / ".dsh"))) / "profiles" / args.profile
    patch = profile / "cordis.patch.yml"
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    backup = ROOT / ".runtime" / "backups" / f"{args.profile}-uninstall-{stamp}"
    backup.mkdir(parents=True, exist_ok=True, mode=0o700)
    for filename in ("package.json", "cordis.patch.yml", "pnpm-lock.yaml"):
        src = profile / filename
        if src.is_file():
            shutil.copy2(src, backup / filename)

    if patch.is_file():
        remove_patch = r"""
import fs from 'node:fs'
import { createRequire } from 'node:module'
const [dshReal, patchPath, pluginId] = process.argv.slice(1)
const yaml = createRequire(dshReal)('js-yaml')
const raw = fs.readFileSync(patchPath, 'utf8')
if (!raw.trim()) process.exit(0)
const rows = yaml.load(raw, { schema: yaml.JSON_SCHEMA })
if (!Array.isArray(rows)) process.exit(0)
const next = rows.filter(r => !(r && typeof r === 'object' && r.id === pluginId))
if (next.length !== rows.length) {
  const tmpPath = `${patchPath}.tmp`
  fs.writeFileSync(tmpPath, yaml.dump(next, { lineWidth: -1 }), 'utf8')
  fs.renameSync(tmpPath, patchPath)
}
"""
        subprocess.run(
            ["node", "--input-type=module", "-e", remove_patch, dsh_real, str(patch), PLUGIN_ID],
            check=True,
            cwd=ROOT,
        )

    subprocess.run([dsh, "plugin", "--profile", args.profile, "remove", PACKAGE_NAME], check=True)
    subprocess.run([dsh, "--profile", args.profile, "--dump-config"], check=True, stdout=subprocess.DEVNULL)
    print(f"已从 Harness 的 {args.profile} 配置移除贡献者可信画像准入插件；会话与源码保留。")


if __name__ == "__main__":
    main()
