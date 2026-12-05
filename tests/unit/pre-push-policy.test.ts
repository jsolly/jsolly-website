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
import { dirname, isAbsolute, join, resolve } from "node:path";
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

function bundlePaths(): string[] {
	const manifest: unknown = JSON.parse(
		readFileSync("config/agents/repository.json", "utf8"),
	);
	if (
		!manifest ||
		typeof manifest !== "object" ||
		!("files" in manifest) ||
		!manifest.files ||
		typeof manifest.files !== "object"
	)
		throw new Error("Invalid hook manifest");
	return [...Object.keys(manifest.files), "config/agents/repository.json"].map(
		(path) => {
			if (isAbsolute(path) || path.split("/").includes(".."))
				throw new Error("Unsafe bundle path");
			return path;
		},
	);
}
const BUNDLE = bundlePaths();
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
	for (const path of BUNDLE) {
		const target = join(repo, path);
		mkdirSync(dirname(target), { recursive: true });
		cpSync(join(SOURCE, path), target);
	}
	// The pins and setup's pinned-tools record, naming the directory of the real gitleaks on PATH,
	// which the installed pre-push puts first (gate_use_pinned_tools).
	for (const pin of [".mise.toml", "mise.lock"]) {
		cpSync(join(SOURCE, pin), join(repo, pin));
	}
	git("init", "-q", "-b", "main");
	git("config", "maintenance.auto", "false");
	const scanner = spawnSync("bash", ["-c", "type -P gitleaks"], {
		encoding: "utf8",
		env: { PATH: toolPath },
	});
	if (scanner.status !== 0) throw new Error("gitleaks is not on PATH");
	const record = join(
		repo,
		".git/pinned-tools",
		createHash("sha256")
			.update(readFileSync(join(repo, ".mise.toml")))
			.update(readFileSync(join(repo, "mise.lock")))
			.digest("hex"),
	);
	mkdirSync(dirname(record));
	writeFileSync(record, `${dirname(scanner.stdout.trim())}\n`);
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
	const install = spawnSync(
		"bash",
		["gate/repo-python.sh", "gate/repo-hooks.py", "install"],
		{
			cwd: repo,
			env,
			encoding: "utf8",
		},
	);
	if (install.status !== 0) throw new Error(install.stderr);
	const selected = spawnSync(
		"git",
		["config", "--type=path", "--get", "core.hooksPath"],
		{
			cwd: repo,
			env,
			encoding: "utf8",
		},
	);
	if (selected.status !== 0) throw new Error(selected.stderr);
	const hook = join(selected.stdout.trim(), "pre-push");
	if (!resolve(hook).startsWith(`${resolve(repo)}/.git/`))
		throw new Error("Hook escaped fixture");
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
	return { base, commit, git, push, bin, repo, record, log };
}
function ref(local: string, remote: string) {
	return `refs/heads/topic ${local} refs/heads/topic ${remote}\n`;
}

describe("jsolly-website installed gitleaks-only pre-push", () => {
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
		// Exercise root history with log.showRoot=false through the installed dispatcher.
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
	it("uses installed bytes without executing checkout scanner code", () => {
		const f = fixture();
		const marker = join(f.repo, "unreviewed-ran");
		writeFileSync(join(f.repo, "gate/gate-lib.sh"), `touch "${marker}"\n`);
		writeFileSync(
			join(f.repo, "gate/security-scan.py"),
			"import sys\nsys.exit(98)\n",
		);
		const tip = f.commit("clean\n");
		const r = f.push(ref(tip, f.base));
		expect(r.status, r.out).toBe(0);
		expect(() => readFileSync(marker)).toThrow();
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
	it("fails closed when the pinned scanner is unavailable, never asking mise", () => {
		const f = fixture();
		const tip = f.commit("clean\n");
		// A mise that would answer is never asked: the scanner comes only from setup's record.
		writeFileSync(
			join(f.bin, "mise"),
			`#!/usr/bin/env bash\nprintf 'mise\\n' >> "$CALL_LOG"\nexit 0\n`,
			{ mode: 0o755 },
		);
		writeFileSync(join(f.bin, "gitleaks"), "#!/usr/bin/env bash\nexit 0\n", {
			mode: 0o755,
		});
		// A recorded gitleaks that is not the pinned release's bytes.
		const recorded = readFileSync(f.record, "utf8");
		writeFileSync(f.record, `${f.bin}\n`);
		const forged = f.push(ref(tip, f.base));
		expect(forged.status, forged.out).not.toBe(0);
		expect(forged.out).toContain("gitleaks checksum mismatch");
		// No record for the current pins: setup has not run since they changed.
		writeFileSync(f.record, recorded);
		writeFileSync(join(f.repo, ".mise.toml"), "# changed pins\n", {
			flag: "a",
		});
		const unrecorded = f.push(ref(tip, f.base));
		expect(unrecorded.status, unrecorded.out).not.toBe(0);
		expect(unrecorded.out).toContain(
			"no record for the current .mise.toml and mise.lock",
		);
		expect(readFileSync(f.log, "utf8")).toBe("");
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
