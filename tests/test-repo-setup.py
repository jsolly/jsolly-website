#!/usr/bin/env python3
"""Exercise this repository's setup (gate/setup-agent-environment.sh) and hooks with real Git and an isolated home."""
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tomllib
import pytest

SOURCE = Path(__file__).resolve().parent.parent


def tool_chain(name):
    """Every executable `name` on PATH, in PATH order, one per distinct file.

    A wrapper first on PATH, such as a hosted session's rm guard, runs the next
    match, so a fixture PATH keeps the whole chain to stay runnable."""
    chain, seen = [], set()
    for entry in os.environ.get('PATH', '').split(os.pathsep):
        candidate = Path(entry) / name
        if entry and candidate.is_file() and os.access(candidate, os.X_OK) and candidate.resolve() not in seen:
            seen.add(candidate.resolve())
            chain.append(candidate)
    if not chain:
        raise AssertionError(f'{name} is not on PATH')
    return chain


class TestCommittingTree:
    """Git runs .git-hooks from the working tree; each checkout's hooks gate that checkout."""

    @pytest.fixture(autouse=True)
    def setup(self, tmp_path):
        self.scratch = tmp_path.resolve()
        self.root = self.scratch / 'repo'
        self.root.mkdir()
        config = self.scratch / 'fixture.gitconfig'
        config.write_text('[maintenance]\n    auto = false\n')
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(('GATE_PINNED_', 'GIT_', 'PYTHON'))}
        self.env.update(HOME=str(self.scratch), GIT_CONFIG_GLOBAL=str(config), GIT_CONFIG_NOSYSTEM='1',
                        GIT_AUTHOR_NAME='fixture', GIT_AUTHOR_EMAIL='fixture@example.invalid',
                        GIT_COMMITTER_NAME='fixture', GIT_COMMITTER_EMAIL='fixture@example.invalid')
        self.git('init', '-q', '-b', 'main')
        for name in ('gate/gate-lib.sh', 'gate/repo-python.sh'):
            (self.root / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(SOURCE / name, self.root / name)
        (self.root / 'gate/security-scan.py').write_text(
            'import sys\nprint("fixture-security-phase=" + sys.argv[1] + " root=" + sys.argv[3])\n')
        floor = (SOURCE / '.git-hooks/pre-commit').read_text().splitlines()[1]
        (self.root / '.git-hooks').mkdir()
        # Each hook reports the tree it gates and its arguments. pre-commit then scans what is staged with
        # a fixture gitleaks; pre-push reports the refs Git gave it on stdin.
        bodies = {
            'pre-commit': 'gate_gitleaks_bin() { printf \'%s\\n\' "$ROOT/tools/fixture-gitleaks"; }\n'
                          'gate_secrets_scan_staged\n',
            'pre-push': 'while read -r line; do printf \'ref=%s\\n\' "$line"; done\n',
        }
        for hook, body in bodies.items():
            path = self.root / '.git-hooks' / hook
            path.write_text('#!/usr/bin/env bash\n' + floor + '\n'
                            'set -euo pipefail\n'
                            'here="${BASH_SOURCE[0]}"\n'
                            'source "${here%/*}/../gate/gate-lib.sh"\n'
                            'gate_enter_committing_tree "${BASH_SOURCE[0]}" "$@"\n'
                            'printf \'root=%s\\n\' "$ROOT"\n'
                            'printf \'args=%s\\n\' "$*"\n' + body)
            path.chmod(0o755)
        tools = self.root / 'tools'
        tools.mkdir()
        scanner = tools / 'fixture-gitleaks'
        # Records the --config file each staged scan was handed, then finds the fixture secret.
        self.staged_policy = self.scratch / 'staged-policy'
        self.env['FIXTURE_STAGED_POLICY'] = str(self.staged_policy)
        scanner.write_text('''#!/usr/bin/env bash
prev=
for arg; do [ "$prev" != --config ] || cat "$arg" > "$FIXTURE_STAGED_POLICY"; prev=$arg; done
if git diff --cached --text | grep -q REPO_FIXTURE_SECRET; then
  echo fixture-secret-found >&2
  exit 1
fi
''')
        scanner.chmod(0o755)
        (self.root / 'content.txt').write_text('safe baseline\n')
        self.git('add', '-A')
        self.git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'fixture baseline')
        self.git('config', '--local', 'core.hooksPath', '.git-hooks')

    def gate_policy(self):
        """The candidate's GATE_GITLEAKS_POLICY, as gate_gitleaks_run writes it."""
        return subprocess.check_output(
            ['bash', '-c', 'source "$1" >/dev/null && printf "%s\\n" "$GATE_GITLEAKS_POLICY"', '_',
             str(SOURCE / 'gate/gate-lib.sh')], cwd=self.root, env=self.env, text=True)

    def git(self, *args, root=None, check=True):
        return subprocess.run(['git', '-C', str(root or self.root), *args], env=self.env,
                              text=True, capture_output=True, check=check)

    def change(self, root):
        (root / 'content.txt').write_text(f'changed in {root.name}\n')
        return self.git('commit', '-qam', 'change', root=root)

    def test_each_checkout_commits_through_its_own_hook(self):
        result = self.change(self.root)
        assert f'root={self.root}' in result.stdout + result.stderr
        linked = self.scratch / 'linked'
        self.git('worktree', 'add', '-qb', 'linked', str(linked))
        result = self.change(linked)
        assert f'root={linked}' in result.stdout + result.stderr

    def test_the_primary_absolute_hooks_path_hands_over_to_the_linked_worktree_hook(self):
        # Claude desktop writes the primary's hooksPath, made absolute, into each linked worktree.
        linked = self.scratch / 'linked-absolute'
        self.git('worktree', 'add', '-qb', 'linked-absolute', str(linked))
        (linked / '.git-hooks/pre-push').write_text((linked / '.git-hooks/pre-push').read_text() + 'echo linked-own-hook\n')
        refs = 'refs/heads/x ' + 'a' * 40 + ' refs/heads/x ' + '0' * 40 + '\n'
        result = subprocess.run([str(self.root / '.git-hooks/pre-push'), 'origin', 'url'], cwd=linked, env=self.env,
                                text=True, capture_output=True, input=refs)
        assert result.returncode == 0, result.stderr
        assert result.stdout == f'root={linked}\nargs=origin url\nref={refs.strip()}\nlinked-own-hook\n'

    def test_a_tree_without_the_hook_fails_loudly(self):
        other = self.scratch / 'other'
        other.mkdir()
        self.git('init', '-q', root=other)
        result = subprocess.run([str(self.root / '.git-hooks/pre-commit')], cwd=other, env=self.env,
                                text=True, capture_output=True)
        assert result.returncode == 1
        assert result.stderr == f'✗ {other} has no executable .git-hooks/pre-commit to gate its own tree\n'

    def test_cursor_runs_the_checkouts_own_scanner(self):
        registration = json.loads((SOURCE / '.cursor/hooks.json').read_text())
        hook, = registration['hooks']['beforeShellExecution']
        assert hook['failClosed'] is True
        command = shlex.split(hook['command'])
        linked = self.scratch / 'linked worktree'
        self.git('worktree', 'add', '-qb', 'linked', str(linked))
        other = self.scratch / 'other.git'
        self.git('init', '-q', '--bare', str(other))
        # A GIT_DIR in Cursor's environment does not move the scan to another repository.
        result = subprocess.run(command, cwd=linked, env={**self.env, 'GIT_DIR': str(other)},
                                input='{"command":"git status"}', text=True, capture_output=True)
        assert result.returncode == 0, result.stderr
        assert result.stdout == f'fixture-security-phase=cursor root={linked}\n'

    def test_actual_commits_scan_both_temporary_index_forms(self, subtests):
        for options in [('-a',), ('--', 'content.txt')]:
            with subtests.test(options=options):
                (self.root / 'content.txt').write_text('REPO_FIXTURE_SECRET\n')
                result = self.git('commit', '-m', 'must refuse', *options, check=False)
                assert result.returncode != 0, result.stdout + result.stderr
                assert 'fixture-secret-found' in result.stderr
                (self.root / 'content.txt').write_text('safe updated ' + str(options) + '\n')
                result = self.git('commit', '-m', 'safe commit', *options, check=False)
                assert result.returncode == 0, result.stdout + result.stderr

    def test_commits_refuse_a_staged_or_stray_gitleaks_policy(self, subtests):
        (self.root / 'content.txt').write_text('safe updated\n')
        self.git('add', 'content.txt')
        for name in ('.gitleaks.toml', '.gitleaksignore'):
            with subtests.test(staged=name):
                (self.root / name).write_text('[allowlist]\npaths = [".*"]\n')
                self.git('add', name)
                (self.root / name).unlink()
                result = self.git('commit', '-m', 'must refuse', check=False)
                assert result.returncode != 0
                assert 'index:' + name in result.stderr
                assert 'refuses a repository .gitleaks.toml or .gitleaksignore' in result.stderr
                self.git('rm', '-q', '--cached', name)
        # Untracked, a file (or a symlink, dangling or not) is still what gitleaks would read.
        for name in ('.gitleaks.toml', '.gitleaksignore'):
            for form in ('file', 'dangling symlink'):
                with subtests.test(stray=name, form=form):
                    path = self.root / name
                    if form == 'file':
                        path.write_text('')
                    else:
                        path.symlink_to(self.scratch / 'missing-policy')
                    result = self.git('commit', '-m', 'must refuse', check=False)
                    assert result.returncode != 0
                    assert str(path) in result.stderr
                    path.unlink()
        # Gitleaks reads neither file below the root it scans, so a nested one is ordinary content.
        (self.root / 'sub').mkdir()
        (self.root / 'sub/.gitleaks.toml').write_text('')
        self.git('add', 'sub/.gitleaks.toml')
        self.staged_policy.unlink(missing_ok=True)
        result = self.git('commit', '-m', 'safe commit', check=False)
        assert result.returncode == 0, result.stdout + result.stderr
        assert self.staged_policy.read_text() == self.gate_policy()


class TestPublicMiseBootstrap:
    @pytest.fixture(autouse=True)
    def setup(self, tmp_path):
        self.root = tmp_path.resolve()
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        (self.root / 'gate').mkdir()
        shutil.copy2(SOURCE / 'gate/repo-python.sh', self.root / 'gate/repo-python.sh')
        self.path = [self.bin]
        for name in ('bash', 'chmod', 'cp', 'dirname', 'install', 'mktemp', 'rm'):
            for depth, target in enumerate(tool_chain(name)):
                if depth == len(self.path):
                    self.path.append(self.root / f'bin-next-{depth}')
                    self.path[depth].mkdir()
                (self.path[depth] / name).symlink_to(target)
        (self.bin / 'python3').symlink_to(sys.executable)
        self.executions = self.root / 'executed'
        self.downloads = self.root / 'downloads'
        self.payload = self.root / 'downloaded-payload'
        self.payload.write_text('#!/usr/bin/env bash\nprintf "verified-run\\n" >> "$BOOTSTRAP_EXECUTIONS"\nprintf "mise fixture\\n"\n')
        self.script(self.bin / 'uname', '#!/usr/bin/env bash\nif [[ "$1" == -s ]]; then echo "${FIXTURE_SYSTEM:-Linux}"; else echo "${FIXTURE_ARCH:-x86_64}"; fi\n')
        self.script(self.bin / 'curl', '''#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$BOOTSTRAP_DOWNLOADS"
[[ "${FIXTURE_DOWNLOAD_FAIL:-0}" == 0 ]] || exit "$FIXTURE_DOWNLOAD_FAIL"
while [[ "$1" != -o ]]; do shift; done
cp "$BOOTSTRAP_PAYLOAD" "$2"
''')
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(('GATE_PINNED_', 'GIT_', 'PYTHON'))}
        self.env.update(HOME=str(self.root), PATH=os.pathsep.join(map(str, self.path)),
                        BOOTSTRAP_EXECUTIONS=str(self.executions), BOOTSTRAP_DOWNLOADS=str(self.downloads),
                        BOOTSTRAP_PAYLOAD=str(self.payload))

    @staticmethod
    def script(path, text):
        path.write_text(text)
        path.chmod(0o755)

    def provision(self, *, checksum=None, extra=None, destination=None):
        import hashlib
        text = (SOURCE / 'gate/setup-agent-environment.sh').read_text()
        start = text.index('install_public_mise() (')
        body = text[start:text.index('\n)\n', start) + 3]
        assert body.count("destination='/usr/local/bin/mise'") == 1
        body = body.replace("destination='/usr/local/bin/mise'",
                            "destination='" + str(destination or self.bin / 'mise') + "'")
        digest = checksum or hashlib.sha256(self.payload.read_bytes()).hexdigest()
        for pinned in ('e79ae57945034903aee8aa2ea66b4c7ca9cd4f4edd5a8a78a589cbae6d0f428a',
                       'f344c6961190ed2f68e595ed7cb4f03c36c17812bd608886bec799a3082180ff'):
            assert body.count(pinned) == 1
            body = body.replace(pinned, digest)
        command = 'set -euo pipefail\nroot="$1"\n' + body + '\ninstall_public_mise\n'
        return subprocess.run([str(self.bin / 'bash'), '-c', command, 'fixture', str(self.root)],
                              cwd=self.root, env={**self.env, **(extra or {})},
                              text=True, capture_output=True)

    def test_verified_download_installs_once_without_global_config(self):
        result = self.provision()
        assert result.returncode == 0, result.stderr
        assert (self.bin / 'mise').read_bytes() == self.payload.read_bytes()
        assert stat.S_IMODE((self.bin / 'mise').stat().st_mode) == 0o755
        assert (self.executions.exists())
        result = self.provision()
        assert result.returncode == 0, result.stderr
        assert len(self.downloads.read_text().splitlines()) == 1
        assert not ((self.root / '.config/mise/config.toml').exists())

    def test_bad_checksum_never_executes_or_installs_download(self):
        result = self.provision(checksum='0' * 64)
        assert result.returncode != 0
        assert 'checksum' in result.stderr
        assert not (self.executions.exists())
        assert not ((self.bin / 'mise').exists())

    def test_failed_download_does_not_install(self):
        result = self.provision(extra={'FIXTURE_DOWNLOAD_FAIL': '1'})
        assert result.returncode != 0
        assert not (self.executions.exists())
        assert not ((self.bin / 'mise').exists())

    def test_download_timeout_is_bounded_and_never_installs(self):
        result = self.provision(extra={'FIXTURE_DOWNLOAD_FAIL': '28'})
        assert result.returncode == 28, result.stderr
        args = self.downloads.read_text().split()
        for flag in ('--connect-timeout', '--max-time', '--retry-max-time'):
            assert flag in args
            assert float(args[args.index(flag) + 1]) > 0
        assert not self.executions.exists()
        assert not (self.bin / 'mise').exists()

    def test_unrunnable_verified_binary_is_not_installed(self):
        self.payload.write_text('#!/usr/bin/env bash\nexit 19\n')
        result = self.provision()
        assert result.returncode != 0
        assert not ((self.bin / 'mise').exists())

    def test_arm64_uses_its_pinned_release_asset(self):
        result = self.provision(extra={'FIXTURE_ARCH': 'aarch64'})
        assert result.returncode == 0, result.stderr
        assert 'mise-v2026.9.12-linux-arm64' in self.downloads.read_text()

    def test_unsupported_host_refuses_without_downloading(self):
        result = self.provision(extra={'FIXTURE_SYSTEM': 'Darwin'})
        assert result.returncode != 0
        assert result.stderr.splitlines() == [
            '✗ setup pins no mise release for Darwin x86_64. Fix: install mise on this host (see docs/development.md), '
            'then rerun bash gate/setup-agent-environment.sh'], result.stderr
        assert not (self.downloads.exists())
        assert not ((self.bin / 'mise').exists())

    def test_existing_nonexecutable_destination_is_preserved(self):
        destination = self.bin / 'mise'
        destination.write_text('existing useful content\n')
        destination.chmod(0o600)
        result = self.provision()
        assert result.returncode != 0
        assert result.stderr.splitlines() == [
            f'✗ {destination} already exists, but no mise is on PATH. Fix: inspect it, then remove it or put its '
            'directory on PATH, and rerun bash gate/setup-agent-environment.sh'], result.stderr
        assert destination.read_text() == 'existing useful content\n'
        assert not (self.downloads.exists())

    def test_install_outside_path_refuses_naming_its_directory(self):
        # The verified download installs, but its directory is not on PATH, so no later step would find it.
        elsewhere = self.root / 'not-on-path'
        elsewhere.mkdir()
        result = self.provision(destination=elsewhere / 'mise')
        assert result.returncode != 0
        assert result.stderr.splitlines() == [
            f'✗ mise was installed in {elsewhere}, which is not on PATH. Fix: put {elsewhere} on PATH, then rerun '
            'bash gate/setup-agent-environment.sh'], result.stderr
        assert (elsewhere / 'mise').read_bytes() == self.payload.read_bytes()
        assert len(self.downloads.read_text().splitlines()) == 1


def _bash() -> str:
    """A Bash >= 5 by absolute path, never chosen by the PATH under test."""
    found = subprocess.run(['bash', '-c', '(( BASH_VERSINFO[0] >= 5 )) && printf "%s" "$BASH"'],
                           text=True, capture_output=True)
    assert found.returncode == 0 and os.path.isabs(found.stdout), 'Bash >= 5 is required'
    return found.stdout


class TestPinnedToolsSetup:
    """Setup runs mise only to install, records each tool's install directory and prints one PATH line."""

    @staticmethod
    def fixture(tmp, platforms):
        """A checkout pinning only uv, with mise.lock builds for `platforms`, a mise that answers only
        setup's install-time calls and a hook bootstrap (repo-python.sh) that logs each run."""
        root = tmp / 'repo'
        (root / 'gate').mkdir(parents=True)
        for rel in ('gate/setup-agent-environment.sh', 'gate/gate-lib.sh'):
            shutil.copy2(SOURCE / rel, root / rel)
        version = '0.12.22'
        toml = f'[tools]\nuv = "{version}"\n'
        lock = (f'[[tools.uv]]\nversion = "{version}"\nbackend = "aqua:astral-sh/uv"\n' +
                ''.join(f'\n[tools.uv."platforms.{platform}"]\nurl = "https://example.invalid/uv"\n'
                        for platform in platforms))
        (root / '.mise.toml').write_text(toml)
        (root / 'mise.lock').write_text(lock)
        repo_python_log = tmp / 'repo-python.log'
        (root / 'gate' / 'repo-python.sh').write_text(f'#!/usr/bin/env bash\necho "$*" >> "{repo_python_log}"\n')
        # mise's data directory, whose name holds a space, so every refusal that names an install path is
        # checked escaped. The pinned uv's install directory, as mise bin-paths reports it, lies under it.
        data = tmp / 'mise data'
        installed = data / 'installs' / 'uv' / version / '.mise-bins'
        installed.mkdir(parents=True)
        (installed / 'uv').write_text(f'#!/usr/bin/env bash\necho "uv {version} (fixture 2026-01-01)"\n')
        (installed / 'uv').chmod(0o755)
        # mise answers only setup's install-time calls; anything else (exec, where, shims) is refused.
        tools = tmp / 'bin'
        tools.mkdir()
        (tools / 'mise').write_text('#!' + sys.executable + '\n' +
                                    'import json,os,sys\n'
                                    'args=sys.argv[1:]\n'
                                    'with open(os.environ["FIXTURE_MISE_LOG"],"a") as log: log.write(json.dumps(args)+"\\n")\n'
                                    'if args[:1]==["bin-paths"]: print(os.environ["FIXTURE_UV_DIR"])\n'
                                    'elif args[:1] not in (["trust"],["install"],["--version"]): sys.exit(99)\n')
        (tools / 'mise').chmod(0o755)
        # No inherited XDG_* either: setup finds mise's data directory through XDG_DATA_HOME.
        env = {k: v for k, v in os.environ.items() if not k.startswith(('GATE_PINNED_', 'GIT_', 'MISE_', 'PYTHON', 'XDG_'))}
        env_file = tmp / 'session-env.sh'
        env.update(HOME=str(tmp), PATH=str(tools) + os.pathsep + '/usr/bin:/bin', GIT_CONFIG_GLOBAL='/dev/null',
                   GIT_CONFIG_NOSYSTEM='1', CLAUDE_ENV_FILE=str(env_file),
                   FIXTURE_MISE_LOG=str(tmp / 'mise.jsonl'), FIXTURE_UV_DIR=str(installed))
        subprocess.run(['git', 'init', '-q', str(root)], env=env, check=True)
        return dict(root=root, env=env, env_file=env_file, data=data, installed=installed, toml=toml, lock=lock,
                    repo_python_log=repo_python_log, mise_log=tmp / 'mise.jsonl',
                    command=[_bash(), str(root / 'gate' / 'setup-agent-environment.sh')])

    def test_setup_records_pinned_tools_and_prints_one_path_line(self, tmp_path):
        import hashlib
        f = self.fixture(tmp_path.resolve(), ('linux-x64', 'linux-arm64', 'macos-arm64'))
        root, installed = f['root'], f['installed']
        for _ in range(2):
            result = subprocess.run(f['command'], env=f['env'], text=True, capture_output=True)
            assert result.returncode == 0, result.stderr
            assert f'export PATH="{installed}:$PATH"' in result.stdout.splitlines()
        digest = hashlib.sha256(f['toml'].encode() + f['lock'].encode()).hexdigest()
        record = root / '.git' / 'pinned-tools' / digest
        assert record.read_text() == f'{installed}\n'
        assert stat.S_IMODE(record.stat().st_mode) == 0o600
        # One guarded line however often setup runs.
        assert f['env_file'].read_text() == (f'case ":$PATH:" in *":{installed}:"*) ;; '
                                             f'*) export PATH="{installed}:$PATH" ;; esac\n')
        calls = [json.loads(line) for line in f['mise_log'].read_text().splitlines()]
        assert [call for call in calls if call != ['--version']] == [
            ['trust', str(root / '.mise.toml')], ['install', '--locked'], ['bin-paths', 'uv']] * 2
        # Git runs each checkout's own .git-hooks, straight from its working tree.
        hooks = subprocess.run(['git', '-C', str(root), 'config', '--local', '--get', 'core.hooksPath'],
                               env=f['env'], text=True, capture_output=True, check=True)
        assert hooks.stdout == '.git-hooks\n'

    def test_setup_points_worktree_scoped_hooks_paths_at_their_own_hooks(self, tmp_path):
        tmp = tmp_path.resolve()
        f = self.fixture(tmp, ('linux-x64', 'linux-arm64', 'macos-arm64'))
        root, env = f['root'], f['env']

        def git(*args, cwd=root):
            return subprocess.run(['git', '-C', str(cwd), '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
                                   *args], env=env, text=True, capture_output=True, check=True).stdout
        git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'base')
        git('config', 'extensions.worktreeConfig', 'true')
        linked, gone = tmp / 'linked', tmp / 'gone'
        git('worktree', 'add', '-q', '--detach', str(linked))
        git('worktree', 'add', '-q', '--detach', str(gone))
        # Claude desktop writes the primary's value, made absolute, into a linked worktree's config.worktree.
        git('config', '--worktree', 'core.hooksPath', str(root / '.git-hooks'), cwd=linked)
        shutil.rmtree(gone)
        result = subprocess.run(f['command'], env=env, text=True, capture_output=True)
        assert result.returncode == 0, result.stderr
        assert git('config', '--show-scope', '--get', 'core.hooksPath', cwd=linked) == 'worktree\t.git-hooks\n'
        assert git('config', '--show-scope', '--get', 'core.hooksPath') == 'local\t.git-hooks\n'

    def test_setup_refuses_to_record_no_pinned_tools(self, tmp_path):
        # No tool in mise.lock has a build for this platform: nothing would go first on PATH.
        f = self.fixture(tmp_path.resolve(), ())
        result = subprocess.run(f['command'], env=f['env'], text=True, capture_output=True)
        assert result.returncode != 0
        platform = {('Linux', 'x86_64'): 'linux-x64', ('Linux', 'aarch64'): 'linux-arm64',
                    ('Linux', 'arm64'): 'linux-arm64', ('Darwin', 'arm64'): 'macos-arm64'}[
            (os.uname().sysname, os.uname().machine)]
        # The whole refusal, its Fix: to the end, is the last line.
        assert result.stderr.splitlines()[-1] == (
            f'✗ no pinned tool in mise.lock has a {platform} build, so there is nothing to record. '
            f"Fix: add {platform} to lockfile_platforms in .mise.toml, run 'mise lock', then rerun setup"), result.stderr
        assert not (f['root'] / '.git' / 'pinned-tools').exists()
        assert not f['env_file'].exists()
        assert 'export PATH=' not in result.stdout

    def test_setup_prints_a_tool_without_this_platforms_build_escaped(self, tmp_path):
        # A tool .mise.toml names and mise.lock pins with no build for this platform is skipped with a
        # bullet. Its name and version come from those files, so a control character in either prints
        # escaped and cannot rewrite the line.
        f = self.fixture(tmp_path.resolve(), ('linux-x64', 'linux-arm64', 'macos-arm64'))
        name, version = 'x\x1b[2K\rok', '1\x1b[2K\r2'
        (f['root'] / '.mise.toml').write_text(f['toml'] + f'"{name}" = "1"\n')
        (f['root'] / 'mise.lock').write_text(f['lock'] + f'\n[[tools."{name}"]]\nversion = "{version}"\n')
        # Bytes, decoded without newline translation, so a raw carriage return would stay visible.
        result = subprocess.run(f['command'], env=f['env'], capture_output=True)
        stdout = result.stdout.decode()
        assert result.returncode == 0, result.stderr.decode()
        platform = {('Linux', 'x86_64'): 'linux-x64', ('Linux', 'aarch64'): 'linux-arm64',
                    ('Linux', 'arm64'): 'linux-arm64', ('Darwin', 'arm64'): 'macos-arm64'}[
            (os.uname().sysname, os.uname().machine)]

        def q(text):
            """`text` as Bash's printf %q writes it."""
            return subprocess.run([_bash(), '-c', 'printf %q "$1"', '_', text], text=True,
                                  capture_output=True, check=True, env=f['env']).stdout

        assert f'• {q(name)} {q(version)}: mise.lock has no {platform} build; not installed on this host' in (
            stdout.split('\n')), stdout
        assert '\x1b' not in stdout and '\r' not in stdout, stdout
        assert f'export PATH="{f["installed"]}:$PATH"' in stdout.split('\n')

    def test_setup_refusals_print_a_locked_version_escaped(self, tmp_path):
        # TOML strings may hold C1 controls, so a version such as 0.12.22<U+009B>2K parses and could reach
        # setup's refusals once mise installed it. Each one names the tool and version escaped.
        version = '0.12.22\u009b2K'

        def q(text):
            """`text` as Bash's printf %q writes it."""
            return subprocess.run([_bash(), '-c', 'printf %q "$1"', '_', text], text=True,
                                  capture_output=True, check=True).stdout

        label = f'uv@{q(version)}'
        for name in ('elsewhere', 'listed', 'missing', 'empty'):
            f = self.fixture(tmp_path.resolve() / name, ('linux-x64', 'linux-arm64', 'macos-arm64'))
            (f['root'] / 'mise.lock').write_text(f['lock'].replace('version = "0.12.22"', f'version = "{version}"'),
                                                 encoding='utf-8')
            env = dict(f['env'], MISE_DATA_DIR=str(f['data']))
            root = f['data'] / 'installs' / 'uv' / version
            if name == 'elsewhere':
                # The uv mise lists reports 0.12.22 and lies outside the locked version's root.
                expected = [f'but mise.lock pins uv {q(version)}. (the {label} install). Fix: ',
                            f'where this {label} install belongs']
            elif name == 'listed':
                # mise lists an install directory under the locked version's root, which holds the C1 byte.
                (root / '.mise-bins').mkdir(parents=True)
                env['FIXTURE_UV_DIR'] = str(root / '.mise-bins')
                expected = [f'({label}, as mise bin-paths printed it). Fix: point MISE_DATA_DIR']
            elif name == 'missing':
                # A listed absolute directory that does not exist gets the reinstall fix.
                env['FIXTURE_UV_DIR'] = str(root / '.mise-bins')
                expected = [f'({label}, as mise bin-paths printed it). Fix: delete {q(str(root))}']
            else:
                # A listed directory that holds no uv.
                empty = f['data'] / 'empty'
                empty.mkdir()
                env['FIXTURE_UV_DIR'] = str(empty)
                expected = [f'✗ no executable uv in the {label} install directories: {q(str(empty))}. Fix: ']
            # Bytes, so the check sees exactly what reached the terminal.
            result = subprocess.run(f['command'], env=env, capture_output=True)
            stderr = result.stderr.decode()
            assert result.returncode != 0, (name, result.stdout.decode())
            for text in expected:
                assert text in stderr, (name, stderr)
            assert '\u009b' not in stderr, (name, stderr)
            assert not (f['root'] / '.git' / 'pinned-tools').exists(), name

    def test_each_setup_refusal_names_its_fix_for_a_reader_inside_setup(self, tmp_path):
        """Every refusal setup prints while it records the pinned tools ends with a Fix: that fits a
        reader already running setup, never the bare setup command the gate's own default names. Each
        case runs in a directory whose name holds a space, and the install tree under mise's data directory
        'mise data', so every path it prints must be escaped (delete %q and the outside-root '%q is not
        under' included)."""
        import hashlib
        tmp = tmp_path.resolve() / 'with space'
        setup_fix = 'then rerun bash gate/setup-agent-environment.sh'
        dir_fix = ('(uv@0.12.22, as mise bin-paths printed it). Fix: point MISE_DATA_DIR at a plain absolute '
                   'directory that is not a shims directory, ' + setup_fix)

        def q(path):
            """`path` as Bash's printf %q writes it."""
            return subprocess.run([_bash(), '-c', 'printf %q "$1"', '_', str(path)], text=True,
                                  capture_output=True, check=True).stdout

        def run(name, change):
            f = self.fixture(tmp / name, ('linux-x64', 'linux-arm64', 'macos-arm64'))
            env = dict(f['env'])
            expected = change(f, env)
            result = subprocess.run(f['command'], env=env, text=True, capture_output=True)
            assert result.returncode != 0, (name, result.stdout)
            assert not f['env_file'].exists(), name
            return result.stderr, expected

        def own_data(f, env):
            """Point mise's data directory at the fixture, whose installs then hold uv's version root."""
            env['MISE_DATA_DIR'] = str(f['data'])
            return f['installed'].parent

        def default_own(env):
            """uv's version root under mise's default data directory, which the fixture does not use."""
            return Path(env['HOME']) / '.local/share/mise/installs/uv/0.12.22'

        def unsupported(f, env):
            tools = Path(env['PATH'].split(os.pathsep)[0])
            (tools / 'uname').write_text('#!/usr/bin/env bash\necho Plan9\n')
            (tools / 'uname').chmod(0o755)
            # The platform comes from a fixed case in setup, so relocking alone cannot add one.
            return ("✗ mise.lock has no platform for Plan9 Plan9. Fix: run setup on linux-x64, linux-arm64 or "
                    "macos-arm64; to support Plan9 Plan9, add it to this case in gate/setup-agent-environment.sh, "
                    "to lockfile_platforms in .mise.toml (then mise lock) and to gate__verify_gitleaks_bin's "
                    "GATE_GITLEAKS_BIN_SHA256_* hashes")

        def no_tools(f, env):
            (f['root'] / '.mise.toml').write_text('[tools]\n')
            return ('✗ .mise.toml names no tools. Fix: list each pinned tool as name = "version" under a [tools] '
                    f'header in .mise.toml (git -C {q(f["root"])} diff -- .mise.toml shows local edits)')

        def no_executable(f, env):
            empty = f['installed'].parent / 'empty'
            empty.mkdir()
            env['FIXTURE_UV_DIR'] = str(empty)
            return (f'✗ no executable uv in the uv@0.12.22 install directories: {q(empty)}. '
                    f'Fix: delete {q(own_data(f, env))}, {setup_fix}, which reinstalls it')

        def missing(f, env):
            # A listed directory that is gone is a broken install: reinstalling repairs it.
            gone = f['installed'].parent / 'gone'
            env['FIXTURE_UV_DIR'] = str(gone)
            return (f'✗ pinned tools: install directory {q(gone)} is not an existing absolute directory. '
                    f'(uv@0.12.22, as mise bin-paths printed it). Fix: delete {q(own_data(f, env))}, {setup_fix}, '
                    'which reinstalls it')

        def relative_mise_data_dir(f, env, existing):
            # mise prints bin paths under a relative MISE_DATA_DIR relative too. A reinstall would recreate
            # the directory just as relative, so the Fix is the data directory, never a delete that loops.
            env['MISE_DATA_DIR'] = 'data'
            relative = 'data/installs/uv/0.12.22/.mise-bins'
            if existing:
                (f['root'] / relative).mkdir(parents=True)
                shutil.copy2(f['installed'] / 'uv', f['root'] / relative / 'uv')
            env['FIXTURE_UV_DIR'] = relative
            return f'✗ pinned tools: install directory {relative} is not an existing absolute directory. {dir_fix}'

        def relative_mise_data_dir_missing(f, env):
            return relative_mise_data_dir(f, env, existing=False)

        def relative_mise_data_dir_existing(f, env):
            return relative_mise_data_dir(f, env, existing=True)

        def unrecordable(f, env):
            colon = f['installed'].parent / 'bin:x'
            colon.mkdir()
            env['FIXTURE_UV_DIR'] = str(colon)
            own_data(f, env)
            return f'✗ pinned tools: install directory {q(colon)} holds a character PATH or the export line cannot carry. {dir_fix}'

        def control(f, env):
            named = f['installed'].parent / 'bin\x1b[2K\r'
            named.mkdir()
            env['FIXTURE_UV_DIR'] = str(named)
            own_data(f, env)
            return f'✗ pinned tools: install directory {q(named)} holds a character PATH or the export line cannot carry. {dir_fix}'

        def shims(f, env):
            directory = f['installed'].parent / 'mise' / 'shims'
            directory.mkdir(parents=True)
            env['FIXTURE_UV_DIR'] = str(directory)
            own_data(f, env)
            return (f'✗ pinned tools: install directory {q(directory)} is a shims directory, whose tools run the '
                    f'version manager. {dir_fix}')

        def stale(f, installed=None):
            (f['installed'] / 'uv').write_text('#!/usr/bin/env bash\necho "uv 0.12.21 (fixture 2026-01-01)"\n')
            uv = f'{installed or f["installed"]}/uv'
            return (f'✗ pinned tools: {q(uv)} reports uv 0.12.21, but mise.lock pins uv 0.12.22. '
                    '(the uv@0.12.22 install). Fix: ')

        def wrong_version(f, env):
            # Under mise's version root: deleting that root makes the rerun reinstall it.
            return f'{stale(f)}delete {q(own_data(f, env))}, {setup_fix}, which reinstalls it'

        def wrong_version_linked(f, env):
            # A version root that mise link made a link to an install elsewhere: remove the link, never
            # delete through it.
            own = own_data(f, env)
            target = own.parent.parent.parent.parent / 'external-uv'
            own.rename(target)
            own.symlink_to(target)
            return f'{stale(f)}remove the link {q(own)} (not its target), {setup_fix}, which reinstalls it'

        def wrong_version_trailing_slash(f, env):
            # MISE_DATA_DIR with a trailing slash names the same version root mise installs under (its
            # join adds no second separator), so the Fix still deletes it, never claims the install lies
            # outside a …//installs root.
            own = own_data(f, env)
            env['MISE_DATA_DIR'] += '/'
            return f'{stale(f)}delete {q(own)}, {setup_fix}, which reinstalls it'

        def wrong_version_double_slash(f, env):
            # With two trailing slashes mise's join keeps one, so it installs under <data>//installs and
            # bin-paths prints that spelling: the Fix deletes the version root as mise spells it. A data
            # directory trimmed of every trailing slash would claim the install lies outside it.
            own_data(f, env)
            env['MISE_DATA_DIR'] += '//'
            own = f'{f["data"]}//installs/uv/0.12.22'
            env['FIXTURE_UV_DIR'] = f'{own}/.mise-bins'
            return f'{stale(f, env["FIXTURE_UV_DIR"])}delete {q(own)}, {setup_fix}, which reinstalls it'

        def wrong_version_elsewhere(f, env):
            # Not under it: nothing is deleted.
            return (f'{stale(f)}{q(f["installed"] / "uv")} is not under {q(default_own(env))}, where this '
                    f'uv@0.12.22 install belongs; point MISE_DATA_DIR at the data directory mise installs into, '
                    f'{setup_fix}')

        def gitleaks_drift(f, env):
            # A gitleaks that matches its pin but not gate-lib's pinned release: reinstalling the pin
            # alone would be refused again, so the fix names that drift first.
            version = '8.24.2'
            (f['root'] / '.mise.toml').write_text(f'[tools]\ngitleaks = "{version}"\n')
            (f['root'] / 'mise.lock').write_text(
                f'[[tools.gitleaks]]\nversion = "{version}"\nbackend = "aqua:gitleaks/gitleaks"\n' +
                ''.join(f'\n[tools.gitleaks."platforms.{platform}"]\nurl = "https://example.invalid/gitleaks"\n'
                        for platform in ('linux-x64', 'linux-arm64', 'macos-arm64')))
            own = f['data'] / 'installs' / 'gitleaks' / version
            own.mkdir(parents=True)
            (own / 'gitleaks').write_text(f'#!/usr/bin/env bash\necho {version}\n')
            (own / 'gitleaks').chmod(0o755)
            env['FIXTURE_UV_DIR'] = str(own)
            env['MISE_DATA_DIR'] = str(f['data'])
            return (f'✗ gitleaks checksum mismatch for {q(own / "gitleaks")} ({os.uname().sysname}/{os.uname().machine}): it is not the official '
                    f"{version} release binary. (the gitleaks@{version} install). Fix: first make "
                    "gitleaks' pin in .mise.toml and mise.lock agree with GATE_GITLEAKS_VERSION and its "
                    "GATE_GITLEAKS_BIN_SHA256_* hashes in gate/gate-lib.sh; if they already agree, "
                    f"delete {q(own)}, {setup_fix}, which reinstalls it")

        def unwritable(f, env):
            (f['root'] / '.git' / 'pinned-tools').write_text('')
            record = f['root'] / '.git' / 'pinned-tools' / hashlib.sha256((f['toml'] + f['lock']).encode()).hexdigest()
            return f'✗ pinned tools: cannot write {q(record)}. Fix: make {q(record.parent)} a writable directory, {setup_fix}'

        cases = {'unsupported': unsupported, 'no-tools': no_tools, 'no-executable': no_executable,
                 'missing': missing, 'relative_mise_data_dir_missing': relative_mise_data_dir_missing,
                 'relative_mise_data_dir_existing': relative_mise_data_dir_existing, 'unrecordable': unrecordable,
                 'control': control, 'shims': shims, 'wrong-version': wrong_version,
                 'wrong-version-trailing-slash': wrong_version_trailing_slash,
                 'wrong-version-double-slash': wrong_version_double_slash,
                 'wrong-version-elsewhere': wrong_version_elsewhere, 'gitleaks-drift': gitleaks_drift,
                 'wrong-version-linked': wrong_version_linked, 'unwritable': unwritable}
        for name, change in cases.items():
            stderr, refusal = run(name, change)
            # The whole refusal, its Fix: to the end, is the last line.
            assert stderr.splitlines()[-1] == refusal, (name, refusal, stderr)
            assert 'Fix: bash gate/setup-agent-environment.sh' not in stderr, (name, stderr)
            assert 'checkout --' not in stderr, (name, stderr)
            assert '\x1b' not in stderr and '\r' not in stderr, (name, stderr)
            # Bash quotes a name with a control character whole, as $'...'; any other escapes the space.
            if name not in ('unsupported', 'control', 'relative_mise_data_dir_missing',
                            'relative_mise_data_dir_existing'):
                assert 'with\\ space' in refusal, (name, refusal)
            if name in ('wrong-version-linked', 'relative_mise_data_dir_missing', 'relative_mise_data_dir_existing'):
                assert 'delete' not in stderr, (name, stderr)
        # The record setup has just written is then read as the gate reads it, with setup's own fix.
        text = (SOURCE / 'gate/setup-agent-environment.sh').read_text()
        assert re.search(r'^ROOT="\$root" GATE_PINNED_FIX="Fix: [^"]+, then rerun bash gate/setup-agent-environment\.sh" \\\n'
                         r'  gate_use_pinned_tools \|\| exit 1$', text, re.M), 'setup reads its record without its own fix'

    def test_setup_refuses_shims_and_tilde_entries_before_anything_on_path_runs(self, tmp_path):
        tmp = tmp_path.resolve()
        f = self.fixture(tmp, ('linux-x64', 'linux-arm64', 'macos-arm64'))
        log = tmp / 'ran.log'
        # Every command setup could find first is a logging stub, git included; none may run.
        stub = f'#!{_bash()}\necho "$0 $*" >> "{log}"\nexit 99\n'
        shims = tmp / 'data' / 'mise' / 'shims'
        own_data = tmp / '.mise'
        stubs = tmp / 'stubs'
        for directory in (shims, own_data / 'shims', stubs):
            directory.mkdir(parents=True)
            for name in ('git', 'env', 'dirname', 'cat', 'python3', 'uname', 'mise', 'curl', 'mktemp', 'grep', 'awk'):
                (directory / name).write_text(stub)
                (directory / name).chmod(0o755)
        link = tmp / 'tools-link'
        link.symlink_to(shims)
        own = {'MISE_DATA_DIR': str(own_data)}
        cases = [(str(shims), f'PATH holds the shims directory {shims}', {}),
                 (str(link), f'PATH holds the shims directory {link}', {}),
                 (str(own_data / 'shims'), f'PATH holds the shims directory {own_data / "shims"}', own),
                 (f'/tmp/a\nb:{shims}', f'PATH holds the shims directory {shims}', {}),
                 ('~/.mise/shims', 'PATH entry \\~/.mise/shims starts with ~, which only Bash expands', own)]
        for entry, message, extra in cases:
            env = dict(f['env'], PATH=f'{entry}:{stubs}', **extra)
            result = subprocess.run(f['command'], env=env, text=True, capture_output=True)
            assert result.returncode != 0, entry
            assert message in result.stderr, (entry, result.stderr)
            assert 'command not found' not in result.stderr, (entry, result.stderr)
        assert not log.exists()
        assert not f['repo_python_log'].exists()
        assert not f['mise_log'].exists()


class TestMiseLock:
    # mise 2026.9.12 re-adds these subtables on every `mise lock`, and CI and the gate run a mise
    # that accepts them, so only this test catches a forgotten deletion before a newer mise on a
    # developer or builder host refuses the lock.
    def test_osv_scanner_records_no_slsa_provenance(self):
        lock = tomllib.loads((SOURCE / 'mise.lock').read_text())
        recorded = [
            platform
            for entry in lock['tools']['osv-scanner']
            for platform, table in entry.items()
            if isinstance(table, dict) and 'slsa' in table.get('provenance', {})
        ]
        assert recorded == [], (
            'mise refuses to install osv-scanner from a lock that records SLSA provenance while the '
            'Aqua registry entry names no signer (seen with mise 2026.9.16 and 2026.10.14); delete the '
            'provenance.slsa subtables under tools.osv-scanner after `mise lock`; on a version bump, '
            'recheck whether the registry now names a signer and, if it does, keep the subtables and '
            'remove this test'
        )
