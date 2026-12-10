import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const SOURCE = process.cwd();
const ZERO = "0".repeat(40);
const TOKEN = [
	"ghp",
	createHash("sha256").update("push policy fixture").digest("hex").slice(0, 36),
].join("_");
const fixtures: string[] = [];
afterAll(() => {
	for (const path of fixtures) rmSync(path, { recursive: true, force: true });
});

// The hook and the library it sources; Git runs the hook straight from the checkout.
const HOOK_FILES = [".git-hooks/pre-push", "gate/gate-lib.sh"];
const { PATH: toolPath = "/usr/bin:/bin" } = process.env;
const BASE_ENV = Object.fromEntries(
	Object.entries(process.env).filter(
		([key]) => !key.startsWith("GIT_") && !key.startsWith("PYTHON"),
	),
);

function fixture() {
	const root = mkdtempSync(
		join(realpathSync(tmpdir()), "website-push-policy-"),
	);
	fixtures.push(root);
	const repo = join(root, "repo");
	const home = join(root, "home");
	const bin = join(root, "bin");
	for (const dir of [repo, home, bin, join(root, "tmp")]) mkdirSync(dir);
	const env = {
		...BASE_ENV,
		HOME: home,
		TMPDIR: join(root, "tmp"),
		XDG_CACHE_HOME: join(home, "cache"),
		XDG_CONFIG_HOME: join(home, "config"),
		XDG_STATE_HOME: join(home, "state"),
		XDG_DATA_HOME: join(home, "data"),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_AUTHOR_NAME: "Fixture",
		GIT_AUTHOR_EMAIL: "fixture@example.invalid",
		GIT_COMMITTER_NAME: "Fixture",
		GIT_COMMITTER_EMAIL: "fixture@example.invalid",
	};
	function git(...args: string[]) {
		const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
			cwd: repo,
			env,
			encoding: "utf8",
		});
		if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
		return r.stdout.trim();
	}
	for (const path of HOOK_FILES) {
		const target = join(repo, path);
		mkdirSync(dirname(target), { recursive: true });
		cpSync(join(SOURCE, path), target);
	}
	git("init", "-q", "-b", "main");
	git("config", "maintenance.auto", "false");
	const scanner = spawnSync("bash", ["-c", "type -P gitleaks"], {
		encoding: "utf8",
		env: { PATH: toolPath },
	});
	if (scanner.status !== 0) throw new Error("gitleaks is not on PATH");
	// mise answers the hook's queries (gate_use_mise_tools) with the real gitleaks and its directory.
	const gitleaks = scanner.stdout.trim();
	writeFileSync(
		join(bin, "mise"),
		`#!/usr/bin/env bash\ncase "$1" in\nenv) printf 'export PATH="%s:$PATH"\\n' '${dirname(gitleaks)}' ;;\nwhich) printf '%s\\n' '${gitleaks}' ;;\n*) exit 98 ;;\nesac\n`,
		{ mode: 0o755 },
	);
	git(
		"remote",
		"add",
		"origin",
		"https://github.com/jsolly/jsolly-website.git",
	);
	function commit(text: string) {
		writeFileSync(join(repo, "safe.txt"), text);
		git("add", "-A");
		git("commit", "-qm", "fixture");
		return git("rev-parse", "HEAD");
	}
	const base = commit("baseline\n");
	git("update-ref", "refs/remotes/origin/main", base);
	// What setup configures: Git runs .git-hooks straight from the working tree.
	git("config", "--local", "core.hooksPath", ".git-hooks");
	const hook = join(repo, ".git-hooks/pre-push");
	const log = join(root, "network-tools.log");
	writeFileSync(log, "");
	for (const name of [
		"uv",
		"uvx",
		"semgrep",
		"osv-scanner",
		"curl",
		"wget",
		"npm",
	]) {
		writeFileSync(
			join(bin, name),
			`#!/usr/bin/env bash\nprintf '%s\\n' '${name}' >> "$CALL_LOG"\nexit 97\n`,
			{ mode: 0o755 },
		);
	}
	function push(input: string) {
		const r = spawnSync("bash", [hook, "origin"], {
			cwd: repo,
			encoding: "utf8",
			input,
			env: {
				...env,
				PATH: `${bin}:${toolPath}`,
				CALL_LOG: log,
			},
		});
		if (readFileSync(log, "utf8") !== "")
			throw new Error("Push invoked a network tool");
		return { status: r.status, out: `${r.stdout}${r.stderr}` };
	}
	function rangeScan() {
		const r = spawnSync(
			"bash",
			["-c", "source gate/gate-lib.sh; gate_secrets_scan_unpushed"],
			{
				cwd: repo,
				encoding: "utf8",
				env: { ...env, PATH: `${dirname(gitleaks)}:${toolPath}` },
			},
		);
		return { status: r.status, out: `${r.stdout}${r.stderr}` };
	}
	return { base, commit, git, push, bin, repo, log, rangeScan };
}
function ref(local: string, remote: string) {
	return `refs/heads/topic ${local} refs/heads/topic ${remote}\n`;
}

describe("jsolly-website gitleaks-only pre-push", () => {
	it("accepts clean updated and new refs without network tools", () => {
		const f = fixture();
		const tip = f.commit("clean update\n");
		for (const remote of [f.base, ZERO]) {
			const r = f.push(ref(tip, remote));
			expect(r.status, r.out).toBe(0);
			expect(r.out).toContain("no leaks found");
		}
	});
	it("rejects a secret removed by a later outgoing commit", () => {
		const f = fixture();
		const leak = f.commit(TOKEN);
		const tip = f.commit("removed\n");
		const r = f.push(ref(tip, f.base));
		expect(r.status, r.out).not.toBe(0);
		expect(r.out).toContain("leaks found");
		expect(r.out).not.toContain(TOKEN);
		// Exercise root history with log.showRoot=false through the hook.
		const orphan = f.git(
			"commit-tree",
			f.git("rev-parse", `${leak}^{tree}`),
			"-m",
			"root secret",
		);
		const removed = f.git(
			"commit-tree",
			f.git("rev-parse", `${tip}^{tree}`),
			"-p",
			orphan,
			"-m",
			"removed",
		);
		f.git("config", "log.showRoot", "false");
		const blockedRoot = f.push(ref(removed, ZERO));
		expect(blockedRoot.status, blockedRoot.out).not.toBe(0);
		expect(blockedRoot.out).toContain("leaks found");
		expect(blockedRoot.out).not.toContain(TOKEN);
	});
	it("excludes only advertised remote history", () => {
		const f = fixture();
		const old = f.commit(TOKEN);
		const tip = f.commit("removed\n");
		const r = f.push(ref(tip, old));
		expect(r.status, r.out).toBe(0);
	});
	it("checks every supplied ref, including a non-HEAD tip", () => {
		const f = fixture();
		const clean = f.commit("clean\n");
		const leak = f.commit(TOKEN);
		f.git("switch", "-q", "--detach", clean);
		const r = f.push(ref(clean, f.base) + ref(leak, f.base));
		expect(r.status, r.out).not.toBe(0);
		expect(r.out).not.toContain(TOKEN);
	});
	it("does not let a stale tracking ref hide a new-ref secret", () => {
		const f = fixture();
		const tip = f.commit(TOKEN);
		f.git("update-ref", "refs/remotes/origin/stale", tip);
		const r = f.push(ref(tip, ZERO));
		expect(r.status, r.out).not.toBe(0);
		expect(r.out).toContain("leaks found");
	});
	it("refuses repository policy files and non-commit objects", () => {
		const f = fixture();
		const tree = f.git("rev-parse", "HEAD^{tree}");
		expect(f.push(ref(tree, ZERO)).status).not.toBe(0);
		for (const name of [".gitleaks.toml", ".gitleaksignore"]) {
			writeFileSync(join(f.repo, name), "");
			const tip = f.commit("policy\n");
			const r = f.push(ref(tip, f.base));
			expect(r.status, r.out).not.toBe(0);
			expect(r.out).toContain("refuses a repository");
			rmSync(join(f.repo, name));
		}
	});
	it("refuses unreadable octopus merges", () => {
		const f = fixture();
		const second = f.commit("second\n");
		const third = f.commit("third\n");
		const tree = f.git("rev-parse", "HEAD^{tree}");
		const merge = f.git(
			"commit-tree",
			tree,
			"-p",
			f.base,
			"-p",
			second,
			"-p",
			third,
			"-m",
			"octopus",
		);
		const r = f.push(ref(merge, f.base));
		expect(r.status, r.out).not.toBe(0);
		expect(r.out).toContain("octopus merge");
	});
	it("refuses malformed, symbolic and unterminated records", () => {
		const f = fixture();
		for (const input of [
			"malformed\n",
			ref("HEAD", f.base),
			ref(f.base, ZERO).trimEnd(),
		]) {
			const r = f.push(input);
			expect(r.status, r.out).not.toBe(0);
			expect(r.out).toContain("Malformed pre-push input");
		}
	});
	it("does not scan deletions or unchanged tips", () => {
		const f = fixture();
		for (const input of [ref(ZERO, f.base), ref(f.base, f.base), ""]) {
			const r = f.push(input);
			expect(r.status, r.out).toBe(0);
		}
	});
	it("fails closed when mise cannot give the scanner's environment", () => {
		const f = fixture();
		const tip = f.commit("clean\n");
		writeFileSync(join(f.bin, "mise"), "#!/usr/bin/env bash\nexit 1\n", {
			mode: 0o755,
		});
		const r = f.push(ref(tip, f.base));
		expect(r.status, r.out).not.toBe(0);
		expect(r.out).toContain("mise env failed");
	});
	it("fails closed when the gitleaks on PATH is not mise's install of the pin", () => {
		const f = fixture();
		const tip = f.commit("clean\n");
		// mise reports no install of the pinned gitleaks (mise which fails), so another one on PATH is refused.
		writeFileSync(
			join(f.bin, "mise"),
			"#!/usr/bin/env bash\n[[ $1 == env ]] || exit 1\n",
			{ mode: 0o755 },
		);
		const r = f.push(ref(tip, f.base));
		expect(r.status, r.out).not.toBe(0);
		expect(r.out).toContain(
			"gitleaks is not mise's install of its mise.lock version",
		);
	});
	it("scans the sent objects even when a local replacement hides their contents", () => {
		const f = fixture();
		const leak = f.commit(TOKEN);
		const decoy = f.commit("clean replacement\n");
		f.git("replace", leak, decoy);
		const r = f.push(ref(leak, f.base));
		expect(r.status, r.out).not.toBe(0);
		expect(r.out).toContain("leaks found");
		expect(r.out).not.toContain(TOKEN);
	});
});

describe("full-gate gitleaks range", () => {
	it("scans commits beyond origin/main and fails closed without that ref", () => {
		const f = fixture();
		const empty = f.rangeScan();
		expect(empty.status, empty.out).toBe(0);
		expect(empty.out).toContain("no leaks found");

		const leak = f.commit(TOKEN);
		const blocked = f.rangeScan();
		expect(blocked.status, blocked.out).toBe(1);
		expect(blocked.out).toContain("leaks found");
		expect(blocked.out).not.toContain(TOKEN);

		const decoy = f.commit("clean replacement\n");
		f.git("replace", leak, decoy);
		const hidden = f.rangeScan();
		expect(hidden.status, hidden.out).toBe(1);
		expect(hidden.out).not.toContain(TOKEN);
		f.git("replace", "-d", leak);

		f.git("reset", "--hard", f.base);
		for (const name of ["side-a", "side-b"]) {
			f.git("checkout", "-qb", name, f.base);
			writeFileSync(join(f.repo, name), name);
			f.git("add", name);
			f.git("commit", "-qm", name);
		}
		f.git("checkout", "-qb", "joined", f.base);
		f.git("merge", "-q", "--no-ff", "-m", "octopus", "side-a", "side-b");
		const octopus = f.rangeScan();
		expect(octopus.status, octopus.out).toBe(1);
		expect(octopus.out).toContain("Cannot scan an octopus merge");

		f.git("update-ref", "-d", "refs/remotes/origin/main");
		const missing = f.rangeScan();
		expect(missing.status, missing.out).toBe(3);
		expect(missing.out).toContain("refs/remotes/origin/main");
		expect(leak).toMatch(/^[0-9a-f]{40}$/u);
		expect(decoy).toMatch(/^[0-9a-f]{40}$/u);
	});
});
