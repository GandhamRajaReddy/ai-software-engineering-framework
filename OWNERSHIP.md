# Maintainer and review ownership

The current repository maintainer is **Gandham Raja Reddy**
([@GandhamRajaReddy](https://github.com/GandhamRajaReddy),
gandhamrajareddy2@gmail.com), as identified in the package metadata.

This document assigns review responsibility; it does not grant GitHub permissions
or claim an independent reviewer is already available.

| Area | Review responsibility |
| --- | --- |
| Entry point, platform bridges, editor workflow, skills | Maintainer: verify one shared lifecycle, instruction preservation, relevant context, and evidence limits. |
| Budgets, persistence, leases, provider execution | Maintainer; seek independent review of crash recovery, accounting, ownership, and replay changes. |
| Isolation, evidence, operator identity, deployment and recovery | Maintainer; seek independent review of trust-boundary and release-policy changes. |
| CI, dependencies, scanner exceptions | Maintainer: review upstream identity, exact pins, changed scope, and qualification results. |
| Security reports and disclosure | Maintainer through the contact process in [SECURITY.md](SECURITY.md). |
| Release proposals and publication | Maintainer: verify the exact commit, package digest, qualification evidence, and release authorization. |

The single-maintainer process may use self-review. Do not describe it as an
independent security review. Add named reviewers and adjust repository review
requirements when another accountable maintainer joins. Keep branch protection
and required checks active; this document does not change those settings.

No contributor, coding agent, or generated application should obtain production
authority solely because it authored code or reported passing local checks.
