import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * mise writes $MISE_STATE_DIR/tracked-configs on every call that loads a config, shims included,
 * and review windows fingerprint that state. So the gate's pinned tools come from the install
 * directories setup records (gate_use_pinned_tools), never from mise.
 * Every fixture here puts a `mise` first on PATH that writes that state and exits 99.
 */
const REPO = resolve(import.meta.dirname, "../..");
const scratch: string[] = [];
afterAll(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** A Bash >= 5 by absolute path, so the PATH under test never chooses the shell. */
const BASH = (() => {
	const found = spawnSync(
		"bash",
		["-c", '(( BASH_VERSINFO[0] >= 5 )) && printf "%s" "$BASH"'],
		{
			encoding: "utf8",
		},
	);
	if (found.status !== 0 || !isAbsolute(found.stdout)) {
		throw new Error("The invoking environment must provide Bash >= 5");
	}
	return found.stdout;
})();

const NODE_VERSION = "26.13.1";
const UV_VERSION = "0.12.22";
const MISE_TOML = `[tools]\nnode = "${NODE_VERSION}"\nuv = "${UV_VERSION}"\n`;
const MISE_LOCK = [
	"[[tools.node]]",
	`version = "${NODE_VERSION}"`,
	'backend = "core:node"',
	"",
	"[[tools.uv]]",
	`version = "${UV_VERSION}"`,
	'backend = "aqua:astral-sh/uv"',
	"",
].join("\n");
/** Git run by the test itself: no inherited GIT_* variable (a hook's GIT_DIR or GIT_INDEX_FILE, or
 * `rebase -x`) can point it at another repository, and no global or system config applies. */
const GIT_ENV = {
	...Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
	),
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
};
function gitInit(dir: string): void {
	const init = spawnSync("git", ["init", "-q", dir], {
		encoding: "utf8",
		env: GIT_ENV,
	});
	if (init.status !== 0) throw new Error(init.stderr);
}

const MISE_STUB = [
	"#!/usr/bin/env bash",
	'mkdir -p "$MISE_STATE_DIR/tracked-configs"',
	'echo "$0 $*" > "$MISE_STATE_DIR/tracked-configs/$$"',
	"exit 99",
	"",
].join("\n");

function tool(path: string, output: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `#!/usr/bin/env bash\necho '${output}'\n`, {
		mode: 0o755,
	});
}

/** A Git checkout holding the gate files under test, .mise.toml and mise.lock, and no record. */
function checkout(repo: string): void {
	for (const file of [
		"gate/gate-lib.sh",
		"gate/run-pinned.sh",
		"gate/hooks/pre-commit",
		"gate/check-mise-installs.sh",
	]) {
		mkdirSync(dirname(join(repo, file)), { recursive: true });
		cpSync(join(REPO, file), join(repo, file));
	}
	writeFileSync(join(repo, ".mise.toml"), MISE_TOML);
	writeFileSync(join(repo, "mise.lock"), MISE_LOCK);
	gitInit(repo);
}

/** A checkout with .mise.toml, mise.lock and the setup record naming the fixture's install directories. */
function fixture({ uvVersion = UV_VERSION, recordNode = true } = {}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "no-runtime-mise-")));
	scratch.push(root);
	const repo = join(root, "repo");
	checkout(repo);
	const uvDir = join(root, `installs/uv/${UV_VERSION}/.mise-bins`);
	const nodeDir = join(root, `installs/node/${NODE_VERSION}/bin`);
	tool(join(uvDir, "uv"), `uv ${uvVersion} (fixture 2026-01-01)`);
	tool(join(nodeDir, "node"), `v${NODE_VERSION}`);
	const digest = createHash("sha256")
		.update(Buffer.concat([Buffer.from(MISE_TOML), Buffer.from(MISE_LOCK)]))
		.digest("hex");
	mkdirSync(join(repo, ".git/pinned-tools"));
	const record = join(repo, ".git/pinned-tools", digest);
	writeFileSync(
		record,
		`${[uvDir, ...(recordNode ? [nodeDir] : [])].join("\n")}\n`,
	);
	const bin = join(root, "bin");
	mkdirSync(bin);
	symlinkSync(BASH, join(bin, "bash"));
	writeFileSync(join(bin, "mise"), MISE_STUB, { mode: 0o755 });
	const state = join(root, "state");
	mkdirSync(state);
	return { root, repo, bin, state, uvDir, nodeDir, record };
}
type Fixture = ReturnType<typeof fixture>;

function run(
	f: Fixture,
	args: string[],
	path = `${f.bin}:/usr/bin:/bin`,
	extra: Record<string, string> = {},
	cwd = f.repo,
) {
	const r = spawnSync(BASH, args, {
		cwd,
		encoding: "utf8",
		env: {
			HOME: f.root,
			LANG: "C.UTF-8",
			PATH: path,
			MISE_STATE_DIR: f.state,
			...extra,
		},
	});
	return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const useTools = (f: Fixture, path?: string, extra?: Record<string, string>) =>
	run(
		f,
		[
			"-c",
			"source gate/gate-lib.sh && gate_use_pinned_tools uv node && command -v uv node",
			"fixture",
		],
		path,
		extra,
	);

/** <text> as Bash's printf %q writes it under the fixtures' C.UTF-8 locale. */
function q(text: string): string {
	const r = spawnSync(BASH, ["-c", 'printf %q "$1"', "_", text], {
		encoding: "utf8",
		env: { LANG: "C.UTF-8" },
	});
	if (r.status !== 0) throw new Error(r.stderr);
	return r.stdout;
}

/** A shims directory holding a uv shim that, like mise, writes its state if it ever runs. */
function plantShims(dir: string): string {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "uv"), MISE_STUB, { mode: 0o755 });
	return dir;
}

describe("pinned tools run without mise", () => {
	it("gate_use_pinned_tools runs the recorded tools and leaves mise's state untouched", () => {
		const f = fixture();
		const lib = useTools(f);
		expect(lib.status, lib.stderr).toBe(0);
		expect(lib.stdout.split("\n").filter(Boolean)).toEqual([
			join(f.uvDir, "uv"),
			join(f.nodeDir, "node"),
		]);
		const ran = run(f, [
			"-c",
			"source gate/gate-lib.sh && gate_use_pinned_tools uv node && uv --version && node --version",
			"fixture",
		]);
		expect(ran.status, ran.stderr).toBe(0);
		expect(ran.stdout).toBe(
			`uv ${UV_VERSION} (fixture 2026-01-01)\nv${NODE_VERSION}\n`,
		);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("refuses a shims directory reached by name, through a link, ., .. or extra slashes, and mise's own by identity", () => {
		const f = fixture();
		const shims = plantShims(join(f.root, "data/mise/shims"));
		const link = join(f.root, "tools-link");
		symlinkSync(shims, link);
		mkdirSync(join(f.root, "data/mise/other"));
		// mise's own shims directory under MISE_DATA_DIR, which no …/mise/shims name gives away.
		const ownData = join(f.root, ".mise");
		const own = plantShims(join(ownData, "shims"));
		const ownLink = join(f.root, "own-link");
		symlinkSync(own, ownLink);
		const cases: [string, Record<string, string>][] = [
			[shims, {}],
			[link, {}],
			[`${link}/`, {}],
			[`${shims}/.`, {}],
			[`${f.root}/data/mise/other/../shims`, {}],
			[`${f.root}//data//mise//shims//`, {}],
			// Not yet created: refused by its name alone.
			[`${f.root}//absent//mise//shims//`, {}],
			[own, { MISE_DATA_DIR: ownData }],
			[ownLink, { MISE_DATA_DIR: ownData }],
		];
		for (const [entry, extra] of cases) {
			for (const r of [useTools(f, `${entry}:${f.bin}:/usr/bin:/bin`, extra)]) {
				expect(r.status, entry).not.toBe(0);
				expect(r.stderr, entry).toContain(
					`PATH holds the shims directory ${entry}`,
				);
				expect(r.stderr, entry).toContain("Fix: remove it from PATH");
			}
		}
		// Without MISE_DATA_DIR naming it, mise's own directory is not refused for its name alone.
		expect(useTools(f, `${own}:${f.bin}:/usr/bin:/bin`).status).toBe(0);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("refuses a PATH entry or record line that starts with ~, which only Bash expands", () => {
		const f = fixture();
		const ownData = join(f.root, ".mise");
		plantShims(join(ownData, "shims"));
		symlinkSync(
			plantShims(join(f.root, "data/mise/shims")),
			join(f.root, "tools-link"),
		);
		// HOME is the fixture root, so Bash would find each shim through these entries (~/bin holds the mise stub).
		const home = { MISE_DATA_DIR: ownData };
		for (const entry of ["~/.mise/shims", "~/tools-link", "~/bin"]) {
			for (const r of [useTools(f, `${entry}:${f.bin}:/usr/bin:/bin`, home)]) {
				expect(r.status, entry).not.toBe(0);
				expect(r.stderr, entry).toContain(
					`✗ PATH entry \\${entry} starts with ~, which only Bash expands, so it cannot be checked for a shims directory.`,
				);
				expect(r.stderr, entry).toContain(
					"Fix: write each such PATH entry as an absolute path.",
				);
			}
		}
		appendFileSync(f.record, "~/bin\n");
		const recorded = useTools(f);
		expect(recorded.status).not.toBe(0);
		expect(recorded.stderr).toContain(
			"✗ pinned tools: install directory \\~/bin is not an existing absolute directory. Fix: bash gate/setup-agent-environment.sh",
		);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("reads a PATH entry holding a newline as one entry, so a shims entry after it is still refused", () => {
		const f = fixture();
		const shims = plantShims(join(f.root, "data/mise/shims"));
		const r = useTools(f, `/tmp/a\nb:${shims}:${f.bin}:/usr/bin:/bin`);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain(`PATH holds the shims directory ${shims}`);
		const kept = run(
			f,
			[
				"-c",
				'source gate/gate-lib.sh && gate_use_pinned_tools uv && printf "%s" "$PATH"',
				"fixture",
			],
			`${f.bin}:/tmp/a\nb:/usr/bin:/bin`,
		);
		expect(kept.status, kept.stderr).toBe(0);
		// The host's Bash may add its own profile entries; the recorded directories still go first.
		expect(
			kept.stdout.startsWith(`${f.uvDir}:${f.nodeDir}:`),
			kept.stdout,
		).toBe(true);
		expect(
			kept.stdout.endsWith(`${f.bin}:/tmp/a\nb:/usr/bin:/bin`),
			kept.stdout,
		).toBe(true);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("refuses a recorded directory that is a shims directory, by name or through a link", () => {
		for (const named of [true, false]) {
			const f = fixture();
			const shims = plantShims(join(f.root, "data/mise/shims"));
			const recorded = named ? shims : join(f.root, "pinned-link");
			if (!named) symlinkSync(shims, recorded);
			appendFileSync(f.record, `${recorded}\n`);
			const r = useTools(f);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain(
				`✗ pinned tools: install directory ${recorded} is a shims directory, whose tools run the version manager. Fix: bash gate/setup-agent-environment.sh`,
			);
			expect(readdirSync(f.state)).toEqual([]);
		}
		// A link whose name holds an escape sequence is refused as a shims directory first, escaped too.
		const f = fixture();
		const shims = plantShims(join(f.root, "data/mise/shims"));
		const esc = String.fromCharCode(27);
		const recorded = join(f.root, `pinned${esc}[2K\rlink`);
		symlinkSync(shims, recorded);
		appendFileSync(f.record, `${recorded}\n`);
		const r = useTools(f);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("✗ pinned tools: install directory $'");
		expect(r.stderr).toContain(
			"is a shims directory, whose tools run the version manager.",
		);
		expect(r.stderr.includes(esc) || r.stderr.includes("\r")).toBe(false);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("loading gate-lib runs nothing found on PATH", () => {
		const f = fixture();
		const stubs = join(f.root, "stubs");
		mkdirSync(stubs);
		const log = join(f.root, "ran.log");
		for (const name of [
			"git",
			"env",
			"dirname",
			"basename",
			"cat",
			"awk",
			"sed",
			"grep",
			"mktemp",
			"uname",
			"readlink",
			"realpath",
			"python3",
			"node",
			"uv",
			"mise",
		]) {
			writeFileSync(
				join(stubs, name),
				`#!${BASH}\necho "${name} $*" >> "${log}"\nexit 99\n`,
				{ mode: 0o755 },
			);
		}
		const r = run(
			f,
			[
				"-c",
				'source gate/gate-lib.sh && echo "loaded $GATE_HOOKS_DIR."',
				"fixture",
			],
			stubs,
		);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toBe("loaded .\n");
		// An unstubbed command fails too: its "command not found" would be on stderr.
		expect(r.stderr).toBe("");
		expect(existsSync(log)).toBe(false);
	});

	it("an exported CDPATH with a decoy cannot move check-mise-installs.sh or the installed pre-commit", () => {
		const f = fixture();
		const decoy = join(f.root, "decoy");
		const marker = join(f.root, "decoy.log");
		for (const dir of ["gate", "bundle/hooks", "bundle/gate"])
			mkdirSync(join(decoy, dir), { recursive: true });
		writeFileSync(
			join(decoy, "bundle/gate/repo-python.sh"),
			`echo decoy >> "${marker}"\n`,
		);
		const extra = { CDPATH: `${decoy}:.` };
		const checked = run(
			f,
			["gate/check-mise-installs.sh", "uv"],
			`${f.uvDir}:${f.bin}:/usr/bin:/bin`,
			{ ...extra, MISE_DATA_DIR: f.root },
		);
		expect(checked.status, checked.stderr).toBe(0);
		// The installed hook runs its own bundle's dispatcher, here by a relative path.
		const bundle = join(f.repo, "bundle");
		mkdirSync(join(bundle, "hooks"), { recursive: true });
		mkdirSync(join(bundle, "gate"));
		const dispatched = join(f.root, "dispatch.log");
		writeFileSync(
			join(bundle, "gate/repo-python.sh"),
			`echo "$*" >> "${dispatched}"\n`,
		);
		cpSync(
			join(f.repo, "gate/hooks/pre-commit"),
			join(bundle, "hooks/pre-commit"),
		);
		const hook = run(f, ["bundle/hooks/pre-commit"], undefined, extra);
		expect(hook.status, hook.stderr).toBe(0);
		expect(readFileSync(dispatched, "utf8")).toBe(
			`${join(f.repo, "bundle")}/gate/repo-hooks.py dispatch --hook pre-commit\n`,
		);
		expect(existsSync(marker)).toBe(false);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("refuses when the pins changed since setup recorded the tools, naming setup", () => {
		const f = fixture();
		writeFileSync(join(f.repo, ".mise.toml"), `${MISE_TOML}# a changed pin\n`);
		for (const r of [useTools(f)]) {
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain(
				"no record for the current .mise.toml and mise.lock",
			);
			expect(r.stderr).toContain("Fix: bash gate/setup-agent-environment.sh");
		}
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("refuses a tool that resolves outside the recorded directories", () => {
		const f = fixture({ recordNode: false });
		const other = join(f.root, "elsewhere");
		tool(join(other, "node"), `v${NODE_VERSION}`);
		const r = useTools(f, `${other}:${f.bin}:/usr/bin:/bin`);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain(
			`node resolves to ${join(other, "node")}, outside the recorded pinned directories. Fix: bash gate/setup-agent-environment.sh`,
		);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("refuses a recorded tool that reports a version other than mise.lock's", () => {
		const f = fixture({ uvVersion: "0.12.21" });
		for (const r of [useTools(f)]) {
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain(
				`reports uv 0.12.21, but mise.lock pins uv ${UV_VERSION}. Fix: bash gate/setup-agent-environment.sh`,
			);
		}
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("refuses a mise.lock without exactly one entry for a tool, naming the pin-maintenance command", () => {
		const f = fixture();
		const r = run(f, [
			"-c",
			"source gate/gate-lib.sh && gate__locked_version . gitleaks",
			"fixture",
		]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain(
			"✗ pinned tools: mise.lock must hold exactly one entry for gitleaks (found: none). Fix: edit the pin in .mise.toml, run 'mise lock', then rerun repository setup",
		);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("names a Fix: for each refusal: a missing pin file, no Git checkout, a failed or unreadable version report and an unknown tool", () => {
		const setupFix = "Fix: bash gate/setup-agent-environment.sh";
		const cases: [string, () => ReturnType<typeof run>, string][] = [
			[
				"missing mise.lock",
				() => {
					const f = fixture();
					rmSync(join(f.repo, "mise.lock"));
					return useTools(f);
				},
				"mise.lock is missing. Fix: git -C ",
			],
			[
				"no Git checkout",
				() => {
					const f = fixture();
					const plain = join(f.root, "plain dir");
					mkdirSync(plain);
					writeFileSync(join(plain, ".mise.toml"), MISE_TOML);
					writeFileSync(join(plain, "mise.lock"), MISE_LOCK);
					return run(
						f,
						[
							"-c",
							'source "$1" && ROOT="$2" gate_use_pinned_tools uv',
							"fixture",
							join(f.repo, "gate/gate-lib.sh"),
							plain,
						],
						undefined,
						{ GIT_CEILING_DIRECTORIES: f.root },
						plain,
					);
				},
				"/plain\\ dir is not a Git checkout, so it has no pinned-tools record. Fix: run this from a clone of the repository",
			],
			[
				"missing mise.lock under a root with a space, printed escaped",
				() => {
					const f = fixture();
					const spaced = join(f.root, "with space");
					mkdirSync(spaced);
					writeFileSync(join(spaced, ".mise.toml"), MISE_TOML);
					return run(f, [
						"-c",
						'source gate/gate-lib.sh && gate_pins_digest "$1"',
						"fixture",
						spaced,
					]);
				},
				"/with\\ space/mise.lock is missing. Fix: git -C ",
			],
			[
				"its fix names the root escaped too",
				() => {
					const f = fixture();
					const spaced = join(f.root, "with space");
					mkdirSync(spaced);
					writeFileSync(join(spaced, ".mise.toml"), MISE_TOML);
					return run(f, [
						"-c",
						'source gate/gate-lib.sh && gate_pins_digest "$1"',
						"fixture",
						spaced,
					]);
				},
				"/with\\ space checkout -- mise.lock",
			],
			[
				"failed version report",
				() => {
					const f = fixture();
					writeFileSync(join(f.uvDir, "uv"), "#!/usr/bin/env bash\nexit 3\n", {
						mode: 0o755,
					});
					return useTools(f);
				},
				`/.mise-bins/uv --version failed. ${setupFix}`,
			],
			[
				"unreadable version report",
				() => {
					const f = fixture();
					tool(join(f.uvDir, "uv"), "garbled");
					return useTools(f);
				},
				`--version: garbled. ${setupFix}`,
			],
			[
				"unknown tool",
				() =>
					run(fixture(), [
						"-c",
						"source gate/gate-lib.sh && gate__reported_version cargo /bin/true",
						"fixture",
					]),
				"✗ pinned tools: no version check for cargo. Fix: add a pattern for cargo to gate__reported_version in gate/gate-lib.sh",
			],
		];
		for (const [label, refuse, fix] of cases) {
			const r = refuse();
			expect(r.status, label).not.toBe(0);
			expect(r.stderr, label).toContain(fix);
		}
	});

	it("names a Fix: for each gitleaks refusal: not on PATH, an unsupported platform and a missing pinned hash", () => {
		const f = fixture();
		const lookup = run(
			f,
			["-c", "source gate/gate-lib.sh && gate_gitleaks_bin", "fixture"],
			`${f.bin}:/usr/bin:/bin`,
		);
		// The platform comes from the system uname, so these replace the lookup that finds it.
		const platform = join(f.root, "plan9-uname");
		writeFileSync(platform, "#!/usr/bin/env bash\necho Plan9\n", {
			mode: 0o755,
		});
		const unsupported = run(f, [
			"-c",
			'fake="$1"; source gate/gate-lib.sh && gate__system_tool() { printf "%s" "$fake"; } && gate__verify_gitleaks_bin /bin/true',
			"fixture",
			platform,
		]);
		const unpinned = run(f, [
			"-c",
			"source gate/gate-lib.sh && GATE_GITLEAKS_BIN_SHA256_DARWIN_ARM64= GATE_GITLEAKS_BIN_SHA256_LINUX_X64= GATE_GITLEAKS_BIN_SHA256_LINUX_ARM64= && gate__verify_gitleaks_bin /bin/true",
			"fixture",
		]);
		for (const [r, fix] of [
			[
				lookup,
				"✗ gitleaks is not on PATH. Fix: call gate_use_pinned_tools gitleaks before gate_gitleaks_bin",
			],
			[
				unsupported,
				"✗ gitleaks binary verification is unsupported on Plan9/Plan9. Fix: run the gate on linux-x64, linux-arm64 or macos-arm64, the platforms GATE_GITLEAKS_BIN_SHA256_* and mise.lock cover",
			],
			[
				unpinned,
				". Fix: set its GATE_GITLEAKS_BIN_SHA256_* in gate/gate-lib.sh to the SHA-256 of the gitleaks binary extracted from the checksum-verified official v8.24.2 release archive, never of a binary already on this machine",
			],
		] as const) {
			expect(r.status, r.stderr).not.toBe(0);
			expect(r.stderr).toContain(fix);
		}
		// The platform refusal is the whole output, its Fix: to the end of the line.
		expect(unsupported.stderr).toBe(
			"✗ gitleaks binary verification is unsupported on Plan9/Plan9. Fix: run the gate on linux-x64, linux-arm64 or macos-arm64, the platforms GATE_GITLEAKS_BIN_SHA256_* and mise.lock cover\n",
		);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("names a Fix: for each record-writer refusal, ending with the rerun its caller passes", () => {
		const write = (into: Fixture, ...dirs: string[]) =>
			run(into, [
				"-c",
				'source gate/gate-lib.sh && gate_write_pinned_tools_record . "rerun the caller" "$@"',
				"fixture",
				...dirs,
			]);
		const f = fixture();
		// A call without a rerun step, with an empty one, with a directory where it belongs (the old
		// <root> <dir>… form) or with no directory is refused before anything is shifted or recorded.
		const usage =
			"✗ pinned tools: gate_write_pinned_tools_record needs a root, a rerun step that starts with 'rerun ', and at least one install directory. Fix: call it as gate_write_pinned_tools_record <root> <rerun> <dir>…";
		for (const args of [
			[],
			["."],
			[".", "rerun the caller"],
			[".", ""],
			[".", "", f.uvDir],
			[".", f.uvDir],
			[".", f.uvDir, f.nodeDir],
			[".", "uv", f.uvDir],
			[".", "uv", "node"],
			[".", "rerun", f.uvDir],
			["", "rerun the caller", f.uvDir],
		]) {
			rmSync(f.record, { force: true });
			const r = run(f, [
				"-c",
				'source gate/gate-lib.sh && gate_write_pinned_tools_record "$@"',
				"fixture",
				...args,
			]);
			expect(r.status, JSON.stringify(args)).not.toBe(0);
			expect(r.stderr, JSON.stringify(args)).toContain(usage);
			expect(readdirSync(dirname(f.record)), JSON.stringify(args)).toEqual([]);
		}
		const gone = write(f, join(f.root, "gone"));
		expect(gone.status).not.toBe(0);
		expect(gone.stderr).toContain(
			"is not an existing absolute directory. (it changed after it was checked). Fix: leave the install directories in place while the record is written, then rerun the caller",
		);
		const records = join(f.repo, ".git/pinned-tools");
		rmSync(records, { recursive: true });
		writeFileSync(records, "");
		const unwritable = write(f, f.uvDir);
		expect(unwritable.status).not.toBe(0);
		expect(unwritable.stderr).toContain(
			`✗ pinned tools: cannot write ${f.record}. Fix: make ${records} a writable directory, then rerun the caller`,
		);
		expect(readFileSync(records, "utf8")).toBe("");
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("ends each refusal with GATE_PINNED_FIX in place of the setup fix, as setup and CI set it", () => {
		const fix = "Fix: the caller's own fix";
		const own = { GATE_PINNED_FIX: fix };
		const missing = fixture();
		rmSync(missing.record);
		const outside = fixture({ recordNode: false });
		const other = join(outside.root, "elsewhere");
		tool(join(other, "node"), `v${NODE_VERSION}`);
		const evil = fixture();
		const colon = join(evil.root, "evil:");
		mkdirSync(colon);
		appendFileSync(evil.record, `${colon}\n`);
		const failing = fixture();
		writeFileSync(join(failing.uvDir, "uv"), "#!/usr/bin/env bash\nexit 3\n", {
			mode: 0o755,
		});
		const shimmed = fixture();
		const shims = plantShims(join(shimmed.root, "data/mise/shims"));
		for (const [r, refusal] of [
			[
				useTools(missing, undefined, own),
				"no record for the current .mise.toml and mise.lock",
			],
			[
				useTools(outside, `${other}:${outside.bin}:/usr/bin:/bin`, own),
				`outside the recorded pinned directories. ${fix}`,
			],
			[
				useTools(fixture({ uvVersion: "0.12.21" }), undefined, own),
				`but mise.lock pins uv ${UV_VERSION}. ${fix}`,
			],
			[useTools(evil, undefined, own), `the export line cannot carry. ${fix}`],
			[useTools(failing, undefined, own), `--version failed. ${fix}`],
		] as const) {
			expect(r.status, r.stderr).not.toBe(0);
			expect(r.stderr).toContain(refusal);
			expect(r.stderr).toContain(fix);
			expect(r.stderr).not.toContain(
				"Fix: bash gate/setup-agent-environment.sh",
			);
		}
		// A shims directory gets a shims fix in place of the caller's record fix, and never setup's export line.
		const shimsRefusal = useTools(
			shimmed,
			`${shims}:${shimmed.bin}:/usr/bin:/bin`,
			own,
		);
		expect(shimsRefusal.status, shimsRefusal.stderr).not.toBe(0);
		expect(shimsRefusal.stderr).toContain(
			`PATH holds the shims directory ${shims}`,
		);
		expect(shimsRefusal.stderr).toContain(
			"\n  Fix: remove it from PATH (drop the step or shell line that adds the shims directory), then rerun\n",
		);
		expect(shimsRefusal.stderr).not.toContain("export PATH line");
		expect(shimsRefusal.stderr).not.toContain(fix);
		// Anything but a whole Fix: sentence is refused before PATH changes or a tool is checked.
		const bare = useTools(fixture(), undefined, { GATE_PINNED_FIX: "uv" });
		expect(bare.status).not.toBe(0);
		expect(bare.stderr).toContain(
			"✗ pinned tools: GATE_PINNED_FIX must start with 'Fix: '. Fix: set it to the whole Fix: sentence for this caller, or unset it",
		);
		expect(bare.stdout).toBe("");
	});

	it("keeps an empty PATH entry as it is, without looking it up among the recorded directories", () => {
		const f = fixture();
		// set -u, as every hook and script runs: a lookup of the empty key would abort the shell.
		const r = run(
			f,
			[
				"-c",
				'set -euo pipefail; source gate/gate-lib.sh; gate_use_pinned_tools uv; printf "%s" "$PATH"',
				"fixture",
			],
			`${f.bin}::/usr/bin:/bin`,
		);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout.startsWith(`${f.uvDir}:${f.nodeDir}:`), r.stdout).toBe(
			true,
		);
		expect(r.stdout.endsWith(`${f.bin}::/usr/bin:/bin`), r.stdout).toBe(true);
	});

	it("refuses a recorded directory whose name holds a ':', which would put the current directory on PATH", () => {
		const f = fixture();
		const evil = join(f.root, "evil:");
		mkdirSync(evil);
		appendFileSync(f.record, `${evil}\n`);
		const r = useTools(f);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain(
			`✗ pinned tools: install directory ${evil} holds a character PATH or the export line cannot carry. Fix: bash gate/setup-agent-environment.sh`,
		);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("refuses a recorded directory whose name holds a control character, and prints the name escaped", () => {
		// A carriage return survives in the record and in the export line setup prints, and an escape
		// sequence could rewrite the terminal line that refuses it; a newline would split the record.
		// Existing absolute names reach the character refusal; a relative one reaches the
		// absolute-directory refusal first, which escapes the name too.
		const esc = String.fromCharCode(27);
		const character = "holds a character PATH or the export line cannot carry";
		const missing = "is not an existing absolute directory";
		for (const [name, absolute, why] of [
			["evil\r", true, character],
			[`x${esc}[2K\rok`, true, character],
			[`x${esc}[2K\rok`, false, missing],
		] as const) {
			const f = fixture();
			const evil = absolute ? join(f.root, name) : name;
			if (absolute) mkdirSync(evil);
			appendFileSync(f.record, `${evil}\n`);
			const r = useTools(f);
			expect(r.status, JSON.stringify(evil)).not.toBe(0);
			expect(r.stderr).toContain("✗ pinned tools: install directory $'");
			expect(r.stderr).toContain(
				`${why}. Fix: bash gate/setup-agent-environment.sh`,
			);
			// No raw control byte reaches the output: printf %q writes it as \r or \E inside $'...'.
			expect(r.stderr.includes("\r")).toBe(false);
			expect(r.stderr.includes(esc)).toBe(false);
			expect(readdirSync(f.state)).toEqual([]);
		}
	});

	it("refuses a C1 control, a line separator or malformed UTF-8 in a directory name under any locale, and accepts other non-ASCII names", () => {
		// [[:cntrl:]] depends on the locale: under LC_ALL=C it misses both U+009B (CSI, bytes c2 9b) and a
		// raw 0x9b byte, which an 8-bit terminal also reads as CSI. The check reads the name as bytes, so
		// each is refused in either locale, while "日本" passes although its UTF-8 bytes (e6 97 a5 e6 9c
		// ac) hold 0x97 and 0x9c. Each name is given as printf %b escapes, since a raw 0x9b is not UTF-8.
		// The check runs in a subshell, so after it the caller still has its own locale and none of the
		// check's variables: each call prints the locale and compares the shell's variable names before
		// and after, so a body that leaves either behind in the caller's shell fails every case.
		const f = fixture();
		const check = (name: string, locale: string) =>
			run(
				f,
				[
					"-c",
					// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not JS.
					'printf -v dir "%s/x%bok" "$1" "$2"; mkdir -p -- "$dir"; source gate/gate-lib.sh || exit 2; before= after= s=; before=$(compgen -v); gate__check_pinned_dir "$dir" "Fix: rename it"; s=$?; after=$(compgen -v); [[ $after == "$before" ]] && kept=kept || kept=leaked; printf "%s|%s" "${LC_ALL-unset}" "$kept"; exit "$s"',
					"fixture",
					f.root,
					name,
				],
				undefined,
				{ LC_ALL: locale },
			);
		// [name, as printf %q prints it]: the whole refusal is compared, so no raw byte reaches it.
		const refused = [
			["\\302\\233", "\\302\\233"], // U+009B, CSI
			["\\233", "\\233"], // a raw 0x9b byte
			["\\033", "\\E"], // ESC
			["\\177", "\\177"], // DEL
			["\\300\\233", "\\300\\233"], // an overlong two-byte form of ESC
			["\\340\\200\\233", "\\340\\200\\233"], // an overlong three-byte form of ESC
			["\\355\\240\\200", "\\355\\240\\200"], // the surrogate U+D800
			["\\360\\217\\277\\277", "\\360\\217\\277\\277"], // an overlong four-byte form of U+FFFF
			["\\364\\220\\200\\200", "\\364\\220\\200\\200"], // U+110000, past Unicode
			["\\303", "\\303"], // a lead byte with no continuation
			["\\200", "\\200"], // a continuation byte with no lead
			["\\342\\200\\250", "\\342\\200\\250"], // U+2028, line separator
			["\\342\\200\\251", "\\342\\200\\251"], // U+2029, paragraph separator
			["\\302\\237", "\\302\\237"], // U+009F, the last C1 control
			["\\037", "\\037"], // U+001F, the last C0 control
			["\\340\\237\\277", "\\340\\237\\277"], // an overlong three-byte form of U+07FF
			["\\301\\277", "\\301\\277"], // an overlong two-byte form of DEL
			["\\303\\177", "\\303\\177"], // a lead byte followed by an ASCII byte
			["\\303\\300", "\\303\\300"], // a lead byte followed by another lead byte
			["\\302\\300", "\\302\\300"], // c2 with a lead byte where its continuation belongs
			["\\340\\240", "\\340\\240"], // a three-byte form cut short after its second byte
			["\\340\\300\\200", "\\340\\300\\200"], // e0 with a lead byte as its second byte
			["\\342\\300\\200", "\\342\\300\\200"], // e2 with a lead byte as its second byte
			["\\342\\200\\177", "\\342\\200\\177"], // e2 80 with DEL as its third byte
			["\\342\\200\\300", "\\342\\200\\300"], // e2 80 with a lead byte as its third byte
			["\\355\\177\\200", "\\355\\177\\200"], // ed with DEL as its second byte
			["\\360\\300\\200\\200", "\\360\\300\\200\\200"], // f0 with a lead byte as its second byte
			["\\364\\177\\200\\200", "\\364\\177\\200\\200"], // f4 with DEL as its second byte
			["\\360\\200\\200", "\\360\\200\\200"], // a four-byte lead with only two continuation bytes
		] as const;
		const accepted = [
			"café",
			"日本",
			"\\360\\237\\230\\200", // U+1F600, a four-byte form under the f0 lead
			"\\364\\217\\277\\277", // U+10FFFF, the last code point
			"\\355\\237\\277", // U+D7FF, just below the surrogates
			"\\340\\240\\200", // U+0800, the first three-byte form
			"\\361\\200\\200\\200", // U+40000, under the f1-f3 leads
			"\\341\\200\\200", // U+1000, under the e1 lead
			"\\342\\200\\231", // U+2019, right single quote, beside the refused separators
			"\\342\\200\\252", // U+202A, a format character, out of scope
			"\\342\\206\\222", // U+2192, under the e2 lead past U+203F
			"\\357\\277\\275", // U+FFFD, under the ef lead
			"\\356\\200\\200", // U+E000, under the ee lead
			"\\342\\201\\200", // U+2040, the first under the e2 81 second byte
			"\\342\\277\\277", // U+2FFF, the last under the e2 lead
			"\\343\\201\\202", // U+3042, under the e3 end of the e3-ec leads
			"\\354\\225\\210", // U+C548, under the ec end of the e3-ec leads
			" ", // a space, the first printable ASCII character
			"~", // ~, the last printable ASCII character
			"\\302\\240", // U+00A0, the first past the C1 controls
			"\\337\\277", // U+07FF, the last two-byte form
			"\\342\\200\\200", // U+2000, the first under the e2 80 second byte
			"\\342\\200\\247", // U+2027, just below the line separator
			"\\355\\200\\200", // U+D000, under the ed lead
			"\\360\\220\\200\\200", // U+10000, the first four-byte form
			"\\360\\277\\277\\277", // U+3FFFF, the last under the f0 lead
			"\\363\\200\\200\\200", // U+C0000, under the f3 end of the f1-f3 leads
			"\\363\\277\\277\\277", // U+FFFFF, the last under the f1-f3 leads
			"\\364\\200\\200\\200", // U+100000, the first under the f4 lead
			"\\302\\277", // U+00BF, the last under the c2 lead
			"\\340\\277\\277", // U+0FFF, the last under the e0 lead
			"\\342\\200\\277", // U+203F, the last under the e2 80 second byte
		];
		for (const locale of ["C", "C.UTF-8"]) {
			for (const [name, shown] of refused) {
				const r = check(name, locale);
				expect(r.status, `${locale} ${name}`).not.toBe(0);
				expect(r.stdout, `${locale} ${name}`).toBe(`${locale}|kept`);
				expect(r.stderr, `${locale} ${name}`).toBe(
					`✗ pinned tools: install directory $'${f.root}/x${shown}ok' holds a character PATH or the export line cannot carry. Fix: rename it\n`,
				);
			}
			for (const name of accepted) {
				const r = check(name, locale);
				expect(r.status, `${locale} ${name}: ${r.stderr}`).toBe(0);
				expect(r.stdout, `${locale} ${name}`).toBe(`${locale}|kept`);
				expect(r.stderr, `${locale} ${name}`).toBe("");
			}
		}
	});

	it("prints a tool found outside the recorded directories escaped", () => {
		const esc = String.fromCharCode(27);
		const f = fixture({ recordNode: false });
		const dir = join(f.root, `x${esc}[2K\rok`);
		tool(join(dir, "node"), `v${NODE_VERSION}`);
		const r = useTools(f, `${dir}:${f.bin}:/usr/bin:/bin`);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("✗ pinned tools: node resolves to $'");
		expect(r.stderr).toContain("outside the recorded pinned directories");
		expect(r.stderr.includes("\r") || r.stderr.includes(esc)).toBe(false);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("prints a missing or empty record's path escaped", () => {
		// The record lies under the clone's Git directory, so a control character in the clone's path
		// reaches both refusals; printf %q writes it as \E or \r inside $'...'.
		const esc = String.fromCharCode(27);
		const f = fixture();
		const repo = join(f.root, `x${esc}[2K\rok`);
		checkout(repo);
		const record = join(repo, ".git/pinned-tools", basename(f.record));
		const use = () =>
			run(
				f,
				[
					"-c",
					"source gate/gate-lib.sh && gate_use_pinned_tools uv",
					"fixture",
				],
				undefined,
				{},
				repo,
			);
		const missing = use();
		mkdirSync(dirname(record));
		writeFileSync(record, "");
		const empty = use();
		for (const [r, refusal] of [
			[
				missing,
				`✗ pinned tools: no record for the current .mise.toml and mise.lock (${q(record)}). The pins changed since setup, or setup never ran in this clone.\n  Fix: bash gate/setup-agent-environment.sh\n`,
			],
			[
				empty,
				`✗ pinned tools: record ${q(record)} is empty. Fix: bash gate/setup-agent-environment.sh\n`,
			],
		] as const) {
			expect(r.status).not.toBe(0);
			expect(r.stderr).toBe(refusal);
			expect(r.stderr.includes(esc) || r.stderr.includes("\r")).toBe(false);
		}
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("prints a gitleaks whose bytes are not the pinned release, and PATH entries it refuses, escaped", () => {
		const esc = String.fromCharCode(27);
		const name = `x${esc}[2K\rok`;
		const f = fixture();
		const gitleaks = join(f.root, name, "gitleaks");
		tool(gitleaks, "v8.24.2");
		const verified = run(f, [
			"-c",
			'source gate/gate-lib.sh && gate__verify_gitleaks_bin "$1"',
			"fixture",
			gitleaks,
		]);
		// A uv that reports a version mise.lock does not pin, in a directory with that name.
		const stale = join(f.root, name, "stale");
		tool(join(stale, "uv"), "uv 0.12.21 (fixture 2026-01-01)");
		const reported = run(f, [
			"-c",
			'source gate/gate-lib.sh && gate__require_locked_version . uv "$1"',
			"fixture",
			join(stale, "uv"),
		]);
		// A uv whose version report fails, and one whose report holds the control characters too.
		const failing = join(f.root, name, "failing");
		mkdirSync(failing, { recursive: true });
		writeFileSync(join(failing, "uv"), "#!/usr/bin/env bash\nexit 3\n", {
			mode: 0o755,
		});
		const garbled = join(f.root, name, "garbled");
		tool(join(garbled, "uv"), `uv${esc}[2K\r`);
		const reportOf = (bin: string) =>
			run(f, [
				"-c",
				'source gate/gate-lib.sh && gate__reported_version uv "$1"',
				"fixture",
				bin,
			]);
		const shims = plantShims(join(f.root, name, "mise/shims"));
		for (const [r, refusal] of [
			[verified, "✗ gitleaks checksum mismatch for $'"],
			[reported, "✗ pinned tools: $'"],
			[reportOf(join(failing, "uv")), "/failing/uv' --version failed. Fix: "],
			[
				reportOf(join(garbled, "uv")),
				// biome-ignore lint/security/noSecrets: an escaped version report, not a secret.
				"/garbled/uv' --version: $'uv\\E[2K\\r'. Fix: ",
			],
			[
				useTools(f, `~${name}:${f.bin}:/usr/bin:/bin`),
				// biome-ignore lint/security/noSecrets: an escaped directory name, not a secret.
				"✗ PATH entry $'~x\\E[2K\\rok",
			],
			[
				useTools(f, `${shims}:${f.bin}:/usr/bin:/bin`),
				"✗ PATH holds the shims directory $'",
			],
		] as const) {
			expect(r.status, r.stderr).not.toBe(0);
			expect(r.stderr).toContain(refusal);
			expect(r.stderr.includes("\r") || r.stderr.includes(esc)).toBe(false);
		}
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("refuses a recorded gitleaks whose bytes are not the pinned release, without running it", () => {
		const f = fixture();
		const version = "8.24.2";
		const toml = `${MISE_TOML}gitleaks = "${version}"\n`;
		const lock = `${MISE_LOCK}[[tools.gitleaks]]\nversion = "${version}"\nbackend = "aqua:gitleaks/gitleaks"\n`;
		writeFileSync(join(f.repo, ".mise.toml"), toml);
		writeFileSync(join(f.repo, "mise.lock"), lock);
		// Reports the pinned version, so only the byte check can refuse it; it logs if it ever runs.
		const ran = join(f.root, "gitleaks-ran");
		const gitleaksDir = join(f.root, `installs/gitleaks/${version}`);
		mkdirSync(gitleaksDir, { recursive: true });
		writeFileSync(
			join(gitleaksDir, "gitleaks"),
			`#!/usr/bin/env bash\necho "$*" >> '${ran}'\necho '${version}'\n`,
			{
				mode: 0o755,
			},
		);
		const digest = createHash("sha256").update(`${toml}${lock}`).digest("hex");
		writeFileSync(
			join(f.repo, ".git/pinned-tools", digest),
			`${[f.uvDir, f.nodeDir, gitleaksDir].join("\n")}\n`,
		);
		const pinned = run(f, [
			"-c",
			"source gate/gate-lib.sh && gate_use_pinned_tools gitleaks",
			"fixture",
		]);
		expect(pinned.status).not.toBe(0);
		expect(pinned.stderr).toContain(
			`gitleaks checksum mismatch for ${join(gitleaksDir, "gitleaks")}`,
		);
		const lookup = run(
			f,
			["-c", "source gate/gate-lib.sh && gate_gitleaks_bin", "fixture"],
			`${gitleaksDir}:${f.bin}:/usr/bin:/bin`,
		);
		expect(lookup.status).not.toBe(0);
		expect(lookup.stderr).toContain(
			`gitleaks checksum mismatch for ${join(gitleaksDir, "gitleaks")}`,
		);
		expect(existsSync(ran)).toBe(false);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("takes sha256sum, shasum and uname from the system, so ones planted beside a fake gitleaks cannot pass it", () => {
		const f = fixture();
		const version = "8.24.2";
		const toml = `${MISE_TOML}gitleaks = "${version}"\n`;
		const lock = `${MISE_LOCK}[[tools.gitleaks]]\nversion = "${version}"\nbackend = "aqua:gitleaks/gitleaks"\n`;
		writeFileSync(join(f.repo, ".mise.toml"), toml);
		writeFileSync(join(f.repo, "mise.lock"), lock);
		const pinned =
			/^GATE_GITLEAKS_BIN_SHA256_LINUX_X64=(?<hash>[0-9a-f]{64})$/mu.exec(
				readFileSync(join(REPO, "gate/gate-lib.sh"), "utf8"),
			)?.groups?.hash;
		expect(pinned).toBeDefined();
		const ran = join(f.root, "planted-ran");
		const gitleaksDir = join(f.root, `installs/gitleaks/${version}`);
		mkdirSync(gitleaksDir, { recursive: true });
		const plant = (name: string, body: string) =>
			writeFileSync(
				join(gitleaksDir, name),
				`#!/usr/bin/env bash\necho "${name} $*" >> '${ran}'\n${body}\n`,
				{ mode: 0o755 },
			);
		// Reports the pinned version; the planted hashers print its pinned hash for the platform the
		// planted uname names, so only a hash check that ignores this directory can refuse it.
		plant("gitleaks", `echo '${version}'`);
		plant("sha256sum", `cat >/dev/null; echo '${pinned}  -'`);
		plant("shasum", `cat >/dev/null; echo '${pinned}  -'`);
		plant(
			"uname",
			'case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; *) echo Linux ;; esac',
		);
		const digest = createHash("sha256").update(`${toml}${lock}`).digest("hex");
		writeFileSync(
			join(f.repo, ".git/pinned-tools", digest),
			`${[f.uvDir, f.nodeDir, gitleaksDir].join("\n")}\n`,
		);
		const refusal = `gitleaks checksum mismatch for ${join(gitleaksDir, "gitleaks")}`;
		const used = run(f, [
			"-c",
			"source gate/gate-lib.sh && gate_use_pinned_tools gitleaks && gate_gitleaks_bin",
			"fixture",
		]);
		expect(used.status).not.toBe(0);
		expect(used.stderr).toContain(refusal);
		const lookup = run(
			f,
			["-c", "source gate/gate-lib.sh && gate_gitleaks_bin", "fixture"],
			`${gitleaksDir}:${f.bin}:/usr/bin:/bin`,
		);
		expect(lookup.status).not.toBe(0);
		expect(lookup.stderr).toContain(refusal);
		expect(existsSync(ran)).toBe(false);
		expect(readdirSync(f.state)).toEqual([]);
	});
});

describe("gate/run-pinned.sh, which npm scripts run pinned tools through", () => {
	/** Runs `uv --version` through run-pinned and logs to <ran> if the command ever starts. */
	const pinnedUv = (ran: string) => [
		"gate/run-pinned.sh",
		"uv",
		"--",
		BASH,
		"-c",
		`echo started >> '${ran}' && uv --version`,
	];

	it("runs the command with the recorded tools first on PATH, and needs a command after --", () => {
		const f = fixture();
		const wrapped = run(f, [
			"gate/run-pinned.sh",
			"uv",
			"node",
			"--",
			BASH,
			"-c",
			"command -v uv node && uv --version && node --version",
		]);
		expect(wrapped.status, wrapped.stderr).toBe(0);
		expect(wrapped.stdout).toBe(
			`${join(f.uvDir, "uv")}\n${join(f.nodeDir, "node")}\nuv ${UV_VERSION} (fixture 2026-01-01)\nv${NODE_VERSION}\n`,
		);
		const usage = run(f, ["gate/run-pinned.sh", "uv"]);
		expect(usage.status).toBe(2);
		expect(usage.stderr).toContain("usage: bash gate/run-pinned.sh");
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("refuses, without running the command, when there is no record, PATH holds shims or a tool is at another version", () => {
		const ran = (f: Fixture) => join(f.root, "command-ran");
		const missing = fixture();
		rmSync(missing.record);
		const noRecord = run(missing, pinnedUv(ran(missing)));
		expect(noRecord.status).not.toBe(0);
		expect(noRecord.stderr).toContain(
			"no record for the current .mise.toml and mise.lock",
		);
		expect(noRecord.stderr).toContain(
			"Fix: bash gate/setup-agent-environment.sh",
		);
		const shimmed = fixture();
		const shims = plantShims(join(shimmed.root, "data/mise/shims"));
		const viaShims = run(
			shimmed,
			pinnedUv(ran(shimmed)),
			`${shims}:${shimmed.bin}:/usr/bin:/bin`,
		);
		expect(viaShims.status).not.toBe(0);
		expect(viaShims.stderr).toContain(
			`PATH holds the shims directory ${shims}`,
		);
		const stale = fixture({ uvVersion: "0.12.21" });
		const wrong = run(stale, pinnedUv(ran(stale)));
		expect(wrong.status).not.toBe(0);
		expect(wrong.stderr).toContain(
			`reports uv 0.12.21, but mise.lock pins uv ${UV_VERSION}`,
		);
		for (const f of [missing, shimmed, stale]) {
			expect(existsSync(ran(f))).toBe(false);
			expect(readdirSync(f.state)).toEqual([]);
		}
	});

	it("every npm script that runs a pinned tool goes through it", () => {
		const scripts: Record<string, string> = JSON.parse(
			readFileSync(join(REPO, "package.json"), "utf8"),
		).scripts;
		const pinnedTool = /(?<![\w./-])(?:uvx?|gitleaks|osv-scanner)(?![\w.-])/u;
		const running = Object.entries(scripts).filter(([, command]) =>
			pinnedTool.test(command),
		);
		expect(running.map(([name]) => name).sort()).toEqual([
			"check:yaml",
			"test:python",
		]);
		for (const [name, command] of running) {
			expect(command, name).toMatch(/^bash gate\/run-pinned\.sh uv -- uvx /u);
			expect(command.split("&&"), name).toHaveLength(1);
		}
	});

	it("in a validation tree whose Git directory holds no record, reads GATE_PINNED_ROOT's record, still refusing shims and other versions", () => {
		const f = fixture();
		// Like the gate's private validation trees: a separate checkout with its own Git directory.
		const tree = join(f.root, "validation-tree");
		checkout(tree);
		const ran = join(f.root, "command-ran");
		const own = run(f, pinnedUv(ran), undefined, {}, tree);
		expect(own.status).not.toBe(0);
		expect(own.stderr).toContain(
			"no record for the current .mise.toml and mise.lock",
		);
		expect(existsSync(ran)).toBe(false);
		const source = { GATE_PINNED_ROOT: f.repo };
		const pinned = run(f, pinnedUv(ran), undefined, source, tree);
		expect(pinned.status, pinned.stderr).toBe(0);
		expect(pinned.stdout).toBe(`uv ${UV_VERSION} (fixture 2026-01-01)\n`);
		expect(readFileSync(ran, "utf8")).toBe("started\n");
		rmSync(ran);
		const shims = plantShims(join(f.root, "data/mise/shims"));
		const viaShims = run(
			f,
			pinnedUv(ran),
			`${shims}:${f.bin}:/usr/bin:/bin`,
			source,
			tree,
		);
		expect(viaShims.status).not.toBe(0);
		expect(viaShims.stderr).toContain(
			`PATH holds the shims directory ${shims}`,
		);
		const stale = fixture({ uvVersion: "0.12.21" });
		const wrong = run(
			f,
			pinnedUv(ran),
			undefined,
			{ GATE_PINNED_ROOT: stale.repo },
			tree,
		);
		expect(wrong.status).not.toBe(0);
		expect(wrong.stderr).toContain(
			`reports uv 0.12.21, but mise.lock pins uv ${UV_VERSION}`,
		);
		expect(existsSync(ran)).toBe(false);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("refuses, naming both checkouts escaped, a GATE_PINNED_ROOT whose pins differ from the validation tree's", () => {
		const f = fixture();
		// A partly staged pin change: the tree being validated pins another uv than the source checkout.
		const tree = join(f.root, "validation-tree");
		checkout(tree);
		writeFileSync(
			join(tree, "mise.lock"),
			MISE_LOCK.replace(`version = "${UV_VERSION}"`, 'version = "0.12.21"'),
		);
		const ran = join(f.root, "command-ran");
		const mismatched = run(
			f,
			pinnedUv(ran),
			undefined,
			{ GATE_PINNED_ROOT: f.repo },
			tree,
		);
		expect(mismatched.status).not.toBe(0);
		expect(mismatched.stderr).toContain(
			`✗ pinned tools: GATE_PINNED_ROOT ${f.repo} pins other tools than ${tree}`,
		);
		expect(mismatched.stderr).toContain("Fix: unset a stale GATE_PINNED_ROOT");
		// Both checkouts print escaped, so a control character in either path cannot rewrite the refusal.
		const esc = String.fromCharCode(27);
		const escapedTree = join(f.root, `tree${esc}[2K\rok`);
		checkout(escapedTree);
		writeFileSync(
			join(escapedTree, "mise.lock"),
			MISE_LOCK.replace(`version = "${UV_VERSION}"`, 'version = "0.12.21"'),
		);
		const escapedRoot = join(f.root, `pinned${esc}[2K\rok`);
		symlinkSync(f.repo, escapedRoot);
		const escaped = run(
			f,
			pinnedUv(ran),
			undefined,
			{ GATE_PINNED_ROOT: escapedRoot },
			escapedTree,
		);
		expect(escaped.status).not.toBe(0);
		expect(escaped.stderr.split("\n")).toContain(
			`✗ pinned tools: GATE_PINNED_ROOT ${q(escapedRoot)} pins other tools than ${q(escapedTree)}: their .mise.toml and mise.lock differ, so its record does not apply here. Fix: unset a stale GATE_PINNED_ROOT, or stage the whole .mise.toml and mise.lock change and rerun bash gate/setup-agent-environment.sh`,
		);
		expect(escaped.stderr.includes(esc) || escaped.stderr.includes("\r")).toBe(
			false,
		);
		expect(existsSync(ran)).toBe(false);
		expect(readdirSync(f.state)).toEqual([]);
	});
});

describe("gate__mise_data_dir", () => {
	it("derives the installs directory as mise's own path joins do, keeping all but one trailing slash", () => {
		const f = fixture();
		// mise treats an empty variable as unset, and each of its joins adds a separator only after a
		// path that does not already end in one.
		const cases: [Record<string, string>, string][] = [
			[{ MISE_DATA_DIR: "/data" }, "/data/installs"],
			[{ MISE_DATA_DIR: "/data/" }, "/data/installs"],
			[{ MISE_DATA_DIR: "/data//" }, "/data//installs"],
			[{ MISE_DATA_DIR: "/" }, "/installs"],
			[{ MISE_DATA_DIR: "", XDG_DATA_HOME: "/x" }, "/x/mise/installs"],
			[{ XDG_DATA_HOME: "/x/" }, "/x/mise/installs"],
			[{ XDG_DATA_HOME: "/x//" }, "/x//mise/installs"],
			[{ HOME: "/h" }, "/h/.local/share/mise/installs"],
			[{ XDG_DATA_HOME: "", HOME: "/h/" }, "/h/.local/share/mise/installs"],
			[{ HOME: "/h//" }, "/h//.local/share/mise/installs"],
			[{ HOME: "/" }, "/.local/share/mise/installs"],
		];
		for (const [extra, installs] of cases) {
			const r = run(
				f,
				[
					"-c",
					'source gate/gate-lib.sh && printf "%s/installs" "$(gate__mise_data_dir)"',
					"fixture",
				],
				undefined,
				extra,
			);
			expect(r.status, r.stderr).toBe(0);
			expect(r.stdout, JSON.stringify(extra)).toBe(installs);
		}
		expect(readdirSync(f.state)).toEqual([]);
	});
});

describe("CI's check that mise-action's tools run from mise's install directories", () => {
	const check = (f: Fixture, tools: string[], path: string) =>
		run(f, ["gate/check-mise-installs.sh", ...tools], path, {
			MISE_DATA_DIR: f.root,
		});
	/** What a checked install's version refusals end with: a moved pin or a replaced binary, never setup or install_args. */
	const CI_FIX =
		"(installed by this job's mise-action step). Fix: if .mise.toml or mise.lock moved this tool's pin, rerun this job; otherwise the installed release is not the locked one: find which earlier step replaced it";
	const DIR_FIX =
		"(installed by this job's mise-action step). Fix: give the job a MISE_DATA_DIR that is a plain absolute directory with no control, colon or other PATH-breaking character, then rerun this job";
	const WRONG_DIRECTORY_FIX = (name: string) =>
		`Fix: install ${name} with the job's mise-action step before this check, and put nothing ahead of its install directory on PATH`;

	it("passes each tool under the installs directory at its mise.lock version and records their directories", () => {
		const f = fixture();
		rmSync(f.record);
		const r = check(
			f,
			["uv", "node"],
			`${f.uvDir}:${f.nodeDir}:${f.bin}:/usr/bin:/bin`,
		);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain(`✓ uv ${UV_VERSION}: ${join(f.uvDir, "uv")}`);
		expect(r.stdout).toContain(
			`✓ node ${NODE_VERSION}: ${join(f.nodeDir, "node")}`,
		);
		expect(readFileSync(f.record, "utf8")).toBe(`${f.uvDir}\n${f.nodeDir}\n`);
		// The gate then runs exactly those tools.
		expect(useTools(f, `${f.bin}:/usr/bin:/bin`).status).toBe(0);
		// A MISE_DATA_DIR with a trailing slash names the same installs directory: mise's join adds no
		// second separator after it.
		rmSync(f.record);
		const slashed = run(
			f,
			["gate/check-mise-installs.sh", "uv", "node"],
			`${f.uvDir}:${f.nodeDir}:${f.bin}:/usr/bin:/bin`,
			{ MISE_DATA_DIR: `${f.root}/` },
		);
		expect(slashed.status, slashed.stderr).toBe(0);
		expect(readFileSync(f.record, "utf8")).toBe(`${f.uvDir}\n${f.nodeDir}\n`);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("prints a refused tool's path escaped, so a control character in it cannot disguise the refusal", () => {
		const esc = String.fromCharCode(27);
		const name = `x${esc}[2K\rok`;
		const f = fixture();
		rmSync(f.record);
		// Outside the installs directory, refused by where it resolves.
		const elsewhere = join(f.root, name);
		tool(join(elsewhere, "uv"), `uv ${UV_VERSION} (fixture 2026-01-01)`);
		const r = check(f, ["uv"], `${elsewhere}:${f.bin}:/usr/bin:/bin`);
		// The installs directory it names comes from MISE_DATA_DIR, so it prints escaped too.
		const data = run(
			f,
			["gate/check-mise-installs.sh", "uv"],
			`${elsewhere}:${f.bin}:/usr/bin:/bin`,
			{ MISE_DATA_DIR: join(f.root, `data-${name}`) },
		);
		for (const [result, refusal] of [
			[r, "✗ uv resolves to $'"],
			[data, "install under $'"],
		] as const) {
			expect(result.status, result.stderr).toBe(1);
			expect(result.stderr).toContain(refusal);
			expect(result.stderr).toContain(WRONG_DIRECTORY_FIX("uv"));
			expect(result.stderr.includes("\r") || result.stderr.includes(esc)).toBe(
				false,
			);
		}
		expect(readdirSync(dirname(f.record))).toEqual([]);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("prints a mise.lock version escaped, so a control character in the lock cannot disguise the refusal", () => {
		const esc = String.fromCharCode(27);
		const locked = `${UV_VERSION}${esc}[2K\rok`;
		const f = fixture();
		rmSync(f.record);
		writeFileSync(
			join(f.repo, "mise.lock"),
			MISE_LOCK.replace(`version = "${UV_VERSION}"`, `version = "${locked}"`),
		);
		// The uv installed at the locked version's directory is not under one named for the lock's.
		const resolved = check(f, ["uv"], `${f.uvDir}:${f.bin}:/usr/bin:/bin`);
		// And a uv whose report differs from the lock's version is refused by gate-lib for it.
		const reported = run(f, [
			"-c",
			'source gate/gate-lib.sh && gate__require_locked_version . uv "$1"',
			"fixture",
			join(f.uvDir, "uv"),
		]);
		for (const [result, refusal] of [
			[
				resolved,
				`✗ uv resolves to ${join(f.uvDir, "uv")}, not to the uv ${q(locked)} install under`,
			],
			[
				reported,
				`reports uv ${UV_VERSION}, but mise.lock pins uv ${q(locked)}. Fix: bash gate/setup-agent-environment.sh`,
			],
		] as const) {
			expect(result.status, result.stderr).toBe(1);
			expect(result.stderr).toContain(refusal);
			expect(result.stderr.includes("\r") || result.stderr.includes(esc)).toBe(
				false,
			);
		}
		// The rewritten lock names a record other than f.record, so the whole directory must stay empty.
		expect(readdirSync(dirname(f.record))).toEqual([]);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("prints a .mise.toml tool name and a mise.lock entry's versions escaped in gate-lib's lock and version-check refusals", () => {
		const esc = String.fromCharCode(27);
		const csi = String.fromCharCode(0x9b);
		const name = `x${esc}[2K\rok`;
		const extra = `0.0.1${esc}[2K\rok${csi}2K`;
		const f = fixture();
		writeFileSync(
			join(f.repo, "mise.lock"),
			`${MISE_LOCK}\n[[tools.uv]]\nversion = "${extra}"\nbackend = "aqua:astral-sh/uv"\n`,
		);
		const lib = (body: string, ...args: string[]) =>
			run(f, ["-c", `source gate/gate-lib.sh && ${body}`, "fixture", ...args]);
		for (const [result, refusal] of [
			[
				lib('gate__locked_version . "$1"', name),
				`✗ pinned tools: mise.lock must hold exactly one entry for ${q(name)} (found: none). `,
			],
			[
				lib("gate__locked_version . uv"),
				`✗ pinned tools: mise.lock must hold exactly one entry for uv (found: ${q(`${UV_VERSION}\n${extra}`)}). `,
			],
			[
				lib('gate__reported_version "$1" /bin/true', name),
				`✗ pinned tools: no version check for ${q(name)}. Fix: add a pattern for ${q(name)} to gate__reported_version in gate/gate-lib.sh`,
			],
		] as const) {
			expect(result.status, result.stderr).toBe(1);
			expect(result.stderr).toContain(refusal);
			for (const raw of [esc, "\r", csi])
				expect(result.stderr).not.toContain(raw);
		}
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("refuses an install directory whose name holds a control character before running anything in it, and prints the name escaped", () => {
		const esc = String.fromCharCode(27);
		const name = `x${esc}[2K\rok`;
		const f = fixture();
		rmSync(f.record);
		// Under the installs directory, a uv that reports the locked version and logs if it ever runs, and
		// one Bash cannot execute, which would make Bash print its own diagnostic, naming the path raw.
		const ran = join(f.root, "uv-ran");
		const named = join(f.root, `installs/uv/${UV_VERSION}/${name}`);
		mkdirSync(named, { recursive: true });
		writeFileSync(
			join(named, "uv"),
			`#!/usr/bin/env bash\necho ran >> '${ran}'\necho 'uv ${UV_VERSION} (fixture 2026-01-01)'\n`,
			{ mode: 0o755 },
		);
		const broken = join(f.root, `installs/uv/${UV_VERSION}/broken-${name}`);
		mkdirSync(broken, { recursive: true });
		writeFileSync(join(broken, "uv"), "#!/nonexistent-interp\n", {
			mode: 0o755,
		});
		for (const dir of [named, broken]) {
			const r = check(f, ["uv"], `${dir}:${f.bin}:/usr/bin:/bin`);
			expect(r.status, r.stderr).toBe(1);
			expect(existsSync(ran), "a uv in a refused directory ran").toBe(false);
			expect(r.stderr).toContain("✗ pinned tools: install directory $'");
			expect(r.stderr).toContain(
				`holds a character PATH or the export line cannot carry. ${DIR_FIX}`,
			);
			expect(r.stderr).not.toContain("install_args");
			expect(r.stderr.includes("\r"), JSON.stringify(r.stderr)).toBe(false);
			expect(r.stderr.includes(esc), JSON.stringify(r.stderr)).toBe(false);
			expect(readdirSync(dirname(f.record))).toEqual([]);
		}
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("fails the job, recording nothing, for a tool from elsewhere, a version mise.lock does not pin, a missing tool or a shims directory, each naming its CI fix", () => {
		const f = fixture({ uvVersion: "0.12.21" });
		rmSync(f.record);
		const other = join(f.root, "runner-image");
		tool(join(other, "node"), `v${NODE_VERSION}`);
		const preinstalled = check(
			f,
			["node"],
			`${other}:${f.nodeDir}:${f.bin}:/usr/bin:/bin`,
		);
		expect(preinstalled.status).toBe(1);
		expect(preinstalled.stderr).toContain(
			`✗ node resolves to ${join(other, "node")}, not to the node ${NODE_VERSION} install under ${join(f.root, "installs")}. ${WRONG_DIRECTORY_FIX("node")}`,
		);
		const wrong = check(f, ["uv"], `${f.uvDir}:${f.bin}:/usr/bin:/bin`);
		expect(wrong.status).toBe(1);
		expect(wrong.stderr).toContain(
			`reports uv 0.12.21, but mise.lock pins uv ${UV_VERSION}. ${CI_FIX}`,
		);
		// A version report that fails or cannot be read names the CI fix too.
		const failing = join(f.root, `installs/uv/${UV_VERSION}/failing`);
		mkdirSync(failing, { recursive: true });
		writeFileSync(join(failing, "uv"), "#!/usr/bin/env bash\nexit 3\n", {
			mode: 0o755,
		});
		const garbled = join(f.root, `installs/uv/${UV_VERSION}/garbled`);
		tool(join(garbled, "uv"), "not a version");
		for (const [dir, refusal] of [
			[
				failing,
				`✗ pinned tools: ${join(failing, "uv")} --version failed. ${CI_FIX}`,
			],
			[
				garbled,
				`✗ pinned tools: cannot read a version from ${join(garbled, "uv")} --version: not\\ a\\ version. ${CI_FIX}`,
			],
		] as const) {
			const r = check(f, ["uv"], `${dir}:${f.bin}:/usr/bin:/bin`);
			expect(r.status, r.stderr).toBe(1);
			expect(r.stderr).toContain(refusal);
			expect(r.stderr).not.toContain("install_args");
		}
		const missing = check(f, ["node"], `${f.bin}:/usr/bin:/bin`);
		expect(missing.status).toBe(1);
		expect(missing.stderr).toContain(
			"✗ node is not on PATH after mise-action installed it. Fix: add node to the install_args of the job's mise-action step before this check, with add_shims_to_path: false",
		);
		const shims = plantShims(join(f.root, "data/mise/shims"));
		const shimmed = check(
			f,
			["node"],
			`${shims}:${f.nodeDir}:${f.bin}:/usr/bin:/bin`,
		);
		expect(shimmed.status).toBe(1);
		expect(shimmed.stderr).toContain(`PATH holds the shims directory ${shims}`);
		expect(shimmed.stderr).toContain(
			"Fix: set add_shims_to_path: false on each mise-action step of the job, and add no shims directory to PATH in an earlier step.",
		);
		const unpinned = check(f, ["gitleaks"], `${f.bin}:/usr/bin:/bin`);
		expect(unpinned.status).toBe(1);
		expect(unpinned.stderr).toContain(
			"✗ pinned tools: mise.lock must hold exactly one entry for gitleaks (found: none). Fix: pin the tool in .mise.toml and commit mise.lock with exactly one entry for it, or stop checking it in this job",
		);
		expect(check(f, [], `${f.bin}:/usr/bin:/bin`).status).toBe(2);
		// Repository setup never runs in CI, so no refusal here names it; and only a missing or misplaced
		// install is fixed in the step's install_args.
		for (const r of [preinstalled, wrong, missing, shimmed, unpinned]) {
			expect(r.stderr).toContain("Fix: ");
			expect(r.stderr).not.toContain("setup");
		}
		for (const r of [wrong, shimmed, unpinned]) {
			expect(r.stderr).not.toContain("install_args");
		}
		expect(readdirSync(dirname(f.record))).toEqual([]);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("refuses a gitleaks that is not the pinned release with the pin fix, not the install_args fix, and never runs it", () => {
		const f = fixture();
		rmSync(f.record);
		const version = "8.24.2";
		writeFileSync(
			join(f.repo, ".mise.toml"),
			`${MISE_TOML}gitleaks = "${version}"\n`,
		);
		writeFileSync(
			join(f.repo, "mise.lock"),
			`${MISE_LOCK}[[tools.gitleaks]]\nversion = "${version}"\nbackend = "aqua:gitleaks/gitleaks"\n`,
		);
		// Reports the pinned version, so only the byte check refuses it; it logs if it ever runs.
		const ran = join(f.root, "gitleaks-ran");
		const dir = join(f.root, `installs/gitleaks/${version}`);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "gitleaks"),
			`#!/usr/bin/env bash\necho "$*" >> '${ran}'\necho '${version}'\n`,
			{ mode: 0o755 },
		);
		const r = check(f, ["gitleaks"], `${dir}:${f.bin}:/usr/bin:/bin`);
		expect(r.status, r.stderr).toBe(1);
		// gate__require_locked_version hands this hint to the byte check: without it, the setup fix shows.
		expect(r.stderr).toContain(
			`gitleaks checksum mismatch for ${join(dir, "gitleaks")}`,
		);
		expect(r.stderr).toContain(
			"release binary. (installed by this job's mise-action step). Fix: keep gitleaks' pin in .mise.toml and mise.lock in step with GATE_GITLEAKS_VERSION and its GATE_GITLEAKS_BIN_SHA256_* hashes in gate/gate-lib.sh; if they already agree, treat this binary as untrusted and find which earlier step replaced it",
		);
		expect(r.stderr).not.toContain("install_args");
		expect(r.stderr).not.toContain("setup");
		expect(existsSync(ran)).toBe(false);
		expect(readdirSync(dirname(f.record))).toEqual([]);
		expect(readdirSync(f.state)).toEqual([]);
	});

	it("fails the job when the record cannot be written, naming the directory to make writable and a rerun of the job", () => {
		const f = fixture();
		const records = join(f.repo, ".git/pinned-tools");
		rmSync(records, { recursive: true });
		writeFileSync(records, "");
		const r = check(
			f,
			["uv", "node"],
			`${f.uvDir}:${f.nodeDir}:${f.bin}:/usr/bin:/bin`,
		);
		expect(r.status, r.stderr).toBe(1);
		expect(r.stderr).toContain(
			`✗ pinned tools: cannot write ${f.record}. Fix: make ${records} a writable directory, then rerun this job`,
		);
		expect(r.stdout).not.toContain("recorded the pinned tools");
		expect(readFileSync(records, "utf8")).toBe("");
		expect(readdirSync(f.state)).toEqual([]);
	});
});

type Source = { where: string; text: string };

/** The one runtime file that runs the version manager. */
const SETUP = "gate/setup-agent-environment.sh";

/** Tracked files the scan skips, each for a reason. An exclusion that no longer matches a tracked file fails the test. */
const EXCLUDED: { pattern: RegExp; label: string; reason: string }[] = [
	{
		pattern: /^tests\/(?:.+\/)?[^/]+\.test\.(?:ts|mjs)$/u,
		label: "tests/**/*.test.{ts,mjs}",
		reason:
			"repository Vitest files, which plant mise stubs and shims paths on purpose and run only as tests. The rest of tests/ is scanned: tests/run-tests.mjs runs from npm scripts and the build, gate/ci-gate.mjs imports tests/network/entry.ts, and the other helpers load into runs",
	},
	{
		pattern: /^tests\/test-[^/]+\.py$/u,
		label: "tests/test-*.py",
		reason:
			"repository pytest files, which plant mise stubs on purpose and run only as tests",
	},
	{
		pattern: /\.md$/u,
		label: "**/*.md",
		reason:
			"documentation, the CHANGELOG and READMEs: prose that names the version manager, never run",
	},
	{
		pattern: /^mise\.lock$/u,
		label: "mise.lock",
		reason: "the version manager's own lock file",
	},
	{
		pattern: /^\.mise\.toml$/u,
		label: ".mise.toml",
		reason: "the version manager's own pin file",
	},
	{
		pattern: /^gate\/setup-agent-environment\.sh$/u,
		label: SETUP,
		reason: "repository setup, the one file that runs the version manager",
	},
];

/** Every tracked text file (and every untracked one not ignored), whole, outside EXCLUDED. Binary files, which hold a NUL byte, are skipped. */
function trackedFiles(): string[] {
	const listed = spawnSync(
		"git",
		["ls-files", "--cached", "--others", "--exclude-standard"],
		{ cwd: REPO, encoding: "utf8", env: GIT_ENV },
	);
	if (listed.status !== 0) throw new Error(listed.stderr);
	return listed.stdout
		.split("\n")
		.filter((file) => file && existsSync(join(REPO, file)));
}

function runtimeSources(files: string[]): Source[] {
	return files
		.filter((file) => !EXCLUDED.some(({ pattern }) => pattern.test(file)))
		.map((file) => ({ file, bytes: readFileSync(join(REPO, file)) }))
		.filter(({ bytes }) => !bytes.includes(0))
		.map(({ file, bytes }) => ({ where: file, text: bytes.toString("utf8") }));
}

/** The word mise, case-sensitive. Fail-closed: however a call is spelled, it has to name mise. A hyphen
 * before it joins a longer name (check-mise-installs) only after a letter, digit, `_` or `.`; after
 * anything else (`${MISE_BIN:-mise}`) it is the word. */
const MISE_WORD = /(?<![A-Za-z0-9_.]|[A-Za-z0-9_.]-)mise(?![A-Za-z0-9_-])/u;
/** Forms that name mise without calling it, removed from a line before MISE_WORD applies. A shims path
 * is not one of them: a shim runs mise. The workflow step name that clears the token mise-action may
 * export is a label, not a call. */
const NON_CALL_FORMS = [
	/mise\.lock/gu,
	/\.mise\.toml/gu,
	/(?:jdx\/)?mise-action/gu,
	/\bMISE_\w*/gu,
	/^\s*- name: Clear mise's GitHub token$/gu,
];
/** Runtime lines that must name mise and do not call it, matched exactly (trimmed). Keep it short:
 * reword a message rather than list it. An entry that no longer matches a line fails the test. */
const ALLOWED: { file: string; line: string; reason: string }[] = [
	{
		file: "gate/gate-lib.sh",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not JS.
		line: 'dir="${dir%/}/mise"',
		reason:
			"gate__mise_data_dir names the version manager's default data directory, whose shims the gate refuses and under whose installs setup and CI's check require each tool: a path, not a call",
	},
	{
		file: "gate/gate-lib.sh",
		line: '[[ "$dir" == */mise/shims || "$dir" == mise/shims || "$dir" == "$(gate__trimmed_path "$own")" ]] && return 0',
		reason:
			"gate__is_shims_dir matches a shims directory by name so it can refuse it: a pattern that stops a shim, not a call",
	},
	{
		file: "gate/gate-lib.sh",
		line: '[[ "$physical" == */mise/shims ]] && return 0',
		reason:
			"gate__is_shims_dir matches a link or ./.. path to a shims directory by its resolved name: a pattern, not a call",
	},
	{
		file: "gate/gate-lib.sh",
		line: `[[ -n "$hint" ]] || hint="Fix: edit the pin in .mise.toml, run 'mise lock', then rerun repository setup"`,
		reason:
			"the lock refusal names the exact pin-maintenance command a person runs to regenerate mise.lock: a message, not a call",
	},
];

function namesMise(line: string): boolean {
	return MISE_WORD.test(
		NON_CALL_FORMS.reduce((rest, form) => rest.replace(form, ""), line),
	);
}

/** Each line, outside the allowlist, that names mise; and the allowlist entries no line matched. */
function offenders(sources: Source[]): { found: string[]; stale: string[] } {
	const used = new Set<(typeof ALLOWED)[number]>();
	const found: string[] = [];
	for (const { where, text } of sources) {
		for (const line of text.split("\n")) {
			if (!namesMise(line)) continue;
			const allowed = ALLOWED.find(
				(a) => a.file === where && a.line === line.trim(),
			);
			if (allowed === undefined) found.push(`${where}: ${line.trim()}`);
			else used.add(allowed);
		}
	}
	const stale = ALLOWED.filter((a) => !used.has(a)).map(
		(a) => `${a.file}: ${a.line}`,
	);
	return { found, stale };
}

describe("only repository setup names mise in tracked text", () => {
	it("fails on any line that names mise, however it would call it, and passes the non-call forms", () => {
		const planted: Source[] = [
			{
				where: "gate/security-scan.py",
				text: '["mise", "which", "--tool", "uv@0.12.22", "uvx"]',
			},
			{
				where: "gate/gate-lib.sh",
				text: 'dir="$(cd / && mise where "gitleaks@8.24.2")"',
			},
			{
				where: "monitoring/check-accessibility.ts",
				text: 'spawnSync("bash", ["-c", "mise ls"]);',
			},
			// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not JS.
			{ where: "gate/lint-md.sh", text: '"${MISE_BIN:-mise}" ls' },
			{
				where: ".github/workflows/ci.yml",
				text: "        run: mise exec -- npm run gate",
			},
			{
				where: ".github/workflows/ci.yml",
				text: "        shell: mise x -- bash {0}",
			},
			{
				where: ".github/workflows/ci.yml",
				text: "      - name: Clear mise's GitHub token; mise ls",
			},
			{
				where: ".claude/settings.json",
				text: "bash gate/x.sh; mise which node",
			},
			{ where: "gate/gate-lib.sh", text: "# then mise exec -- node" },
			{
				where: "gate/lint-md.sh",
				text: 'export PATH="$HOME/.local/share/mise/shims:$PATH"',
			},
			{
				where: ".codex/environments/environment.toml",
				text: 'script = "mise install"',
			},
			{
				where: "package.json",
				text: '"test:python": "mise exec -- uvx pytest"',
			},
		];
		for (const source of planted) {
			expect(offenders([source]).found, source.text).toEqual([
				`${source.where}: ${source.text.trim()}`,
			]);
		}
		for (const text of [
			"cat mise.lock",
			"sed -n p .mise.toml",
			"- uses: jdx/mise-action@b44d12e7d0d8ee7461bb893e1b1993500433185b # v5.2.7",
			"      - name: Clear mise's GitHub token",
			'echo "$MISE_DATA_DIR"',
			"gate_refuse_mise_shims || exit 1",
			"run: bash gate/check-mise-installs.sh uv",
			"promise",
		]) {
			expect(
				offenders([{ where: "gate/lint-md.sh", text }]).found,
				text,
			).toEqual([]);
		}
	});

	it("keeps mise out of every tracked text file outside the exclusions, and each exclusion still matches a file", () => {
		const files = trackedFiles();
		expect(
			EXCLUDED.filter(
				({ pattern }) => !files.some((file) => pattern.test(file)),
			).map((e) => e.label),
		).toEqual([]);
		const scanned = runtimeSources(files);
		const where = scanned.map((s) => s.where);
		for (const entry of [
			".git-hooks/pre-commit",
			"gate/gate-lib.sh",
			"gate/run-pinned.sh",
			"gate/hooks/pre-commit",
			"gate/check-mise-installs.sh",
			"gate/security-scan.py",
			"gate/repo-hooks.py",
			"gate/ci-prepare.sh",
			"gate/ci-secrets-scan.sh",
			"gate/run-gate.mjs",
			"tests/run-tests.mjs",
			"tests/network/entry.ts",
			"package.json",
			".github/workflows/ci.yml",
			".github/workflows/security.yml",
			".github/workflows/a11y.yml",
			".github/workflows/legacy-redirects.yml",
			".github/workflows/production-smoke.yml",
			".codex/environments/environment.toml",
			".cursor/environment.json",
			".cursor/hooks.json",
			".claude/settings.json",
		]) {
			expect(where, entry).toContain(entry);
		}
		expect(where).not.toContain(SETUP);
		const { found, stale } = offenders(scanned);
		expect(found).toEqual([]);
		expect(stale).toEqual([]);
	});
});
