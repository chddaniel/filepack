# Filepack

Framework-agnostic file upload infrastructure. Filepack gives applications
upload routes, auth hooks, direct-to-storage uploads, file records, and
provider adapters without forcing one framework or storage vendor.

Project documents:

- [Summary](./docs/SUMMARY.md)
- [MVP](./docs/MVP.md)
- [Architecture](./docs/ARCHITECTURE.md)
- [M1 API reference](./docs/API_REFERENCE.md)
- [Errors and recovery](./docs/ERRORS.md)
- [Contributing](./CONTRIBUTING.md)

## Workspace

Official Turborepo scaffold with pnpm workspaces:

- `apps/docs` — documentation site
- `apps/web` — playground application
- `packages/core` — framework-neutral lifecycle and adapter contracts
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

## Package boundaries

```text
@filepack/core                 # implemented in M1
@filepack/client
@filepack/storage-s3
@filepack/storage-local
@filepack/records-memory
@filepack/records-drizzle
@filepack/chatpack
```

Filepack core remains independent. `@filepack/chatpack` will provide the
versioned attachment-reference bridge for Chatpack messages.
