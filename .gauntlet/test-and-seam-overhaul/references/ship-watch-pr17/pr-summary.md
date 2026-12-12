# Reference: `jsolly/ship-watch` PR #17 Craft Summary

Source: [`jsolly/ship-watch` PR #17](https://github.com/jsolly/ship-watch/pull/17) (merged 2026-12-12, 134 files changed).

## What Made PR #17 the Craft Bar

1. **Sans-I/O monolith breakup:** Split a 2,095-line stateful monolith (`watcher.py`) into focused, pure Sans-I/O domain modules (`models.py`, `ais.py`, `motion.py`, `berth.py`, `countdowns.py`, `payloads.py`, `transit.py`), explicit I/O boundaries (`store.py`, `stream.py`), and a thin orchestrator (`watcher.py`). Fixed real timing, atomicity, and shutdown-race bugs exposed by the breakup.
2. **Fail-closed durability and invariants:** Enforced invariants at the boundary with strict validation and explicit fail-closed errors instead of silent fallthroughs or swallowed states; emitted side-effectful logs strictly post-commit.
3. **Zero quarantined test seams or xfails:** Replaced all 71 quarantined test seams with explicit native boundaries (`Clock`, `HttpTransport`, `WebSocketBackend`, `StateStore`, `StateBudgets`, `SupervisorConfig`, CLI flags, and `${VAR:-default}` overrides). Final suite ran 173 TypeScript tests + 605 watcher tests with 0 failed and 0 xfailed.
4. **100% strict static typing:** Expanded strict type checking to 100% of files (59/59 Python files under strict Pyright) with zero `Any` and zero `# type: ignore` suppressions.
5. **Retired legacy white-box suites and full CI green:** Deleted superseded white-box test harnesses and passed every lint, type, static-analysis, security, and test gate with zero warnings and zero review findings.
