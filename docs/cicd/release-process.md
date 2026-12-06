# Versioning, release, images and agent artifacts (E12-4, E12-5, E12-6)

Decision Y. One product version, from the Git tag `vX.Y.Z` on `main` (SemVer; `-rc.N`, `-beta.N`, `-alpha.N` for prereleases). The agent's version (`apps/agent/package.json` and `apps/agent/src/version.ts`, kept equal by a test) must equal the tag. The API contract version is the path (`/api/v1`) and is tracked separately in `compatibility.md`.

## 1. Cutting a release

1. `main` is green; no open S1 or S2 (`docs/testing/strategy.md`).
2. `node infrastructure/release/bump-version.mjs minor` (or `patch`, `major`, or an exact `1.2.3`); move the changes from "Unreleased" to a new `## [1.2.3] - date` section of `CHANGELOG.md`; open a pull request; merge it.
3. Tag the merge commit on `main`: `git tag -a v1.2.3 -m "v1.2.3" && git push origin v1.2.3` (**owner**). Hotfixes branch from the tag and are merged back.
4. The `release` workflow runs. Read it; a failed scan stops the release and is fixed or excepted (`pipeline.md`), never skipped.
5. Review the **draft** release (notes from the changelog, the archives, `SHA256SUMS`, the SBOMs), then publish it (**owner**).
6. Deploy by hand: `deployment-procedure.md`.

To try the pipeline without a tag: Actions, `release`, Run workflow, `dry_run` true. It builds and scans everything and uploads the SBOMs and archives as run artifacts; it pushes and releases nothing.

## 2. What the workflow checks and produces

| Job       | Does                                                                                                                                                                                                                                                                                      |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verify`  | The tag is a version; the agent's versions equal it; `CHANGELOG.md` has a non-empty section for it; the tagged commit is on `main`; every other check on that commit passed                                                                                                               |
| `images`  | Builds `smd-api`, `smd-worker`, `smd-web`, `smd-agent`; Trivy (high and critical, fixed only; the expiring exceptions apply); a CycloneDX SBOM per image; pushes `ghcr.io/<owner>/<name>:<version>` and `:sha-<12 hex>` (**never `latest`**); attests the provenance of each image digest |
| `agent`   | Builds the Linux and Windows x64 archives with the pinned Node runtime, the manifest and the per-archive checksum file (`package-agent.mjs`)                                                                                                                                              |
| `release` | Combines one `SHA256SUMS` (archives and SBOMs, verified), attests the archives, and creates a **draft** release with the changelog section                                                                                                                                                |

Permissions: `contents: read` by default; `packages: write` only in `images`; `contents: write` only in `release`; `id-token` and `attestations` only where an attestation is made. The workflow uses only `GITHUB_TOKEN`: no other secret.

## 3. Verifying a download (for operators)

```sh
sha256sum -c SHA256SUMS                                  # the archive matches the published sums
gh attestation verify smd-agent-<version>-linux-x64.tar.gz --repo OWNER/REPO    # built by this repository's workflow
gh attestation verify oci://ghcr.io/OWNER/smd-api:<version> --repo OWNER/REPO   # the image digest likewise
```

There is **no Authenticode signature** in release 1 (decision W): on Windows the integrity checks are the checksum and the attestation.

## 4. Not verified

The `release` workflow has never run: it is first exercised by a dry run after it is merged (a workflow can only be dispatched once it is on the default branch) and then by the first tag. The attestation steps assume the repository is public (it is); the GHCR package visibility of the published images must be set by the owner after the first push.
