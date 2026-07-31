# Release process

Filepack publishes six independently versioned packages. Changesets prepares
versions. A protected `release-*` Git tag starts the separate publish workflow.
The version workflow never publishes.

## Repository checks

Use Node 20 or 22 with pnpm 10 for normal repository validation:

```sh
pnpm install --frozen-lockfile
pnpm release:dry-run
```

The dry run tests the release script, cleans and rebuilds all six public
package `dist` directories, runs Publint, and packs each package. It compares
every tarball with the package's non-test TypeScript sources. It also installs
all tarballs in a temporary external consumer and checks runtime imports plus
strict declarations. It deletes temporary files and never publishes.

Add one changeset for every public change:

```sh
pnpm changeset
```

Merging changesets to `main` lets the version workflow open or update a version
pull request. Review its versions, changelogs, lockfile, package dry run, and
CI. Merge that version pull request before creating a release tag.

## One-time npm setup

All six names use the public `@filepack` npm scope. Before first publication:

1. Create or obtain owner access to the npm `filepack` organization.
2. Enable two-factor authentication on the publishing npm account.
3. Add a GitHub tag ruleset that restricts creation and updates of
   `release-*` tags to release maintainers.
4. Create a protected GitHub environment named `npm`. Add a required reviewer.
5. Add these secrets to that environment for one existing isolated AWS bucket:
   `FILEPACK_AWS_BUCKET`, `FILEPACK_AWS_REGION`,
   `FILEPACK_AWS_ACCESS_KEY_ID`, and `FILEPACK_AWS_SECRET_ACCESS_KEY`.
6. Keep `.github/workflows/publish.yml` on the default branch.

npm requires a package to exist before a trusted publisher can be attached.
Therefore, the first version of each new package needs one manual publish with
2FA. This is the only bootstrap exception. The same script and tarballs are
used locally and in CI.

## First release bootstrap

Start only after the version pull request is merged and its exact commit passes
the full CI matrix.

```sh
git switch main
git pull --ff-only origin main
pnpm install --frozen-lockfile
pnpm release:dry-run
```

Run the credentialed AWS proof against the isolated bucket:

```sh
FILEPACK_AWS_INTEGRATION=1 \
  pnpm --filter @filepack/storage-s3 test
```

Create an annotated local tag. Do not push it yet:

```sh
git tag -a release-0.1.0 -m "Release 0.1.0"
```

Install npm 11.15.0 or newer, authenticate with the npm owner account, and
inspect the publish plan:

```sh
npm install --global npm@11.15.0 --ignore-scripts
npm login
pnpm run publish:packages -- --dry-run --release-tag release-0.1.0
```

After separate live-publication approval, create all six packages:

```sh
pnpm run publish:packages -- --publish --release-tag release-0.1.0
```

The script requires a clean tagged commit on `origin/main`. It uses pnpm to
convert workspace dependency ranges, canonicalizes the packed manifest, and
creates the final tarball with npm. It uses `npm publish` for authentication and
provenance support. Before any write, it checks every target version. An
identical registry tarball is skipped. Different contents at the same version
stop the release. This makes a partial publish safe to resume without replacing
an immutable version. Prerelease versions are rejected until Filepack defines
an explicit npm dist-tag contract.

Now attach the tag workflow as trusted publisher to each package. Use these
exact values on npmjs.com under each package's **Settings > Trusted publishing**:

- Provider: GitHub Actions
- Organization or user: `chddaniel`
- Repository: `filepack`
- Workflow filename: `publish.yml`
- Environment: `npm`
- Allowed action: `npm publish`

With npm 11.15.0 or newer, the equivalent CLI command for each package is:

```sh
npm trust github @filepack/core \
  --repo chddaniel/filepack \
  --file publish.yml \
  --env npm \
  --allow-publish
```

Repeat for `@filepack/client`, `@filepack/adapter-memory`,
`@filepack/adapter-drizzle`, `@filepack/storage-local`, and
`@filepack/storage-s3`. Then restrict each package's publishing access to
require 2FA and disallow traditional tokens.

Push the bootstrap tag:

```sh
git push origin release-0.1.0
```

The workflow reruns validation and AWS proof. Its integrity check recognizes
the already published bootstrap tarballs and does not replace them.

## Later releases

1. Merge public changes with changesets.
2. Merge the generated version pull request after all exact-head CI passes.
3. Choose one collective tag such as `release-2026-08-15.1`. Package versions
   remain independent; the collective tag names the release event.
4. Create the annotated tag at the exact version commit.
5. Push only that tag after live-publication approval.

```sh
git switch main
git pull --ff-only origin main
git tag -a release-2026-08-15.1 -m "Filepack release 2026-08-15.1"
git push origin release-2026-08-15.1
```

The tag workflow serializes releases, runs on a GitHub-hosted Node 24 runner,
validates the tag is on `origin/main`, runs static checks, tests, package dry
run, and the real AWS proof, then publishes only unpublished versions through
npm OIDC. It has no npm token.

Verify the workflow and registry before creating a GitHub release:

```sh
npm view @filepack/core version
npm view @filepack/client version
npm view @filepack/adapter-memory version
npm view @filepack/adapter-drizzle version
npm view @filepack/storage-local version
npm view @filepack/storage-s3 version
```

Never reuse or move a release tag. Never retry with a changed tarball at an
existing version. A GitHub release still needs separate authorization.
