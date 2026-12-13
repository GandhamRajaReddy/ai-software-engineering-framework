# Repository governance

The versioned configuration in `.github/rulesets/main.json` is ready to import into GitHub. A file in the repository does **not** activate branch protection. Confirm the live settings after applying it.

## Enable Dependency Graph

An administrator opens **Settings → Security and quality → Advanced Security → Dependency Graph → Enable**. Wait for GitHub to analyze the manifests, then run Dependency Security Review on a genuine pull request. A skipped check on a push to `main` does not verify dependency review.

## Protect main

Import `.github/rulesets/main.json` under **Settings → Rules → Rulesets**, or use an authenticated GitHub CLI with repository administration permission. Inspect existing rules first to avoid creating a duplicate:

```bash
gh api repos/GandhamRajaReddy/ai-software-engineering-framework/rulesets
gh api --method POST repos/GandhamRajaReddy/ai-software-engineering-framework/rulesets \
  --input .github/rulesets/main.json
gh api repos/GandhamRajaReddy/ai-software-engineering-framework/rules/branches/main
```

The rules require a pull request, an up-to-date branch, the aggregate **Required Production Qualification**, and both **package (22)** and **package (24)** checks. They block force pushes and deletion. The required checks are bound to GitHub Actions, whose app ID was verified from this repository's check runs. No additional reviewer is required for the single-maintainer setup, and no bypass actor is configured. Add independent human review when another maintainer is available.

The aggregate must continue to fail if dependency review fails on a pull request. Fix the repository setting or the reported dependency issue; do not change the aggregate to accept a failed review. Before merging, inspect checks on the exact current head and confirm the branch is current with `main`.

Obsolete branches can be removed after confirming `main..branch` has no unique commits. Branch cleanup is optional and does not replace branch protection.

## References

- [GitHub: enabling Dependency Graph](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/secure-your-dependencies/enable-dependency-graph)
- [GitHub: creating a repository ruleset](https://docs.github.com/en/rest/repos/rules#create-a-repository-ruleset)
- [GitHub: available rules](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)
