# Controlled framework releases

The working distribution path is a reviewed GitHub checkout or an archive built from an identified revision. A green branch, the package's version field, and a local `npm pack` result do not by themselves publish a GitHub Release or npm package.

## Qualification before distribution

1. Use a pull request against protected `main`. Keep the required production qualification and Node 22/24 package checks enforced. Require every applicable check, including dependency review on the pull request and the installed native-editor specimen replay.
2. Record the resulting source commit, package manifest/version, environment, complete test results and known limits. Retain failed attempts and corrections. Review changes to authority boundaries, workflow permissions, scanner exceptions and dependencies explicitly.
3. Build the distributable from a clean checkout of that exact revision using the locked development environment. Run `npm run lint`, `npm test`, `npm run test:package`, and the applicable Docker and editor-product qualifications. Existing CI may provide the exact-revision evidence; do not claim a local Docker run when Docker was unavailable.
4. Run `npm pack --json --pack-destination <artifact-directory>` and calculate SHA-256 for the resulting archive. Inspect `npm pack --dry-run --json` to ensure no credentials, product workspaces, private configuration, test-output directories or controller authority enter the package.
5. Install that exact archive in a clean directory and verify the documented entry point and supported commands. The Node 22 and 24 package qualification jobs retain their tested archives with `SHA256SUMS`. Locally, set `ASEF_PACKAGE_EVIDENCE_DIR` to an absolute output directory before running `npm run test:package` to retain the same files. Retain its digest with the qualification results. An independently rebuilt archive can have a different package digest; verify and distribute the archive that was actually qualified.

## Publication

The maintainer selects a version appropriate to compatibility changes, updates the manifest/lockfile, and submits that change through the same required checks. Provide migration notes for editor report schema changes and retired commands. Existing pinned editor workspaces retain their installed version.

After qualification, create a protected `v<version>` tag for the exact commit. The package workflow checks the corresponding `main` push CI and package runs, including `Required Production Qualification`. Each tag job retrieves the checksum-verified archive retained by its matching Node 22 or 24 job on `main` and reruns clean installation on those bytes. Missing or expired artifacts block qualification. Complete qualification on the exact revision with retained artifacts before publication.

Create the GitHub Release after the tag jobs pass. Attach the qualified archive, its checksum, release notes, supported-profile statement, migration procedure, and links to retained CI evidence. Enable the platform's immutable-release controls when available and configured. Issue a new release and version for corrections.

Publishing to a package registry is a separate authorized operation using its configured trusted publishing/credential mechanism. Build/test jobs should not receive publishing credentials. This document and the tag-triggered package workflow do not claim that a release, immutable-release setting, registry publication, SBOM, or build attestation has already been created.

## Support boundaries

Use [SECURITY.md](../SECURITY.md) for vulnerability reports, [CONTRIBUTING.md](../CONTRIBUTING.md) for changes, and [OWNERSHIP.md](../OWNERSHIP.md) for review ownership. The native editor workflow produces ordinary development observations; the standalone `node-http-single-host-v1` controller has a separate immutable-image acceptance and operator-approval procedure. Release notes must preserve that distinction.

### First distribution

For this repository only, pushing the authorized `v1.0.0` tag triggers publication after both tag package jobs succeed. The publication job checks that the tag and main still resolve to the same commit and compares the Node 24 archive and checksum against the protected-main artifact. Only this job has repository write permission. It runs without a source checkout and publishes the archive, checksum, npm inventory and release notes. Other version tags retain the manual publication procedure.

## Post-v1 candidate checks (ASEF-114)

Both package jobs compare the archive's complete member list and bytes with a
clean checkout and the npm pack inventory. Untracked files, links, extra or
missing members, mismatched CycloneDX package identity and unexpected npm
licenses block the job. Adding npm dependencies requires a reviewed update to
the current zero-dependency policy. Review vendored content, Python, container
and other external runtime licenses separately. The npm SBOM covers npm scope.

Keep the package job's `qualification.json` with the archive, SHA256SUMS and
SBOM. It binds their hashes to the checkout, license, support registry, Node
version and workflow run. This record is unsigned. Verify the GitHub run and
protected revision independently before authorizing a release.

The job downloads the published v1.0.0 archive and pins its exact SHA-256 before
offline installation. Rehearse locally with
`bash scripts/rehearse-upgrade.sh <published-v1.tgz> <candidate.tgz>`.
The current installer rejects an older snapshot missing required framework
files or carrying a different pin. Preserve the original project and toolchain.
Initialize a fresh sibling, port reviewed product files and repeat all applicable
checks. Roll back by reopening the untouched original with its prior CLI.
The rehearsal compares file hashes and reads both workflows. It performs no
in-place state migration or database rollback. Future versions still require
release approval and their own protected tag. The existing v1 release is unchanged.
