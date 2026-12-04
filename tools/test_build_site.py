# SPDX-License-Identifier: BSD-3-Clause
# ABOUTME: Tests for build-site.py, using real temporary git repositories for wlan-ap and the schema.
# ABOUTME: Run with: python3 -m unittest discover -s tools -p 'test_*.py'

import contextlib
import importlib.util
import io
import json
import os
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("build_site", os.path.join(HERE, "build-site.py"))
build_site = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build_site)

MAKEFILE_PATH = "feeds/ucentral/ucentral-schema/Makefile"


def git(repo, *args):
    env = dict(os.environ,
               GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@example.com",
               GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@example.com",
               GIT_AUTHOR_DATE="2026-01-02T00:00:00Z", GIT_COMMITTER_DATE="2026-01-02T00:00:00Z")
    return subprocess.run(["git", "-C", repo, *args], check=True, capture_output=True,
                          text=True, env=env).stdout.strip()


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text)


def commit_schema(repo, label):
    write(os.path.join(repo, "ucentral.schema.pretty.json"), json.dumps({"description": f"config {label}"}))
    write(os.path.join(repo, "ucentral.state.pretty.json"), json.dumps({"description": f"state {label}"}))
    git(repo, "add", ".")
    git(repo, "commit", "-qm", label)
    return git(repo, "rev-parse", "HEAD")


def makefile(commit):
    return ("include $(TOPDIR)/rules.mk\n\n"
            "PKG_NAME:=ucentral-schema\n"
            "PKG_SOURCE_DATE:=2026-01-01\n"
            f"PKG_SOURCE_VERSION:={commit}\n")


class ParsePinTest(unittest.TestCase):
    def test_reads_source_version(self):
        self.assertEqual(build_site.parse_pin(makefile("abc123")), "abc123")

    def test_missing_source_version_returns_none(self):
        self.assertIsNone(build_site.parse_pin("PKG_NAME:=ucentral-schema\n"))


class VersionKeyTest(unittest.TestCase):
    def test_sorts_numerically(self):
        names = ["v2.9.0", "v2.10.0", "v1.2", "v5.2.0"]
        self.assertEqual(sorted(names, key=build_site.version_key, reverse=True),
                         ["v5.2.0", "v2.10.0", "v2.9.0", "v1.2"])


class BuildSiteTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = self.tmp.name

        self.schema = os.path.join(root, "schema")
        os.makedirs(self.schema)
        git(self.schema, "init", "-q", "-b", "main")
        self.commit_v1 = commit_schema(self.schema, "v1")
        git(self.schema, "switch", "-qc", "lts")
        self.commit_lts = commit_schema(self.schema, "lts")
        git(self.schema, "switch", "-q", "main")
        self.commit_latest = commit_schema(self.schema, "latest")

        upstream = os.path.join(root, "wlan-ap-upstream")
        os.makedirs(upstream)
        git(upstream, "init", "-q", "-b", "main")
        write(os.path.join(upstream, "README"), "wlan-ap\n")
        git(upstream, "add", ".")
        git(upstream, "commit", "-qm", "init")
        pins = {"release/v1.0.0": self.commit_v1,
                "release/v2.0.0": self.commit_lts,
                "release/v0.9.0": "0" * 40,
                "release/1.5.0": self.commit_v1}
        for branch, commit in pins.items():
            git(upstream, "switch", "-qc", branch, "main")
            write(os.path.join(upstream, MAKEFILE_PATH), makefile(commit))
            git(upstream, "add", ".")
            git(upstream, "commit", "-qm", branch)
        git(upstream, "switch", "-q", "main")

        self.wlan_ap = os.path.join(root, "wlan-ap")
        subprocess.run(["git", "clone", "-q", upstream, self.wlan_ap], check=True)

        self.viewer = os.path.join(root, "viewer")
        write(os.path.join(self.viewer, "index.html"), "<!DOCTYPE html>viewer")

        self.out = os.path.join(root, "out")

    def tearDown(self):
        self.tmp.cleanup()

    def build(self):
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            build_site.build(wlan_ap=self.wlan_ap, schema_repo=self.schema, out=self.out,
                             viewer=self.viewer, remote="origin", latest_ref="main")
        return stderr.getvalue()

    def read(self, *parts):
        with open(os.path.join(self.out, *parts)) as f:
            return f.read()

    def test_versions_manifest_lists_latest_then_releases_newest_first(self):
        self.build()
        versions = json.loads(self.read("versions.json"))
        self.assertEqual([v["id"] for v in versions], ["latest", "v2.0.0", "v1.0.0"])
        self.assertEqual(versions[0]["commit"], self.commit_latest)
        self.assertEqual(versions[1]["commit"], self.commit_lts)
        self.assertEqual(versions[2]["commit"], self.commit_v1)
        self.assertEqual(versions[1]["date"], "2026-01-02")

    def test_writes_each_versions_schemas_from_its_pinned_commit(self):
        self.build()
        self.assertEqual(json.loads(self.read("v", "v1.0.0", "config.json")), {"description": "config v1"})
        self.assertEqual(json.loads(self.read("v", "v2.0.0", "state.json")), {"description": "state lts"})
        self.assertEqual(json.loads(self.read("v", "latest", "config.json")), {"description": "config latest"})

    def test_skips_release_whose_pinned_commit_lacks_schemas_and_says_so(self):
        warnings = self.build()
        self.assertFalse(os.path.exists(os.path.join(self.out, "v", "v0.9.0")))
        self.assertEqual(warnings.strip().splitlines(),
                         [f"skipping v0.9.0: schema commit {'0' * 40} has no ucentral.schema.pretty.json"])

    def test_copies_viewer_files(self):
        self.build()
        self.assertEqual(self.read("index.html"), "<!DOCTYPE html>viewer")

    def test_leaves_viewer_tests_out_of_the_site(self):
        write(os.path.join(self.viewer, "schema-model.test.mjs"), "test")
        self.build()
        self.assertFalse(os.path.exists(os.path.join(self.out, "schema-model.test.mjs")))

    def test_stamps_stylesheet_and_script_references_with_the_latest_commit(self):
        write(os.path.join(self.viewer, "index.html"),
              '<link rel="stylesheet" href="viewer.css">\n<script type="module" src="viewer.mjs"></script>\n'
              '<a href="v/latest/config.json">schema</a>\n')
        write(os.path.join(self.viewer, "viewer.mjs"),
              "import { buildTree } from './schema-model.mjs';\nfetch('versions.json');\n")
        write(os.path.join(self.viewer, "schema-model.mjs"), "export const buildTree = 1;\n")
        write(os.path.join(self.viewer, "viewer.css"), "body { margin: 0; }\n")
        self.build()
        stamp = self.commit_latest[:12]
        self.assertEqual(self.read("index.html"),
                         f'<link rel="stylesheet" href="viewer.css?v={stamp}">\n'
                         f'<script type="module" src="viewer.mjs?v={stamp}"></script>\n'
                         '<a href="v/latest/config.json">schema</a>\n')
        self.assertEqual(self.read("viewer.mjs"),
                         f"import {{ buildTree }} from './schema-model.mjs?v={stamp}';\nfetch('versions.json');\n")
        self.assertEqual(self.read("schema-model.mjs"), "export const buildTree = 1;\n")
        self.assertEqual(self.read("viewer.css"), "body { margin: 0; }\n")


if __name__ == "__main__":
    unittest.main()
