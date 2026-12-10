"""Exercise the CI, secrets-policy and dependency-policy scanner boundaries, failing closed."""
import importlib.util
import io
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parent.parent / "gate/security-scan.py"
SPEC = importlib.util.spec_from_file_location("security_scan", SCRIPT)
SCAN = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SCAN)

class SecurityScan(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        # main() resolves --root; macOS tempdirs sit behind /var -> /private/var.
        self.root = Path(self.scratch.name).resolve()
        # A hook or caller's GIT_DIR, GIT_INDEX_FILE and the like would point both the fixture's
        # git and the scanner's in-process git at another repository; patch.dict restores them.
        isolated = {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
        environ = patch.dict(os.environ, isolated)
        environ.start()
        self.addCleanup(environ.stop)
        for key in [key for key in os.environ if key.startswith("GIT_") and key not in isolated]:
            del os.environ[key]
        self.env = dict(os.environ)
        self.git("init", "-q")
        (self.root / "package-lock.json").write_text('{"lockfileVersion":3}')
        self.git("add", "-A")
        self.git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
                 "commit", "-qm", "source")

    def git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.root), *args],
                                       env=self.env, text=True).strip()

    def test_a_hook_environment_pointing_at_another_repository_leaves_it_untouched(self):
        decoy = self.root / "decoy"
        subprocess.check_call(["git", "init", "-q", str(decoy)], env=self.env)
        hook = {"GIT_DIR": str(decoy / ".git"), "GIT_INDEX_FILE": str(decoy / ".git/index"),
                "GIT_WORK_TREE": str(decoy)}
        with patch.dict(os.environ, hook):
            fixture = SecurityScan("test_clean_report_passes_without_an_exception_policy")
            fixture.setUp()
            try:
                self.assertEqual(fixture.git("rev-parse", "--show-toplevel"), str(fixture.root))
                self.assertEqual(fixture.git("rev-list", "--count", "HEAD"), "1")
            finally:
                fixture.doCleanups()
            # The fixture's cleanup puts the caller's variables back.
            self.assertEqual(os.environ["GIT_DIR"], hook["GIT_DIR"])
        self.assertEqual(subprocess.run(["git", "-C", str(decoy), "rev-parse", "--verify", "HEAD"],
                                        env=self.env, capture_output=True).returncode, 128)

    def test_the_ci_tree_copies_untracked_files_but_not_ignored_artifacts(self):
        (self.root / ".gitignore").write_text("ignored.txt\n")
        (self.root / "new.txt").write_text("new source")
        (self.root / "ignored.txt").write_text("ignored runtime artifact")
        with tempfile.TemporaryDirectory() as directory:
            tree = Path(directory)
            SCAN.working_tree(self.root, tree)
            self.assertEqual((tree / "new.txt").read_text(), "new source")
            self.assertFalse((tree / "ignored.txt").exists())

    def test_secrets_scans_under_the_gate_policy_and_refuses_a_repository_policy(self):
        lib = SCRIPT.parent / "gate-lib.sh"
        shell = subprocess.check_output(
            ["bash", "-c", 'source "$1" >/dev/null && printf "%s\\n" "$GATE_GITLEAKS_POLICY"', "_", str(lib)],
            cwd=self.root, env=self.env, text=True)
        self.assertEqual(shell, SCAN.GITLEAKS_POLICY)
        seen = []

        def scanner(args, root, **kwargs):
            seen.append((Path(args[args.index("--config") + 1]).read_text(), root))

        with patch.object(SCAN, "binary", return_value="gitleaks"), \
                patch.object(SCAN.subprocess, "check_output", return_value="8.24.2\n"), \
                patch.object(SCAN, "run", side_effect=scanner):
            SCAN.secrets(self.root, "dir", str(self.root))
            self.assertEqual(seen, [(SCAN.GITLEAKS_POLICY, self.root)])
            for name in (".gitleaks.toml", ".gitleaksignore"):
                for form in ("file", "dangling symlink"):
                    with self.subTest(name=name, form=form):
                        path = self.root / name
                        if form == "file":
                            path.write_text("")
                        else:
                            path.symlink_to(self.root / "missing-policy")
                        with self.assertRaisesRegex(ValueError, "Remove " + name.replace(".", r"\.")):
                            SCAN.secrets(self.root, "dir", str(self.root))
                        path.unlink()
        self.assertEqual(len(seen), 1)

    def test_ci_scans_all_history_through_the_gate_policy_first(self):
        calls = []
        with patch.object(sys, "argv", ["security-scan.py", "ci", "--root", str(self.root)]), \
                patch.object(SCAN, "secrets", side_effect=lambda *args: calls.append(("secrets", *args))), \
                patch.object(SCAN, "working_tree", side_effect=lambda *args: calls.append(("tree",))), \
                patch.object(SCAN, "structural", side_effect=lambda *args: calls.append(("structural",))), \
                patch.object(SCAN, "source", side_effect=lambda *args: calls.append(("source",))):
            self.assertEqual(SCAN.main(), 0)
        self.assertEqual(calls[0], ("secrets", self.root, "git",
                                    "--log-opts=--text --diff-merges=remerge --no-color --no-textconv --all"))
        self.assertEqual([call[0] for call in calls[1:]], ["tree", "structural", "source"])

    def test_the_history_scan_refuses_an_octopus_merge_it_cannot_read(self):
        def commit(*args):
            self.git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", *args)
        base = self.git("rev-parse", "HEAD")
        for name in ("a", "b"):
            self.git("checkout", "-qb", name, base)
            (self.root / name).write_text(name)
            self.git("add", name)
            commit("commit", "-qm", name)
        self.git("checkout", "-qb", "octopus", base)
        commit("merge", "-q", "--no-ff", "-m", "octopus", "a", "b")
        with patch.object(SCAN, "secrets") as secrets:
            with self.assertRaisesRegex(ValueError, "three or more parents"):
                SCAN.history_secrets(self.root)
            secrets.assert_not_called()

    def test_commit_phase_runs_only_the_structural_scan(self):
        calls = []
        with patch.object(sys, "argv", ["security-scan.py", "commit", "--root", str(self.root)]), \
                patch.object(SCAN, "secrets", side_effect=lambda *args: calls.append(("secrets",))), \
                patch.object(SCAN, "source", side_effect=lambda *args: calls.append(("source",))), \
                patch.object(SCAN, "structural", side_effect=lambda *args: calls.append(("structural", *args))):
            self.assertEqual(SCAN.main(), 0)
        self.assertEqual(calls, [("structural", self.root)])
        with patch.object(sys, "argv", ["security-scan.py", "commit", "--root", str(self.root)]), \
                patch.object(SCAN, "structural", side_effect=subprocess.CalledProcessError(1, "zizmor")), \
                patch.object(sys, "stderr", io.StringIO()):
            self.assertEqual(SCAN.main(), 1)

    def test_full_gate_phases_scan_a_copy_and_skip_history(self):
        for phase, name in (("semgrep", "semgrep"), ("osv", "osv")):
            with self.subTest(phase=phase):
                calls = []

                def copy(root, tree, calls=calls):
                    calls.append(("tree", root))

                def record(kind):
                    def inner(*args, calls=calls):
                        calls.append((kind, args[-1] if args else None))
                    return inner

                with patch.object(sys, "argv", ["security-scan.py", phase, "--root", str(self.root)]), \
                        patch.object(SCAN, "working_tree", side_effect=copy), \
                        patch.object(SCAN, "semgrep_scan", side_effect=record("semgrep")), \
                        patch.object(SCAN, "dependencies", side_effect=record("osv")), \
                        patch.object(SCAN, "binary", return_value="osv-scanner"), \
                        patch.object(SCAN, "history_secrets", side_effect=record("history")), \
                        patch.object(SCAN, "structural", side_effect=record("structural")):
                    self.assertEqual(SCAN.main(), 0)
                self.assertEqual([call[0] for call in calls], ["tree", name])
                self.assertEqual(calls[0][1], self.root)
                self.assertNotEqual(calls[1][1], self.root)

    def test_semgrep_phase_failure_fails_the_scan(self):
        with patch.object(sys, "argv", ["security-scan.py", "semgrep", "--root", str(self.root)]), \
                patch.object(SCAN, "working_tree"), \
                patch.object(SCAN, "semgrep_scan", side_effect=subprocess.CalledProcessError(1, "semgrep")), \
                patch.object(sys, "stderr", io.StringIO()):
            self.assertEqual(SCAN.main(), 1)

    def test_scanners_sit_on_the_approved_stages(self):
        root = SCRIPT.parent.parent

        def read(rel):
            return (root / rel).read_text()

        precommit = read(".git-hooks/pre-commit")
        prepush = read(".git-hooks/pre-push")
        run = read("gate/run.sh")
        lib = read("gate/gate-lib.sh")
        scan = read("gate/security-scan.py")
        ci = read(".github/workflows/ci.yml")
        security = read(".github/workflows/security.yml")
        self.assertIn('gate_begin_commit "jsolly-website"', precommit)
        self.assertIn("gate_secrets_scan_staged", lib)
        self.assertIn("git --no-banner --no-color --redact --verbose --pre-commit --staged", lib)
        self.assertNotIn("gate_secrets_scan_unpushed", precommit)
        self.assertNotIn("semgrep", precommit)
        self.assertNotIn("osv", precommit)
        self.assertIn("gate_gitleaks_run", prepush)
        self.assertNotIn("gate_secrets_scan_unpushed", prepush)
        for word in ("semgrep", "osv", "checkov", "trivy"):
            self.assertNotIn(word, prepush.lower())
        self.assertIn('run_step "gitleaks (range)" gate_secrets_scan_unpushed', run)
        self.assertIn(
            'run_step "semgrep" bash "$ROOT/gate/repo-python.sh" "$ROOT/gate/security-scan.py" semgrep --root "$ROOT"',
            run)
        self.assertIn(
            'run_step "osv-scanner" bash "$ROOT/gate/repo-python.sh" "$ROOT/gate/security-scan.py" osv --root "$ROOT"',
            run)
        self.assertIn("gate_use_mise_tools node uv gitleaks osv-scanner", run)
        self.assertIn(
            'gate_gitleaks_run "$gl" git --no-banner --no-color --redact '
            '--log-opts="--text --diff-merges=remerge --no-color --no-textconv refs/remotes/origin/main..HEAD"',
            lib)
        self.assertIn('choices=("commit", "ci", "semgrep", "osv")', scan)
        self.assertNotIn("semgrep", ci.lower())
        self.assertNotIn("osv", ci.lower())
        self.assertNotIn("security-scan.py", ci)
        self.assertIn("python3 gate/security-scan.py ci", security)
        joined = "\n".join([ci, security, precommit, prepush, run, lib, scan, read("package.json")]).lower()
        self.assertNotIn("trivy", joined)
        self.assertNotIn("checkov", joined)

    def test_semgrep_failure_prevents_a_successful_source_scan(self):
        with patch.object(SCAN, "python_tool", side_effect=subprocess.CalledProcessError(1, "semgrep")), \
                patch.object(SCAN.subprocess, "check_output") as output:
            with self.assertRaises(subprocess.CalledProcessError):
                SCAN.source(self.root)
            output.assert_not_called()

    def test_semgrep_scope_is_owned_by_the_scanner_and_keeps_tests_and_build(self):
        with patch.object(SCAN, "python_tool", side_effect=subprocess.CalledProcessError(1, "semgrep")) as tool:
            with self.assertRaises(subprocess.CalledProcessError):
                SCAN.source(self.root)
        tool.assert_called_once_with("semgrep", [
            "scan", "--config", "p/default", "--error",
            "--metrics", "off", "--disable-version-check", "--no-git-ignore",
            "--x-ignore-semgrepignore-files",
            "--exclude", "node_modules", "--exclude", "public/notebooks",
            "--exclude", "docs/recipes-evidence", "."], self.root)

    def test_a_tool_missing_from_path_is_refused_with_the_fix_for_where_it_runs(self):
        for actions, fix in (("", "bash gate/setup-agent-environment.sh"),
                             ("true", "add it to the install_args of this job's mise-action step")):
            with self.subTest(GITHUB_ACTIONS=actions), \
                    patch.dict(SCAN.os.environ, {"GITHUB_ACTIONS": actions}), \
                    patch.object(SCAN.shutil, "which", return_value=None):
                with self.assertRaisesRegex(ValueError, f"Missing uvx. Fix: {re.escape(fix)}"):
                    SCAN.binary("uvx")

    def advisory_fixture(self, name="deepmerge", version="4.3.1", advisory="GHSA-gcqx-w48m-w2h4"):
        lock = json.loads((SCRIPT.parent.parent / "package-lock.json").read_text())
        path = self.root / "package-lock.json"
        path.write_text(json.dumps(lock))
        report = {"results": [{"source": {"path": str(path), "type": "lockfile"},
                               "packages": [{"package": {"name": name, "version": version, "ecosystem": "npm"},
                                             "vulnerabilities": [{"id": advisory}]}]}]}
        return lock, path, report

    def test_every_advisory_blocks_including_retired_risk_acceptances(self):
        # These exact advisories were previously accepted. They must now fail,
        # even if a future lockfile reintroduces the original package versions.
        cases = (("deepmerge", "4.3.1", "GHSA-gcqx-w48m-w2h4"),
                 ("zod", "3.22.4", "GHSA-mrhx-c7xc-m3w5"),
                 ("glob", "13.0.6", "GHSA-3g3m-2fjr-6pw4"),
                 ("minimatch", "10.2.6", "GHSA-g3hv-75wg-m249"),
                 ("sandbox", "4.4.0", "GHSA-fm4j-4xhm-xpwx"),
                 ("sandbox", "4.4.0", "GHSA-gc25-3vc5-2jf9"),
                 ("new-package", "1.0.0", "GHSA-new-finding"))
        for name, version, advisory in cases:
            with self.subTest(name=name, advisory=advisory):
                _, path, report = self.advisory_fixture(name, version, advisory)
                with self.assertRaisesRegex(ValueError, "1 unaccepted findings"):
                    SCAN.dependency_report(report, path)

    def test_clean_report_passes_without_an_exception_policy(self):
        path = self.root / "package-lock.json"
        report = {"results": [{"source": {"path": str(path), "type": "lockfile"}, "packages": []}]}
        self.assertEqual(SCAN.dependency_report(report, path), 0)

    def test_osv_errors_and_branch_supplied_ignore_config_cannot_pass(self):
        _, _, report = self.advisory_fixture()
        (self.root / "osv-scanner.toml").write_text('[[IgnoredVulns]]\nid = "GHSA-new-finding"\n')
        def scanner(command, **kwargs):
            config = Path(command[command.index("--config") + 1])
            self.assertEqual(config.read_text(), "")
            self.assertNotEqual(config.parent, self.root)
            self.assertIn("--all-vulns", command)
            return subprocess.CompletedProcess(command, 1, json.dumps(report))
        with patch.object(SCAN.subprocess, "run", side_effect=scanner), \
                patch.object(SCAN, "dependency_report", return_value=1):
            SCAN.dependencies("osv-scanner", self.root)
        for code, output in ((1, '{"results":[]}'), (128, '{"results":[]}'),
                             (0, 'not json'), (0, '{}')):
            with self.subTest(code=code, output=output), \
                    patch.object(SCAN.subprocess, "run", return_value=subprocess.CompletedProcess([], code, output)):
                with self.assertRaises((ValueError, subprocess.CalledProcessError)):
                    SCAN.dependencies("osv-scanner", self.root)



if __name__ == "__main__":
    unittest.main()
