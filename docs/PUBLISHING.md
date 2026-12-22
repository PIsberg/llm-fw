[llm-fw](../README.md) > [Documentation](README.md) > Publishing (maintainers)

# Publishing (maintainers)


Releases are published to [npmjs.com](https://www.npmjs.com/package/llm-fw) by the **Publish to npm** GitHub Actions workflow (`.github/workflows/release.yml`):

1. Bump `version` in `package.json` and commit/merge to `main`.
2. Create a **GitHub Release** with tag `vX.Y.Z` (matching that version — the workflow fails on a mismatch). Mark a release candidate as a pre-release (`gh release create --prerelease`), or GitHub shows it as the latest release.
3. The workflow's `build` job checks the npm allowlist, installs with no dependency install script, verifies every package's registry signature (`npm audit signatures`), lints, type-checks, builds, runs the test suite, and packs the tarball. Its `publish` job then uploads that tarball with `npm publish --provenance --access public`. Only the `publish` job can mint an npm token, so it runs no code from this repository or its dependencies, and its outbound calls are blocked except to GitHub, npm, Sigstore, Azure storage (where GitHub keeps artifacts) and the Node download hosts. A prerelease version (`1.0.0-rc.1`) goes to the `next` dist-tag (`npm install llm-fw@next`); `latest` does not move.
4. A third job attaches `llm-fw-vX.Y.Z.cdx.json` to the Release: a CycloneDX SBOM of the production dependencies, generated from the lockfile at the tag with `npm sbom --omit dev`. It is a separate job because uploading a release asset needs `contents: write`, which the publish job, able to mint an npm OIDC token, does not hold. If only this job fails, re-run it; the package is already on npm.
5. `.github/workflows/image.yml` builds the container image for `linux/amd64` and `linux/arm64` and pushes `ghcr.io/pisberg/llm-fw:X.Y.Z` and `:latest`, with a provenance attestation and an SBOM, after checking the tag matches `package.json`. Each architecture builds on a runner of its own kind, not under emulation, and is pushed by digest; the `publish` job then joins the two digests under the version, checks that both architectures and their attestations are there, and only then moves `:latest` (a prerelease version leaves it alone). If one build fails nothing is tagged: re-run the failed job. `publish-platform` and `publish` are the only jobs with `packages: write`. On pull requests that touch the image inputs the same builds run without pushing. The first push creates the package on GHCR as private: set it to public once in the package settings, or a Helm install cannot pull it.

Only `dist/` and `data/` ship (the `files` whitelist); `npm pack --dry-run` shows the exact tarball. Publishing with provenance means the npm page links back to the exact commit and workflow run that built the release.

## Authentication: Trusted Publishing

The workflow authenticates with [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers) (OIDC). There is no npm token in the repository secrets. **Setup required once:** on npmjs.com, open the `llm-fw` package settings and add a trusted publisher for GitHub Actions with repository `PIsberg/llm-fw` and workflow filename `release.yml`. Renaming the workflow file breaks publishing until the trusted publisher is updated to match.

Trusted Publishing needs npm 11.5.1 or later. Which npm Node 26 bundles moves with the Node patch, so the workflow pins one (11.x) before publishing. A stored token used to sit here instead, and a granular publish token lives at most 90 days: v0.7.0 failed on an expired `NPM_TOKEN`, which npm reports as `404 Not Found - PUT https://registry.npmjs.org/llm-fw` rather than a 401.

## When a publish fails after the Release exists

Re-running the failed job runs the workflow as it was at the tag, so a workflow fix merged afterwards does not reach it. Once the fix is on `main` and `main`'s `package.json` still carries the unpublished version, publish it with a manual **Run workflow** on `main` (the `workflow_dispatch` trigger). That run skips the tag check, so confirm the version first.

The tarball is kept for 7 days. Within that time re-running only `publish` uploads the one already built; after it, re-run all jobs.

## Rehearsing a change to the release workflow

A **Run workflow** on any branch but `main` is a rehearsal: it builds, tests, packs and hands over the tarball, then checks that the `publish` job reaches every host it needs and that a host not on its list is blocked. It publishes nothing. Run one after changing `release.yml`, the pinned npm or the harden-runner version: `gh workflow run release.yml --ref <branch>`. A missing host otherwise shows only once the GitHub Release is public.
