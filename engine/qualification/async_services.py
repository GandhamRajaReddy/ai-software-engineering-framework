"""Trusted probe for a single synthetic job. Keep credentials and payloads out of evidence."""
from time import monotonic, sleep


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def wait_until(observe, timeout=20):
    deadline = monotonic() + timeout
    while monotonic() < deadline:
        if observe():
            return
        sleep(0.05)
    raise TimeoutError("service observation expired")


def qualify(*, submit, queued, recover, snapshot, read_event):
    """Adapters operate on one fresh idempotency key and independent durable reads."""
    require(snapshot() == (0, 0, 0), "dirty fixture")
    submit()
    wait_until(queued)
    require(snapshot() == (0, 0, 0), "work committed before worker recovery")
    recover()
    # Tuple fields are provider timeouts, completed deliveries, durable effects.
    wait_until(lambda: snapshot()[1] >= 1)
    require(snapshot() == (1, 1, 1), "retry did not commit exactly once")
    submit()
    wait_until(lambda: snapshot()[1] >= 2)
    require(snapshot() == (1, 2, 1), "duplicate changed committed effect")
    for actor in ("anonymous", "wrong-owner"):
        require(read_event(actor) == "denied", "unauthorized realtime delivery")
    first = read_event("owner")
    require(first == ("completed", 1) and read_event("owner") == first, "reconnect mismatch")
    require(snapshot() == (1, 2, 1), "durable state changed after reconnect")
    return dict(schemaVersion=1, timeouts=1, deliveries=2, effects=1, denials=2,
                reconnected=True, productionQualified=False)
