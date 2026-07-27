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
    ├── core/                # Shared contracts and lifecycle
    ├── server/              # Web-standard server handler
    ├── client/              # Headless browser client
    ├── storage-s3/          # AWS S3 and S3-compatible storage
    ├── storage-local/       # Development storage
    ├── records-memory/      # Development and test records
    └── chatpack/            # Optional Chatpack bridge
```

Packages are added as their MVP slice is implemented.

This is a pnpm workspace managed with Turborepo.

## Requirements

- Node.js 18 or newer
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
| `pnpm format:check` | Check formatting         |

Run one package:

```sh
pnpm --filter @filepack/core test
```

## Design rules

- Keep core framework- and provider-agnostic.
- Keep public APIs small and strictly typed.
- Do not use default exports in public packages.
- Do not persist signed URLs as file identity.
- Put provider and framework behavior in adapters.
- Add tests for new behavior and regressions.
- Update docs when public behavior changes.

Non-obvious decisions should get a short ADR under `docs/decisions/`.

## Pull requests

1. Fork the repository and create a focused branch.
2. Make the change with tests and docs.
3. Run build, typecheck, lint, formatting, and relevant tests.
4. Open a small pull request explaining what changed and why.

## Code of conduct

Be kind. See [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md).
