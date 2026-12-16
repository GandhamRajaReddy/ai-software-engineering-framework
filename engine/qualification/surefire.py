"""Read one direct Maven Surefire report without retaining logs or JVM properties."""
import hashlib
import re
import stat
from xml.etree import ElementTree


def require(value):
    if not value:
        raise ValueError("incomplete or nonpassing Surefire execution")


def observe(path, suite, required, started_ns):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and 0 < info.st_size <= 2_097_152)
    require(info.st_mtime_ns >= started_ns and 0 < len(required) <= 2000 and len(set(required)) == len(required))
    raw = path.read_bytes()
    data = raw.decode("utf-8")
    require("<!" not in data.replace("<![CDATA[", "") and "\0" not in data and len(raw) == info.st_size)
    root = ElementTree.fromstring(data)
    require(root.tag == "testsuite" and root.get("name") == suite and root.get("tests") == str(len(required)))
    require(root.get("flakes", "0") == "0")
    require(all(root.get(key) == "0" for key in ("failures", "errors", "skipped")))
    require(not (root.text or "").strip())
    cases = []
    for element in root:
        require(not (element.tail or "").strip())
        if element.tag == "properties" and not cases:
            require(all(p.tag == "property" and not len(p) for p in element))
            continue
        require(element.tag == "testcase" and element.get("classname") == suite and
                element.get("name") in required and re.fullmatch(r"[0-9]{1,6}(\.[0-9]+)?", element.get("time", "")))
        require(set(element.attrib) == {"name", "classname", "time"} and not (element.text or "").strip())
        require(all(child.tag in ("system-out", "system-err") and not len(child) for child in element))
        cases.append(element.get("name"))
    require(sorted(cases) == sorted(required))
    return dict(schemaVersion=1, reportDigest=hashlib.sha256(raw).hexdigest(),
                cases=[suite + "::" + name for name in cases], productionQualified=False)
