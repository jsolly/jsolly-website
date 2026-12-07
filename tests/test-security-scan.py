"""Exercise the Cursor, CI and dependency-policy scanner boundaries, failing closed."""
import gzip
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parent.parent / "gate/security-scan.py"
SPEC = importlib.util.spec_from_file_location("security_scan", SCRIPT)
SCAN = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SCAN)
# The CI scan checks the gitleaks archive with the runner's /usr/bin/sha256sum; tests that reach that
# check need it, and a macOS host has none. Tests refused before any download run everywhere.
CI_RUNNER_HASHER = os.access("/usr/bin/sha256sum", os.X_OK)


def _bash():
    """A Bash >= 5 by absolute path, never chosen by the PATH under test."""
    found = subprocess.run(["bash", "-c", '(( BASH_VERSINFO[0] >= 5 )) && printf "%s" "$BASH"'],
                           text=True, capture_output=True)
    assert found.returncode == 0 and os.path.isabs(found.stdout), "Bash >= 5 is required"
    return found.stdout


def _q(text):
    """<text> as Bash's printf %q writes it under the C.UTF-8 locale the CI scan fixture runs in."""
    return subprocess.run([_bash(), "-c", 'printf %q "$1"', "_", text], env={"LANG": "C.UTF-8"},
                          text=True, capture_output=True, check=True).stdout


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
            fixture = SecurityScan("test_cursor_scans_untracked_files_but_not_ignored_artifacts")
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

    def test_cursor_scans_untracked_files_but_not_ignored_artifacts(self):
        (self.root / ".gitignore").write_text("ignored.txt\n")
        (self.root / "new.txt").write_text("new source")
        (self.root / "ignored.txt").write_text("ignored runtime artifact")
        seen = []

        def inspect(tree, *args):
            seen.append((tree / "new.txt").read_text())
            self.assertFalse((tree / "ignored.txt").exists())

        with patch.object(SCAN, "secrets", side_effect=inspect):
            SCAN.cursor(self.root, {"command": "git commit"})
        self.assertEqual(seen, ["new source"])

    def test_cursor_denies_malformed_input_and_failed_scanner_without_secret_output(self):
        tools = self.root / "tools"
        tools.mkdir()
        executable = tools / "gitleaks"
        executable.write_text('#!/bin/sh\nif [ "$1" = version ]; then echo 8.24.2; exit 0; fi\nexit 7\n')
        executable.chmod(0o755)
        for payload in ("not json", json.dumps({"command": "git push"})):
            with self.subTest(payload=payload):
                result = subprocess.run([sys.executable, str(SCRIPT), "cursor", "--root", str(self.root)],
                                        input=payload, text=True, capture_output=True,
                                        env={**self.env, "PATH": str(tools) + os.pathsep + os.defpath})
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(json.loads(result.stdout)["permission"], "deny")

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
                patch.object(SCAN, "use_pinned_tools", side_effect=lambda *args: calls.append(("pinned", *args))), \
                patch.object(SCAN, "secrets", side_effect=lambda *args: calls.append(("secrets", *args))), \
                patch.object(SCAN, "working_tree", side_effect=lambda *args: calls.append(("tree",))), \
                patch.object(SCAN, "structural", side_effect=lambda *args: calls.append(("structural",))), \
                patch.object(SCAN, "source", side_effect=lambda *args: calls.append(("source",))):
            self.assertEqual(SCAN.main(), 0)
        self.assertEqual(calls[0], ("pinned", self.root, "gitleaks", "uv", "osv-scanner"))
        self.assertEqual(calls[1], ("secrets", self.root, "git",
                                    "--log-opts=--text --diff-merges=remerge --no-color --no-textconv --all"))
        self.assertEqual([call[0] for call in calls[2:]], ["tree", "structural", "source"])

    def test_cursor_phase_pins_gitleaks_before_scanning(self):
        calls = []
        with patch.object(sys, "argv", ["security-scan.py", "cursor", "--root", str(self.root)]), \
                patch.object(sys, "stdin", io.StringIO(json.dumps({"command": "ls"}))), \
                patch.object(SCAN, "use_pinned_tools", side_effect=lambda *args: calls.append(("pinned", *args))), \
                patch.object(SCAN, "cursor", side_effect=lambda *args: calls.append(("cursor", *args))), \
                patch.object(sys, "stdout", io.StringIO()) as out:
            self.assertEqual(SCAN.main(), 0)
        self.assertEqual(calls, [("pinned", self.root, "gitleaks"), ("cursor", self.root, {"command": "ls"})])
        self.assertEqual(json.loads(out.getvalue()), {"permission": "allow"})

    def test_cursor_phase_denies_without_scanning_when_gitleaks_is_not_pinned(self):
        refused = ValueError("Pinned gitleaks unavailable; see the fix gate_use_pinned_tools printed")
        with patch.object(sys, "argv", ["security-scan.py", "cursor", "--root", str(self.root)]), \
                patch.object(sys, "stdin", io.StringIO(json.dumps({"command": "ls"}))), \
                patch.object(SCAN, "use_pinned_tools", side_effect=refused), \
                patch.object(SCAN, "cursor") as cursor, \
                patch.object(sys, "stdout", io.StringIO()) as out, \
                patch.object(sys, "stderr", io.StringIO()):
            self.assertEqual(SCAN.main(), 1)
        cursor.assert_not_called()
        self.assertEqual(json.loads(out.getvalue())["permission"], "deny")

    def test_commit_phase_pins_uv_before_the_structural_scan(self):
        calls = []
        with patch.object(sys, "argv", ["security-scan.py", "commit", "--root", str(self.root)]), \
                patch.object(SCAN, "use_pinned_tools", side_effect=lambda *args: calls.append(("pinned", *args))), \
                patch.object(SCAN, "structural", side_effect=lambda *args: calls.append(("structural", *args))):
            self.assertEqual(SCAN.main(), 0)
        self.assertEqual(calls, [("pinned", self.root, "uv"), ("structural", self.root)])
        refused = ValueError("Pinned uv unavailable; see the fix gate_use_pinned_tools printed")
        with patch.object(sys, "argv", ["security-scan.py", "commit", "--root", str(self.root)]), \
                patch.object(SCAN, "use_pinned_tools", side_effect=refused), \
                patch.object(SCAN, "structural") as structural, \
                patch.object(sys, "stderr", io.StringIO()):
            self.assertEqual(SCAN.main(), 1)
        structural.assert_not_called()

    @staticmethod
    def gitleaks_archive(gitleaks=b"#!/bin/sh\necho 'gitleaks version 8.24.2'\n"):
        """A release-shaped .tar.gz holding one executable `gitleaks` of <gitleaks> bytes."""
        tar_bytes = io.BytesIO()
        with tarfile.open(fileobj=tar_bytes, mode="w") as tar:
            member = tarfile.TarInfo("gitleaks")
            member.size, member.mode = len(gitleaks), 0o755
            tar.addfile(member, io.BytesIO(gitleaks))
        return gzip.compress(tar_bytes.getvalue(), mtime=0)

    def ci_download(self, lock, archive):
        """Run gate/ci-secrets-scan.sh beside <lock> under an absolute Bash 5+, with TMPDIR inside the
        fixture, a planted sha256sum first on PATH that vouches for anything (the script must use
        /usr/bin/sha256sum, so it must never run), a curl stub that logs its arguments and writes
        <archive>, and a sudo that refuses, so the run never installs. Returns the result and curl's
        log, after checking the download went under TMPDIR, the planted hasher never ran and nothing
        was left there."""
        work = self.root / "ci-download"
        (work / "gate").mkdir(parents=True)
        for name in ("ci-secrets-scan.sh", "gate-lib.sh"):
            (work / "gate" / name).write_bytes((SCRIPT.parent / name).read_bytes())
        (work / "mise.lock").write_text(lock)
        (work / "fixture.tar.gz").write_bytes(archive)
        tmp = work / "tmp"
        tmp.mkdir()
        stubs = work / "stubs"
        stubs.mkdir()
        log = work / "curl.log"
        planted = work / "planted-sha256sum-ran"
        bash = _bash()
        stub_bodies = {
            "curl": 'printf "%s\\n" "$*" >> "$CURL_LOG"\n'
                    'while (($#)); do [[ $1 == --output ]] && cp "$CURL_ARCHIVE" "$2"; shift; done\n',
            "sha256sum": f'touch "{planted}"\ncat >/dev/null\necho "planted: OK"\nexit 0\n',
            "sudo": "echo sudo must not run >&2\nexit 97\n",
        }
        for name, body in stub_bodies.items():
            (stubs / name).write_text(f"#!{bash}\n{body}")
            (stubs / name).chmod(0o755)
        env = {"PATH": f"{stubs}:/usr/bin:/bin", "HOME": str(work), "LANG": "C.UTF-8", "TMPDIR": str(tmp),
               "CURL_LOG": str(log), "CURL_ARCHIVE": str(work / "fixture.tar.gz")}
        try:
            result = subprocess.run([bash, str(work / "gate/ci-secrets-scan.sh")], cwd=work, env=env,
                                    capture_output=True, text=True)
            calls = log.read_text() if log.exists() else ""
            left = list(tmp.iterdir())
            hasher_planted_ran = planted.exists()
        finally:
            shutil.rmtree(work)
        if calls:
            self.assertIn(f" --output {tmp}/ci-gitleaks.", calls)
        self.assertEqual(left, [], "the scan left its download directory behind")
        self.assertFalse(hasher_planted_ran, "the scan ran a sha256sum found on PATH")
        self.assertNotIn("planted: OK", result.stdout + result.stderr)
        return result, calls

    @staticmethod
    def locked_gitleaks_version(lock=None):
        """The single gitleaks version this checkout's mise.lock (or <lock>) pins."""
        lock = (SCRIPT.parent.parent / "mise.lock").read_text() if lock is None else lock
        return re.search(r'^\[\[tools\.gitleaks\]\]\nversion = "([^"]+)"$', lock, re.M)[1]

    @staticmethod
    def official_url(version):
        return f"https://github.com/gitleaks/gitleaks/releases/download/v{version}/gitleaks_{version}_linux_arm64.tar.gz"

    def ci_lock(self, archive_sum, url=None):
        """This checkout's mise.lock with its linux-arm64 gitleaks download replaced (by default with
        the official release url for the locked version), and that entry."""
        lock = (SCRIPT.parent.parent / "mise.lock").read_text()
        if url is None:
            url = self.official_url(self.locked_gitleaks_version(lock))
        header = '[tools.gitleaks."platforms.linux-arm64"]\n'
        start = lock.index(header) + len(header)
        end = lock.index("\n\n", start)
        entry = f'checksum = "sha256:{archive_sum}"\nurl = "{url}"'
        return lock[:start] + entry + lock[end:], header, entry

    @unittest.skipUnless(CI_RUNNER_HASHER, "needs the CI runner's /usr/bin/sha256sum, which a macOS host does not have")
    def test_ci_range_scan_downloads_the_gitleaks_archive_mise_lock_pins(self):
        archive = self.gitleaks_archive()
        url = self.official_url(self.locked_gitleaks_version())
        # The wrong checksum must fail at /usr/bin/sha256sum even though the planted one vouches for it.
        for archive_sum, verdict in ((hashlib.sha256(archive).hexdigest(), ": OK"),
                                     (hashlib.sha256(b"other bytes").hexdigest(), ": FAILED")):
            with self.subTest(verdict=verdict):
                result, calls = self.ci_download(self.ci_lock(archive_sum, url)[0], archive)
                self.assertNotEqual(result.returncode, 0)
                self.assertTrue(calls.startswith("--fail --location") and f" {url} --output " in calls, calls)
                self.assertIn(verdict, result.stdout + result.stderr)
                self.assertNotIn("sudo must not run", result.stderr)

    def test_ci_range_scan_refuses_a_broken_lock_entry_before_downloading(self):
        archive = self.gitleaks_archive()
        url = self.official_url(self.locked_gitleaks_version())
        lock, header, entry = self.ci_lock(hashlib.sha256(archive).hexdigest(), url)
        broken = {
            "missing entry": lock.replace(header + entry, ""),
            "md5 checksum": lock.replace(entry, entry.replace("sha256:", "md5:")),
            "http url": lock.replace(entry, entry.replace('url = "https://', 'url = "http://')),
            "duplicate url": lock.replace(entry, f'{entry}\nurl = "{url}"'),
        }
        for case, text in broken.items():
            with self.subTest(broken=case):
                self.assertNotEqual(text, lock)
                result, calls = self.ci_download(text, archive)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(calls, "")
                self.assertIn("✗ pinned tools: mise.lock must hold exactly one https url and one sha256 checksum "
                              "for gitleaks on linux-arm64", result.stderr)
                self.assertIn("Fix: relock the .mise.toml pins for every lockfile_platforms entry", result.stderr)

    def test_ci_range_scan_downloads_only_the_official_release_url_for_the_locked_version(self):
        archive = self.gitleaks_archive()
        archive_sum = hashlib.sha256(archive).hexdigest()
        official = self.official_url(self.locked_gitleaks_version())
        others = {
            "another host": "https://example.invalid/gitleaks_8.24.2_linux_arm64.tar.gz",
            "another repository": official.replace("/gitleaks/gitleaks/", "/attacker/gitleaks/"),
            "dot segments": official.replace("/releases/download/", "/releases/download/../../../attacker/tools/releases/download/"),
            "another platform": official.replace("linux_arm64", "linux_x64"),
        }
        for case, url in others.items():
            with self.subTest(url=case):
                self.assertNotEqual(url, official)
                result, calls = self.ci_download(self.ci_lock(archive_sum, url)[0], archive)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(calls, "", "it downloaded from a url that is not the official release")
                self.assertIn(f"✗ mise.lock's linux-arm64 gitleaks url is {url}, not the official release {official}. "
                              f"Fix: relock mise.lock so the linux-arm64 gitleaks entry downloads {official}",
                              result.stderr)

    def test_ci_range_scan_refuses_a_locked_version_that_is_not_plain_x_y_z_even_when_the_url_follows_it(self):
        # The version and the url both come from mise.lock, so a crafted version could build an
        # "official" url that resolves to another repository's release; the version must be x.y.z.
        archive = self.gitleaks_archive()
        lock, _, entry = self.ci_lock(hashlib.sha256(archive).hexdigest())
        locked = self.locked_gitleaks_version(lock)
        # The second ends in a plain x.y.z, so only the regex's ^ anchor refuses it.
        for version in ("1/../../../../../../attacker/tools/releases/download/v1",
                        f"1/../../../../../../attacker/tools/releases/download/v{locked}",
                        f"{locked}-rc1", f"{locked}/x"):
            with self.subTest(version=version):
                crafted = lock.replace(f'[[tools.gitleaks]]\nversion = "{locked}"',
                                       f'[[tools.gitleaks]]\nversion = "{version}"', 1)
                crafted = crafted.replace(entry, entry.replace(self.official_url(locked), self.official_url(version)), 1)
                self.assertIn(self.official_url(version), crafted)
                result, calls = self.ci_download(crafted, archive)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(calls, "")
                self.assertIn(f"✗ mise.lock pins gitleaks {version}, which is not a plain x.y.z release version. "
                              "Fix: pin gitleaks to a plain x.y.z release in .mise.toml and relock mise.lock",
                              result.stderr)

    def test_ci_range_scan_prints_the_lock_values_it_refuses_escaped(self):
        # mise.lock comes from the pull request, so a version, url or entry the scan refuses may hold an
        # escape sequence and a carriage return. Each refusal prints it escaped (printf %q), so it cannot
        # erase or rewrite the line that refuses it, and nothing is downloaded.
        archive = self.gitleaks_archive()
        archive_sum = hashlib.sha256(archive).hexdigest()
        lock, _, entry = self.ci_lock(archive_sum)
        locked = self.locked_gitleaks_version(lock)
        official = self.official_url(locked)
        pinned = f'[[tools.gitleaks]]\nversion = "{locked}"'
        control = "\x1b[2K\r"
        version, url = f"{locked}{control}", f"{official}{control}"
        cases = {
            "version": (lock.replace(pinned, f'[[tools.gitleaks]]\nversion = "{version}"', 1),
                        f"✗ mise.lock pins gitleaks {_q(version)}, which is not a plain x.y.z release version. "
                        "Fix: pin gitleaks to a plain x.y.z release in .mise.toml and relock mise.lock"),
            "url": (lock.replace(entry, entry.replace(official, url), 1),
                    f"✗ mise.lock's linux-arm64 gitleaks url is {_q(url)}, not the official release {official}. "
                    f"Fix: relock mise.lock so the linux-arm64 gitleaks entry downloads {official}"),
            "download entry": (lock.replace(entry, f'checksum = "md5:{archive_sum}"\nurl = "{url}"', 1),
                               "✗ pinned tools: mise.lock must hold exactly one https url and one sha256 checksum "
                               f"for gitleaks on linux-arm64 (found: {_q(f'{url} md5:{archive_sum}')}). "
                               "Fix: relock the .mise.toml pins for every lockfile_platforms entry and commit mise.lock"),
            "second version entry": (lock.replace(pinned, f'{pinned}\n\n[[tools.gitleaks]]\nversion = "{version}"', 1),
                                     "✗ pinned tools: mise.lock must hold exactly one entry for gitleaks "
                                     f"(found: {_q(f'{locked}{chr(10)}{version}')}). "
                                     'Fix: give mise.lock exactly one [[tools.gitleaks]] entry with a plain '
                                     'version = "x.y.z" line (relock it from .mise.toml)'),
        }
        for case, (crafted, refusal) in cases.items():
            with self.subTest(case=case):
                self.assertNotEqual(crafted, lock)
                self.assertIn(control, crafted)
                result, calls = self.ci_download(crafted, archive)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(calls, "")
                self.assertIn(f"{refusal}\n", result.stderr)
                self.assertNotIn("\x1b", result.stderr)

    def test_ci_range_scan_refuses_an_unreadable_gitleaks_version_with_a_ci_fix(self):
        # A trailing comment hides the version line from gate-lib's reader. CI runs no setup, so the
        # fix relocks mise.lock instead of naming repository setup.
        archive = self.gitleaks_archive()
        lock, _, _ = self.ci_lock(hashlib.sha256(archive).hexdigest())
        locked = self.locked_gitleaks_version(lock)
        hidden = lock.replace(f'[[tools.gitleaks]]\nversion = "{locked}"',
                              f'[[tools.gitleaks]]\nversion = "{locked}" # pinned', 1)
        self.assertNotEqual(hidden, lock)
        result, calls = self.ci_download(hidden, archive)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(calls, "")
        self.assertIn("✗ pinned tools: mise.lock must hold exactly one entry for gitleaks (found: none). "
                      'Fix: give mise.lock exactly one [[tools.gitleaks]] entry with a plain version = "x.y.z" line '
                      "(relock it from .mise.toml)\n", result.stderr)
        self.assertNotIn("repository setup", result.stderr)

    @unittest.skipUnless(CI_RUNNER_HASHER, "needs the CI runner's /usr/bin/sha256sum, which a macOS host does not have")
    def test_ci_range_scan_refuses_a_gitleaks_that_is_not_the_pinned_release_before_installing_it(self):
        # The archive matches the lock's checksum, but the gitleaks inside is not the pinned binary.
        archive = self.gitleaks_archive()
        result, calls = self.ci_download(self.ci_lock(hashlib.sha256(archive).hexdigest())[0], archive)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(": OK", result.stdout)
        self.assertRegex(result.stderr, r"✗ gitleaks checksum mismatch for \S+/ci-gitleaks\.\w+/gitleaks ")
        # CI's fix is the pin, never repository setup.
        self.assertIn("(extracted from the archive mise.lock pins). Fix: pin the GATE_GITLEAKS_VERSION release ", result.stderr)
        self.assertNotIn("setup-agent-environment", result.stderr)
        self.assertNotIn("sudo must not run", result.stderr)

    def test_ci_range_scan_refuses_a_repository_policy_then_scans_under_the_gate_policy(self):
        # gate/ci-secrets-scan.sh installs gitleaks with sudo, so its scan is pinned by contract here
        # and the two helpers it calls are exercised by tests/test-repo-setup.py.
        lines = (SCRIPT.parent / "ci-secrets-scan.sh").read_text().splitlines()
        refuse = lines.index("gate_gitleaks_refuse_repo_policy HEAD")
        scans = [number for number, line in enumerate(lines)
                 if "gitleaks " in line and not line.lstrip().startswith(("#", "sudo ", "echo ", "printf "))
                 and "gate_gitleaks_refuse_repo_policy" not in line and "gate_locked_download" not in line
                 and "gate__locked_version" not in line]
        self.assertEqual(len(scans), 1, scans)
        self.assertGreater(scans[0], refuse)
        self.assertTrue(lines[scans[0]].startswith("gate_gitleaks_run /usr/local/bin/gitleaks git "))
        self.assertIn('source "$ROOT/gate/gate-lib.sh"', lines[:refuse])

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

    def pinned_fixture(self, uv_version="0.12.22"):
        """This checkout's pins, a recorded uv install directory and a mise that writes its state if run."""
        for pin in (".mise.toml", "mise.lock"):
            (self.root / pin).write_bytes((SCRIPT.parent.parent / pin).read_bytes())
        installed = self.root / "installs/uv/.mise-bins"
        installed.mkdir(parents=True)
        for name in ("uv", "uvx"):
            (installed / name).write_text(f'#!/bin/sh\necho "uv {uv_version} (fixture)"\n')
            (installed / name).chmod(0o755)
        digest = hashlib.sha256((self.root / ".mise.toml").read_bytes() + (self.root / "mise.lock").read_bytes()).hexdigest()
        record = self.root / ".git/pinned-tools" / digest
        record.parent.mkdir()
        record.write_text(f"{installed}\n")
        tools = self.root / "tools"
        tools.mkdir()
        (tools / "mise").write_text(f'#!/bin/sh\ntouch "{self.root / "mise-ran"}"\nexit 99\n')
        (tools / "mise").chmod(0o755)
        return installed, record, str(tools) + os.pathsep + os.defpath

    def test_pinned_tools_come_from_setup_record_through_the_gate_library(self):
        installed, _, path = self.pinned_fixture()
        with patch.dict(os.environ, {"PATH": path}):
            SCAN.use_pinned_tools(self.root, "uv")
            self.assertTrue(os.environ["PATH"].startswith(f"{installed}{os.pathsep}"))
            self.assertEqual(SCAN.binary("uvx"), str(installed / "uvx"))
        self.assertFalse((self.root / "mise-ran").exists())

    def test_pinned_tools_refuse_a_missing_record_or_wrong_version_without_mise(self):
        _, record, path = self.pinned_fixture(uv_version="0.12.21")
        with patch.dict(os.environ, {"PATH": path}):
            with self.assertRaisesRegex(ValueError, "Pinned uv unavailable"):
                SCAN.use_pinned_tools(self.root, "uv")
            record.unlink()
            with self.assertRaisesRegex(ValueError, "Pinned uv unavailable"):
                SCAN.use_pinned_tools(self.root, "uv")
            self.assertEqual(os.environ["PATH"], path)
        self.assertFalse((self.root / "mise-ran").exists())

    def test_a_tool_missing_from_path_is_refused_without_asking_mise(self):
        with patch.object(SCAN.shutil, "which", return_value=None), \
                patch.object(SCAN.subprocess, "check_output") as query:
            with self.assertRaisesRegex(ValueError, "Missing uvx; call use_pinned_tools"):
                SCAN.binary("uvx")
            query.assert_not_called()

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
