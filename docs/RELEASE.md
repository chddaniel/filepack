# Release process

Filepack publishes six independent packages. Changesets records public changes
and updates internal dependency ranges. The repository does not publish from
its version workflow.

## Repository checks

Use Node 20 or 22 with pnpm 10:

```sh
pnpm install --frozen-lockfile
pnpm release:dry-run
```

The dry run cleans and rebuilds all six public-package `dist` directories, runs
Publint, packs from each package directory, and compares every output with the
package's non-test TypeScript sources. It then installs all tarballs in a
temporary external consumer and imports them. A strict consumer compile uses
the normal ecosystem `skipLibCheck` boundary. A second compiler-API pass adds
every installed Filepack `.d.ts` file as a compiler root, asserts that all of
them entered the program, enables full declaration checking, and fails
diagnostics in consumer or Filepack declarations without misattributing
transitive dependency diagnostics to Filepack. It deletes the temporary consumer and never calls
`npm publish`.

Add one changeset for every public change:

```sh
pnpm changeset
```

Merging changesets to `main` lets the version workflow open or update a version
pull request. Review its versions, changelogs, lockfile, package dry run, and CI.

## External certification

Before the first live release:

1. Pass the credentialed AWS proof in an existing isolated bucket.
2. Confirm ownership of the npm `@filepack` scope and every package name.
3. Configure and verify npm trusted publishing.
4. Run the full CI matrix and package dry run on the exact release commit.
5. Obtain separate authorization before publishing or creating a GitHub release.

These M7B checks are pending. MinIO and R2 evidence does not replace AWS proof.
Do not add an npm token or publish command to the version workflow.
