"""Read-only comparison of a tested archive with the checked-out revision."""
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def digest(file):
    return sha256(file.read_bytes()).hexdigest()


def inspect(directory):
    root = Path(__file__).resolve().parents[1]
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
    require(os.environ.get("GITHUB_SHA", commit) == commit, "source revision mismatch")
    archive, = directory.glob("*.tgz")
    checksum = digest(archive)
    require((directory / "SHA256SUMS").read_text() == f"{checksum}  {archive.name}\n", "archive mismatch")
    source = json.loads((root / "package.json").read_bytes())
    inventory = directory / "framework.cdx.json"
    sbom = json.loads(inventory.read_bytes())
    component = sbom["metadata"]["component"]
    lock = json.loads((root / "package-lock.json").read_bytes())
    require(sbom["bomFormat"] == "CycloneDX" and component["bom-ref"] == source["name"] + "@" + source["version"]
            and component["version"] == source["version"], "wrong SBOM identity")
    require(source["license"] == lock["packages"][""]["license"] == "MIT"
            and [item["license"]["id"] for item in component["licenses"]] == ["MIT"]
            and (root / "LICENSE").read_text().startswith("MIT License"), "review license changes")
    # This package currently ships no npm dependencies. A new dependency
    # requires explicit inventory and license policy review.
    require(list(lock["packages"]) == [""] and sbom["components"] == [] and
            not any(source.get(section) for section in ("dependencies", "optionalDependencies",
                    "devDependencies", "peerDependencies", "bundledDependencies")), "review new dependencies")
    listing, = json.loads(subprocess.check_output(
        ["npm", "pack", "--dry-run", "--ignore-scripts", "--json"], cwd=root))
    expected = {item["path"] for item in listing["files"]}
    require({"LICENSE", "package.json", "AI_ENTRYPOINT.md", "engine/registries/editor-capabilities.js"} <= expected,
            "missing distribution files")
    tracked = set(subprocess.check_output(["git", "ls-files", "-z"], cwd=root).decode().split("\0"))
    require(expected <= tracked, "untracked distribution file")
    subprocess.run(["git", "diff", "--quiet", "HEAD", "--", "."], cwd=root, check=True)
    with tarfile.open(archive, "r:gz") as package:
        for member in package:
            name = member.name.removeprefix("package/")
            require(member.name == "package/" + name and member.isfile() and name in expected, "unexpected member")
            expected.remove(name)
            local = root / name
            require(member.size == local.stat().st_size and package.extractfile(member).read() == local.read_bytes(),
                    "distribution bytes differ from checked-out source")
    require(not expected, "incomplete distribution")
    return dict(schemaVersion=1, source=commit, version=source["version"], archive=archive.name,
                sha256=checksum, sbom=digest(inventory), license=digest(root / "LICENSE"),
                support=digest(root / "engine/registries/editor-capabilities.js"),
                node=subprocess.check_output(["node", "-v"], text=True).strip(),
                run=os.environ.get("GITHUB_RUN_ID"), approval=False)


if __name__ == "__main__":
    print(json.dumps(inspect(Path(sys.argv[1])), indent=2))
