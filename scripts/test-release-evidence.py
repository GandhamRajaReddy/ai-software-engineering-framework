"""Mutate copies only, never the archive being qualified."""
import json
from pathlib import Path
import runpy
import shutil
import sys
from tempfile import TemporaryDirectory

inspect = runpy.run_path(str(Path(__file__).with_name("release-evidence.py")))["inspect"]
source = Path(sys.argv[1])
with TemporaryDirectory() as tmp:
    directory = Path(tmp) / "candidate"
    shutil.copytree(source, directory)
    inventory = directory / "framework.cdx.json"
    for error in ["wrong SBOM identity", "review license changes", "archive mismatch"]:
        data = json.loads((source / inventory.name).read_bytes())
        if error == "wrong SBOM identity":
            data["metadata"]["component"]["version"] = "0.0.0-invalid"
        elif error == "review license changes":
            data["metadata"]["component"]["licenses"] = []
        else:
            (directory / "SHA256SUMS").write_text("invalid")
        inventory.write_text(json.dumps(data))
        try:
            inspect(directory)
        except ValueError as exc:
            if str(exc) != error:
                raise
        else:
            raise AssertionError(error)
print("Rejected mismatched SBOM, missing license and incorrect checksum.")
