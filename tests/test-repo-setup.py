#!/usr/bin/env python3
"""Exercise this repository's setup (gate/setup-agent-environment.sh) and hooks with real Git and an isolated home."""
import json
import os
from pathlib import Path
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
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(('GIT_', 'PYTHON'))}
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
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(('GIT_', 'PYTHON'))}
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


class TestSetup:
    """Setup installs the locked tools with mise, points Git at .git-hooks and prints mise's shims line."""

    @staticmethod
    def fixture(tmp):
        """A checkout and a mise that logs each call and answers setup's install, env and activate calls."""
        root = tmp / 'repo'
        (root / 'gate').mkdir(parents=True)
        for rel in ('gate/setup-agent-environment.sh', 'gate/gate-lib.sh'):
            shutil.copy2(SOURCE / rel, root / rel)
        (root / '.mise.toml').write_text('[tools]\nuv = "0.12.22"\n')
        tools = tmp / 'bin'
        tools.mkdir()
        shims = tmp / 'mise-data' / 'shims'
        (tools / 'mise').write_text('#!' + sys.executable + '\n' +
                                    'import json,os,sys\n'
                                    'args=sys.argv[1:]\n'
                                    'with open(os.environ["FIXTURE_MISE_LOG"],"a") as log: log.write(json.dumps(args)+"\\n")\n'
                                    'if args[:1]==["env"]: print("export FIXTURE_MISE_ENV=1")\n'
                                    'elif args[:1]==["activate"]: print(\'export PATH="\' + os.environ["FIXTURE_SHIMS"] + \':$PATH"\')\n'
                                    'elif args[:1] not in (["trust"],["install"],["--version"]): sys.exit(99)\n')
        (tools / 'mise').chmod(0o755)
        env = {k: v for k, v in os.environ.items() if not k.startswith(('GIT_', 'MISE_', 'PYTHON'))}
        env_file = tmp / 'session-env.sh'
        env.update(HOME=str(tmp), PATH=str(tools) + os.pathsep + '/usr/bin:/bin', GIT_CONFIG_GLOBAL='/dev/null',
                   GIT_CONFIG_NOSYSTEM='1', CLAUDE_ENV_FILE=str(env_file),
                   FIXTURE_MISE_LOG=str(tmp / 'mise.jsonl'), FIXTURE_SHIMS=str(shims))
        subprocess.run(['git', 'init', '-q', str(root)], env=env, check=True)
        return dict(root=root, env=env, env_file=env_file, shims=shims, mise_log=tmp / 'mise.jsonl',
                    command=[_bash(), str(root / 'gate' / 'setup-agent-environment.sh')])

    def test_setup_installs_the_locked_tools_and_prints_the_shims_line(self, tmp_path):
        f = self.fixture(tmp_path.resolve())
        root, line = f['root'], f'export PATH="{f["shims"]}:$PATH"'
        for _ in range(2):
            result = subprocess.run(f['command'], env=f['env'], text=True, capture_output=True)
            assert result.returncode == 0, result.stderr
            assert result.stdout.splitlines()[-1] == line
        # One line however often setup runs.
        assert f['env_file'].read_text() == line + '\n'
        calls = [json.loads(line) for line in f['mise_log'].read_text().splitlines()]
        assert [call for call in calls if call != ['--version']] == [
            ['trust', str(root / '.mise.toml')], ['install', '--locked'], ['env', '--shell', 'bash'],
            ['activate', 'bash', '--shims']] * 2
        # Git runs each checkout's own .git-hooks, straight from its working tree.
        hooks = subprocess.run(['git', '-C', str(root), 'config', '--local', '--get', 'core.hooksPath'],
                               env=f['env'], text=True, capture_output=True, check=True)
        assert hooks.stdout == '.git-hooks\n'

    def test_setup_points_worktree_scoped_hooks_paths_at_their_own_hooks(self, tmp_path):
        tmp = tmp_path.resolve()
        f = self.fixture(tmp)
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
