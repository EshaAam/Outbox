# ADR-0001: Toolchain and pinned versions

| | |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-07 |
| **Task** | M0.1 (Workspace and toolchain) |
| **Supersedes** | Implementation plan decisions P1 and P2 |

## Context

The design (§4.1) names the stack but not versions, because versions change between design and code. M0.1 needs a reproducible workspace: a fresh clone must get the same tools, and lint, typecheck and format must give the same answer on every machine and in CI.

The plan assumed Node 24 was the Active LTS. When M0.1 started (2026-12-07), the official release index showed **Node 26 as Active LTS** ("Lithium", since October 2026) and Node 24 in maintenance. The plan's assumption was out of date.

## Decision

### Runtime and package manager

| Tool | Version | How it's pinned |
|---|---|---|
| Node.js | **26.14.0** (Active LTS) | `devEngines.runtime` in `package.json` (pnpm downloads and uses this exact version for the repo's scripts), `engines` (`>=26.14.0 <27`), `.nvmrc` (for CI and nvm users) |
| pnpm | **12.26.0** | `packageManager` field; pnpm switches to this version when run in the repo |

Corepack is not used. Node 25+ no longer bundles it, and Corepack 0.34 can't launch pnpm 12, which ships as a native binary. Install pnpm once with `npm install -g pnpm@12.26.0`; after that the `packageManager` field governs the version.

### Development dependencies (root, exact versions)

| Package | Version | Note |
|---|---|---|
| typescript | **6.0.3** | Not 7.0.x. See below. |
| turbo | 2.11.14 | |
| eslint | 10.16.0 | Flat config only |
| @eslint/js | 10.0.1 | |
| typescript-eslint | 8.74.0 | `strictTypeChecked` + `stylisticTypeChecked` |
| prettier | 3.10.2 | |
| eslint-config-prettier | 10.1.9 | Disables lint rules that Prettier owns |
| @types/node | 26.6.11 | Matches the Node major |

All versions are exact (no `^` or `~`), and `pnpm-lock.yaml` is committed. Upgrades are deliberate changes that update this ADR.

### Why TypeScript 6.0 and not 7.0

TypeScript 7.0 (the Go-native compiler) is the newest release, but typescript-eslint 8.74 declares `typescript: ">=4.8.4 <6.1.0"`, and the NestJS CLI depends on `~6.0.2`. Type-aware linting is a core guard in this project (floating promises, unsafe `any`), so it can't be dropped to adopt a faster compiler. Revisit when typescript-eslint supports 7.x.

### Compiler settings (`tsconfig.base.json`)

- `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noPropertyAccessFromIndexSignature`.
- `module`/`moduleResolution: nodenext`. This works for both CommonJS and ESM packages; each package's `"type"` field decides. The server's module format is decided in M0.3.
- `types: ["node"]` is set explicitly. TypeScript 6 no longer includes every `@types/*` package by default.
- NestJS's decorator options (`experimentalDecorators`, `emitDecoratorMetadata`) go in `apps/server`'s own tsconfig, not the shared base.
- **Not** enabled: `exactOptionalPropertyTypes` (frequent friction with library types for little gain here) and `verbatimModuleSyntax` (incompatible with CommonJS output, which NestJS may need).

### Workspace layout and task running

- pnpm workspaces over `apps/*` and `packages/*`; Turborepo runs `build`, `typecheck` and `test` per package.
- **Lint runs once from the root** (`eslint .`), not per package through Turborepo. One flat config with `projectService` lints the whole repo, including root config files. Revisit if lint becomes slow enough that per-package caching matters.
- Prettier ignores Markdown. Prettier pads table columns to equal width, which makes the design doc's wide tables unreadable and turns one-word edits into large diffs.
- `.gitattributes` forces LF. This machine has `core.autocrlf=true`, which would otherwise check files out with CRLF and fail `prettier --check` on Linux CI.

## Consequences

- A fresh clone needs only Node (any version) and pnpm 12. pnpm then provides Node 26.14.0 for the repo's scripts, so the global Node version doesn't matter.
- **npm refuses to run inside the repo** when the global Node isn't 26.14.0 (`EBADDEVENGINES`), because npm also reads `devEngines`. This is acceptable: this is a pnpm repo. Run `npm view` and similar commands from outside it.
- Library choices for later milestones must support Node 26. This was checked for NestJS 12, Prisma, BullMQ, Testcontainers and Fastify on 2026-12-07.
- **Note for M0.4:** npm's `latest` tag for `prisma` currently points to a release candidate (`8.0.0-rc.40`), while the previous stable line is 7.10.x. Choose and pin a stable release deliberately; don't take whatever `latest` resolves to.

## Verification (2026-12-07)

- `pnpm install --frozen-lockfile` in a copy containing only the committed files: no errors, no peer-dependency warnings, Node 26.14.0 downloaded.
- `pnpm lint`, `pnpm format:check` and `pnpm typecheck` exit 0 on the empty workspace.
- A temporary probe package with deliberate violations (since deleted) proved the checks are not vacuous:
  - `typecheck` failed on an unchecked index access (TS2322).
  - `lint` failed on `any` and on a floating promise.
  - `format:check` failed on unformatted code.
