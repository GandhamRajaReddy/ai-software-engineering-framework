"""Trusted probe for a single synthetic job. Keep credentials and payloads out of evidence."""
from time import monotonic, sleep


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def wait_until(observe, timeout=20):
    deadline = monotonic() + timeout
    while monotonic() < deadline:
        ready = observe()
        require(type(ready) is bool, "observer must return a boolean")
        if monotonic() >= deadline:
            break
        if ready:
            return
        sleep(0.05)
    raise TimeoutError("service observation expired")


def qualify(*, submit, queued, recover, snapshot, read_event):
    """Adapters operate on one fresh idempotency key and independent durable reads."""
    def counts():
        values = snapshot()
        require(type(values) is tuple and len(values) == 3 and
                all(type(value) is int and value >= 0 for value in values),
                "invalid durable counters")
        return values

    def completed(event):
        return (type(event) is tuple and event == ("completed", 1)
                and type(event[1]) is int)

    require(counts() == (0, 0, 0), "dirty fixture")
    submit()
    wait_until(queued)
    require(counts() == (0, 0, 0), "work committed before worker recovery")
    recover()
    # Tuple fields are provider timeouts, completed deliveries, durable effects.
    wait_until(lambda: counts()[1] >= 1)
    require(counts() == (1, 1, 1), "retry did not commit exactly once")
    submit()
    wait_until(lambda: counts()[1] >= 2)
    require(counts() == (1, 2, 1), "duplicate changed committed effect")
    for actor in ("anonymous", "wrong-owner"):
        require(read_event(actor) == "denied", "unauthorized realtime delivery")
    require(completed(read_event("owner")) and completed(read_event("owner")), "reconnect mismatch")
    require(counts() == (1, 2, 1), "durable state changed after reconnect")
    return dict(schemaVersion=1, timeouts=1, deliveries=2, effects=1, denials=2,
                reconnected=True, productionQualified=False)
