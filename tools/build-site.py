#!/usr/bin/env python3
# SPDX-License-Identifier: BSD-3-Clause
# ABOUTME: Builds the static uCentral schema documentation site, one schema copy per wlan-ap release.
# ABOUTME: Each release's schema is the commit pinned in that wlan-ap release branch's ucentral-schema Makefile.

import argparse
import json
import os
import re
import shutil
import subprocess
import sys

MAKEFILE_PATH = "feeds/ucentral/ucentral-schema/Makefile"
SCHEMA_FILES = {"config.json": "ucentral.schema.pretty.json",
                "state.json": "ucentral.state.pretty.json"}


def git(repo, *args):
    return subprocess.run(["git", "-C", repo, *args], check=True, capture_output=True,
                          text=True).stdout


def git_ok(repo, *args):
    return subprocess.run(["git", "-C", repo, *args], capture_output=True).returncode == 0


def parse_pin(makefile_text):
    match = re.search(r"^PKG_SOURCE_VERSION:=(\S+)", makefile_text, re.MULTILINE)
    return match.group(1) if match else None


def version_key(name):
    return [int(part) for part in re.findall(r"\d+", name)]


def release_pins(wlan_ap, remote):
    """Returns (version, schema commit) for each release/v* branch, newest first."""
    prefix = f"refs/remotes/{remote}/release/v"
    refs = git(wlan_ap, "for-each-ref", "--format=%(refname)", f"{prefix}*").split()
    pins = []
    for ref in refs:
        version = "v" + ref[len(prefix):]
        if not git_ok(wlan_ap, "cat-file", "-e", f"{ref}:{MAKEFILE_PATH}"):
            continue
        commit = parse_pin(git(wlan_ap, "show", f"{ref}:{MAKEFILE_PATH}"))
        if commit:
            pins.append((version, commit))
    return sorted(pins, key=lambda pin: version_key(pin[0]), reverse=True)


def commit_has_schemas(schema_repo, commit):
    return git_ok(schema_repo, "cat-file", "-e", f"{commit}:{SCHEMA_FILES['config.json']}")


def write_version(schema_repo, out, version, commit):
    directory = os.path.join(out, "v", version)
    os.makedirs(directory, exist_ok=True)
    for name, source in SCHEMA_FILES.items():
        with open(os.path.join(directory, name), "w") as f:
            f.write(git(schema_repo, "show", f"{commit}:{source}"))
    return {"id": version,
            "commit": commit,
            "date": git(schema_repo, "log", "-1", "--format=%cs", commit).strip()}


def stamp_assets(out, stamp):
    """Adds ?v=<stamp> to quoted references to the site's own stylesheets and scripts, so a
    browser never mixes files from two deploys."""
    files = [f for f in os.listdir(out) if os.path.isfile(os.path.join(out, f))]
    assets = [f for f in files if f.endswith((".css", ".mjs"))]
    if not assets:
        return
    reference = re.compile(r"""(["'](?:\./)?)(%s)(["'])""" % "|".join(map(re.escape, assets)))
    for name in files:
        if not name.endswith((".html", ".mjs")):
            continue
        path = os.path.join(out, name)
        with open(path) as f:
            text = f.read()
        with open(path, "w") as f:
            f.write(reference.sub(rf"\1\2?v={stamp}\3", text))


def build(wlan_ap, schema_repo, out, viewer, remote, latest_ref):
    shutil.rmtree(out, ignore_errors=True)
    shutil.copytree(viewer, out, ignore=shutil.ignore_patterns("*.test.mjs"))

    latest = git(schema_repo, "rev-parse", latest_ref).strip()
    stamp_assets(out, latest[:12])
    versions = [write_version(schema_repo, out, "latest", latest)]
    for version, commit in release_pins(wlan_ap, remote):
        if not commit_has_schemas(schema_repo, commit):
            print(f"skipping {version}: schema commit {commit} has no "
                  f"{SCHEMA_FILES['config.json']}", file=sys.stderr)
            continue
        versions.append(write_version(schema_repo, out, version, commit))

    with open(os.path.join(out, "versions.json"), "w") as f:
        json.dump(versions, f, indent=1)


def main():
    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    parser = argparse.ArgumentParser(
        description="Build the uCentral schema documentation site for every wlan-ap release.")
    parser.add_argument("--wlan-ap", required=True, help="path to a wlan-ap git clone")
    parser.add_argument("--schema-repo", default=repo_root, help="path to the wlan-ucentral-schema clone")
    parser.add_argument("--out", required=True, help="output directory (replaced)")
    parser.add_argument("--viewer", default=os.path.join(repo_root, "site"), help="viewer files to copy")
    parser.add_argument("--remote", default="origin", help="wlan-ap remote holding the release branches")
    parser.add_argument("--latest-ref", default="HEAD", help="schema ref shown as 'latest'")
    args = parser.parse_args()
    build(args.wlan_ap, args.schema_repo, args.out, args.viewer, args.remote, args.latest_ref)


if __name__ == "__main__":
    main()
