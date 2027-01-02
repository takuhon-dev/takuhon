# Publishing to npm

The `@takuhon/*` packages, the bare-name `takuhon` redirect, the `create-takuhon` initializer, and the bundled GitHub Release are produced by `.github/workflows/release.yml` on a `vX.Y.Z` tag push. Publishing uses npm **OIDC trusted publishing** (no long-lived `NPM_TOKEN` secret), emits **SLSA provenance v1 attestation** for every package, and attaches **cosign sign-blob bundles** to the GitHub Release for downstream verification.

## One-time setup (org owner)

This is a per-package step on npmjs.com. Run it once per package, before the first OIDC-published release.

1. Open the package's access page on the npm web UI, one per publishable package:
   - https://www.npmjs.com/package/@takuhon/core/access
   - https://www.npmjs.com/package/@takuhon/api/access
   - https://www.npmjs.com/package/@takuhon/ui/access
   - https://www.npmjs.com/package/@takuhon/activity/access
   - https://www.npmjs.com/package/@takuhon/mcp/access
   - https://www.npmjs.com/package/@takuhon/cli/access
   - https://www.npmjs.com/package/@takuhon/contact/access
   - https://www.npmjs.com/package/@takuhon/cloudflare/access
   - https://www.npmjs.com/package/@takuhon/vercel/access
   - https://www.npmjs.com/package/takuhon/access (bare-name)
   - https://www.npmjs.com/package/create-takuhon/access (initializer)

2. In the **Trusted Publishers** section, click **Add a trusted publisher** and fill in:

   | Field                     | Value                                                |
   | ------------------------- | ---------------------------------------------------- |
   | Publisher                 | `GitHub Actions`                                     |
   | Organization or user      | `takuhon-dev` (case-sensitive)                       |
   | Repository                | `takuhon` (repository name only, not `<org>/<repo>`) |
   | Workflow filename         | `release.yml` (extension included, no path prefix)   |
   | Environment name          | _(leave blank)_                                      |
   | Allow `npm publish`       | ✅ (required)                                        |
   | Allow `npm stage publish` | ☐ (leave unchecked)                                  |

3. **Click `Save changes`** at the bottom of the form. The web UI does not always autosave; the most common cause of a 404 from `npm publish` post-setup is a trusted publisher form that was filled out but never persisted.

Once all eleven packages are configured, the workflow can authenticate via the GitHub Actions OIDC token without any classic `NPM_TOKEN` secret.

### First publish of a new package

A brand-new package (e.g. `@takuhon/activity`, first released at 0.12.0) has no `/access` page until it first exists on the registry, so its trusted publisher may not be configurable up front. Resolve the bootstrap before tagging the first release that includes it: try configuring the Trusted Publisher for the not-yet-published name; if npm refuses, the operator publishes the first version locally with a granular token (`pnpm publish --access public --provenance=false` from the package directory after `pnpm build`) and then configures the Trusted Publisher for subsequent releases. Note that a new _scoped_ package sits inside the `publish-scoped` fail-fast matrix: if its OIDC publish fails, the packages that are not published yet are cancelled, and any that were already published stay on npm; the operator deletes the tag, bootstraps the package, and re-tags. Every publish step skips a version that is already on the registry (idempotency guard), so the bootstrapped package — and any package that made it out before a fail-fast stop — does not conflict on the re-tagged run.

### First publish of `create-takuhon`

`create-takuhon` is unscoped, so its first publish needed the same care. A brand-new package has no `/access` page until it first exists, so the org owner resolves the bootstrap before the first tagged release that includes it (confirm the unscoped name `create-takuhon` is claimable — an `npm view create-takuhon` 404 is a positive sign — then either configure its Trusted Publisher up front if npm allows a not-yet-published name, or bootstrap with an initial reserve/publish and then configure it). The `publish-create-takuhon` job is deliberately isolated (no other job depends on it), so if its first publish fails — most likely because the trusted publisher is not yet configured — the scoped release, the GitHub Release, and the docs bump still complete; just re-run the `publish-create-takuhon` job once the trusted publisher is in place.

### Removing the legacy NPM_TOKEN secret

After at least one end-to-end OIDC publish succeeds, delete the classic-auth secret:

```bash
gh secret delete NPM_TOKEN -R takuhon-dev/takuhon
```

The workflow no longer references it.

## Per-release flow

For each release:

1. Bump versions for every workspace package and update the `CHANGELOG.md`:

   ```bash
   pnpm -r exec -- npm version <new-version> --no-git-tag-version
   pnpm install
   pnpm typecheck && pnpm lint && pnpm format:check && pnpm test && pnpm build
   ```

   `npm version` bumps every workspace package, including the non-published `apps/playground`, `apps/admin`, `adapters/static`, and `adapters/wordpress`; restore those to their prior version (only the eleven publishable artifacts are released). `adapters/wordpress` always needs this, because the plugin has its own version, which must match its PHP header and readme. For a **minor** bump, also advance the shared `@takuhon/*` caret range in `packages/cli/src/scaffold/deps.ts` (`TAKUHON_DEP_RANGE`, used by both the Cloudflare and Vercel scaffolds) to the new minor, so that a scaffolded project requires at least the minor the CLI ships with. A guard test enforces this for both platform scaffolds, so a missed bump fails the `verify` job.

2. Commit the version bump on a topic branch, open a PR, get CI green, and merge to `main`. Direct push to `main` is not allowed.

3. Tag the release on `main` after merge:

   ```bash
   git checkout main
   git pull --ff-only
   git tag v<new-version>
   git push origin v<new-version>
   ```

4. The `Release` workflow runs automatically on the tag push and proceeds in these jobs:
   - **`verify`** — re-runs `pnpm typecheck / lint / format:check / test / build` on the tagged tree. Catches a tag pushed at a commit that turned out broken since the last CI run.
   - **`pack`** — packs the eleven publishable packages once, checks that their versions match the tag, and runs the tarball sanity check below. The publish jobs and the GitHub Release all use these files. If a version is already on npm (after a re-tag), the job takes the npm copy instead, and stops the release if its contents differ from the tagged tree.
   - **`publish-scoped`** (matrix) — publishes `@takuhon/core`, `@takuhon/api`, `@takuhon/ui`, `@takuhon/activity`, `@takuhon/mcp`, `@takuhon/cli`, `@takuhon/contact`, `@takuhon/cloudflare`, and `@takuhon/vercel` to npm via OIDC trusted publishing with provenance attestation. `fail-fast: true` cancels the remaining packages after a failure. Packages that were already published stay on npm, so recover with a re-tag (see below).
   - **`publish-bare`** — publishes the bare-name `takuhon` redirect package after the scoped packages, so consumers running `npm i -g takuhon` always find `@takuhon/cli@<same-version>` already on the registry.
   - **`publish-create-takuhon`** — publishes the `create-takuhon` initializer after the scoped packages, so `npm create takuhon` finds `@takuhon/cli@<same-version>` already on the registry. Isolated: no other job depends on it (see "First publish of `create-takuhon`" above).
   - **`github-release`** — creates a GitHub Release with auto-generated release notes, the eleven tarballs from `pack`, and eleven cosign sign-blob bundles attached as assets. It verifies every signature before it creates the release.
   - **`update-docs-site`** — opens the docs bump pull request on takuhon-site. npm can take several minutes to serve a new version, so the job retries for about ten minutes.

5. **Optional dry-run**: trigger the workflow manually via the Actions tab with `Run workflow` and `dry_run: true`. The dry-run packs and checks the tarballs and runs `npm publish --dry-run` for each version that is not on npm yet. Versions already on npm are skipped, because npm rejects even a dry-run for them. To cover that step, run it from the release branch after the version bump. The dry-run **does not** validate the OIDC auth handshake, does not produce provenance attestation, and does not sign anything or create a GitHub Release. Use it as a packaging smoke test only; the full OIDC trusted-publishing path is validated solely by an actual `vX.Y.Z` tag push.

## Verification after publish

```bash
VER=1.5.1 # releases before 0.24.0 have fewer packages and assets

# 1. Confirm version + provenance attestation for every package
for PKG in @takuhon/core @takuhon/api @takuhon/ui @takuhon/activity @takuhon/mcp @takuhon/cli @takuhon/contact @takuhon/cloudflare @takuhon/vercel takuhon create-takuhon; do
  echo "=== $PKG@$VER ==="
  npm view "${PKG}@${VER}" version
  npm view "${PKG}@${VER}" --json | jq '{
    repository: .repository,
    attestations: .dist.attestations,
    signatures: .dist.signatures
  }'
done

# 2. Confirm the GitHub Release exists with 22 assets (11 tarballs + 11 bundles)
gh release view "v${VER}" -R takuhon-dev/takuhon \
  --json name,tagName,publishedAt,url,assets \
  | jq '{name, tagName, publishedAt, url, assetCount: (.assets | length), assets: [.assets[].name]}'

# 3. Verify a tarball against its cosign sign-blob bundle (independent of npm)
brew install cosign  # version 3 or later
# Download the tarball and its matching .bundle file from the GitHub Release page, then:
cosign verify-blob \
  --bundle "takuhon-core-${VER}.tgz.bundle" \
  --certificate-identity "https://github.com/takuhon-dev/takuhon/.github/workflows/release.yml@refs/tags/v${VER}" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  "takuhon-core-${VER}.tgz"
# Expected output:
#   "Verified OK"
# The identity above names the workflow and the tag, so a bundle from another
# release does not pass.
```

Releases up to 1.5.1 differ in two ways. Their bundles use the older cosign format, which cosign 3 still reads. Their tarballs were packed separately from the ones on npm, so the hashes can differ.

## Recovery from a partial release

If the workflow fails partway through (for example, the scoped matrix succeeds but `publish-bare` fails before the GitHub Release is created), the npm publishes that already happened are permanent and cannot be redone at the same version. The safe recovery is:

1. Diagnose the failure cause from the workflow logs.
2. Fix it on `main` via a PR.
3. Delete the tag locally and on the remote, then re-tag at the new fix commit:

   ```bash
   git push origin :v<new-version>
   git tag -d v<new-version>
   git tag v<new-version> <fix-commit-sha>
   git push origin v<new-version>
   ```

The publish workflow re-runs from scratch. Packages that already published at this version on npm are unaffected; only the missing packages and the GitHub Release will be re-attempted. The release attaches the npm copy of the packages that were already published. If the fix changed one of those packages, the `pack` job fails: bump the version and release that instead.

## Troubleshooting

| Symptom                                                                                                                    | Likely cause                                                                                                                       | Fix                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `404 PUT https://registry.npmjs.org/<pkg>` with the verbose log showing `npm verbose npm v10.x.x`                          | Node 20 + npm v10 lacks OIDC trusted publisher support                                                                             | Bump `.nvmrc` to `24` or later (Node 24 bundles npm 11.x).                                                                                                                                            |
| `404 PUT` with the verbose log showing the Sigstore "Signed provenance statement" but the registry still rejecting         | `actions/setup-node`'s `registry-url` injected an empty `_authToken` into `~/.npmrc`; npm CLI bypassed OIDC and tried classic auth | The workflow omits `registry-url` and overwrites `~/.npmrc` with only the registry line in a dedicated step. Do not reintroduce `registry-url`.                                                       |
| `422 Unprocessable Entity` from provenance validation with the message `Failed to validate repository information`         | The package's `package.json` is missing `repository.url`, or the URL does not match `https://github.com/takuhon-dev/takuhon`       | Every publishable `package.json` must set both `repository.url` and `repository.directory`.                                                                                                           |
| `pnpm publish` (or `npm publish <tgz>`) succeeds but the published tarball still contains `"@takuhon/core": "workspace:*"` | `npm pack` was used to produce the tarball, which does not rewrite workspace:\* deps                                               | The workflow uses `pnpm pack` + `npm publish <tgz>` so the workspace:\* deps are rewritten to actual semver before publish. Do not switch to plain `npm pack`.                                        |
| `Error: This command requires you to be logged in to https://registry.npmjs.org/`                                          | Same root cause as the first row (Node 20 + npm v10)                                                                               | Same fix: confirm `.nvmrc` is `24` or later.                                                                                                                                                          |
| A manual `workflow_dispatch` run with `dry_run: false` is leaking a real publish                                           | The real-publish branch is single-gated on `inputs.dry_run`                                                                        | The workflow double-gates on `event_name == push` AND `(inputs.dry_run \|\| 'false') != 'true'`, so manual dispatch always falls through to the dry-run branch. Do not remove the `event_name` check. |
| A `403 Forbidden` after the trusted publisher form was filled out and apparently saved                                     | The web UI did not persist the form (a common edit-without-save case)                                                              | Reopen the package's `/access` page, scroll to the **Trusted Publishers** section, verify the row exists at the bottom of the form, and click **Save changes** if anything is in a pending state.     |
| The workflow run sits at `queued` for more than several minutes and `gh run cancel` rejects it                             | GitHub Actions outage placed the run in a stuck state                                                                              | Delete and re-push the tag — the new tag triggers a fresh workflow run; the stuck run is effectively a zombie and can be ignored.                                                                     |

## Pre-publish tarball sanity check

Before anything is published (real or dry-run), the `pack` job unpacks all eleven tarballs and fails the workflow if one contains either of these patterns:

- **Stale brand identifiers** — `meport`, `ownport-dev`, or `ownport` left over in any file inside the package. This catches the case where a developer-side `dist/` cache pre-dates the project rename. CI always builds from a clean checkout, so the check should normally be a no-op; if it fires, the local cache is leaking into the build somehow and the publish should be retried from CI.
- **Host-machine absolute paths** — `/Users/...` or non-runner `/home/...` paths that source maps may inadvertently embed. The check excludes `/home/runner/...`, which is by definition the expected runner build location and reveals no maintainer information.

If you need to reproduce the check locally before pushing a tag:

```bash
pnpm install --frozen-lockfile
pnpm build
for pkg in packages/core packages/api packages/ui packages/activity packages/mcp packages/cli packages/contact adapters/cloudflare adapters/vercel packages/takuhon packages/create-takuhon; do
  ( cd "$pkg" && pnpm pack --pack-destination /tmp )
done
# Inspect the resulting *.tgz files in /tmp.
```

## WordPress plugin release (not npm)

The WordPress adapter (`@takuhon/wordpress`) is a **private** package — it is not published to npm. It versions independently of the lockstep `@takuhon/*` family (its version lives in `adapters/wordpress/package.json` and the plugin header), and it ships as an installable plugin zip attached to a GitHub Release.

It has its own workflow, `release-wordpress.yml`, on a separate tag namespace so it never touches the npm packages:

1. Bump the plugin version in `adapters/wordpress/package.json`, `adapters/wordpress/takuhon/takuhon.php` (the `Version:` header and `TAKUHON_VERSION`), and `adapters/wordpress/takuhon/readme.txt` (`Stable tag:`) as needed. Land it through a normal PR.
2. Push a matching tag: `wordpress-v<version>` (e.g. `wordpress-v0.1.0`). The workflow verifies the tag matches `adapters/wordpress/package.json` and fails otherwise.
3. The workflow builds the admin bundle (`takuhon/build/admin.js`), packages `adapters/wordpress/takuhon/` (plus the GPL `LICENSE` and `NOTICE`) into `takuhon-wordpress-<version>.zip`, signs it with cosign keyless, and creates the GitHub Release with the zip and its `.bundle`.
4. `workflow_dispatch` is a packaging dry-run only (build + zip, no signing or Release) for smoke-testing.
5. **Update the adapter status in the docs site.** When an adapter's availability changes (e.g. WordPress In development → Available), flip it in takuhon-site's `concepts/adapters.md` table **and** the `index.mdx` homepage summary, in **both** en and ja. takuhon-site's `pnpm check:adapters` CI guard fails if the table and the homepage disagree, so a forgotten flip is caught — but make the edit part of shipping rather than relying on the guard.

No `v*.*.*` tag is involved, so the npm `release.yml` does not run and no `@takuhon/*` package is re-published.

## Notes

- Do not publish from a local machine; always go through the workflow. Local publishing bypasses the OIDC trusted publishing path entirely.
- Do not run `npm publish` directly — use `pnpm pack` to produce the tarball (it rewrites workspace:\* deps to semver), then `npm publish <tgz>`.
- The pre-publish tarball sanity check is mandatory; do not skip it by editing the workflow.
- All third-party GitHub Actions in the workflow are SHA-pinned. Dependabot updates the pins on the weekly cycle; the `github-actions` ecosystem only renews existing SHA pins (it does not convert tag pins to SHA pins), so new actions must be SHA-pinned from the first commit that introduces them.
