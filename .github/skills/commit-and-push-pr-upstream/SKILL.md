---
name: commit-and-push-pr-upstream
description: Manually commit the current branch's changes, open or update an upstream pull request, repair failing checks, and merge after required CI passes.
user-invocable: true
disable-model-invocation: true
---

# Commit, PR, and Merge

Use only when the user explicitly invokes this skill to ship the current branch. Invocation authorizes a scoped commit, upstream push, pull request to `main`, focused CI repairs, and merge. Do not tag or publish a release.

1. Inspect the branch, worktree, remote, and existing PR. Preserve unrelated changes, ignored data, and secrets; clarify scope if changes cannot be safely attributed. Never push directly to `main`.
2. Coordinate focused local validation with `testing-manager`. Commit only the agreed changes on the current branch, following `AGENTS.md`.
3. Hand the authorized push, PR creation or update, CI monitoring, and merge to `release-manager`, using `medassist-release-handoff` and `medassist-release-ci-monitoring`. Reuse an existing PR when appropriate.
4. If checks fail, identify the cause and coordinate a focused repair with the appropriate owner. Validate the fix locally, then have `release-manager` push it and recheck all required gates on the new head.
5. Merge only when current-head required checks and mergeability satisfy the repository gate. Have `release-manager` verify the PR is `MERGED`; report the PR link, final checks, and any remaining blockers. If CI or repairs cannot be completed within repository bounds, report the operation as incomplete.

Follow `AGENTS.md` for ownership, permissions, repair limits, branch protection, and traceability. Do not bypass required reviews or checks.
