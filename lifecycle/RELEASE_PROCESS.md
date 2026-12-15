# Controlled framework releases

The working distribution path is a reviewed GitHub checkout or an archive built from an identified revision. A green branch, the package's version field, and a local `npm pack` result do not by themselves publish a GitHub Release or npm package.

## Qualification before distribution

1. Use a pull request against protected `main`. Keep the required production qualification and Node 22/24 package checks enforced. Require every applicable check, including dependency review on the pull request and the installed native-editor specimen replay.
2. Record the resulting source commit, package manifest/version, environment, complete test results and known limits. Retain failed attempts and corrections. Review changes to authority boundaries, workflow permissions, scanner exceptions and dependencies explicitly.
3. Build the distributable from a clean checkout of that exact revision using the locked development environment. Run `npm run lint`, `npm test`, `npm run test:package`, and the applicable Docker and editor-product qualifications. Existing CI may provide the exact-revision evidence; do not claim a local Docker run when Docker was unavailable.
4. Run `npm pack --json --pack-destination <artifact-directory>` and calculate SHA-256 for the resulting archive. Inspect `npm pack --dry-run --json` to ensure no credentials, product workspaces, private configuration, test-output directories or controller authority enter the package.
5. Install that exact archive in a clean directory and verify the documented entry point and supported commands. The Node 22 and 24 package qualification jobs retain their tested archives with `SHA256SUMS`. Locally, set `ASEF_PACKAGE_EVIDENCE_DIR` to an absolute output directory before running `npm run test:package` to retain the same files. Retain its digest with the qualification results. An independently rebuilt archive can have a different package digest; verify and distribute the archive that was actually qualified.

## Publication

The maintainer selects a version appropriate to compatibility changes, updates the manifest/lockfile, and submits that change through the same required checks. Native editor report schema changes and retired commands require migration notes; installed pinned workspaces are not silently upgraded.

After qualification, create a protected version tag and a GitHub Release for the exact commit. Attach the qualified archive, its checksum, release notes, supported-profile statement, migration procedure, and links to retained CI evidence. Enable the platform's immutable-release controls when available and configured. Do not overwrite a published tag or package version; issue a new version for corrections.

Publishing to a package registry is a separate authorized operation using its configured trusted publishing/credential mechanism. Build/test jobs should not receive publishing credentials. This document and the tag-triggered package workflow do not claim that a release, immutable-release setting, registry publication, SBOM, or build attestation has already been created.

## Support boundaries

Use [SECURITY.md](../SECURITY.md) for vulnerability reports, [CONTRIBUTING.md](../CONTRIBUTING.md) for changes, and [OWNERSHIP.md](../OWNERSHIP.md) for review ownership. The native editor workflow produces ordinary development observations; the standalone `node-http-single-host-v1` controller has a separate immutable-image acceptance and operator-approval procedure. Release notes must preserve that distinction.
