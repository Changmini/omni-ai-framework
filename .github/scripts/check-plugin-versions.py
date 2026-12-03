#!/usr/bin/env python3
"""Fails when a plugin's files changed but its version did not.

Claude Code keeps an installed plugin at the version it was installed at
and only updates it when `version` in `.claude-plugin/plugin.json` changes,
so a change shipped under the same version never reaches installed users.

claude-code/plugin-versions.json records, per plugin under
claude-code/plugins/, the version and a hash of its files (tracked, or new and not ignored)
(plugin.json itself left out). The check fails when the files no longer
match the hash at the recorded version (bump the version), or when the
version moved without the record (run --update).

Usage:
  python3 .github/scripts/check-plugin-versions.py            (exit 1 on findings)
  python3 .github/scripts/check-plugin-versions.py --update   (after bumping versions)
"""
import hashlib
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PLUGINS = ROOT / "claude-code" / "plugins"
RECORD = ROOT / "claude-code" / "plugin-versions.json"


def tracked(directory):
    # Tracked files plus new ones not yet added (ignored files left out), so
    # the record is the same before and after `git add`.
    out = subprocess.run(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", str(directory)],
                         cwd=ROOT, capture_output=True, check=True).stdout
    return sorted(set(p for p in out.decode().split("\0") if p))


def plugin_state(plugin_dir):
    manifest = plugin_dir / ".claude-plugin" / "plugin.json"
    version = json.loads(manifest.read_text(encoding="utf-8")).get("version")
    files = [rel for rel in tracked(plugin_dir) if not rel.endswith(".claude-plugin/plugin.json") and (ROOT / rel).exists()]
    # git's own hash of each working file, after its line-ending rules: the
    # same on a Windows checkout with CRLF files.
    blobs = subprocess.run(["git", "hash-object", "--", *files], cwd=ROOT, capture_output=True, check=True, text=True).stdout.split() if files else []
    digest = hashlib.sha256()
    for rel, blob in zip(files, blobs):
        digest.update(f"{rel}\0{blob}\n".encode())
    return {"version": version, "files": digest.hexdigest()}


def current():
    return {d.name: plugin_state(d) for d in sorted(PLUGINS.iterdir()) if (d / ".claude-plugin" / "plugin.json").exists()}


def main():
    now = current()
    if "--update" in sys.argv[1:]:
        RECORD.write_text(json.dumps(now, indent=2) + "\n", encoding="utf-8")
        print(f"recorded {len(now)} plugin(s) in {RECORD.relative_to(ROOT)}")
        return 0
    try:
        saved = json.loads(RECORD.read_text(encoding="utf-8"))
    except FileNotFoundError:
        saved = {}
    problems = []
    for name, state in now.items():
        old = saved.get(name)
        if old is None:
            problems.append(f"{name}: not recorded yet; run with --update")
        elif state["files"] != old["files"] and state["version"] == old["version"]:
            problems.append(f"{name}: files changed but version is still {state['version']}; bump it in plugins/{name}/.claude-plugin/plugin.json, then run with --update")
        elif state != old:
            problems.append(f"{name}: version {old['version']} -> {state['version']} not recorded; run with --update")
    for name in saved.keys() - now.keys():
        problems.append(f"{name}: recorded but gone; run with --update")
    for p in problems:
        print(p)
    if problems:
        return 1
    print(f"{len(now)} plugin(s): versions match their files")
    return 0


if __name__ == "__main__":
    sys.exit(main())
