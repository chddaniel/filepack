# Contributing to Filepack

Thanks for contributing to Filepack.

## Repository layout

```text
filepack/
├── apps/
│   ├── docs/                # Documentation site
│   └── web/                 # Playground
├── docs/                    # Architecture, MVP, and project summary
└── packages/
    ├── core/                # Shared contracts, lifecycle, and Web handler
    ├── client/              # Headless browser client
    ├── storage-s3/          # AWS S3 and S3-compatible storage
    ├── storage-local/       # Development storage
    ├── records-memory/      # Development and test records
    ├── records-drizzle/     # Production Postgres records
    └── chatpack/            # Optional Chatpack bridge
```

Packages are added as their MVP slice is implemented.

This is a pnpm workspace managed with Turborepo.

## Requirements

- Node.js 20 or newer
- pnpm 10

## Setup

```sh
git clone https://github.com/chddaniel/filepack.git
cd filepack
pnpm install
pnpm build
```

## Commands

| Command             | Purpose                  |
| ------------------- | ------------------------ |
| `pnpm dev`          | Run development apps     |
| `pnpm build`        | Build all workspaces     |
| `pnpm test`         | Run all tests            |
| `pnpm typecheck`    | Typecheck all workspaces |
| `pnpm lint`         | Lint all workspaces      |
| `pnpm format`       | Format with Prettier     |
| `pnpm format:check` | Check formatting         |

Run one package:

```sh
pnpm --filter @filepack/core test
```

Adapter packages import runner-neutral cases from `@filepack/core/testing` and
register each case with their test runner. Direct storage fixtures supply PUT
and GET callbacks and reject non-success HTTP responses; handler fixtures
redeem capabilities through the adapter.

## Design rules

- Keep core framework- and provider-agnostic.
- Keep public APIs small and strictly typed.
- Do not use default exports in public packages.
- Do not persist signed URLs as file identity.
- Put provider and framework behavior in adapters.
- Add tests for new behavior and regressions.
- Update docs when public behavior changes.

Non-obvious decisions should get a short ADR under `docs/decisions/`.

## Code style

- Use strict TypeScript. Never use `any` in a public API.
- Do not use default exports in public APIs.
- Give every exported symbol a TSDoc comment. Public API documentation is
  generated from source.
- Format everything with Prettier. CI checks formatting.

## Continuous integration

Every push to `main` and every pull request runs the full build, typecheck,
lint, formatting check, and test suite on Node.js 20 and 22.

## Pull requests

1. Fork the repository and create a focused branch.
2. Make the change with tests and docs.
3. Run build, typecheck, lint, formatting, and relevant tests.
4. Open a small pull request explaining what changed and why.

## Code of conduct

Be kind. See [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md).
