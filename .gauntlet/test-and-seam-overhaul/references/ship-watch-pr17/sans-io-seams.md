# Reference: Injectable Sans-I/O Boundaries (`jsolly/ship-watch` PR #17)

Source: [`jsolly/ship-watch` PR #17](https://github.com/jsolly/ship-watch/pull/17) (`watchers/clock.py`, `watchers/http_transport.py`, `watchers/ships/store.py`).

## Pattern 1: Tiny Explicit Clock Seam (`watchers/clock.py`)

Production code defaults to `DEFAULT_CLOCK` at the edge; pure domain logic and state loaders accept `clock: Clock` explicitly so tests never monkey-patch global timers or wall clocks.

```python
"""Injectable wall, monotonic, and timezone-aware clock seam."""
from __future__ import annotations

from datetime import datetime, tzinfo
import time as _time
from typing import Final, Protocol


class Clock(Protocol):
    """Minimal time source for wall, monotonic, and aware datetime reads."""

    def time(self) -> float: ...

    def monotonic(self) -> float: ...

    def now(self, tz: tzinfo | None = None) -> datetime: ...


class SystemClock:
    """Production clock delegating directly to Python's system time functions."""

    __slots__ = ()

    def time(self) -> float:
        return _time.time()

    def monotonic(self) -> float:
        return _time.monotonic()

    def now(self, tz: tzinfo | None = None) -> datetime:
        return datetime.now(tz)


DEFAULT_CLOCK: Final[Clock] = SystemClock()
```

## Pattern 2: Minimal Explicit Transport Contract (`watchers/http_transport.py`)

Networked clients depend only on a minimal typed protocol rather than patching global HTTP stacks or inspecting library internals.

```python
class HttpResponse(Protocol):
    """Minimal streaming HTTP response contract shared across all watcher clients."""

    @property
    def status(self) -> int: ...

    @property
    def headers(self) -> Mapping[str, str]: ...

    def stream(self, amt: int) -> Iterator[bytes]: ...

    def close(self) -> None: ...


class HttpTransport(Protocol):
    """Injectable HTTPS transport seam modeled on explicit backend boundaries."""

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        body: bytes | None = None,
        timeout: float = 15.0,
        decode_content: bool = False,
    ) -> HttpResponse: ...

    def close(self) -> None: ...
```

## Pattern 3: Thin Persistence Boundary + Fail-Closed Loader (`watchers/ships/store.py`)

Disk I/O sits behind a small `StateStore` adapter; validation and recovery run against the injected store, budgets, and clock, failing loudly on invalid or held state.

```python
class FileStateStore:
    """Atomic JSON state and heartbeat persistence backed by local files."""

    def __init__(self, state_path: Path, heartbeat_path: Path) -> None:
        self._state_path = state_path
        self._heartbeat_path = heartbeat_path

    @property
    def state_path(self) -> Path:
        return self._state_path

    def read_state_text(self, limit: int) -> str:
        return budgets.read_bounded(self._state_path, limit)

    def write_state(self, state: WatcherState) -> None:
        atomic_write_json(self._state_path, state)

    def write_heartbeat(self, heartbeat: Mapping[str, object]) -> None:
        atomic_write_json(self._heartbeat_path, heartbeat)


def load_validated_state(
    store: StateStore,
    *,
    budgets_cfg: StateBudgets = DEFAULT_BUDGETS,
    clock: Clock = DEFAULT_CLOCK,
) -> WatcherState:
    """Load and validate persisted watcher state; missing file starts a fresh baseline."""
    try:
        contents = store.read_state_text(budgets_cfg.max_state_bytes)
    except FileNotFoundError:
        return {
            "ships": {},
            "static": {},
            "meta": {"created": iso_et(clock=clock)},
        }
    except budgets.StateHeld as exc:
        hold_state(store.state_path, exc)
    parsed: object = json.loads(contents)
```
