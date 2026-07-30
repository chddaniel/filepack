# AI contributor guide

AI-assisted changes follow the same evidence and review rules as other changes.

1. Read `MVP.md`, `ARCHITECTURE.md`, nearby code, and tests first.
2. Treat approved decisions and repository instructions as binding.
3. Stop when docs and code disagree about public behavior.
4. Keep changes inside one approved outcome. Do not redesign adjacent APIs.
5. Add focused tests through public behavior or stable seams.
6. Use real provider or browser evidence when the claim depends on it.
7. Run relevant checks, then full build, test, lint, typecheck, formatting, and
   package validation.
8. Inspect the diff for secrets, generated noise, public API drift, and stale
   docs before handoff.

Do not publish, deploy, create cloud resources, change credentials, push, or
commit unless the maintainer explicitly authorizes that action. Never claim a
skipped or zero-test command as passed coverage. Report commands, results, and
remaining limits directly.
