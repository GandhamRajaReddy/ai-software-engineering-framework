"""Exercise the adapter on the current clean build and negative controls."""
import json
import sys
import tempfile
from pathlib import Path
from xml.etree import ElementTree as xml

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from engine.qualification.surefire import observe

suite = "asef.ReservationTest"
expected = ["commitsOnce", "rejectsAnonymous", "rejectsWrongOwner"]
report = Path(__file__).parent / "target/surefire-reports" / f"TEST-{suite}.xml"
start = Path(sys.argv[1]).stat().st_mtime_ns
result = observe(report, suite, expected, start)


def reject(path, since=start):
    try:
        observe(path, suite, expected, since)
    except ValueError:
        return
    raise AssertionError("invalid Surefire evidence accepted")


reject(report, report.stat().st_mtime_ns + 1)
with tempfile.TemporaryDirectory() as temp:
    altered = Path(temp) / "invalid.xml"
    for change in ("missing", "duplicate", "skipped", "error", "failure", "flakyFailure", "flakes"):
        root = xml.parse(report).getroot()
        first, second, _ = root.findall("testcase")
        if change == "missing":
            root.remove(first)
        elif change == "duplicate":
            first.set("name", second.get("name"))
        elif change == "flakes":
            root.set(change, "1")
        else:
            xml.SubElement(first, change)
        xml.ElementTree(root).write(altered, encoding="utf-8")
        reject(altered)
print(json.dumps(result))
