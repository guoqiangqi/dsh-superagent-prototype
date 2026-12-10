#!/usr/bin/env python3
"""Install this local bundle into one existing Harness profile, with backups."""

from __future__ import annotations

import argparse
import datetime
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
PLUGIN_ID = "community-maintainer-triage"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", default="web")
    parser.add_argument("--store-path", default="", help="Optional default read-only JSON/SQLite profile store path")
    parser.add_argument("--lock-store", action="store_true", help="Set allowCallerStoreOverride: false in plugin config")
    parser.add_argument("--lock-policy", action="store_true", help="Set allowCallerPolicyOverride: false in plugin config")
    parser.add_argument("--disable-llm", action="store_true", help="Set disableLlm: true for 100%% deterministic offline mode")
    args = parser.parse_args()

    if os.name != "posix":
        raise RuntimeError("此安装脚本支持 macOS / Linux。")
    if sys.version_info < (3, 10):
        raise RuntimeError("请使用 Python 3.10 或更新版本运行安装脚本。")
    if not args.profile.replace("-", "").replace("_", "").isalnum():
        raise ValueError("Invalid profile name")
    if args.profile == "desktop":
        raise RuntimeError("此脚本用于 dsh web / CLI 配置，不支持桌面 App 保留的 desktop 配置。")

    dsh = shutil.which("dsh")
    if not dsh:
        raise RuntimeError("未找到 dsh 命令。请先安装 DeepSeek Harness CLI。")
    if not shutil.which("pnpm"):
        raise RuntimeError("未找到 pnpm 命令。")
    dsh_real = os.path.realpath(dsh)

    harness_home = Path(os.environ.get("DSH_HOME", str(Path.home() / ".dsh")))
    profile = harness_home / "profiles" / args.profile
    if not (profile / "package.json").is_file():
        raise RuntimeError("目标 Harness profile 尚不存在，请先启动一次 Harness 或运行 dsh --profile web --dump-config。")

    # Preflight check BEFORE `dsh plugin add` modifies package.json / lockfile:
    # resolve `js-yaml` directly from the installed `dsh` binary realpath so extracted bundles need no local node_modules.
    preflight_script = r"""
import fs from 'node:fs'
import { createRequire } from 'node:module'
const [dshReal, patchPath, pluginId] = process.argv.slice(1)
if (!fs.existsSync(patchPath)) process.exit(0)
const raw = fs.readFileSync(patchPath, 'utf8')
if (!raw.trim()) process.exit(0)
const yaml = createRequire(dshReal)('js-yaml')
try {
  const rows = yaml.load(raw, { schema: yaml.JSON_SCHEMA })
  if (!Array.isArray(rows)) throw new Error('Profile patch must be a YAML list')
  const matches = rows.filter(r => r && typeof r === 'object' && r.id === pluginId)
  if (matches.length > 1) throw new Error('Duplicate plugin rows in cordis.patch.yml')
} catch {
  console.error('当前 profile 含不支持的自定义 YAML（如 !!js）或重复插件配置；尚未修改 Harness 配置。')
  process.exit(1)
}
"""
    subprocess.run(
        ["node", "--input-type=module", "-e", preflight_script, dsh_real, str(profile / "cordis.patch.yml"), PLUGIN_ID],
        check=True,
        cwd=ROOT,
    )

    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    backup = ROOT / ".runtime" / "backups" / f"{args.profile}-{stamp}"
    backup.mkdir(parents=True, exist_ok=True, mode=0o700)
    for filename in ("package.json", "cordis.patch.yml", "pnpm-lock.yaml", "pnpm-workspace.yaml"):
        src = profile / filename
        if src.is_file():
            shutil.copy2(src, backup / filename)
    (backup / "location.json").write_text(json.dumps({"profile": str(profile)}, indent=2), encoding="utf-8")

    subprocess.run([dsh, "plugin", "--profile", args.profile, "add", str(ROOT)], check=True, cwd=ROOT)

    cfg_updates: dict[str, object] = {"pythonPath": sys.executable}
    if args.store_path:
        cfg_updates["profileStorePath"] = str(Path(args.store_path).expanduser().resolve())
    if args.lock_store:
        cfg_updates["allowCallerStoreOverride"] = False
    if args.lock_policy:
        cfg_updates["allowCallerPolicyOverride"] = False
    if args.disable_llm:
        cfg_updates["disableLlm"] = True

    patch_script = r"""
import fs from 'node:fs'
import { createRequire } from 'node:module'
const [dshReal, patchPath, pluginId, updatesJson] = process.argv.slice(1)
const yaml = createRequire(dshReal)('js-yaml')
const updates = JSON.parse(updatesJson)
const raw = fs.existsSync(patchPath) ? fs.readFileSync(patchPath, 'utf8') : ''
const rows = raw.trim() ? yaml.load(raw, { schema: yaml.JSON_SCHEMA }) : []
if (!Array.isArray(rows)) throw new Error('Profile patch must be a YAML list')
const matches = rows.filter(r => r && typeof r === 'object' && r.id === pluginId)
if (matches.length > 1) throw new Error('Duplicate plugin rows in cordis.patch.yml')
if (matches.length === 1) {
  matches[0].config = { ...(matches[0].config || {}), ...updates }
} else {
  rows.push({ id: pluginId, config: updates })
}
const tmpPath = `${patchPath}.tmp`
fs.writeFileSync(tmpPath, yaml.dump(rows, { lineWidth: -1 }), 'utf8')
fs.renameSync(tmpPath, patchPath)
"""
    subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            patch_script,
            dsh_real,
            str(profile / "cordis.patch.yml"),
            PLUGIN_ID,
            json.dumps(cfg_updates, ensure_ascii=False),
        ],
        check=True,
        cwd=ROOT,
    )

    subprocess.run([dsh, "--profile", args.profile, "--dump-config"], check=True, stdout=subprocess.DEVNULL)
    print(f"插件已安装到 Harness 的 {args.profile} 配置；配置备份保存在 {backup}。")
    print("在 Harness 新会话中使用 community_recommend_triage_assignees 工具。若实例已在运行请重启或热加载。")


if __name__ == "__main__":
    main()
