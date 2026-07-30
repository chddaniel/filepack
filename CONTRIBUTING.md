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
    ├── adapter-memory/      # Development and test records
    └── adapter-drizzle/     # Production Postgres records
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

| Command                | Purpose                                         |
| ---------------------- | ----------------------------------------------- |
| `pnpm dev`             | Run development apps                            |
| `pnpm build`           | Build all workspaces                            |
| `pnpm test`            | Run all tests                                   |
| `pnpm typecheck`       | Typecheck all workspaces                        |
| `pnpm lint`            | Lint all workspaces                             |
| `pnpm format`          | Format with Prettier                            |
| `pnpm format:check`    | Check formatting                                |
| `pnpm package:check`   | Validate packed public packages                 |
| `pnpm release:dry-run` | Build and validate artifacts without publishing |

Run one package:

```sh
pnpm --filter @filepack/core test
```

Adapter packages import runner-neutral cases from `@filepack/core/testing` and
register each case with their test runner. Direct storage fixtures supply PUT
and GET callbacks and reject non-success HTTP responses; handler fixtures
redeem capabilities through the adapter.

## Writing an adapter

Start with the focused [adapter authoring guide](./docs/ADAPTER_AUTHORING.md).

Implement the smallest core contract your package owns: `FileRecordStore` for
record persistence or `ObjectStorage` for object bytes. Keep provider code out
of core and expose a named factory such as `yourAdapter(options)` that returns
the core interface. `packages/adapter-memory/src/index.ts` is the reference
record implementation.

Every record adapter must run the shared contract cases:

```ts
import { fileRecordStoreContract } from "@filepack/core/testing";
import { yourAdapter } from "@your-scope/filepack-adapter";

for (const contractCase of fileRecordStoreContract({
  createStore: () => yourAdapter(),
})) {
  test(contractCase.name, contractCase.run);
}
```

The factory may accept a database client or configuration, but the value it
returns must satisfy `FileRecordStore`. Add provider-native integration tests
for behavior the shared cases cannot simulate, especially transaction races.

The Drizzle adapter runs its shared contract suite against PGlite. Set
`FILEPACK_POSTGRES_URL` to a dedicated PostgreSQL database to also run its
independent-connection concurrency tests. The test truncates only the four
fixed `filepack_*` adapter tables.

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
lint, formatting check, test suite, and packed-package validation on Node.js 20
and 22. MinIO jobs provide real signed-transfer and browser CORS evidence.

AI-assisted work must also follow the [AI contributor guide](./docs/AI_CONTRIBUTORS.md).

## Pull requests

1. Fork the repository and create a focused branch.
2. Make the change with tests and docs.
3. Run build, typecheck, lint, formatting, and relevant tests.
4. Open a small pull request explaining what changed and why.

## Code of conduct

Be kind. See [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md).
