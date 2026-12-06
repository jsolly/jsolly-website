#!/usr/bin/env python3
"""Exercise this repository's hook trust with real Git and an isolated home."""
import importlib.util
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
from unittest.mock import patch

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


BUNDLE = ('config/agents/repository.json', 'gate/gate-lib.sh', 'gate/hooks/pre-commit',
          'gate/repo-hooks.py', 'gate/repo-python.sh', 'gate/setup-agent-environment.sh',
          'gate/security-scan.py')


def load_module(path):
    """Import a hook helper (current candidate or frozen fixture) from its file."""
    spec = importlib.util.spec_from_file_location(Path(path).stem.replace('-', '_'), path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class TestHookTrust:
    @pytest.fixture(autouse=True)
    def setup(self, tmp_path):
        self.scratch = tmp_path.resolve()
        self.root = self.scratch / 'repo'
        self.home = self.scratch / 'home'
        self.root.mkdir()
        self.home.mkdir()
        config = self.home / 'fixture.gitconfig'
        config.write_text('[maintenance]\n    auto = false\n')
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(('GATE_PINNED_', 'GIT_', 'PYTHON'))}
        self.env.update(HOME=str(self.home), GIT_CONFIG_GLOBAL=str(config), GIT_CONFIG_NOSYSTEM='1',
                        GIT_AUTHOR_NAME='fixture', GIT_AUTHOR_EMAIL='fixture@example.invalid',
                        GIT_COMMITTER_NAME='fixture', GIT_COMMITTER_EMAIL='fixture@example.invalid')
        self.git('init', '-q', '-b', 'main')
        for name in BUNDLE:
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(SOURCE / name, target)
        slug = json.loads((self.root / 'config/agents/repository.json').read_text())['repo']
        self.git('remote', 'add', 'origin', 'https://github.com/' + slug + '.git')
        (self.root / '.git-hooks').mkdir()
        floor = (SOURCE / '.git-hooks/pre-commit').read_text().splitlines()[1]
        hook = self.root / '.git-hooks/pre-commit'
        hook.write_text('#!/usr/bin/env bash\n' + floor + '''
set -euo pipefail
owner="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
source "$owner/gate/gate-lib.sh"
gate_enter_committing_tree "${BASH_SOURCE[0]}"
printf 'fixture-root=%s\\n' "$ROOT"
gate_gitleaks_bin() { printf '%s\\n' "$ROOT/tools/fixture-gitleaks"; }
gate_secrets_scan_staged
''')
        hook.chmod(0o755)
        (self.root / 'gate/security-scan.py').write_text(
            'import sys\nprint(\"fixture-security-phase=\" + sys.argv[1])\n')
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
        self.git('commit', '-qm', 'fixture baseline')
        self.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
        self.tool('install', check=True)
        self.hooks = Path(self.git('config', '--get', 'core.hooksPath').stdout.strip())
        self.installed = self.hooks.parent / 'gate/repo-hooks.py'

    def gate_policy(self):
        """The candidate's GATE_GITLEAKS_POLICY, as gate_gitleaks_run writes it."""
        return subprocess.check_output(
            ['bash', '-c', 'source "$1" >/dev/null && printf "%s\\n" "$GATE_GITLEAKS_POLICY"', '_',
             str(SOURCE / 'gate/gate-lib.sh')], cwd=self.root, env=self.env, text=True)

    def git(self, *args, root=None, check=True):
        return subprocess.run(['git', '-C', str(root or self.root), *args], env=self.env,
                              text=True, capture_output=True, check=check)

    def tool(self, command, *args, installed=False, script='gate/repo-hooks.py', check=False):
        path = self.installed if installed else self.root / script
        return subprocess.run([sys.executable, '-I', str(path), command, '--root', str(self.root), *args],
                              cwd=self.root, env=self.env, text=True, capture_output=True, check=check)

    def dispatch(self, root=None):
        return subprocess.run([str(self.hooks / 'pre-commit')], cwd=root or self.root,
                              env=self.env, text=True, capture_output=True)

    def test_fresh_home_and_linked_worktree_run_the_committing_tree(self):
        assert not ((self.home / 'code/dotagents').exists())
        result = self.dispatch()
        assert result.returncode == 0, result.stderr
        assert 'fixture-root=' + str(self.root) in result.stdout
        linked = self.scratch / 'linked'
        self.git('worktree', 'add', '-qb', 'linked', str(linked))
        result = self.dispatch(linked)
        assert result.returncode == 0, result.stderr
        assert 'fixture-root=' + str(linked) in result.stdout

    def test_cursor_checks_both_worktree_helpers_from_the_installed_bundle(self):
        registration = json.loads((SOURCE / '.cursor/hooks.json').read_text())
        hook, = registration['hooks']['beforeShellExecution']
        assert hook['failClosed'] is True
        command = shlex.split(hook['command'])
        def cursor(root, **overrides):
            return subprocess.run(command, cwd=root, env={**self.env, **overrides}, input='{"command":"git status"}',
                                  text=True, capture_output=True)
        linked = self.scratch / 'linked worktree'
        self.git('worktree', 'add', '-qb', 'linked', str(linked))
        other = self.scratch / 'other.git'
        self.git('init', '-q', '--bare', str(other))
        result = cursor(linked, GIT_DIR=str(other))
        assert result.returncode == 0, result.stderr
        assert 'fixture-security-phase=cursor' in result.stdout
        for name in ('gate/repo-python.sh', 'gate/repo-hooks.py'):
            helper = linked / name
            original = helper.read_bytes()
            helper.write_bytes(b'not valid shell or Python source\n')
            result = cursor(linked)
            assert result.returncode != 0
            assert 'Trust implementation changed' in result.stderr
            assert 'fixture-security-phase=cursor' not in result.stdout
            helper.write_bytes(original)
        self.git('config', '--local', 'core.hooksPath', '.git-hooks')
        assert cursor(linked).returncode != 0

    def test_unreviewed_library_is_not_executed_or_installed(self):
        lib = self.root / 'gate/gate-lib.sh'
        marker = self.scratch / 'untrusted-executed'
        lib.write_text('touch "' + str(marker) + '"\n' + lib.read_text())
        before = self.git('config', '--get', 'core.hooksPath').stdout
        assert self.dispatch().returncode != 0
        assert self.tool('install', installed=True).returncode != 0
        assert not (marker.exists())
        assert before == self.git('config', '--get', 'core.hooksPath').stdout

    def commit(self, subject):
        tree = self.git('rev-parse', 'HEAD^{tree}').stdout.strip()
        return self.git('commit-tree', tree, '-p', 'HEAD', '-m', subject).stdout.strip()

    def test_unreviewed_scanner_is_not_executed(self):
        marker = self.scratch / 'unreviewed-scanner-ran'
        (self.root / 'gate/security-scan.py').write_text(
            'from pathlib import Path\nPath(' + repr(str(marker)) + ').touch()\n')
        assert self.dispatch().returncode != 0
        assert not marker.exists()

    def test_exact_bundle_approval_can_be_revoked(self):
        hook = self.root / '.git-hooks/pre-commit'
        hook.write_text(hook.read_text() + '\necho reviewed-change\n')
        digest = self.tool('digest', installed=True, check=True).stdout.strip()
        self.tool('approve', '--digest', digest, installed=True, check=True)
        assert self.dispatch().returncode == 0
        self.git('config', '--local', '--unset-all', 'repo.trustedGateBundle')
        assert self.dispatch().returncode != 0

    def test_origin_and_symlink_changes_refuse_valid_bundle(self):
        assert self.dispatch().returncode == 0
        self.git('remote', 'set-url', 'origin', 'https://github.com/foreign/fixture.git')
        assert self.dispatch().returncode != 0
        slug = json.loads((self.root / 'config/agents/repository.json').read_text())['repo']
        self.git('remote', 'set-url', 'origin', 'https://github.com/' + slug + '.git')
        assert self.dispatch().returncode == 0
        hook = self.root / '.git-hooks/pre-commit'
        outside = self.scratch / 'outside-hook'
        outside.write_bytes(hook.read_bytes())
        outside.chmod(0o755)
        hook.unlink()
        hook.symlink_to(outside)
        assert self.dispatch().returncode != 0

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

    def old_layout_fixture(self, frozen, manifest_path, *, restore=True):
        """Install a frozen real helper from the scripts/ layout it expects, then (by default)
        return the working tree to the current candidate. Its own FILES lay out the tree."""
        old = load_module(SOURCE / 'tests/fixtures' / frozen)
        manifest = self.root / 'config/agents/repository.json'
        current_manifest = manifest.read_bytes()
        slug = json.loads(current_manifest)['repo']
        dispatcher = self.root / 'gate/hooks/pre-commit'
        current_dispatcher = dispatcher.read_bytes()
        call = '"$base/gate/repo-python.sh" "$base/gate/repo-hooks.py"'
        assert current_dispatcher.decode().count(call) == 1
        dispatcher.write_text(current_dispatcher.decode().replace(call, call.replace('gate/', 'scripts/')))
        moved = [rel for rel in old.FILES if rel.startswith('scripts/')]
        for rel in moved:
            target = self.root / rel
            target.parent.mkdir(exist_ok=True)
            shutil.copy2(self.root / rel.replace('scripts/', 'gate/', 1), target)
        (self.root / 'scripts/repo-hooks.py').write_bytes((SOURCE / 'tests/fixtures' / frozen).read_bytes())
        if manifest_path != 'config/agents/repository.json':
            manifest.unlink()
        (self.root / manifest_path).write_text(json.dumps({'version': 1, 'repo': slug, 'files': old.FILES}))
        self.git('add', '-A')
        self.git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'reviewed old layout')
        self.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
        self.tool('install', script='scripts/repo-hooks.py', check=True)
        self.hooks = Path(self.git('config', '--get', 'core.hooksPath').stdout.strip())
        self.installed = self.hooks.parent / 'scripts/repo-hooks.py'
        if not restore:
            return None
        for rel in moved:
            (self.root / rel).unlink()
        (self.root / manifest_path).unlink(missing_ok=True)
        manifest.write_bytes(current_manifest)
        dispatcher.write_bytes(current_dispatcher)
        return self.tool('digest', check=True).stdout.strip()

    def legacy_upgrade_fixture(self):
        """Install the frozen real pre-relocation helper (root manifest, no scanner)."""
        return self.old_layout_fixture('repo-hooks-legacy.py', '.repo-independent.json')

    def scripts_layout_fixture(self, **options):
        """Install the frozen real helper from before the gate/ move (scripts/ trust files)."""
        return self.old_layout_fixture('repo-hooks-scripts-layout.py', 'config/agents/repository.json', **options)

    def test_scripts_layout_installation_upgrades_by_exact_reviewed_approval(self):
        digest = self.scripts_layout_fixture()
        old_version = self.hooks.parent
        assert sorted(path.name for path in self.hooks.iterdir()) == ['pre-commit', 'pre-push']
        # The new code accepts the installed old snapshot and reports it stale.
        result = self.tool('verify')
        assert result.returncode != 0
        assert 'Installed bundle is stale' in result.stderr
        # Until the upgrade, the old dispatcher and the installed old helper's approve cannot read the
        # new manifest, new dispatch refuses the old snapshot, and nothing installs unapproved.
        result = self.dispatch()
        assert result.returncode != 0
        assert 'Unknown manifest' in result.stderr
        result = self.tool('approve', '--digest', digest, installed=True)
        assert result.returncode != 0
        assert 'Unknown manifest' in result.stderr
        result = self.tool('dispatch')
        assert result.returncode != 0
        assert 'Trust implementation changed' in result.stderr
        result = self.tool('install')
        assert result.returncode != 0
        assert 'not reviewed origin/main' in result.stderr
        assert 'Installed format is current' in self.tool('approve-upgrade', '--digest', digest).stderr
        assert self.git('config', '--get', 'core.hooksPath').stdout.strip() == str(old_version / 'hooks')
        self.tool('approve', '--digest', digest, check=True)
        self.tool('install', check=True)
        self.tool('verify', check=True)
        self.hooks = Path(self.git('config', '--get', 'core.hooksPath').stdout.strip())
        assert self.hooks.parent.name == digest
        assert sorted(path.name for path in self.hooks.iterdir()) == ['pre-commit', 'pre-push']
        result = self.dispatch()
        assert result.returncode == 0, result.stderr
        assert 'fixture-root=' + str(self.root) in result.stdout

    def test_old_layout_tree_and_origin_main_are_never_trusted(self):
        self.scripts_layout_fixture(restore=False)
        before = (self.root / '.git/config').read_bytes()
        for command in (('digest',), ('approve', '--digest', '0' * 64), ('install',)):
            result = self.tool(*command)
            assert result.returncode != 0, command
            assert 'Unknown manifest' in result.stderr, command
        candidate = load_module(self.root / 'gate/repo-hooks.py')
        root, _, slug = candidate.context(self.root)
        with pytest.raises(ValueError, match='Unknown manifest'):
            candidate.bundle(root, slug, self.git('rev-parse', 'refs/remotes/origin/main').stdout.strip())
        assert (self.root / '.git/config').read_bytes() == before

    def test_protected_move_installs_over_scripts_layout_snapshot_without_approval(self):
        self.scripts_layout_fixture()
        self.git('add', '-A')
        self.git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'reviewed gate move')
        self.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
        self.tool('install', check=True)
        self.tool('verify', check=True)
        self.hooks = Path(self.git('config', '--get', 'core.hooksPath').stdout.strip())
        result = self.dispatch()
        assert result.returncode == 0, result.stderr
        assert 'fixture-root=' + str(self.root) in result.stdout
        assert self.git('config', '--get-all', 'repo.trustedGateBundle', check=False).returncode != 0

    def test_tampered_scripts_layout_snapshot_is_refused(self, subtests):
        digest = self.scripts_layout_fixture()
        version = self.hooks.parent
        for rel, refusal in (('gate/gate-lib.sh', 'Installed hook snapshot is corrupt'),
                             ('hooks/pre-commit', 'Installed dispatcher differs from its verified snapshot')):
            with subtests.test(path=rel):
                path = version / rel
                original = path.read_bytes()
                path.write_bytes(original + b'\n# tamper\n')
                try:
                    for command in (('verify',), ('approve', '--digest', digest)):
                        result = self.tool(*command)
                        assert result.returncode != 0, command
                        assert refusal in result.stderr, command
                finally:
                    path.write_bytes(original)
        assert self.git('config', '--get-all', 'repo.trustedGateBundle', check=False).returncode != 0
        # Restored bytes are the valid old snapshot again: stale, not refused.
        assert 'Installed bundle is stale' in self.tool('verify').stderr

    def test_actual_legacy_installation_upgrades_by_exact_reviewed_approval(self):
        digest = self.legacy_upgrade_fixture()
        assert self.tool('approve', '--digest', digest).returncode != 0
        assert self.tool('install').returncode != 0
        assert self.tool('approve-upgrade', '--digest', '0' * 64).returncode != 0
        self.tool('approve-upgrade', '--digest', digest, check=True)
        self.tool('approve-upgrade', '--digest', digest, check=True)
        values = self.git('config', '--get-all', 'repo.trustedGateBundle').stdout.splitlines()
        assert values.count(digest) == 1
        self.tool('install', check=True)
        self.tool('verify', check=True)
        self.tool('approve-upgrade', '--digest', digest, check=True)
        self.hooks = Path(self.git('config', '--get', 'core.hooksPath').stdout.strip())
        assert self.dispatch().returncode == 0

    def test_upgrade_reauthorizes_old_snapshot_and_preserves_failed_approval(self):
        digest = self.legacy_upgrade_fixture()
        self.git('update-ref', '-d', 'refs/remotes/origin/main')
        result = self.tool('approve-upgrade', '--digest', digest)
        assert result.returncode != 0
        assert 'Legacy installed bundle is not' in result.stderr
        assert self.git('config', '--get-all', 'repo.trustedGateBundle', check=False).returncode != 0
        old_digest = self.hooks.parent.name
        self.git('config', '--local', '--add', 'repo.trustedGateBundle', old_digest)
        self.tool('approve-upgrade', '--digest', digest, check=True)
        self.tool('install', check=True)

    def test_upgrade_refuses_snapshot_metadata_dispatcher_and_bundle_tamper(self, subtests):
        digest = self.legacy_upgrade_fixture()
        version = self.hooks.parent
        for rel in ('installation.json', 'hooks/pre-commit', 'gate/gate-lib.sh'):
            with subtests.test(path=rel):
                path = version / rel
                original = path.read_bytes()
                path.write_bytes(original + b'\n# tamper\n')
                assert self.tool('approve-upgrade', '--digest', digest).returncode != 0
                path.write_bytes(original)
        self.git('remote', 'set-url', 'origin', 'https://github.com/other/fixture.git')
        assert self.tool('approve-upgrade', '--digest', digest).returncode != 0

    def test_legacy_upgrade_refuses_unsafe_modes_without_changing_trust(self, subtests):
        digest = self.legacy_upgrade_fixture()
        version = self.hooks.parent
        self.git('config', '--local', '--add', 'repo.trustedGateBundle', version.name)
        config = self.root / '.git/config'
        before_config = config.read_bytes()
        before_approvals = self.git('config', '--get-all', 'repo.trustedGateBundle').stdout
        before_hooks = self.git('config', '--get', 'core.hooksPath').stdout
        cases = (('.repo-independent.json', 0o755),
                 ('installation.json', 0o666),
                 ('hooks/pre-commit', 0o744))
        for rel, unsafe_mode in cases:
            with subtests.test(path=rel, mode=oct(unsafe_mode)):
                path = version / rel
                original_mode = stat.S_IMODE(path.stat().st_mode)
                original_bytes = path.read_bytes()
                try:
                    path.chmod(unsafe_mode)
                    result = self.tool('approve-upgrade', '--digest', digest)
                    assert result.returncode != 0, result.stdout + result.stderr
                    assert config.read_bytes() == before_config
                    assert self.git('config', '--get-all', 'repo.trustedGateBundle').stdout == before_approvals
                    assert self.git('config', '--get', 'core.hooksPath').stdout == before_hooks
                    assert path.read_bytes() == original_bytes
                finally:
                    path.chmod(original_mode)
        # Each independent mode mutation is restored; the valid snapshot still upgrades.
        self.tool('approve-upgrade', '--digest', digest, check=True)
        self.tool('install', check=True)
        self.tool('verify', check=True)

    def test_existing_destination_with_extra_hook_is_refused_before_reconfiguration(self):
        digest = self.legacy_upgrade_fixture()
        self.tool('approve-upgrade', '--digest', digest, check=True)
        before = self.git('config', '--get', 'core.hooksPath').stdout
        candidate = load_module(self.root / 'gate/repo-hooks.py')
        _, common, slug = candidate.context(self.root)
        actual_digest, payload = candidate.bundle(self.root, slug)
        assert actual_digest == digest
        destination = candidate.snapshot(common / 'repo-hooks/versions', digest, payload, slug)
        extra = destination / 'hooks/post-checkout'
        extra.write_text('#!/bin/sh\ntouch "' + str(self.root / 'unreviewed-hook-ran') + '"\n')
        extra.chmod(0o755)
        result = self.tool('install')
        assert result.returncode != 0
        assert 'Unexpected hook' in result.stderr
        assert self.git('config', '--get', 'core.hooksPath').stdout == before
        self.git('checkout', '-q', '--detach', 'HEAD')
        assert not ((self.root / 'unreviewed-hook-ran').exists())

    def test_current_layout_refuses_old_missing_and_symlinked_manifest_owners(self):
        marker = self.root / 'config/agents/repository.json'
        original = marker.read_bytes()
        marker.unlink()
        result = self.tool('digest')
        assert result.returncode != 0
        assert 'Missing config/agents/repository.json' in result.stderr
        marker.write_bytes(original)
        retired = self.root / '.repo-independent.json'
        retired.symlink_to('missing')
        assert self.tool('digest').returncode != 0
        retired.unlink()
        marker.unlink(); marker.symlink_to(self.root / 'outside-manifest')
        assert self.tool('digest').returncode != 0

    def test_protected_new_source_installs_over_old_snapshot_without_approval(self):
        self.legacy_upgrade_fixture()
        self.git('add', '-A')
        self.git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'reviewed new format')
        self.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
        self.tool('install', check=True)
        self.tool('verify', check=True)
        assert self.git('config', '--get-all', 'repo.trustedGateBundle', check=False).returncode != 0

    def test_install_metadata_is_private_under_each_supported_umask(self, subtests):
        hook = self.root / '.git-hooks/pre-commit'
        for mask in (0o000, 0o022, 0o077):
            with subtests.test(umask=oct(mask)):
                hook.write_text(hook.read_text() + '\n# fresh snapshot for umask ' + oct(mask) + '\n')
                digest = self.tool('digest', check=True).stdout.strip()
                self.git('config', '--local', '--add', 'repo.trustedGateBundle', digest)
                for _ in range(2):
                    result = subprocess.run([sys.executable, '-I', str(self.root / 'gate/repo-hooks.py'),
                                             'install', '--root', str(self.root)], cwd=self.root,
                                            env=self.env, capture_output=True, text=True, umask=mask)
                    assert result.returncode == 0, result.stdout + result.stderr
                    self.tool('verify', check=True)
                configured = subprocess.check_output(['git', '-C', str(self.root), 'config', '--local',
                                                      '--get', 'core.hooksPath'], env=self.env, text=True).strip()
                metadata = Path(configured).parent / 'installation.json'
                assert stat.S_IMODE(metadata.stat().st_mode) == 0o600

    def test_install_rejects_invalid_fresh_snapshot_before_registration(self, subtests):
        current = load_module(self.root / 'gate/repo-hooks.py')
        root, common, slug = current.context(self.root)
        original_snapshot = current.snapshot
        hook = self.root / '.git-hooks/pre-commit'
        for failure in ('unsafe-mode', 'malformed-json'):
            with subtests.test(failure=failure):
                hook.write_text(hook.read_text() + '\n# new snapshot failure ' + failure + '\n')
                digest, payload = current.bundle(root, slug)
                self.git('config', '--local', '--add', 'repo.trustedGateBundle', digest)
                config = common / 'config'
                before = config.read_bytes()

                def corrupt_publication(parent, selected_digest, selected_payload, selected_slug):
                    version = original_snapshot(parent, selected_digest, selected_payload, selected_slug)
                    metadata = version / 'installation.json'
                    if failure == 'unsafe-mode':
                        metadata.chmod(0o666)
                    else:
                        metadata.write_text('{invalid-json')
                    return version

                with patch.object(current, 'snapshot', side_effect=corrupt_publication):
                    with pytest.raises(ValueError):
                        current.install(root, common, slug, digest, payload)
                assert config.read_bytes() == before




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
        hooks_log = tmp / 'repo-python.log'
        (root / 'gate' / 'repo-python.sh').write_text(f'#!/usr/bin/env bash\necho "$*" >> "{hooks_log}"\n')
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
                    hooks_log=hooks_log, mise_log=tmp / 'mise.jsonl',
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
        # Hooks are installed before any mise call and verified after the install.
        assert [line.split()[1] for line in f['hooks_log'].read_text().splitlines()] == ['install', 'verify'] * 2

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
        assert not f['hooks_log'].exists()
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
