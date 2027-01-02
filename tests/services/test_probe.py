from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "engine/qualification"))
from async_services import qualify, wait_until


class Probe(unittest.TestCase):
    def run_probe(self, final=(1, 2, 1), denial="denied", second=("completed", 1)):
        delivered = 0
        events = iter([("completed", 1), second])

        def submit():
            nonlocal delivered
            delivered += 1

        def observe():
            return [(0, 0, 0), (0, 0, 0), (1, 1, 1), (1, 1, 1), final, final, final]

        state = iter(observe())
        return qualify(submit=submit, queued=lambda: delivered == 1, recover=lambda: None,
                       snapshot=lambda: next(state),
                       read_event=lambda actor: next(events) if actor == "owner" else denial)

    def test_requires_committed_row(self):
        for final in [(1, 2, 2), (1, 2, 0), (0, 2, 1)]:
            with self.assertRaisesRegex(RuntimeError, "duplicate"):
                self.run_probe(final=final)

    def test_rejects_unauthorized_and_stale_events(self):
        with self.assertRaisesRegex(RuntimeError, "unauthorized"):
            self.run_probe(denial="completed")
        with self.assertRaisesRegex(RuntimeError, "reconnect"):
            self.run_probe(second=("pending", 0))

    def test_rejects_coerced_counts_and_realtime_values(self):
        for final in [(True, 2, 1), (1, 2.0, 1), (1, 2, True)]:
            with self.subTest(final=final), self.assertRaisesRegex(RuntimeError, "counter"):
                self.run_probe(final=final)
        with self.assertRaisesRegex(RuntimeError, "reconnect"):
            self.run_probe(second=("completed", True))

    def test_observer_must_return_boolean_before_deadline(self):
        with self.assertRaisesRegex(RuntimeError, "boolean"):
            wait_until(lambda: "not queued")
        with patch("async_services.monotonic", side_effect=[0, 1, 2]):
            with self.assertRaises(TimeoutError):
                wait_until(lambda: True, timeout=2)

    def test_timeout_and_success_scope(self):
        with self.assertRaises(TimeoutError):
            wait_until(lambda: False, timeout=0)
        self.assertFalse(self.run_probe()["productionQualified"])


if __name__ == "__main__":
    unittest.main()
