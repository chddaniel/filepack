# Filepack

Framework-agnostic file upload infrastructure. Filepack gives applications
upload routes, auth hooks, direct-to-storage uploads, file records, and
provider adapters without forcing one framework or storage vendor.

Project documents:

- [Summary](./docs/SUMMARY.md)
- [MVP](./docs/MVP.md)
- [Architecture](./docs/ARCHITECTURE.md)
- [Contributing](./CONTRIBUTING.md)

## Workspace

Official Turborepo scaffold with pnpm workspaces:

- `apps/docs` — documentation site
- `apps/web` — playground application
- `packages/eslint-config` — shared ESLint configuration
- `packages/typescript-config` — shared TypeScript configuration
- `packages/ui` — optional UI workspace; upload core stays headless

## Commands

```sh
pnpm install
pnpm build
pnpm lint
pnpm typecheck
pnpm format:check
pnpm test
```

Run one workspace:

```sh
pnpm --filter filepack-playground dev
pnpm --filter filepack-docs dev
```

## Planned package boundaries

```text
@filepack/core
@filepack/server
@filepack/client
@filepack/storage-s3
@filepack/storage-local
@filepack/records-memory
@filepack/chatpack
```

Filepack core remains independent. `@filepack/chatpack` will provide the
versioned attachment-reference bridge for Chatpack messages.
