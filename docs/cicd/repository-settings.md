# Repository settings (owner action) (E12-1, E12-7)

These are repository administration, so they are **not done by the assistant**. The owner runs them once (or sets the same options in the web interface). Replace `OWNER/REPO` with the repository.

## 1. Branch protection for `main`

Require a pull request and these status checks, up to date with `main`, and block force pushes and deletion:

```sh
gh api -X PUT repos/OWNER/REPO/branches/main/protection --input - <<'JSON'
{
  "required_status_checks": {
    "strict": true,
    "contexts": [
      "format", "lint", "typecheck", "test", "build", "database",
      "agent-smoke (ubuntu-latest)", "agent-smoke (windows-latest)",
      "agent-package (ubuntu-latest)", "agent-package (windows-latest)",
      "images", "docker-agent", "smoke", "audit", "security-exceptions"
    ]
  },
  "enforce_admins": false,
  "required_pull_request_reviews": { "required_approving_review_count": 1 },
  "restrictions": null,
  "allow_force_pushes": false,
  "allow_deletions": false
}
JSON
```

Add `coverage` only after its gate is enforcing, and `codeql` and `dependency-review` only after each has run once on a pull request (a required check that never reports blocks every merge).

## 2. Security features

Settings, Code security: enable **secret scanning**, **push protection**, **Dependabot alerts** and **Dependabot security updates**. The repository is public, so all of these are available.

Also turn on the **Dependency graph** (Settings, Code security) and then add the repository **variable** `DEPENDENCY_REVIEW` = `true`: the `dependency-review` workflow is skipped until then (it fails on a repository without the graph).

## 3. Environments (see `environments-and-secrets.md`)

Settings, Environments: create `dev` and `production`; on `production` add a **required reviewer** (the owner) and restrict deployment to `main` and tags `v*`.

## 4. Verify

`gh api repos/OWNER/REPO/branches/main/protection -q .required_status_checks.contexts` lists the checks; a pull request with a failing check must show the merge as blocked.
