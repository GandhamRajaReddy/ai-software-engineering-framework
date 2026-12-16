"""Supply a write-sealed, process-lifetime reviewer fixture to the installed CLI."""
import fcntl
import json
import os
from pathlib import Path
import subprocess

root = Path(__file__).parent
contract = json.loads((root / "reviewer.json").read_bytes())
contract["schemaVersion"] = 2
contract["requirementIds"].append("REQ-002")
contract["journeys"].insert(0, json.loads((root / "booking.json").read_bytes()))

with os.fdopen(os.memfd_create("asef-review", os.MFD_ALLOW_SEALING), "wb") as review:
    review.write(json.dumps(contract).encode())
    review.flush()
    filename = f"/proc/{os.getpid()}/fd/{review.fileno()}"
    subprocess.run(["node", "-e", """
      const { readReviewerFile } = require('./engine/editor/reviewer-contract');
      require('node:assert/strict').throws(() => readReviewerFile('.', process.argv[1]), /fully sealed/);
    """, filename], check=True)
    fcntl.fcntl(review, fcntl.F_ADD_SEALS, fcntl.F_SEAL_WRITE | fcntl.F_SEAL_SHRINK |
                fcntl.F_SEAL_GROW | fcntl.F_SEAL_SEAL)
    try:
        with open(filename, "ab") as attempt:
            attempt.write(b"altered")
    except PermissionError:
        pass
    else:
        raise AssertionError("reviewer input remained writable")
    subprocess.run(["npm", "run", "test:dynamic"], check=True,
                   env=dict(os.environ, ASEF_BOOKING_REVIEW=filename))
